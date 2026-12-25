import * as Cesium from 'cesium';
import * as satellite from 'satellite.js';
import { destroyScopeMask, installScopeMask } from '../scopeMask.js';
import { createEnglishIonImagery, createOsmImagery } from '../maps/imagery.js';
import { applyStoredIonToken, clearIonToken, getIonTokenStatus, getStoredIonToken, saveIonToken } from './ionToken.js';
import { fetchAircraftSnapshot } from './aircraftProvider.js';
import { getAircraftApertureCoverage } from './flightCoverage.js';
import { attachAircraftMotion } from './aircraftMotion.js';
import { renderAircraftInBatches } from './aircraftRenderQueue.js';
import { createCctvLayer } from './cctvLayer.js';
import 'cesium/Build/Cesium/Widgets/widgets.css';
import './style.css';
import './presentation-foundation.css';
import './immersive-ui.css';

const REFRESH_MS = 60_000;
const SATELLITE_REFRESH_MS = 2 * 60 * 60 * 1000;
const MAX_SATELLITES = 1500;
const ION_TERRAIN_TIMEOUT_MS = 15_000;
const DRAWER_TRANSITION_MS = 320;
const DEFAULT_NAV_ALTITUDE = 15_000;
const SATELLITE_CACHE_KEY = 'gev.celestrak.visualTle.v1';
const SATELLITE_CACHE_TTL_MS = SATELLITE_REFRESH_MS;
const SATELLITE_COLLECTION_KEY = '__gevSatellitePointCollection';
const MOBILE_AIRCRAFT_MODE = window.matchMedia?.('(pointer: coarse), (max-width: 600px)')?.matches === true;

const state = {
  viewer: null,
  layers: new Map(),
  timers: new Map(),
  aircraftRequestSequence: new Map(),
  ionTerrainEnabled: false,
  baseImageryLayer: null,
  englishMapEnabled: false,
  imageryRequestSequence: 0,
  commandPanelOpen: false,
  selectedEntity: null,
  selectedLayerId: null,
  cctv: null,
};

applyStoredIonToken();

const $ = (id) => document.getElementById(id);

function setStatus(message, type = 'info') {
  const el = $('status');
  el.textContent = message;
  el.dataset.type = type;
}

function addLayer(id, name, color) {
  const dataSource = new Cesium.CustomDataSource(id);
  state.viewer.dataSources.add(dataSource);
  state.layers.set(id, { id, name, color, dataSource, enabled: false });
  return state.layers.get(id);
}

function clearLayer(id) {
  const layer = state.layers.get(id);
  if (!layer) return;
  if (state.selectedLayerId === id) clearSelectedTarget();
  layer.dataSource.entities.removeAll();
}

function setLayerEnabled(id, enabled) {
  const layer = state.layers.get(id);
  if (!layer) return;
  layer.enabled = enabled;
  layer.dataSource.show = enabled;
  if (id === 'satellites') {
    const collection = state.viewer.scene[SATELLITE_COLLECTION_KEY];
    if (collection) collection.show = enabled;
  }
  document.querySelector(`[data-layer="${id}"]`)?.classList.toggle('active', enabled);
}

