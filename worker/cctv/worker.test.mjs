import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker, {
  isInsideBounds,
  normalizeFintrafficCatalogue,
  resetCctvWorkerStateForTests,
  validateBounds,
} from './worker.js';

function feature(stationId, coordinates, presets, extra = {}) {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates },
    properties: {
      id: stationId,
      name: 'Test station',
      municipality: 'Tampere',
      collectionStatus: 'GATHERING',
      presets,
      ...extra,
    },
  };
}

test('normalizes only gathering stations and collecting, correctly-prefixed presets', () => {
  const result = normalizeFintrafficCatalogue({
    dataUpdatedTime: '2026-12-25T10:00:00Z',
    features: [
      feature('C04507', [23.7, 61.5, 120], [
        { id: 'C0450701', inCollection: true, presentationName: 'Northbound' },
        { id: 'C0450702', inCollection: false },
        { id: 'C9999903', inCollection: true },
      ]),
      feature('C04508', [23.8, 61.6], [{ id: 'C0450801', inCollection: true }], { collectionStatus: 'REMOVED_TEMPORARILY' }),
      feature('C04509', [23.8, 61.6], [{ id: 'C0450901', inCollection: true }], { collectionStatus: 'REMOVED' }),
    ],
  });
  assert.equal(result.eligibleStations, 1);
  assert.equal(result.cameras.length, 1);
  assert.equal(result.cameras[0].id, 'fi-c0450701');
  assert.equal(result.cameras[0].name, 'Northbound');
  assert.equal(result.cameras[0].feedType, 'still-image');
  assert.equal(result.cameras[0].frameAvailable, true);
  assert.equal(result.cameras[0].attribution, 'Source: Fintraffic / digitraffic.fi — CC BY 4.0');
});

test('rejects invalid provider coordinates and malformed catalogue', () => {
  const result = normalizeFintrafficCatalogue({
    features: [
      feature('C04507', [0, 0], [{ id: 'C0450701', inCollection: true }]),
      feature('C04508', [23.7, 61.5], [{ id: 'C0450801', inCollection: true }], { collectionStatus: 'IDLE' }),
    ],
  });
  assert.equal(result.cameras.length, 0);
  assert.throws(() => normalizeFintrafficCatalogue({ features: null }));
});

test('normalizes large catalogues with unique deterministic IDs and last-record-wins deduplication', () => {
  const features = [];
  for (let index = 1; index <= 2000; index += 1) {
    const station = String(index).padStart(5, '0');
    features.push(feature(`C${station}`, [23.7, 61.5], [
      { id: `C${station}01`, inCollection: true, presentationName: `Camera ${station}` },
    ]));
  }
  // Duplicate the first preset later in the provider feed; preserve prior last-wins behavior.
  features.push(feature('C00001', [23.7, 61.5], [
    { id: 'C0000101', inCollection: true, presentationName: 'Updated duplicate' },
  ]));
  const result = normalizeFintrafficCatalogue({ features });
  assert.equal(result.cameras.length, 2000);
  assert.equal(result.cameras[0].id, 'fi-c0000101');
  assert.equal(result.cameras.at(-1).id, 'fi-c0200001');
  assert.equal(result.cameras[0].name, 'Updated duplicate');
});

test('validates bounding boxes and handles antimeridian crossing', () => {
  const params = new URLSearchParams({ west: '170', south: '-10', east: '-170', north: '10' });
  const bounds = validateBounds(params);
  assert.equal(isInsideBounds({ lat: 0, lon: 179 }, bounds), true);
  assert.equal(isInsideBounds({ lat: 0, lon: -179 }, bounds), true);
  assert.equal(isInsideBounds({ lat: 0, lon: 0 }, bounds), false);
  assert.throws(() => validateBounds(new URLSearchParams({ west: '0', south: '10', east: '1', north: '10' })));
});

test('health is metadata-only and CORS rejects unlisted origins', async () => {
  resetCctvWorkerStateForTests();
  const denied = await worker.fetch(new Request('https://cctv.example/api/cctv/health', {
    headers: { Origin: 'https://attacker.example' },
  }), { GEV_CCTV_ALLOWED_ORIGINS: 'https://cmdr7.github.io' });
  assert.equal(denied.status, 403);
  const response = await worker.fetch(new Request('https://cctv.example/api/cctv/health', {
    headers: { Origin: 'https://cmdr7.github.io' },
  }), { GEV_CCTV_ALLOWED_ORIGINS: 'https://cmdr7.github.io' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).catalogueLoaded, false);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://cmdr7.github.io');
});

