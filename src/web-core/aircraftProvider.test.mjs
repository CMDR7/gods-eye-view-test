import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatAircraftProviderErrors,
  shouldAcceptAircraftResult,
  RELAY_REQUEST_TIMEOUT_MS,
} from './aircraftProvider.js';

test('accepts an empty snapshot from the configured relay', () => {
  assert.equal(shouldAcceptAircraftResult('GEV RELAY', 0, 'AIRPLANES.LIVE'), true);
});

test('continues to the next direct provider after an empty non-final response', () => {
  assert.equal(shouldAcceptAircraftResult('ADSB.LOL', 0, 'AIRPLANES.LIVE'), false);
});

test('accepts a non-empty snapshot from any provider', () => {
  assert.equal(shouldAcceptAircraftResult('ADSB.LOL', 3, 'AIRPLANES.LIVE'), true);
});

test('accepts an empty response from the final provider as a valid zero-contact result', () => {
  assert.equal(shouldAcceptAircraftResult('AIRPLANES.LIVE', 0, 'AIRPLANES.LIVE'), true);
});

test('keeps the failing provider visible when acquisition sources error', () => {
  assert.equal(
    formatAircraftProviderErrors([
      { provider: 'GEV RELAY', message: 'Failed to fetch' },
      { provider: 'ADSB.LOL', message: 'Failed to fetch' },
    ]),
    'GEV RELAY: Failed to fetch | ADSB.LOL: Failed to fetch',
  );
});


test('preserves missing numeric aircraft telemetry as null instead of coercing it to zero', async () => {
  const { normalizeAircraft } = await import('./aircraftProvider.js');
  const aircraft = normalizeAircraft({
    lat: null,
    lon: null,
    alt_baro: null,
    alt_geom: '',
    gs: null,
    track: null,
    baro_rate: null,
    true_heading: null,
    rssi: null,
  });
  assert.equal(aircraft.position.latitude, null);
  assert.equal(aircraft.position.longitude, null);
  assert.equal(aircraft.position.altitudeBarometricM, null);
  assert.equal(aircraft.position.altitudeGeometricM, null);
  assert.equal(aircraft.motion.groundSpeedKnots, null);
  assert.equal(aircraft.motion.trackDeg, null);
  assert.equal(aircraft.motion.verticalRateFeetPerMinute, null);
  assert.equal(aircraft.motion.trueHeadingDeg, null);
  assert.equal(aircraft.signal.rssi, null);
});

test('continues to normalize valid numeric strings', async () => {
  const { normalizeAircraft } = await import('./aircraftProvider.js');
  const aircraft = normalizeAircraft({ lat: '50.1', lon: '8.6', alt_baro: '12000', gs: '250', track: '180' });
  assert.equal(aircraft.position.latitude, 50.1);
  assert.equal(aircraft.position.longitude, 8.6);
  assert.ok(Math.abs(aircraft.position.altitudeBarometricM - 3657.6) < 1e-9);
  assert.equal(aircraft.motion.groundSpeedKnots, 250);
  assert.equal(aircraft.motion.trackDeg, 180);
});

test('relay timeout covers the bounded three-provider Worker fallback budget', () => {
  assert.equal(RELAY_REQUEST_TIMEOUT_MS, 12000);
});