function addPoint(layer, lon, lat, height, label, color, pixelSize = 7, metadata = {}) {
  const entity = layer.dataSource.entities.add({
    position: Cesium.Cartesian3.fromDegrees(lon, lat, height || 0),
    point: {
      pixelSize,
      color,
      outlineColor: Cesium.Color.BLACK,
      outlineWidth: 1,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
    label: label
      ? {
          text: label,
          font: '11px monospace',
          fillColor: color,
          showBackground: true,
          backgroundColor: Cesium.Color.BLACK.withAlpha(0.72),
          pixelOffset: new Cesium.Cartesian2(9, 0),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          show: false,
        }
      : undefined,
  });

  entity.gevMeta = {
    layerId: layer.id,
    type: metadata.type || layer.name,
    name: metadata.name || label || layer.name,
    id: metadata.id || entity.id,
    source: metadata.source || 'GEV WEB CORE',
    updated: metadata.updated || new Date().toISOString(),
    altitude: Number.isFinite(metadata.altitude) ? metadata.altitude : height || 0,
    ...metadata,
  };
  entity.gevVisual = { color, pixelSize };
  return entity;
}

function updateMobileAircraftEntity(entity, layer, aircraft, snapshot, color) {
  const lon = aircraft.position.longitude;
  const lat = aircraft.position.latitude;
  if (
    !Number.isFinite(lon) || lon < -180 || lon > 180 ||
    !Number.isFinite(lat) || lat < -90 || lat > 90
  ) return false;

  const altitude = aircraft.position.altitudeBarometricM ?? aircraft.position.altitudeGeometricM ?? 500;
  const callsign = aircraft.identity.callsign || aircraft.identity.icaoHex || 'AIR';
  const id = aircraft.identity.icaoHex || callsign;
  const metadata = {
    layerId: layer.id,
    type: 'AIRCRAFT', name: callsign, id,
    source: snapshot.provider, updated: snapshot.observedAt, altitude,
    classification: layer.id === 'militaryAircraft' ? 'military' : 'civilian',
    callsign, hex: aircraft.identity.icaoHex || 'UNKNOWN',
    squawk: aircraft.transponder.squawk || '—',
    registration: aircraft.identity.registration || '—',
    category: aircraft.identity.category || '—',
    aircraft, identity: aircraft.identity, position: aircraft.position,
    motion: aircraft.motion, navigation: aircraft.navigation, signal: aircraft.signal,
    integrity: aircraft.integrity, flags: aircraft.flags, transponder: aircraft.transponder,
    environment: aircraft.environment,
  };

  entity.position = Cesium.Cartesian3.fromDegrees(lon, lat, altitude);
  entity.point.color = color;
  entity.point.pixelSize = 6;
  entity.point.outlineColor = Cesium.Color.BLACK;
  entity.point.outlineWidth = 1;
  if (entity.label) entity.label.text = callsign;
  entity.gevMeta = { ...entity.gevMeta, ...metadata };
  entity.gevVisual = { color, pixelSize: 6 };
  return true;
}

function syncSatellitePoints(layer) {
  const scene = state.viewer.scene;
  let collection = scene[SATELLITE_COLLECTION_KEY];
  if (!collection) {
    collection = scene.primitives.add(new Cesium.PointPrimitiveCollection());
    scene[SATELLITE_COLLECTION_KEY] = collection;
  }

  collection.removeAll();
  collection.show = layer.enabled;

  for (const entity of layer.dataSource.entities.values) {
    if (!entity?.gevMeta || entity.gevMeta.type !== 'SATELLITE') continue;
    const position = entity.position?.getValue(Cesium.JulianDate.now());
    if (!Cesium.defined(position)) continue;
    const point = collection.add({
      position,
      pixelSize: entity.gevVisual?.pixelSize || 7,
      color: entity.gevVisual?.color || Cesium.Color.LIME,
      outlineColor: Cesium.Color.BLACK,
      outlineWidth: 1,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
      id: entity,
    });
    entity.__gevSatellitePoint = point;
  }

  scene.requestRender();
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, { mode: 'cors', ...options });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

async function loadEarthquakes() {
  const layer = state.layers.get('earthquakes');
  clearLayer('earthquakes');
  const feed = await fetchJson('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson');
  const updated = new Date().toISOString();
  for (const feature of feed.features ?? []) {
    const [lon, lat, depth = 0] = feature.geometry?.coordinates ?? [];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const mag = Number(feature.properties?.mag ?? 0);
    const color = mag >= 5 ? Cesium.Color.RED : mag >= 3 ? Cesium.Color.ORANGE : Cesium.Color.YELLOW;
    const place = feature.properties?.place ?? 'UNKNOWN LOCATION';
    addPoint(layer, lon, lat, 0, `M${mag.toFixed(1)} ${place}`.trim(), color, Math.min(14, 4 + mag * 1.4), {
      type: 'EARTHQUAKE', name: place, id: feature.id || 'USGS EVENT', source: 'USGS', updated,
      magnitude: mag, depth: Number.isFinite(Number(depth)) ? Number(depth) : 0, altitude: 0,
      eventTime: feature.properties?.time ?? null, eventUpdated: feature.properties?.updated ?? null,
      status: feature.properties?.status || '—', tsunami: Number(feature.properties?.tsunami || 0),
      felt: feature.properties?.felt ?? null, significance: feature.properties?.sig ?? null,
      eventType: feature.properties?.type || '—', magnitudeType: feature.properties?.magType || '—',
      eventUrl: feature.properties?.url || null,
    });
  }
  return feed.metadata?.count ?? layer.dataSource.entities.values.length;
}

function getAircraftQueryPoint() {
  return getAircraftApertureCoverage(state.viewer);
}

async function loadAircraft(classification, layerId) {
  const layer = state.layers.get(layerId);
  if (!layer?.enabled) return null;

  const requestSequence = (state.aircraftRequestSequence.get(layerId) || 0) + 1;
  state.aircraftRequestSequence.set(layerId, requestSequence);

  const query = getAircraftQueryPoint();
  if (!query) {
    setStatus(
      `AIRCRAFT ${classification.toUpperCase()} FOCUS UNAVAILABLE // AIM AT EARTH`,
      'warn',
    );
    return null;
  }

  window.__gevAircraftCoverage = {
    latitude: query.latitude,
    longitude: query.longitude,
    radiusNm: query.radiusNm,
    boundarySampleCount: query.boundarySampleCount,
  };

  const snapshot = await fetchAircraftSnapshot(
    query.latitude,
    query.longitude,
    query.radiusNm,
    classification,
  );
  if (
    state.aircraftRequestSequence.get(layerId) !== requestSequence
    || !layer.enabled
  ) return null;

  window.__gevAircraftSnapshots = window.__gevAircraftSnapshots || {};
  window.__gevAircraftSnapshots[classification] = snapshot;
  window.__gevAircraftSnapshot = snapshot;
  window.__gevAircraftProvider = snapshot.provider;

  const previousSelection = state.selectedLayerId === layerId
    ? state.selectedEntity
    : null;
  const selectedId = previousSelection?.gevMeta?.id ?? null;
  const wasTracked = Boolean(previousSelection)
    && state.viewer.trackedEntity === previousSelection;
  if (previousSelection) clearSelectedTarget();
  const entities = layer.dataSource.entities;
  const existingMobileAircraft = MOBILE_AIRCRAFT_MODE
    ? new Map(entities.values.map((entity) => [String(entity.gevMeta?.id || entity.id), entity]))
    : null;
  if (!MOBILE_AIRCRAFT_MODE) entities.removeAll();

  const color = classification === 'military' ? Cesium.Color.ORANGE : Cesium.Color.CYAN;
  let renderedCount;
  try {
    renderedCount = await renderAircraftInBatches({
      collection: entities,
      aircraft: snapshot.aircraft,
      isCurrent: () =>
        state.aircraftRequestSequence.get(layerId) === requestSequence
        && layer.enabled,
      renderItem(aircraft) {
        const lon = aircraft.position.longitude;
        const lat = aircraft.position.latitude;
        if (
          !Number.isFinite(lon) || lon < -180 || lon > 180 ||
          !Number.isFinite(lat) || lat < -90 || lat > 90
        ) return false;

        const id = String(aircraft.identity.icaoHex || aircraft.identity.callsign || 'AIR');
        if (existingMobileAircraft) {
          const existing = existingMobileAircraft.get(id);
          if (existing) {
            existingMobileAircraft.delete(id);
            return updateMobileAircraftEntity(existing, layer, aircraft, snapshot, color);
          }
        }

        const altitude = aircraft.position.altitudeBarometricM ?? aircraft.position.altitudeGeometricM ?? 500;
        const callsign = aircraft.identity.callsign || aircraft.identity.icaoHex || 'AIR';
        const entity = addPoint(layer, lon, lat, altitude, callsign, color, 6, {
          type: 'AIRCRAFT', name: callsign, id: aircraft.identity.icaoHex || callsign,
          source: snapshot.provider, updated: snapshot.observedAt, altitude,
          classification, callsign, hex: aircraft.identity.icaoHex || 'UNKNOWN',
          squawk: aircraft.transponder.squawk || '—',
          registration: aircraft.identity.registration || '—',
          category: aircraft.identity.category || '—',
          aircraft, identity: aircraft.identity, position: aircraft.position,
          motion: aircraft.motion, navigation: aircraft.navigation, signal: aircraft.signal,
          integrity: aircraft.integrity, flags: aircraft.flags, transponder: aircraft.transponder,
          environment: aircraft.environment,
        });
        attachAircraftMotion(entity);
        return true;
      },
    });
  } catch (error) {
    if (!MOBILE_AIRCRAFT_MODE) {
      try {
        entities.removeAll();
      } catch (cleanupError) {
        console.warn('[GEV] Failed to clear partial aircraft snapshot', cleanupError);
      }
    }
    throw error;
  }

  if (
    state.aircraftRequestSequence.get(layerId) !== requestSequence
    || !layer.enabled
  ) return null;

  if (existingMobileAircraft?.size) {
    for (const staleEntity of existingMobileAircraft.values()) entities.remove(staleEntity);
  }

  if (selectedId !== null) {
    const replacement = entities.values.find(
      (entity) => String(entity.gevMeta?.id) === String(selectedId),
    );
    if (replacement) {
      selectTarget(replacement);
      if (wasTracked) {
        state.viewer.trackedEntity = replacement;
        $('targetTrack').textContent = 'UNTRACK';
      }
    }
  }

  if (snapshot.aircraft.length > renderedCount) {
    console.info(
      `[GEV] ${classification} aircraft render budget: ${renderedCount}/${snapshot.aircraft.length}`,
    );
  }
  return renderedCount;
}
async function loadSatellites() {
  const layer = state.layers.get('satellites');
  clearLayer('satellites');

  let text = '';
  let cacheAge = 0;
  try {
    const cached = JSON.parse(localStorage.getItem(SATELLITE_CACHE_KEY) || 'null');
    if (cached?.text && Number.isFinite(Number(cached.timestamp))) {
      cacheAge = Date.now() - Number(cached.timestamp);
      if (cacheAge < SATELLITE_CACHE_TTL_MS) text = cached.text;
    }
  } catch {}

  if (!text) {
    const response = await fetch('https://celestrak.org/NORAD/elements/gp.php?GROUP=visual&FORMAT=tle', { mode: 'cors', headers: { Accept: 'text/plain' } });
    if (!response.ok) throw new Error(`CELESTRAK ${response.status} ${response.statusText}`);
    text = await response.text();
    try { localStorage.setItem(SATELLITE_CACHE_KEY, JSON.stringify({ timestamp: Date.now(), text })); } catch {}
    cacheAge = 0;
  }

  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const now = new Date();
  const updated = new Date().toISOString();
  let count = 0;

  for (let i = 0; i + 2 < lines.length && count < MAX_SATELLITES; i += 3) {
    if (!lines[i + 1]?.startsWith('1 ') || !lines[i + 2]?.startsWith('2 ')) continue;
    try {
      const satrec = satellite.twoline2satrec(lines[i + 1], lines[i + 2]);
      const position = satellite.propagate(satrec, now);
      if (!position?.position || typeof position.position === 'boolean') continue;
      const gmst = satellite.gstime(now);
      const geo = satellite.eciToGeodetic(position.position, gmst);
      const name = lines[i] || 'UNKNOWN SATELLITE';
      const norad = lines[i + 1].slice(2, 7).trim();
      const inclination = Number.isFinite(Number(satrec.inclo)) ? satrec.inclo * 180 / Math.PI : Number.NaN;
      const period = Number.isFinite(Number(satrec.no)) && satrec.no > 0 ? (2 * Math.PI / satrec.no) / 60 : Number.NaN;
      addPoint(layer, satellite.degreesLong(geo.longitude), satellite.degreesLat(geo.latitude), geo.height * 1000, name, Cesium.Color.LIME, 7, {
        type: 'SATELLITE', name, id: norad || name, source: 'CELESTRAK // VISUAL', updated,
        altitude: geo.height * 1000, norad, inclination, period,
      });
      count++;
    } catch (error) { console.warn('[GEV] Satellite propagation skipped', error); }
  }

  syncSatellitePoints(layer);
  if (!count) throw new Error('NO VALID SATELLITE POSITIONS');
  const cacheLabel = cacheAge > 0 ? ` // CACHE ${Math.round(cacheAge / 60000)}M` : ' // LIVE';
  setStatus(`SATELLITES: ${count} objects${cacheLabel}`, 'ok');
  return count;
}

async function refreshLayer(id, loader) {
  if (!state.layers.get(id)?.enabled) return;
  try {
    const count = await loader();
    if (count === null || count === undefined) return;
    setStatus(`${state.layers.get(id).name}: ${count} objects`, 'ok');
  } catch (error) {
    console.warn(`[GEV] ${id} unavailable`, error);
    const detail = String(error?.message || error || 'request failed')
      .replace(/\s+/g, ' ')
      .slice(0, 72);
    setStatus(
      `${state.layers.get(id).name}: unavailable · ${detail}`,
      'warn',
    );
  }
}
function schedule(id, loader, interval) {
  const previous = state.timers.get(id);
  if (previous) clearInterval(previous);
  const timer = setInterval(() => refreshLayer(id, loader), interval);
  state.timers.set(id, timer);
  refreshLayer(id, loader);
}

function installAircraftCoverageRefresh(viewer) {
  let refreshTimer = null;
  viewer.camera.moveEnd.addEventListener(() => {
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => {
      if (state.layers.get('civilianAircraft')?.enabled) {
        void refreshLayer('civilianAircraft', () => loadAircraft('civilian', 'civilianAircraft'));
      }
      if (state.layers.get('militaryAircraft')?.enabled) {
        void refreshLayer('militaryAircraft', () => loadAircraft('military', 'militaryAircraft'));
      }
    }, 320);
  });
}

