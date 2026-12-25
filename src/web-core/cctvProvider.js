const DEFAULT_LIMIT = 250;
const MAX_FRAME_BYTES = 5 * 1024 * 1024;
const API_BASE = String(typeof document !== 'undefined' ? document.querySelector('meta[name="gev-cctv-api"]')?.content || '' : '').trim().replace(/\/$/, '');

export function normalizeCctvCamera(raw) {
  if (raw?.lat === null || raw?.lat === undefined || raw?.lat === '' || raw?.lon === null || raw?.lon === undefined || raw?.lon === '') return null;
  const lat = Number(raw.lat);
  const lon = Number(raw.lon);
  const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
  if (!id || id.length > 180) return null;
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return null;
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) return null;
  const feedType = ['still-image', 'video', 'unsupported'].includes(raw?.feedType)
    ? raw.feedType
    : 'unsupported';
  return Object.freeze({
    id,
    name: cleanText(raw?.name, 120) || 'UNNAMED CAMERA',
    lat,
    lon,
    city: cleanText(raw?.city, 100),
    country: cleanText(raw?.country, 100),
    source: cleanText(raw?.source, 120) || 'UNKNOWN PROVIDER',
    attribution: cleanText(raw?.attribution, 240),
    direction: cleanText(raw?.direction, 80),
    status: ['available', 'unavailable', 'unknown'].includes(raw?.status) ? raw.status : 'unknown',
    feedType,
    frameAvailable: raw?.frameAvailable === true && feedType === 'still-image',
    updatedAt: validDate(raw?.updatedAt),
    lastFrameAt: validDate(raw?.lastFrameAt),
  });
}

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength) : '';
}

function validDate(value) {
  if (typeof value !== 'string' || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function apiUrl(path) {
  const base = API_BASE || window.location.origin;
  return new URL(path.replace(/^\//, ''), `${base}/`).toString();
}

async function readJson(url, signal) {
  const response = await fetch(url, {
    mode: 'cors',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) throw new Error(`CCTV API ${response.status} ${response.statusText}`);
  const payload = await response.json();
  if (!payload || typeof payload !== 'object') throw new Error('INVALID CCTV RESPONSE');
  return payload;
}

export function groupCctvCameras(cameras) {
  const groups = new Map();
  for (const camera of cameras || []) {
    if (!camera) continue;
    const key = `${camera.source || 'unknown'}|${camera.lat}|${camera.lon}`;
    const group = groups.get(key);
    if (group) group.push(camera);
    else groups.set(key, [camera]);
  }
  return [...groups.entries()].map(([key, views]) => {
    const first = views[0];
    const cameraViews = Object.freeze([...views]);
    return Object.freeze({
      ...first,
      id: `station:${key}`,
      name: views.length > 1 ? `${first.city || first.name} · ${views.length} VIEWS` : first.name,
      cameraCount: views.length,
      cameras: cameraViews,
    });
  });
}

export function validateViewportBounds(bounds) {
  const values = ['west', 'south', 'east', 'north'].map((key) => Number(bounds?.[key]));
  if (!values.every(Number.isFinite)) throw new Error('INVALID CCTV VIEWPORT');
  const [west, south, east, north] = values;
  if (south < -90 || north > 90 || south >= north) throw new Error('INVALID CCTV LATITUDE BOUNDS');
  if (west < -180 || west > 180 || east < -180 || east > 180 || west === east) {
    throw new Error('INVALID CCTV LONGITUDE BOUNDS');
  }
  return { west, south, east, north };
}

export async function fetchCctvCatalogue(bounds, { signal, limit = DEFAULT_LIMIT, cursor } = {}) {
  const box = validateViewportBounds(bounds);
  const params = new URLSearchParams({
    west: String(box.west),
    south: String(box.south),
    east: String(box.east),
    north: String(box.north),
    limit: String(Math.min(DEFAULT_LIMIT, Math.max(1, Math.floor(Number(limit) || DEFAULT_LIMIT)))),
  });
  if (typeof cursor === 'string' && cursor.length <= 256) params.set('cursor', cursor);
  const payload = await readJson(apiUrl(`api/cctv/sources?${params}`), signal);
  if (!Array.isArray(payload.cameras)) throw new Error('CCTV RESPONSE MISSING CAMERAS');
  const cameras = payload.cameras.map(normalizeCctvCamera).filter(Boolean);
  return { cameras, nextCursor: typeof payload.nextCursor === 'string' ? payload.nextCursor : null };
}

export async function fetchCctvHealth({ signal } = {}) {
  return readJson(apiUrl('api/cctv/health'), signal);
}

export async function fetchCctvFrame(cameraId, { signal } = {}) {
  if (typeof cameraId !== 'string' || !cameraId.trim() || cameraId.length > 180) {
    throw new Error('INVALID CCTV CAMERA ID');
  }
  const response = await fetch(apiUrl(`api/cctv/frame/${encodeURIComponent(cameraId)}`), {
    mode: 'cors',
    headers: { Accept: 'image/jpeg,image/png,image/webp' },
    signal,
  });
  if (!response.ok) throw new Error(`CCTV FRAME ${response.status} ${response.statusText}`);
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
    throw new Error('UNSUPPORTED CCTV IMAGE TYPE');
  }
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_FRAME_BYTES) {
    throw new Error('CCTV IMAGE EXCEEDS 5 MB LIMIT');
  }
  if (!response.body?.getReader) throw new Error('CCTV IMAGE STREAM UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FRAME_BYTES) {
        await reader.cancel();
        throw new Error('CCTV IMAGE EXCEEDS 5 MB LIMIT');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!total) throw new Error('EMPTY CCTV IMAGE PAYLOAD');
  return new Blob(chunks, { type });
}


export function hasCctvCamera(cameras, cameraId) {
  return Boolean(cameraId && (cameras || []).some((camera) => camera?.id === cameraId));
}
