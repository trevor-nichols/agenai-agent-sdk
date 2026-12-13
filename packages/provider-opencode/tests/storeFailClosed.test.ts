// ------------------------------------------------------------------------------------------------
//                storeFailClosed.test.ts - A credential store field the list does not classify fails closed; a record's nested fields are its own (item 6, review 24 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { openCodeClaudeStoreValues } from '../src/node/ambient/claudeStore.js';
import { findCheckout } from './support/checkout.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === '<[REDACTED]>';

async function guarded(store: unknown) {
  const scene = openCodeConfigurationScene({ files: { 'home/.claude/.credentials.json': JSON.stringify(store) },
    report: openCodeProjectReport({ providers: { openai: { settings: {} } } }),
    env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', GOOGLE_APPLICATION_CREDENTIALS: '' } });
  try {
    return await openCodeGuardAfter(scene, 'spawn');
  } finally {
    scene.dispose();
  }
}

test('an unclassified field holds a credential (of eight characters or more, as every store value) unless its name is configuration\'s, nested or not, and '
  + '`slackTag` (which 2.1.325 still reads) is classified: its binding a credential, its other fields failing closed', async () => {
  const guard = await guarded({
    mcpOAuth: { 'corp|0000': { serverName: 'corp', accessToken: 'test-value-0000-known-access', codeVerifier: 'test-value-0000-pkce-code-verifier',
      dpopJwk: { kty: 'EC', crv: 'P-256', d: 'test-value-0000-dpop-private-scalar' }, callbackUrl: 'https://corp.example/oauth/callback',
      shortCode: 'abc1234' } },
    slackTag: { lastBinding: { botAccessToken: 'test-value-0000-slack-bot-token', teamName: 'test-value-0000-bound-team' },
      session: 'test-value-0000-slack-session-material', team: 'T0' },
  });
  for (const value of ['test-value-0000-known-access', 'test-value-0000-pkce-code-verifier', 'test-value-0000-dpop-private-scalar',
    'test-value-0000-slack-bot-token', 'test-value-0000-bound-team', 'test-value-0000-slack-session-material']) assert.equal(hidden(guard, value), true, value);
  const ordinary = 'corp EC P-256 https://corp.example/oauth/callback abc1234 T0';
  assert.equal(guard.redact(ordinary), ordinary);
});

test('a credential nested in a configuration record is learned by the record\'s own fields; an object where configuration holds a value '
  + 'is read field by field', () => {
  const learned = openCodeClaudeStoreValues({ mcpOAuth: { 'x|0': {
    discoveryState: { authorizationServerUrl: 'https://linear.app/oauth', oauthMetadataFound: true, clientAssertionKey: 'test-value-0000-nested-assertion-key' },
    scope: { grant: 'test-value-0000-grant-in-scope', name: 'issues' },
  } } });
  assert.deepEqual(learned.sort(), ['test-value-0000-grant-in-scope', 'test-value-0000-nested-assertion-key']);
});

test('the host-read spy counts every path outside the checkout, the temporary directory, the throwaway home, the Node install\'s own '
  + 'paths and /dev, but the checkout named in another case and the metadata of a directory the checkout lies under', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-spy-'));
  try {
    const out = join(scratch, 'reached.json');
    const support = (name: string) => fileURLToPath(new URL(`./support/${name}`, import.meta.url));
    const pkg = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/u, '');
    const root = findCheckout(pkg);
    assert.ok(root, 'the spy belongs to a pnpm workspace');
    const swapped = [...pkg].map((char) => (char === char.toUpperCase() ? char.toLowerCase() : char.toUpperCase())).join('');
    // In the Node executable's prefix, but in none of Node's own directories (`/usr/agen-ai-…` for a system Node).
    const besideNode = join(dirname(dirname(realpathSync(process.execPath))), 'agen-ai-host-read-probe');
    const reads = "import fs from 'node:fs'; import os from 'node:os'; "
      + `for (const path of ['/usr/bin', os.tmpdir(), os.homedir(), '/dev/null', process.cwd(), ${JSON.stringify(swapped)}, process.execPath, `
      + `${JSON.stringify(besideNode)}]) fs.existsSync(path); fs.statSync(${JSON.stringify(`/${root.split('/')[1]}`)}); fs.readdirSync('/');`;
    const run = spawnSync(process.execPath, ['--import', support('hostReadSpy.mjs'), '--import', support('isolatedHome.mjs'), '--input-type=module', '-e', reads],
      { cwd: pkg, encoding: 'utf8', timeout: 20_000, env: { ...process.env, AGEN_AI_HOST_READ_SPY: out, AGEN_AI_HOST_READ_SPY_ROOT: root } });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), ['/', '/usr/bin', besideNode].sort());
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
