// ------------------------------------------------------------------------------------------------
//                ambientHelpers.test.ts - The credential helpers Claude Code runs from its settings, through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// A helper's output is a credential the provider never sees, so a configured helper Claude runs leaves
// output protection incomplete (readiness, one diagnostic, the first turn's warning), and one Claude
// does not run leaves it as it was. When each runs is Claude's (tests/support/releases/2.1.328/
// ambient-stores.json): `apiKeyHelper` on every route unless the host manages the provider or Claude
// runs bare, `proxyAuthHelper` only when enabled, the AWS helpers on an AWS route not managed by its
// host. Fake commands only; none is ever run.

import assert from 'node:assert/strict';
import test from 'node:test';

import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, BEDROCK, writeFiles } from './support/ambientTurns.js';

async function helperTurn(t: Parameters<typeof temporaryDirectory>[0], settings: Record<string, string>, env: Record<string, string>) {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/settings.json': settings });
  return ambientTurn(t, 'nothing secret', home, { AWS_EC2_METADATA_DISABLED: 'true', ...env });
}

test('apiKeyHelper is untraced on the first-party route and on a cloud route whose skip flag sends its output', { timeout: 60_000 }, async (t) => {
  const helper = { apiKeyHelper: '/usr/bin/false --fake-key-helper' };
  const routes: readonly Record<string, string>[] = [{}, { ...BEDROCK, CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1' }, { CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_SKIP_VERTEX_AUTH: '1' }];
  for (const env of routes) {
    const run = await helperTurn(t, helper, env);
    assert.equal(run.untraced, 1, `${JSON.stringify(env)}: one diagnostic`);
    assert.ok(run.warned, `${JSON.stringify(env)}: the first turn warns`);
    assert.equal(run.protection, 'incomplete', JSON.stringify(env));
  }
});

test('apiKeyHelper is not run when the host manages the provider or Claude runs bare', { timeout: 60_000 }, async (t) => {
  const helper = { apiKeyHelper: '/usr/bin/false --fake-key-helper' };
  const skipped: readonly Record<string, string>[] = [{ CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: 'true' }, { CLAUDE_CODE_SIMPLE: '1' }];
  for (const env of skipped) {
    const run = await helperTurn(t, helper, env);
    assert.equal(run.untraced, 0, JSON.stringify(env));
    assert.notEqual(run.protection, 'incomplete', JSON.stringify(env));
  }
});

test('proxyAuthHelper is untraced only when CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER enables it', { timeout: 60_000 }, async (t) => {
  const helper = { proxyAuthHelper: '/usr/bin/false --fake-proxy-helper' };
  assert.equal((await helperTurn(t, helper, {})).untraced, 0, 'a disabled helper is never run');
  const enabled = await helperTurn(t, helper, { CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER: 'yes' });
  assert.equal(enabled.untraced, 1);
  assert.equal(enabled.protection, 'incomplete');
});

test('awsAuthRefresh is untraced on Bedrock, and not when the host manages the provider', { timeout: 60_000 }, async (t) => {
  const helper = { awsAuthRefresh: '/usr/bin/false --fake-refresh' };
  assert.equal((await helperTurn(t, helper, BEDROCK)).untraced, 1);
  assert.equal((await helperTurn(t, helper, { ...BEDROCK, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' })).untraced, 0);
});
