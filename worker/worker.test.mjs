import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchFirstSuccessful, filterAircraftByRadius } from './worker.js';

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
