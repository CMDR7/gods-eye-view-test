import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCctvCamera, validateViewportBounds } from './cctvProvider.js';

test('normalizes valid camera metadata and preserves optional fields', () => {
  const camera = normalizeCctvCamera({
    id: 'fintraffic:C0150301',
    name: 'Highway camera',
    lat: '60.2',
    lon: '24.9',
    feedType: 'still-image',
    frameAvailable: true,
    status: 'available',
    updatedAt: '2026-12-25T10:00:00Z',
  });
  assert.equal(camera.id, 'fintraffic:C0150301');
  assert.equal(camera.lat, 60.2);
  assert.equal(camera.lon, 24.9);
  assert.equal(camera.frameAvailable, true);
  assert.equal(camera.updatedAt, '2026-12-25T10:00:00.000Z');
});

test('rejects invalid IDs and out-of-range coordinates', () => {
  assert.equal(normalizeCctvCamera({ id: '', lat: 1, lon: 2 }), null);
  assert.equal(normalizeCctvCamera({ id: 'x', lat: 91, lon: 2 }), null);
  assert.equal(normalizeCctvCamera({ id: 'x', lat: 1, lon: 181 }), null);
  assert.equal(normalizeCctvCamera({ id: 'x', lat: null, lon: 2 }), null);
  assert.equal(normalizeCctvCamera({ id: 'x', lat: 1, lon: '' }), null);
});

test('does not advertise a frame for non-still feeds', () => {
  const camera = normalizeCctvCamera({
    id: 'camera-1', lat: 1, lon: 2, feedType: 'video', frameAvailable: true,
  });
  assert.equal(camera.frameAvailable, false);
});

test('validates viewport bounds including antimeridian crossing', () => {
  assert.deepEqual(validateViewportBounds({ west: 170, south: -10, east: -170, north: 10 }), {
    west: 170, south: -10, east: -170, north: 10,
  });
  assert.throws(() => validateViewportBounds({ west: 0, south: 10, east: 1, north: 10 }));
});
