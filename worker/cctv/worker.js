const FINTRAFFIC_STATIONS_URL = 'https://tie.digitraffic.fi/api/weathercam/v1/stations';
const FINTRAFFIC_IMAGE_ORIGIN = 'https://weathercam.digitraffic.fi/';
const FINTRAFFIC_ATTRIBUTION = 'Source: Fintraffic / digitraffic.fi — CC BY 4.0';
const CATALOG_TTL_MS = 10 * 60 * 1000;
const STALE_MAX_MS = 30 * 60 * 1000;
const MAX_CATALOG_BYTES = 12 * 1024 * 1024;
const MAX_FRAME_BYTES = 5 * 1024 * 1024;
const MAX_CAMERAS = 250;
const UPSTREAM_TIMEOUT_MS = 12_000;
const FRAME_TIMEOUT_MS = 8_000;
const FRAME_RATE_LIMIT = 30;
const FRAME_RATE_WINDOW_MS = 60_000;

let catalogSnapshot = null;
let catalogRefresh = null;
const frameRate = new Map();

function json(data, status, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

function allowedOrigins(env) {
  return String(env?.GEV_CCTV_ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function corsFor(request, env) {
  const origin = request.headers.get('Origin');
  const headers = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept, Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
  if (!origin) return { ok: true, headers };
  if (!allowedOrigins(env).includes(origin)) return { ok: false, headers };
  headers['Access-Control-Allow-Origin'] = origin;
  return { ok: true, headers };
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function cleanText(value, max = 120) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
    : '';
}

function validIso(value) {
  if (typeof value !== 'string' || !value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

export function normalizeFintrafficCatalogue(payload) {
  if (!Array.isArray(payload?.features)) throw new Error('FINTRAFFIC CATALOGUE IS NOT A GEOJSON FEATURE COLLECTION');
  // Deduplicate while normalizing: avoid a second full-array Map pass.
  const camerasById = new Map();
  let eligibleStations = 0;
  for (const feature of payload.features) {
    const properties = feature?.properties || {};
    const stationId = cleanText(properties.id, 32).toUpperCase();
    if (!/^C\d{5,6}$/.test(stationId)) continue;
    if (String(properties.collectionStatus || '').toUpperCase() !== 'GATHERING') continue;
    const coordinates = feature?.geometry?.coordinates;
    const lon = finiteNumber(coordinates?.[0]);
    const lat = finiteNumber(coordinates?.[1]);
    if (lat === null || lon === null || lat < 59 || lat > 71.5 || lon < 19 || lon > 32) continue;
    const presets = Array.isArray(properties.presets) ? properties.presets : [];
    let stationHasCamera = false;
    for (const preset of presets) {
      if (preset?.inCollection !== true) continue;
      const presetId = cleanText(preset.id, 16).toUpperCase();
      if (!/^C\d{7}$/.test(presetId) || !presetId.startsWith(stationId)) continue;
      stationHasCamera = true;
      const presetName = cleanText(preset.presentationName || preset.name, 120);
      const camera = {
        id: `fi-${presetId.toLowerCase()}`,
        name: presetName || cleanText(properties.name, 120) || `Fintraffic camera ${presetId}`,
        lat,
        lon,
        city: cleanText(properties.municipality, 100) || 'Finland',
        country: 'Finland',
        source: 'Fintraffic / digitraffic.fi',
        attribution: FINTRAFFIC_ATTRIBUTION,
        direction: cleanText(preset.direction, 80),
        status: 'available',
        feedType: 'still-image',
        frameAvailable: true,
        updatedAt: validIso(payload.dataUpdatedTime),
        lastFrameAt: validIso(properties.dataUpdatedTime),
      };
      // Map#set preserves last-record-wins semantics for duplicate provider IDs.
      camerasById.set(camera.id, camera);
    }
    if (stationHasCamera) eligibleStations += 1;
  }
  const cameras = [...camerasById.values()];
  // IDs are ASCII provider identifiers; direct lexical comparison avoids locale collation.
  cameras.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    cameras,
    eligibleStations,
    providerUpdatedAt: validIso(payload.dataUpdatedTime),
  };
}

export function validateBounds(searchParams) {
  const west = finiteNumber(searchParams.get('west'));
  const south = finiteNumber(searchParams.get('south'));
  const east = finiteNumber(searchParams.get('east'));
  const north = finiteNumber(searchParams.get('north'));
  if ([west, south, east, north].some((value) => value === null)) throw new Error('INVALID CCTV VIEWPORT');
  if (west < -180 || west > 180 || east < -180 || east > 180 || west === east) throw new Error('INVALID CCTV LONGITUDE BOUNDS');
  if (south < -90 || north > 90 || south >= north) throw new Error('INVALID CCTV LATITUDE BOUNDS');
  return { west, south, east, north };
}

export function isInsideBounds(camera, bounds) {
  const longitudeMatch = bounds.west < bounds.east
    ? camera.lon >= bounds.west && camera.lon <= bounds.east
    : camera.lon >= bounds.west || camera.lon <= bounds.east;
  return longitudeMatch && camera.lat >= bounds.south && camera.lat <= bounds.north;
}

async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('UPSTREAM RESPONSE EXCEEDS SIZE LIMIT');
  if (!response.body?.getReader) throw new Error('UPSTREAM RESPONSE BODY UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('UPSTREAM RESPONSE EXCEEDS SIZE LIMIT');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function fetchCatalogue() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const response = await fetch(FINTRAFFIC_STATIONS_URL, {
      headers: { Accept: 'application/json', 'Digitraffic-User': 'gods-eye-view' },
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) throw new Error('FINTRAFFIC CATALOGUE REDIRECT REJECTED');
    if (!response.ok) throw new Error(`FINTRAFFIC CATALOGUE HTTP ${response.status}`);
    const bytes = await readCapped(response, MAX_CATALOG_BYTES);
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    const normalized = normalizeFintrafficCatalogue(payload);
    if (!normalized.cameras.length) throw new Error('FINTRAFFIC CATALOGUE CONTAINED NO ELIGIBLE CAMERAS');
    const snapshot = { ...normalized, fetchedAt: Date.now() };
    catalogSnapshot = snapshot;
    return snapshot;
  } finally {
    clearTimeout(timeout);
  }
}

function refreshCatalogue() {
  if (catalogRefresh) return catalogRefresh;
  catalogRefresh = fetchCatalogue().finally(() => { catalogRefresh = null; });
  return catalogRefresh;
}

async function getCatalogue(ctx) {
  const now = Date.now();
  if (catalogSnapshot && now - catalogSnapshot.fetchedAt < CATALOG_TTL_MS) {
    return { snapshot: catalogSnapshot, stale: false };
  }
  if (catalogSnapshot && now - catalogSnapshot.fetchedAt < STALE_MAX_MS) {
    const refresh = refreshCatalogue().catch(() => null);
    if (ctx?.waitUntil) ctx.waitUntil(refresh);
    return { snapshot: catalogSnapshot, stale: true };
  }
  const snapshot = await refreshCatalogue();
  return { snapshot, stale: false };
}

function parseCursor(value) {
  if (!value) return 0;
  if (!/^\d{1,8}$/.test(value)) throw new Error('INVALID CCTV CURSOR');
  return Number(value);
}

function handleSources(url, snapshot, stale) {
  const bounds = validateBounds(url.searchParams);
  const requestedLimit = finiteNumber(url.searchParams.get('limit'));
  const limit = requestedLimit === null ? MAX_CAMERAS : Math.max(1, Math.min(MAX_CAMERAS, Math.floor(requestedLimit)));
  const offset = parseCursor(url.searchParams.get('cursor'));
  const matches = snapshot.cameras.filter((camera) => isInsideBounds(camera, bounds));
  const cameras = matches.slice(offset, offset + limit);
  const nextOffset = offset + cameras.length;
  return json({
    cameras,
    nextCursor: nextOffset < matches.length ? String(nextOffset) : null,
    provider: 'Fintraffic / digitraffic.fi',
    attribution: FINTRAFFIC_ATTRIBUTION,
    providerUpdatedAt: snapshot.providerUpdatedAt,
    catalogueFetchedAt: new Date(snapshot.fetchedAt).toISOString(),
    stale,
    totalInViewport: matches.length,
  }, 200, {
    'X-CCTV-Cache': stale ? 'STALE' : 'FRESH',
    // Never let an edge cache extend the Worker's 30-minute stale-good window.
    'Cache-Control': stale ? 'no-store' : 'public, max-age=60, stale-while-revalidate=300',
  });
}

function allowFrameRequest(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();
  const current = frameRate.get(ip);
  if (!current || now - current.startedAt >= FRAME_RATE_WINDOW_MS) {
    frameRate.set(ip, { startedAt: now, count: 1 });
    if (frameRate.size > 500) {
      for (const [key, value] of frameRate) if (now - value.startedAt >= FRAME_RATE_WINDOW_MS) frameRate.delete(key);
    }
    return true;
  }
  current.count += 1;
  return current.count <= FRAME_RATE_LIMIT;
}

async function handleFrame(cameraId, ctx) {
  const match = /^fi-(c\d{7})$/i.exec(cameraId);
  if (!match) return json({ error: 'UNKNOWN CCTV CAMERA ID' }, 404);

  let snapshot;
  try {
    ({ snapshot } = await getCatalogue(ctx));
  } catch (error) {
    return json({
      error: 'CCTV CATALOGUE UNAVAILABLE',
      detail: String(error?.message || error).slice(0, 120),
    }, 503);
  }
  if (!snapshot.cameras.some((camera) => camera.id === cameraId.toLowerCase())) {
    return json({ error: 'UNKNOWN CCTV CAMERA ID' }, 404);
  }

  const presetId = match[1].toUpperCase();
  const imageUrl = new URL(`${presetId}.jpg`, FINTRAFFIC_IMAGE_ORIGIN);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FRAME_TIMEOUT_MS);
  try {
    const upstream = await fetch(imageUrl, {
      headers: { Accept: 'image/jpeg', 'Digitraffic-User': 'gods-eye-view' },
      redirect: 'manual',
      signal: controller.signal,
    });
    if (upstream.status >= 300 && upstream.status < 400) return json({ error: 'CAMERA IMAGE REDIRECT REJECTED' }, 502);
    if (!upstream.ok) return json({ error: `CAMERA IMAGE HTTP ${upstream.status}` }, upstream.status === 404 ? 404 : 502);
    const type = (upstream.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    if (type !== 'image/jpeg') return json({ error: 'UNSUPPORTED CAMERA IMAGE TYPE' }, 502);
    const bytes = await readCapped(upstream, MAX_FRAME_BYTES);
    if (!bytes.byteLength) return json({ error: 'EMPTY CAMERA IMAGE' }, 502);
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': 'image/jpeg',
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'private, max-age=60',
        'X-CCTV-Source': 'Fintraffic / digitraffic.fi',
        'X-CCTV-License': 'CC BY 4.0',
      },
    });
  } finally {
    clearTimeout(timeout);
  }
}

