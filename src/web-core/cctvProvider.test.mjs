import test from 'node:test';
import assert from 'node:assert/strict';
import { groupCctvCameras, hasCctvCamera, normalizeCctvCamera, validateViewportBounds } from './cctvProvider.js';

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

test('groups coincident presets into one true-coordinate marker while preserving selectable views', () => {
  const north = normalizeCctvCamera({
    id: 'fi-c0450701', name: 'Northbound', lat: 61.5, lon: 23.7,
    source: 'Fintraffic / digitraffic.fi', feedType: 'still-image', frameAvailable: true,
  });
  const south = normalizeCctvCamera({
    id: 'fi-c0450702', name: 'Southbound', lat: 61.5, lon: 23.7,
    source: 'Fintraffic / digitraffic.fi', feedType: 'still-image', frameAvailable: true,
  });
  const separate = normalizeCctvCamera({
    id: 'fi-c0450801', name: 'Other station', lat: 61.6, lon: 23.8,
    source: 'Fintraffic / digitraffic.fi', feedType: 'still-image', frameAvailable: true,
  });
  const groups = groupCctvCameras([north, south, separate]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].lat, 61.5);
  assert.equal(groups[0].lon, 23.7);
  assert.equal(groups[0].cameraCount, 2);
  assert.deepEqual(groups[0].cameras.map((camera) => camera.id), ['fi-c0450701', 'fi-c0450702']);
  assert.equal(groups[1].cameraCount, 1);
});


test('retains a selected preset when it appears after unrelated viewport camera records', () => {
  const cameras = [
    { id: 'fi-c0100101' },
    { id: 'fi-c0200201' },
    { id: 'fi-c0300301' },
  ];
  assert.equal(hasCctvCamera(cameras, 'fi-c0300301'), true);
  assert.equal(hasCctvCamera(cameras, 'fi-missing01'), false);
  assert.equal(hasCctvCamera(cameras, null), false);
});