function focusHome() { state.viewer.camera.flyHome(1.2); }
function formatNumber(value, digits = 1) { return Number.isFinite(Number(value)) ? Number(value).toLocaleString(undefined, { maximumFractionDigits: digits }) : '—'; }
function formatCoordinate(value, positive, negative) { if (!Number.isFinite(Number(value))) return '—'; const numeric = Number(value); return `${Math.abs(numeric).toFixed(4)}° ${numeric >= 0 ? positive : negative}`; }
function formatUpdated(value) { if (!value) return '—'; const date = new Date(value); if (Number.isNaN(date.getTime())) return '—'; return date.toLocaleTimeString([], { hour12: false }) + ' UTC'; }
function formatUpdatedUtc(value) { if (!value) return '—'; const date = new Date(value); if (Number.isNaN(date.getTime())) return '—'; return date.toLocaleString([], { timeZone: 'UTC', hour12: false }) + ' UTC'; }
function setTargetField(id, value) { const el = $(id); if (el) el.textContent = value ?? '—'; }
function restoreSelectedVisual(entity) {
  if (!entity?.point || !entity.gevVisual) return;
  entity.point.color = entity.gevVisual.color;
  entity.point.pixelSize = entity.gevVisual.pixelSize;
  entity.point.outlineColor = Cesium.Color.BLACK;
  entity.point.outlineWidth = 1;
  if (entity.__gevSatellitePoint) { entity.__gevSatellitePoint.color = entity.gevVisual.color; entity.__gevSatellitePoint.pixelSize = entity.gevVisual.pixelSize; entity.__gevSatellitePoint.outlineColor = Cesium.Color.BLACK; entity.__gevSatellitePoint.outlineWidth = 1; }
}
function applySelectedVisual(entity) {
  if (entity?.point) { entity.point.color = Cesium.Color.WHITE; entity.point.pixelSize = Math.max(Number(entity.gevVisual?.pixelSize || 6) + 4, 10); entity.point.outlineColor = Cesium.Color.CYAN; entity.point.outlineWidth = 2; }
  if (entity?.__gevSatellitePoint) { entity.__gevSatellitePoint.color = Cesium.Color.WHITE; entity.__gevSatellitePoint.pixelSize = Math.max(Number(entity.gevVisual?.pixelSize || 6) + 4, 10); entity.__gevSatellitePoint.outlineColor = Cesium.Color.CYAN; entity.__gevSatellitePoint.outlineWidth = 2; }
}
function updateTargetPanel(entity) {
  const meta = entity?.gevMeta || {};
  const position = entity?.position?.getValue(Cesium.JulianDate.now());
  const cartographic = position ? Cesium.Cartographic.fromCartesian(position) : undefined;
  const lon = cartographic ? Cesium.Math.toDegrees(cartographic.longitude) : Number.NaN;
  const lat = cartographic ? Cesium.Math.toDegrees(cartographic.latitude) : Number.NaN;
  const altitude = Number.isFinite(Number(meta.altitude)) ? Number(meta.altitude) : cartographic?.height;
  setTargetField('targetType', meta.type === 'AIRCRAFT' ? `${meta.classification === 'military' ? 'MILITARY' : 'CIVILIAN'} AIRCRAFT` : meta.type || 'UNKNOWN'); setTargetField('targetName', meta.name || 'UNKNOWN'); setTargetField('targetId', meta.id || entity?.id || '—');
  setTargetField('targetPosition', `${formatCoordinate(lat, 'N', 'S')} / ${formatCoordinate(lon, 'E', 'W')}`); setTargetField('targetAltitude', meta.type === 'CCTV' ? '—' : `${formatNumber(altitude, 0)} M`); setTargetField('targetSource', meta.source || '—'); setTargetField('targetUpdated', meta.type === 'CCTV' ? formatUpdatedUtc(meta.updated) : formatUpdated(meta.updated));
  const detail = $('targetDetail');
  const detailLabels = detail?.querySelectorAll('[data-detail-label]') || [];
  const detailValues = detail?.querySelectorAll('[data-detail-value]') || [];
  const setDetails = (items) => {
    detail.hidden = items.length === 0;
    detailLabels.forEach((node, index) => { node.textContent = items[index]?.[0] || 'DETAIL'; });
    detailValues.forEach((node, index) => { node.textContent = items[index]?.[1] ?? '—'; });
  };
  if (meta.type === 'CCTV') {
    const camera = meta.camera || {};
    const cameraViews = Array.isArray(meta.cameras) ? meta.cameras : [camera];
    const viewSelect = $('cctvViewSelect');
    const viewLabel = $('cctvViewLabel');
    if (viewLabel) viewLabel.hidden = cameraViews.length < 2;
    if (viewSelect) {
      viewSelect.replaceChildren(...cameraViews.map((view) => {
        const option = document.createElement('option');
        option.value = view.id;
        option.textContent = [view.direction, view.name].filter(Boolean).join(' // ') || view.id;
        return option;
      }));
      viewSelect.hidden = cameraViews.length < 2;
      viewSelect.value = camera.id || '';
    }
    setDetails([
      ['CITY', camera.city || '—'],
      ['COUNTRY', camera.country || '—'],
      ['DIRECTION', camera.direction || '—'],
      ['STATUS', (camera.status || 'unknown').toUpperCase()],
      ['FEED', (camera.feedType || 'unsupported').toUpperCase()],
      ['LAST UPDATE', formatUpdatedUtc(camera.updatedAt)],
      ['LAST FRAME', formatUpdatedUtc(camera.lastFrameAt)],
      ['ATTRIBUTION', camera.attribution || camera.source || '—'],
    ]);
    const media = $('cctvMedia');
    const loadButton = $('cctvLoadFrame');
    const image = $('cctvFrame');
    if (media) media.hidden = false;
    if (loadButton) {
      loadButton.hidden = !camera.frameAvailable;
      loadButton.disabled = !camera.frameAvailable;
      loadButton.textContent = 'LOAD STILL IMAGE';
    }
    if (image) { image.hidden = true; image.removeAttribute('src'); }
    setTargetField('cctvMediaState', camera.frameAvailable ? 'NOT REQUESTED' : 'NO STILL AVAILABLE');
    setTargetField('cctvAttribution', camera.attribution || camera.source || '');
  } else if (meta.type === 'AIRCRAFT') setDetails([['CALLSIGN', meta.callsign || meta.name || '—']]);
  else if (meta.type === 'SATELLITE') setDetails([['NORAD', meta.norad || meta.id || '—']]);
  else if (meta.type === 'EARTHQUAKE') {
    const eventDate = (value) => value ? new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC' : '—';
    setDetails([
      ['MAGNITUDE', `M${formatNumber(meta.magnitude, 1)}`],
      ['DEPTH', `${formatNumber(meta.depth, 1)} KM`],
      ['EVENT TIME', eventDate(meta.eventTime)],
      ['LAST UPDATED', eventDate(meta.eventUpdated)],
      ['STATUS', meta.status || '—'],
      ['TYPE', meta.eventType || '—'],
      ['FELT REPORTS', meta.felt == null ? 'NONE REPORTED' : String(meta.felt)],
      ['SIGNIFICANCE / TSUNAMI', `${meta.significance ?? '—'} / ${meta.tsunami ? 'YES' : 'NO'}`],
    ]);
  } else setDetails([]);
  const eventLink = $('targetEventLink');
  if (eventLink) { eventLink.hidden = meta.type !== 'EARTHQUAKE' || !meta.eventUrl; if (!eventLink.hidden) eventLink.href = meta.eventUrl; }
  if (meta.type !== 'CCTV' && $('cctvMedia')) $('cctvMedia').hidden = true;
  $('targetPanel').hidden = false; $('targetTrack').textContent = state.viewer.trackedEntity === entity ? 'UNTRACK' : 'TRACK';
}
function clearSelectedTarget() {
  const previous = state.selectedEntity;
  state.cctv?.clearSelection();
  if (previous) restoreSelectedVisual(previous);
  if (state.viewer?.trackedEntity === previous) state.viewer.trackedEntity = undefined;
  state.selectedEntity = null; state.selectedLayerId = null;
  if ($('targetPanel')) $('targetPanel').hidden = true;
  state.viewer?.scene.requestRender();
}
function selectTarget(entity) {
  if (!entity?.gevMeta) return;
  if (state.selectedEntity === entity) { updateTargetPanel(entity); return; }
  if (state.selectedEntity) restoreSelectedVisual(state.selectedEntity);
  if (state.viewer.trackedEntity) state.viewer.trackedEntity = undefined;
  state.selectedEntity = entity; state.selectedLayerId = entity.gevMeta.layerId || null;
  if (entity.gevMeta.type === 'CCTV') state.cctv?.selectCamera(entity.gevMeta.camera);
  else state.cctv?.clearSelection();
  applySelectedVisual(entity); state.viewer.selectedEntity = undefined; updateTargetPanel(entity);
  setStatus(`TARGET SELECTED // ${entity.gevMeta.type}`, 'ok'); state.viewer.scene.requestRender();
}
function resolvePickedEntity(picked) {
  if (!Cesium.defined(picked)) return undefined;
  const candidates = [
    picked.id,
    picked.primitive?.id,
    picked.id?.id,
    picked.primitive?.id?.id,
  ];
  for (const candidate of candidates) {
    if (candidate instanceof Cesium.Entity && candidate.gevMeta) return candidate;
    if (typeof candidate === 'string') {
      for (const layer of state.layers.values()) {
        const entity = layer.dataSource.entities.getById(candidate);
        if (entity?.gevMeta) return entity;
      }
    }
  }
  return undefined;
}
function pickEntity(windowPosition, directTarget) {
  if (directTarget?.gevMeta) return directTarget;
  if (!windowPosition || !state.viewer) return undefined;
  const scene = state.viewer.scene;
  // Drill through overlapping Cesium primitives so a marker remains selectable
  // even when another rendered object is visually above it at the same pixel.
  const picks = scene.drillPick(windowPosition, 12) || [];
  for (const picked of picks) {
    const entity = resolvePickedEntity(picked);
    if (entity) return entity;
  }
  return resolvePickedEntity(scene.pick(windowPosition));
}
function addTargetInteraction() {
  state.viewer.screenSpaceEventHandler.setInputAction((movement) => { const entity = pickEntity(movement.position, movement.__gevTarget); if (entity) selectTarget(entity); else clearSelectedTarget(); }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  state.viewer.screenSpaceEventHandler.setInputAction((movement) => { const entity = pickEntity(movement.endPosition); state.viewer.canvas.style.cursor = entity ? 'pointer' : ''; }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);
}
async function flyToSelectedTarget() {
  const entity = state.selectedEntity; if (!entity) return;
  const position = entity.position?.getValue(Cesium.JulianDate.now());
  if (!Cesium.defined(position)) { setStatus('TARGET NAV ERROR // POSITION UNAVAILABLE', 'warn'); return; }
  state.viewer.trackedEntity = undefined; setStatus('NAVIGATING TO TARGET…');
  const altitude = Number(entity.gevMeta?.altitude);
  const range = Math.min(1_500_000, Math.max(150_000, Number.isFinite(altitude) ? altitude * 0.75 : 250_000));
  const boundingSphere = new Cesium.BoundingSphere(position, Math.max(1_000, Math.min(25_000, range * 0.02)));
  try { const completed = await state.viewer.camera.flyToBoundingSphere(boundingSphere, { duration: 1.5, offset: new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-35), range) }); if (completed) setStatus(`TARGET LOCKED // ${entity.gevMeta?.type || 'GEV'}`, 'ok'); }
  catch (error) { console.warn('[GEV] Target flight failed', error); setStatus('TARGET NAV ERROR // FLIGHT FAILED', 'warn'); }
}
function toggleTargetTracking() {
  const entity = state.selectedEntity; if (!entity) return;
  if (state.viewer.trackedEntity === entity) { state.viewer.trackedEntity = undefined; $('targetTrack').textContent = 'TRACK'; setStatus('TARGET TRACKING OFF'); return; }
  state.viewer.trackedEntity = entity; $('targetTrack').textContent = 'UNTRACK'; setStatus(`TRACKING // ${entity.gevMeta?.type || 'GEV'}`, 'ok');
}
function toggleCommandPanel(force) {
  const panel = $('commandPanel'); const backdrop = $('commandBackdrop'); const menu = $('menuToggle'); if (!panel) return;
  const open = typeof force === 'boolean' ? force : !state.commandPanelOpen; state.commandPanelOpen = open;
  if (open) { panel.hidden = false; if (backdrop) backdrop.hidden = false; requestAnimationFrame(() => { panel.classList.add('open'); backdrop?.classList.add('open'); }); }
  else { panel.classList.remove('open'); backdrop?.classList.remove('open'); window.setTimeout(() => { if (!state.commandPanelOpen) { panel.hidden = true; if (backdrop) backdrop.hidden = true; } }, DRAWER_TRANSITION_MS); }
  panel.setAttribute('aria-hidden', String(!open)); menu?.setAttribute('aria-expanded', String(open));
}
function addCoordinateNavigation() {
  const parse = () => { const lat = Number.parseFloat($('coordinateLat').value); const lon = Number.parseFloat($('coordinateLon').value); const altRaw = $('coordinateAlt').value.trim(); const altitude = altRaw === '' ? DEFAULT_NAV_ALTITUDE : Number.parseFloat(altRaw); if (!Number.isFinite(lat) || lat < -90 || lat > 90) return { error: 'LATITUDE MUST BE BETWEEN -90 AND 90' }; if (!Number.isFinite(lon) || lon < -180 || lon > 180) return { error: 'LONGITUDE MUST BE BETWEEN -180 AND 180' }; if (!Number.isFinite(altitude) || altitude < 0) return { error: 'ALTITUDE MUST BE ZERO OR GREATER' }; return { lat, lon, altitude }; };
  const fly = () => { const result = parse(); if (result.error) { setStatus(`NAVIGATION INPUT ERROR // ${result.error}`, 'warn'); return; } state.viewer.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(result.lon, result.lat, result.altitude), orientation: { heading: 0, pitch: Cesium.Math.toRadians(-35), roll: 0 }, duration: 1.5 }); setStatus(`NAVIGATION LOCK // ${result.lat.toFixed(5)} ${result.lon.toFixed(5)}`, 'ok'); };
  $('coordinateFly')?.addEventListener('click', fly); $('coordinateAlt')?.addEventListener('keydown', (event) => { if (event.key === 'Enter') fly(); }); $('coordinateLat')?.addEventListener('keydown', (event) => { if (event.key === 'Enter') fly(); }); $('coordinateLon')?.addEventListener('keydown', (event) => { if (event.key === 'Enter') fly(); });
  $('coordinateMyLocation')?.addEventListener('click', () => { if (!navigator.geolocation) { setStatus('LOCATION API UNAVAILABLE', 'warn'); return; } navigator.geolocation.getCurrentPosition((position) => { $('coordinateLat').value = position.coords.latitude.toFixed(6); $('coordinateLon').value = position.coords.longitude.toFixed(6); setStatus('CURRENT LOCATION ACQUIRED', 'ok'); }, () => setStatus('CURRENT LOCATION UNAVAILABLE', 'warn'), { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }); });
  $('coordinateCopy')?.addEventListener('click', () => { const value = `${$('coordinateLat').value}, ${$('coordinateLon').value}`; navigator.clipboard?.writeText(value).then(() => setStatus('COORDINATES COPIED', 'ok')).catch(() => setStatus('CLIPBOARD UNAVAILABLE', 'warn')); });
}
async function toggleEnglishMap() {
  const button = $('englishMap');
  const viewer = state.viewer;
  if (!viewer || viewer.isDestroyed()) return;

  if (state.englishMapEnabled) {
    const fallbackLayer = viewer.imageryLayers.addImageryProvider(createOsmImagery());
    const previousLayer = state.baseImageryLayer;
    state.baseImageryLayer = fallbackLayer;
    state.englishMapEnabled = false;
    button?.classList.remove('active');
    button?.setAttribute('aria-pressed', 'false');
    if (previousLayer) viewer.imageryLayers.remove(previousLayer, true);
    setStatus('BASE MAP RESTORED // OPENSTREETMAP', 'ok');
    viewer.scene.requestRender();
    return;
  }

  const token = getStoredIonToken();
  if (!token) {
    setStatus('ENGLISH MAP REQUIRES CESIUM ION TOKEN // OPEN CESIUM ION SETTINGS', 'warn');
    $('ionSettings')?.click();
    return;
  }

  const request = ++state.imageryRequestSequence;
  if (button) button.disabled = true;
  setStatus('LOADING ENGLISH MAP // CESIUM ION', 'info');
  try {
    const provider = await createEnglishIonImagery(token);
    if (
      request !== state.imageryRequestSequence
      || viewer.isDestroyed()
    ) return;

    const nextLayer = viewer.imageryLayers.addImageryProvider(provider);
    const previousLayer = state.baseImageryLayer;
    state.baseImageryLayer = nextLayer;
    state.englishMapEnabled = true;
    button?.classList.add('active');
    button?.setAttribute('aria-pressed', 'true');
    if (previousLayer) viewer.imageryLayers.remove(previousLayer, true);
    viewer.scene.requestRender();
    setStatus('ENGLISH MAP ONLINE // CESIUM ION', 'ok');
  } catch (error) {
    console.warn('[GEV] English imagery unavailable; retaining current basemap', error);
    const detail = String(error?.message || error || 'imagery unavailable')
      .replace(/\s+/g, ' ')
      .slice(0, 64);
    setStatus(`ENGLISH MAP UNAVAILABLE // ${detail}`, 'warn');
  } finally {
    if (button) button.disabled = false;
  }
}