export function resetCctvWorkerStateForTests() {
  catalogSnapshot = null;
  catalogRefresh = null;
  frameRate.clear();
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsFor(request, env);
    if (!cors.ok) return json({ error: 'ORIGIN NOT ALLOWED' }, 403, cors.headers);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors.headers });
    if (request.method !== 'GET') return json({ error: 'METHOD NOT ALLOWED' }, 405, { ...cors.headers, Allow: 'GET, OPTIONS' });

    const headers = cors.headers;
    if (url.pathname === '/' || url.pathname === '/api/cctv/health') {
      return json({
        ok: true,
        service: 'gev-cctv-api',
        provider: 'Fintraffic / digitraffic.fi',
        catalogueLoaded: Boolean(catalogSnapshot),
        cameraCount: catalogSnapshot?.cameras.length ?? 0,
        catalogueFetchedAt: catalogSnapshot ? new Date(catalogSnapshot.fetchedAt).toISOString() : null,
        providerUpdatedAt: catalogSnapshot?.providerUpdatedAt ?? null,
        refreshIntervalMs: CATALOG_TTL_MS,
        staleWindowMs: STALE_MAX_MS,
        mediaMode: 'explicit-selected-still-only',
      }, 200, headers);
    }
    if (url.pathname === '/api/cctv/sources') {
      try {
        const { snapshot, stale } = await getCatalogue(ctx);
        return addHeaders(handleSources(url, snapshot, stale), headers);
      } catch (error) {
        return json({ error: 'CCTV CATALOGUE UNAVAILABLE', detail: String(error?.message || error).slice(0, 120) }, 503, headers);
      }
    }
    const framePrefix = '/api/cctv/frame/';
    if (url.pathname.startsWith(framePrefix)) {
      if (!allowFrameRequest(request)) return json({ error: 'CAMERA FRAME RATE LIMIT EXCEEDED' }, 429, { ...headers, 'Retry-After': '60' });
      let cameraId;
      try { cameraId = decodeURIComponent(url.pathname.slice(framePrefix.length)); }
      catch { return json({ error: 'INVALID CCTV CAMERA ID' }, 400, headers); }
      try {
        const response = await handleFrame(cameraId, ctx);
        return addHeaders(response, headers);
      } catch (error) {
        return json({ error: 'CAMERA FRAME UNAVAILABLE', detail: String(error?.message || error).slice(0, 100) }, 502, headers);
      }
    }
    return json({ error: 'NOT FOUND' }, 404, headers);
  },
};

function addHeaders(response, headers) {
  const merged = new Headers(response.headers);
  for (const [key, value] of Object.entries(headers)) merged.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: merged });
}
