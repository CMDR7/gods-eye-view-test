import test from 'node:test';
import assert from 'node:assert/strict';
import { supportsRemoteTargetIntelligence } from './targetIntelligencePolicy.js';

test('remote enrichment is enabled only for target types with implemented providers', () => {
  assert.equal(supportsRemoteTargetIntelligence('AIRCRAFT'), true);
  assert.equal(supportsRemoteTargetIntelligence('SATELLITE'), true);
  assert.equal(supportsRemoteTargetIntelligence('CCTV'), false);
  assert.equal(supportsRemoteTargetIntelligence('EARTHQUAKE'), false);
  assert.equal(supportsRemoteTargetIntelligence('UNKNOWN'), false);
});
