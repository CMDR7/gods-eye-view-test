import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { fetchFirstSuccessful, filterAircraftByRadius } from './worker.js';

test('tries the next civilian provider when the first successful response is empty', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const payload = calls.length === 1 ? { ac: [] } : { ac: [{ hex: 'nearby' }] };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const result = await fetchFirstSuccessful([
      { name: 'FIRST', lat: 50, lon: 8, radius: 100, point: () => 'https://provider.test/first' },
      { name: 'SECOND', lat: 50, lon: 8, radius: 100, point: () => 'https://provider.test/second' },
    ]);
    assert.equal(result.source, 'SECOND');
    assert.equal(result.payload.ac.length, 1);
    assert.equal(calls.length, 2);
    assert.equal(result.diagnostics.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('retains a successful empty result when every provider returns no aircraft', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ac: [] }), { status: 200 });
  try {
    const result = await fetchFirstSuccessful([
      { name: 'FIRST', lat: 50, lon: 8, radius: 100, point: () => 'https://provider.test/first' },
      { name: 'SECOND', lat: 50, lon: 8, radius: 100, point: () => 'https://provider.test/second' },
    ]);
    assert.equal(result.ok, true);
    assert.equal(result.source, 'FIRST');
    assert.deepEqual(result.payload.ac, []);
    assert.equal(result.diagnostics.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('filters global military records geographically before the response limit is applied', () => {
  const records = [
    { hex: 'near', lat: 50.1, lon: 8.1 },
    { hex: 'far', lat: 52, lon: 8 },
    { hex: 'invalid', lat: null, lon: 8 },
  ];
  const filtered = filterAircraftByRadius(records, 50, 8, 25);
  assert.deepEqual(filtered.map((record) => record.hex), ['near']);
});

test('handles military radius filtering across the antimeridian', () => {
  const filtered = filterAircraftByRadius(
    [{ hex: 'crosses-date-line', lat: 0, lon: -179.9 }],
    0,
    179.9,
    20,
  );
  assert.deepEqual(filtered.map((record) => record.hex), ['crosses-date-line']);
});

test('applies the mobile response limit after geographic filtering', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    ac: [
      { hex: 'outside-first', lat: 52, lon: 8 },
      { hex: 'nearby-second', lat: 50.1, lon: 8.1 },
      { hex: 'nearby-third', lat: 50.05, lon: 8.05 },
    ],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const response = await worker.fetch(new Request(
      'https://relay.test/aircraft?lat=50&lon=8&radius=25&mode=military&limit=1',
    ));
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(payload.ac.map((record) => record.hex), ['nearby-second']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('continues civilian fallback after an upstream timeout', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (calls.length === 1) {
      const error = new Error('upstream timed out');
      error.name = 'AbortError';
      throw error;
    }
    return new Response(JSON.stringify({ ac: [{ hex: 'fallback-contact' }] }), { status: 200 });
  };
  try {
    const result = await fetchFirstSuccessful([
      { name: 'SLOW', lat: 50, lon: 8, radius: 100, point: () => 'https://provider.test/slow' },
      { name: 'FALLBACK', lat: 50, lon: 8, radius: 100, point: () => 'https://provider.test/fallback' },
    ]);
    assert.equal(result.source, 'FALLBACK');
    assert.equal(result.payload.ac[0].hex, 'fallback-contact');
    assert.equal(result.diagnostics[0].error, 'SLOW upstream timeout');
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('rejects invalid coordinates and modes without contacting an upstream provider', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  };
  try {
    const invalidCoordinates = await worker.fetch(new Request(
      'https://relay.test/aircraft?lat=91&lon=8&mode=military',
    ));
    const invalidMode = await worker.fetch(new Request(
      'https://relay.test/aircraft?lat=50&lon=8&mode=unknown',
    ));
    assert.equal(invalidCoordinates.status, 400);
    assert.equal(invalidMode.status, 400);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