test('frame route pins the provider host and rejects unrecognized IDs without fetching', async () => {
  resetCctvWorkerStateForTests();
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error('unexpected network request'); };
  try {
    const response = await worker.fetch(new Request('https://cctv.example/api/cctv/frame/https%3A%2F%2Fevil.example%2Fimage.jpg'), {
      GEV_CCTV_ALLOWED_ORIGINS: 'https://cmdr7.github.io',
    });
    assert.equal(response.status, 404);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('frame proxy fetches only a catalogue-listed Fintraffic JPEG URL', async () => {
  resetCctvWorkerStateForTests();
  const originalFetch = globalThis.fetch;
  const requestedUrls = [];
  globalThis.fetch = async (input, init) => {
    const requestedUrl = String(input);
    requestedUrls.push(requestedUrl);
    assert.equal(init.redirect, 'manual');
    if (requestedUrl === 'https://tie.digitraffic.fi/api/weathercam/v1/stations') {
      return new Response(JSON.stringify({
        dataUpdatedTime: '2026-12-25T10:00:00Z',
        features: [feature('C04507', [23.7, 61.5, 120], [
          { id: 'C0450701', inCollection: true, presentationName: 'Tampere North' },
        ])],
      }), { status: 200, headers: { 'Content-Type': 'application/geo+json' } });
    }
    assert.equal(requestedUrl, 'https://weathercam.digitraffic.fi/C0450701.jpg');
    assert.equal(init.headers.Accept, 'image/jpeg');
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' },
    });
  };
  try {
    const sources = await worker.fetch(new Request('https://cctv.example/api/cctv/sources?west=23&south=61&east=24&north=62', {
      headers: { Origin: 'https://cmdr7.github.io' },
    }), { GEV_CCTV_ALLOWED_ORIGINS: 'https://cmdr7.github.io' });
    assert.equal(sources.status, 200);
    const response = await worker.fetch(new Request('https://cctv.example/api/cctv/frame/fi-c0450701', {
      headers: { Origin: 'https://cmdr7.github.io' },
    }), { GEV_CCTV_ALLOWED_ORIGINS: 'https://cmdr7.github.io' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'image/jpeg');
    assert.equal((await response.arrayBuffer()).byteLength, 4);
    assert.deepEqual(requestedUrls, [
      'https://tie.digitraffic.fi/api/weathercam/v1/stations',
      'https://weathercam.digitraffic.fi/C0450701.jpg',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    resetCctvWorkerStateForTests();
  }
});


test('cold-isolate frame request loads the trusted catalogue before validating the camera', async () => {
  resetCctvWorkerStateForTests();
  const originalFetch = globalThis.fetch;
  const requestedUrls = [];
  globalThis.fetch = async (input, init) => {
    const requestedUrl = String(input);
    requestedUrls.push(requestedUrl);
    assert.equal(init.redirect, 'manual');
    if (requestedUrl === 'https://tie.digitraffic.fi/api/weathercam/v1/stations') {
      return new Response(JSON.stringify({
        dataUpdatedTime: '2026-12-25T10:00:00Z',
        features: [feature('C04507', [23.7, 61.5, 120], [
          { id: 'C0450701', inCollection: true, presentationName: 'Tampere North' },
        ])],
      }), { status: 200, headers: { 'Content-Type': 'application/geo+json' } });
    }
    assert.equal(requestedUrl, 'https://weathercam.digitraffic.fi/C0450701.jpg');
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' },
    });
  };
  try {
    const response = await worker.fetch(new Request('https://cctv.example/api/cctv/frame/fi-c0450701', {
      headers: { Origin: 'https://cmdr7.github.io' },
    }), { GEV_CCTV_ALLOWED_ORIGINS: 'https://cmdr7.github.io' });
    assert.equal(response.status, 200);
    assert.deepEqual(requestedUrls, [
      'https://tie.digitraffic.fi/api/weathercam/v1/stations',
      'https://weathercam.digitraffic.fi/C0450701.jpg',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    resetCctvWorkerStateForTests();
  }
});

test('sources responses are cacheable only when fresh and vary by origin', async () => {
  resetCctvWorkerStateForTests();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    dataUpdatedTime: '2026-12-25T10:00:00Z',
    features: [feature('C04507', [23.7, 61.5, 120], [
      { id: 'C0450701', inCollection: true, presentationName: 'Tampere North' },
    ])],
  }), { status: 200, headers: { 'Content-Type': 'application/geo+json' } });
  try {
    const response = await worker.fetch(new Request('https://cctv.example/api/cctv/sources?west=23&south=61&east=24&north=62', {
      headers: { Origin: 'https://cmdr7.github.io' },
    }), { GEV_CCTV_ALLOWED_ORIGINS: 'https://cmdr7.github.io' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=60, stale-while-revalidate=300');
    assert.equal(response.headers.get('Vary'), 'Origin');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://cmdr7.github.io');
  } finally {
    globalThis.fetch = originalFetch;
    resetCctvWorkerStateForTests();
  }
});

test('Worker Cache is enabled in the dedicated Wrangler configuration', async () => {
  const config = JSON.parse(await readFile(new URL('./wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(config.cache?.enabled, true);
});

test('Web Core declares the dedicated CCTV API origin', async () => {
  const html = await readFile(new URL('../../web-core.html', import.meta.url), 'utf8');
  assert.match(html, /<meta name="gev-cctv-api" content="https:\/\/gev-cctv-api\.7cmdr7\.workers\.dev"\s*\/>/);
});

test('sources endpoint fetches and filters the live-provider contract', async () => {
  resetCctvWorkerStateForTests();
  const originalFetch = globalThis.fetch;
  let requestedUrl = '';
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers['Digitraffic-User'], 'gods-eye-view');
    return new Response(JSON.stringify({
      dataUpdatedTime: '2026-12-25T10:00:00Z',
      features: [feature('C04507', [23.7, 61.5, 120], [
        { id: 'C0450701', inCollection: true, presentationName: 'Tampere North' },
      ])],
    }), { status: 200, headers: { 'Content-Type': 'application/geo+json' } });
  };
  try {
    const response = await worker.fetch(new Request('https://cctv.example/api/cctv/sources?west=23&south=61&east=24&north=62&limit=250', {
      headers: { Origin: 'https://cmdr7.github.io' },
    }), { GEV_CCTV_ALLOWED_ORIGINS: 'https://cmdr7.github.io' });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.cameras.length, 1);
    assert.equal(body.cameras[0].id, 'fi-c0450701');
    assert.equal(body.nextCursor, null);
    assert.match(requestedUrl, /^https:\/\/tie\.digitraffic\.fi\/api\/weathercam\/v1\/stations$/);
  } finally {
    globalThis.fetch = originalFetch;
    resetCctvWorkerStateForTests();
  }
});
