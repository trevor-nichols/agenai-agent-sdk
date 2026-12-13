// ------------------------------------------------------------------------------------------------
//                credentialGeneration.test.ts - Opaque generation changes across credential authority
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createCredentialGenerationTracker, type ProviderCredentialAuthority } from '../../src/node/index.js';

const authority: ProviderCredentialAuthority = { device: 7, inode: 11, contentDigest: 'a'.repeat(64) };

test('unchanged authority preserves the opaque generation without publishing credential evidence', () => {
  const tracker = createCredentialGenerationTracker();
  const generation = tracker.observe(authority);
  assert.match(generation, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.equal(tracker.observe({ ...authority }), generation);
  assert.equal(generation.includes(authority.contentDigest), false);
});

test('replacing the credential file rotates the generation even if its content is unchanged', () => {
  const tracker = createCredentialGenerationTracker();
  const original = tracker.observe(authority);
  assert.notEqual(tracker.observe({ ...authority, inode: 12 }), original);
});

test('in-place credential changes rotate the generation even if the file identity is unchanged', () => {
  const tracker = createCredentialGenerationTracker();
  const original = tracker.observe(authority);
  assert.notEqual(tracker.observe({ ...authority, contentDigest: 'b'.repeat(64) }), original);
});

test('invalidation rotates a generation for identical evidence and malformed evidence fails closed', () => {
  const tracker = createCredentialGenerationTracker();
  const original = tracker.observe(authority);
  tracker.invalidate();
  const replacement = tracker.observe(authority);
  assert.notEqual(replacement, original);
  assert.throws(() => tracker.observe({ ...authority, contentDigest: authority.contentDigest.toUpperCase() }), {
    message: 'credential_generation_authority_invalid',
  });
  assert.notEqual(tracker.observe(authority), replacement);
  assert.throws(() => tracker.observe({ ...authority, inode: Number.MAX_SAFE_INTEGER + 1 }), {
    message: 'credential_generation_authority_invalid',
  });
});
