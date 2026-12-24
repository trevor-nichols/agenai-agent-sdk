// ------------------------------------------------------------------------------------------------
//                selection.test.ts - Closed candidates and explicit pre-admission checks
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { DockerAccountError } from '@agen-ai/sandbox-docker/node';
import { qualificationRoute, qualifyCodexAccount, scope } from '../index.js';
import { accountRequest, openAccounts } from '../linux.js';

test('only the exact device route reaches qualification and only two origins get HTTPS', () => {
  assert.equal(qualificationRoute(scope.provider, scope.method).kind, 'candidate');
  for (const provider of ['claude-code', 'grok-build', 'cursor', 'opencode', 'other', 'codex']) {
    assert.equal(qualificationRoute(provider, 'browser').kind, 'unsupported');
  }
  assert.deepEqual(accountRequest(true).policy.network, {
    kind: 'restricted_https', destinations: [{ hostname: 'auth.openai.com', port: 443 }, { hostname: 'chatgpt.com', port: 443 }],
  });
});

test('unsupported platforms, missing displays and early cancellation fail before contacting Docker', async () => {
  const fixture = {
    directory: '/unavailable/journal', spillDirectory: '/unavailable/spill', owner: 'test', trustBoundary: 'test',
    imageDigest: 'sha256:' + '1'.repeat(64), helperDigest: 'sha256:' + '2'.repeat(64),
    ipExecutable: { path: '/unavailable/ip', sha256: 'a'.repeat(64) },
  };
  if (process.platform !== 'linux') {
    assert.throws(() => openAccounts(fixture), (error) => error instanceof DockerAccountError && error.code === 'unavailable');
    return;
  }
  const store = openAccounts(fixture);
  assert.deepEqual(await qualifyCodexAccount(store, 'ref', { purpose: 'login' }), { kind: 'failed', reason: 'unavailable' });
  assert.deepEqual(await qualifyCodexAccount(store, 'ref', { purpose: 'work', signal: AbortSignal.abort() }),
    { kind: 'failed', reason: 'cancelled' });
});