function addLayerControls() {
  const definitions = [
    ['earthquakes', 'EARTHQUAKES', Cesium.Color.YELLOW, loadEarthquakes, REFRESH_MS],
    ['civilianAircraft', 'CIVILIAN AIRCRAFT', Cesium.Color.CYAN, () => loadAircraft('civilian', 'civilianAircraft'), REFRESH_MS],
    ['militaryAircraft', 'MILITARY AIRCRAFT', Cesium.Color.ORANGE, () => loadAircraft('military', 'militaryAircraft'), REFRESH_MS],
    ['satellites', 'SATELLITES', Cesium.Color.LIME, loadSatellites, SATELLITE_REFRESH_MS],
  ];
  for (const [id, name, color, loader, interval] of definitions) {
    addLayer(id, name, color);
    document.querySelector(`[data-layer="${id}"]`)?.addEventListener('click', () => {
      const layer = state.layers.get(id);
      const enabled = !layer.enabled;
      setLayerEnabled(id, enabled);
      if (enabled) schedule(id, loader, interval);
      else clearLayer(id);
    });
  }
  const cctv = addLayer('cctv', 'CCTV CAMERAS', Cesium.Color.fromCssColorString('#f0c66b'));
  state.cctv = createCctvLayer({
    viewer: state.viewer,
    dataSource: cctv.dataSource,
    onStatus: setStatus,
    onSelectionInvalidated: clearSelectedTarget,
  });
  document.querySelector('[data-layer="cctv"]')?.addEventListener('click', () => {
    const enabled = !cctv.enabled;
    setLayerEnabled('cctv', enabled);
    if (enabled) state.cctv.enable();
    else {
      const selectedCctv = state.selectedLayerId === 'cctv';
      state.cctv.disable();
      if (selectedCctv) clearSelectedTarget();
    }
    document.querySelector('[data-layer="cctv"]')?.setAttribute('aria-pressed', String(enabled));
  });
}
function addCctvMediaControls() {
  $('cctvViewSelect')?.addEventListener('change', (event) => {
    const entity = state.selectedEntity;
    if (entity?.gevMeta?.type !== 'CCTV') return;
    const camera = (entity.gevMeta.cameras || []).find((view) => view.id === event.target.value);
    if (!camera) return;
    entity.gevMeta.camera = camera;
    entity.gevMeta.id = camera.id;
    entity.gevMeta.name = camera.name;
    state.cctv?.selectCamera(camera);
    updateTargetPanel(entity);
    setStatus(`CAMERA VIEW SELECTED // ${camera.name}`, 'ok');
  });
  $('cctvLoadFrame')?.addEventListener('click', async () => {
    const entity = state.selectedEntity;
    const camera = entity?.gevMeta?.type === 'CCTV' ? entity.gevMeta.camera : null;
    if (!camera || !camera.frameAvailable || !state.cctv?.isEnabled()) return;
    const button = $('cctvLoadFrame');
    const image = $('cctvFrame');
    if (button) button.disabled = true;
    setTargetField('cctvMediaState', 'LOADING…');
    try {
      const url = await state.cctv.loadSelectedFrame(camera.id);
      if (!url || state.selectedEntity !== entity) return;
      image.src = url;
      image.hidden = false;
      setTargetField('cctvMediaState', 'FRAME LOADED');
    } catch (error) {
      setTargetField('cctvMediaState', 'FRAME UNAVAILABLE');
      console.warn('[GEV] CCTV still image unavailable', error);
    } finally {
      if (button) button.disabled = !camera.frameAvailable || !state.cctv?.isEnabled();
    }
  });
}
async function initialize() {
  const viewer = new Cesium.Viewer('globe', { animation: false, timeline: false, geocoder: false, homeButton: false, sceneModePicker: false, navigationHelpButton: false, fullscreenButton: false, infoBox: false, baseLayerPicker: false, terrainProvider: undefined });
  state.viewer = viewer;
  window.__gevViewer = viewer;
  window.__gevScene = viewer.scene;
  viewer.scene.__gevWebCoreLayers = state.layers;
  viewer.scene.globe.depthTestAgainstTerrain = false;
  viewer.scene.requestRenderMode = false;
  state.baseImageryLayer = viewer.imageryLayers.addImageryProvider(createOsmImagery());
  viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(10, 50, 3_500_000), orientation: { heading: 0, pitch: Cesium.Math.toRadians(-60), roll: 0 } });
  installScopeMask(viewer);
  window.addEventListener('pagehide', destroyScopeMask);
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) installScopeMask(viewer);
  });
  $('englishMap')?.addEventListener('click', toggleEnglishMap);
  addLayerControls(); addCctvMediaControls(); installAircraftCoverageRefresh(viewer); addTargetInteraction(); addCoordinateNavigation();
  window.addEventListener('pagehide', () => { if (state.cctv?.isEnabled()) state.cctv.disable(); });
  window.addEventListener('pageshow', (event) => { if (event.persisted && state.layers.get('cctv')?.enabled) state.cctv?.enable(); });
  $('targetFly')?.addEventListener('click', flyToSelectedTarget); $('targetTrack')?.addEventListener('click', toggleTargetTracking); $('targetClear')?.addEventListener('click', clearSelectedTarget); $('menuToggle')?.addEventListener('click', () => toggleCommandPanel()); $('commandClose')?.addEventListener('click', () => toggleCommandPanel(false)); $('commandBackdrop')?.addEventListener('click', () => toggleCommandPanel(false));
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') toggleCommandPanel(false); });
  document.addEventListener('click', (event) => { const panel = $('commandPanel'); if (state.commandPanelOpen && panel && !panel.contains(event.target) && event.target !== $('menuToggle')) toggleCommandPanel(false); });
  try {
    const ionStatus = getIonTokenStatus();
    if (ionStatus.configured) {
      const terrainPromise = Cesium.createWorldTerrainAsync?.();
      if (terrainPromise) { const terrainProvider = await Promise.race([terrainPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('ION TERRAIN TIMEOUT')), ION_TERRAIN_TIMEOUT_MS))]); viewer.terrainProvider = terrainProvider; state.ionTerrainEnabled = true; setStatus('WORLD TERRAIN ONLINE // CESIUM ION', 'ok'); }
    } else setStatus('WEB CORE READY // ION TOKEN NOT CONFIGURED', 'warn');
  } catch (error) { console.warn('[GEV] Ion terrain unavailable', error); setStatus('ION TERRAIN ERROR // 403 ACCESS DENIED', 'warn'); }
  $('ionConnect')?.addEventListener('click', () => { try { saveIonToken($('ionToken')?.value || '', $('ionRemember')?.checked !== false); $('ionState').textContent = 'ION TOKEN SAVED // RELOADING'; setStatus('ION TOKEN SAVED // RELOADING', 'ok'); location.reload(); } catch (error) { $('ionState').textContent = `ION TOKEN ERROR // ${error.message}`; setStatus(`ION TOKEN ERROR // ${error.message}`, 'warn'); } });
  $('ionClear')?.addEventListener('click', () => { clearIonToken(); setStatus('ION TOKEN CLEARED // RELOADING', 'ok'); location.reload(); });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true }); else initialize();