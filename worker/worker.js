const SOURCES = [
  { name: 'ADSB.FI', point: (lat, lon, radius) => `https://opendata.adsb.fi/api/v3/lat/${lat}/lon/${lon}/dist/${radius}` },
  { name: 'ADSB.LOL', point: (lat, lon, radius) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${radius}` },
  { name: 'AIRPLANES.LIVE', point: (lat, lon, radius) => `https://api.airplanes.live/v2/point/${lat}/${lon}/${radius}` },
];

const MAX_RADIUS_NM = 250;
const DEFAULT_RADIUS_NM = 100;
const UPSTREAM_TIMEOUT_MS = 3500;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_CLIENT_AIRCRAFT = 100;
const ALLOWED_ORIGINS = '*';

function corsHeaders(contentType = 'application/json') {
  return { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS, 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Cache-Control': 'no-store', 'Content-Type': contentType };
}
function json(data, status = 200, extra = {}) { return new Response(JSON.stringify(data), { status, headers: { ...corsHeaders(), ...extra } }); }
function finiteNumber(value) { if (value === null || value === undefined || value === '') return null; const number = Number(value); return Number.isFinite(number) ? number : null; }
function clampRadius(value) { const number = finiteNumber(value); if (number === null) return DEFAULT_RADIUS_NM; return Math.min(MAX_RADIUS_NM, Math.max(1, number)); }
function validCoordinate(value, min, max) { const number = finiteNumber(value); return number !== null && number >= min && number <= max ? number : null; }
function distanceNm(lat1, lon1, lat2, lon2) {
  const radians = (value) => value * Math.PI / 180;
  const phi1 = radians(lat1);
  const phi2 = radians(lat2);
  const deltaPhi = radians(lat2 - lat1);
  const deltaLambda = radians(lon2 - lon1);
  const a = Math.sin(deltaPhi / 2) ** 2
    + Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) ** 2;
  const centralAngle = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return (6371 / 1.852) * centralAngle;
}
export function filterAircraftByRadius(records, latitude, longitude, radiusNm) {
  if (!Array.isArray(records)) return [];
  return records.filter((record) => {
    const lat = finiteNumber(record?.lat);
    const lon = finiteNumber(record?.lon);
    return lat !== null && lat >= -90 && lat <= 90
      && lon !== null && lon >= -180 && lon <= 180
      && distanceNm(latitude, longitude, lat, lon) <= radiusNm;
  });
}
function clampClientLimit(value) { const number = finiteNumber(value); if (number === null) return null; return Math.min(MAX_CLIENT_AIRCRAFT, Math.max(1, Math.floor(number))); }
function limitPayloadAircraft(payload, limit) {
  if (limit === null || !Array.isArray(payload?.ac) || payload.ac.length <= limit) return payload;
  return { ...payload, ac: payload.ac.slice(0, limit) };
}
async function readJsonCapped(response) {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) throw new Error(`upstream response too large: ${contentLength} bytes`);
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new Error('upstream response too large');
  return JSON.parse(text);
}
async function fetchJson(url, source) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const response = await fetch(url, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'gods-eye-view-aircraft-relay/1.2 (+https://github.com/CMDR7/gods-eye-view-test)' }, signal: controller.signal, cache: 'no-store' });
    if (!response.ok) return { ok: false, source, status: response.status, error: `${source} returned HTTP ${response.status}` };
    return { ok: true, source, status: response.status, payload: await readJsonCapped(response) };
  } catch (error) {
    return { ok: false, source, status: 502, error: error?.name === 'AbortError' ? `${source} upstream timeout` : `${source} ${error?.message || 'request failed'}` };
  } finally { clearTimeout(timeout); }
}
export async function fetchFirstSuccessful(sources) {
  const diagnostics = [];
  let emptySuccess = null;
  for (const source of sources) {
    const result = await fetchJson(source.point(source.lat, source.lon, source.radius), source.name);
    diagnostics.push({ source: result.source, status: result.status, ok: result.ok, ...(result.error ? { error: result.error } : {}) });
    if (!result.ok || !Array.isArray(result.payload?.ac)) continue;
    if (result.payload.ac.length > 0) return { ...result, diagnostics };
    if (!emptySuccess) emptySuccess = result;
  }
  return emptySuccess
    ? { ...emptySuccess, diagnostics }
    : { ok: false, diagnostics };
}
async function handleAircraft(url) {
  const latitude = validCoordinate(url.searchParams.get('lat'), -90, 90);
  const longitude = validCoordinate(url.searchParams.get('lon'), -180, 180);
  const mode = String(url.searchParams.get('mode') || 'civilian').toLowerCase();
  const radius = clampRadius(url.searchParams.get('radius'));
  const clientLimit = clampClientLimit(url.searchParams.get('limit'));
  if (latitude === null || longitude === null) return json({ error: 'invalid lat/lon coordinates', source: 'relay' }, 400);
  if (mode === 'military') {
    const result = await fetchJson('https://opendata.adsb.fi/api/v2/mil', 'ADSB.FI // MILITARY');
    if (!result.ok) return json({ error: 'military aircraft upstream failed', source: result.source, upstreamStatus: result.status, diagnostics: [{ source: result.source, status: result.status, error: result.error }] }, result.status || 502);
    const geographicallyFiltered = {
      ...result.payload,
      ac: filterAircraftByRadius(result.payload?.ac, latitude, longitude, radius),
    };
    return json({ ...limitPayloadAircraft(geographicallyFiltered, clientLimit), provider: result.source, classification: 'military', queriedAt: new Date().toISOString(), diagnostics: [{ source: result.source, status: result.status, ok: true }] }, 200, { 'X-Flight-Source': result.source, 'X-Flight-Coverage': `${radius}nm focal-point coverage` });
  }
  if (mode !== 'civilian') return json({ error: 'invalid aircraft mode; expected civilian or military', source: 'relay' }, 400);
  const sources = SOURCES.map((source) => ({ ...source, lat: latitude, lon: longitude, radius }));
  const result = await fetchFirstSuccessful(sources);
  if (!result.ok) return json({ error: 'all aircraft upstream sources failed', source: 'relay', classification: 'civilian', diagnostics: result.diagnostics }, 502);
  return json({ ...limitPayloadAircraft(result.payload, clientLimit), provider: result.source, classification: 'civilian', queriedAt: new Date().toISOString(), diagnostics: result.diagnostics }, 200, { 'X-Flight-Source': result.source, 'X-Feed-Source': result.source, 'X-Flight-Coverage': `${radius}nm focal-point coverage` });
}
async function handleFlights(url) {
  const latitude = validCoordinate(url.searchParams.get('lat'), -90, 90);
  const longitude = validCoordinate(url.searchParams.get('lon'), -180, 180);
  if (latitude === null || longitude === null) return json({ error: 'invalid lat/lon coordinates', source: 'relay' }, 400);
  const radius = clampRadius(url.searchParams.get('radius_nm'));
  const result = await fetchFirstSuccessful(SOURCES.map((source) => ({ ...source, lat: latitude, lon: longitude, radius })));
  if (!result.ok) return json({ error: 'all aircraft upstream sources failed', source: 'relay', upstream: result.diagnostics }, 502);
  return json(result.payload, 200, { 'X-Flight-Source': result.source, 'X-Feed-Source': result.source, 'X-Flight-Coverage': `${radius}nm focal-point coverage` });
}
async function handleMilitary() {
  const result = await fetchJson('https://opendata.adsb.fi/api/v2/mil', 'ADSB.FI');
  if (!result.ok) return json({ error: 'military aircraft upstream failed', source: result.source, upstreamStatus: result.status }, result.status || 502);
  return json(result.payload, 200, { 'X-Feed-Source': 'ADSB.FI' });
}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });
    if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405, { Allow: 'GET, OPTIONS' });
    if (url.pathname === '/' || url.pathname === '/health') return json({ ok: true, service: 'gev-aircraft-relay', version: 'github-relay-v5', routes: ['/aircraft', '/api/flights', '/api/military'], civilianSources: SOURCES.map((source) => source.name), militarySource: 'ADSB.FI' });
    if (url.pathname === '/aircraft') return handleAircraft(url);
    if (url.pathname === '/api/flights') return handleFlights(url);
    if (url.pathname === '/api/military') return handleMilitary();
    return json({ error: 'NOT FOUND' }, 404);
  },
};
