// ------------------------------------------------------------------------------------------------
//                hostReads.test.ts - A credential replay reads no host path: each one the provider reads is the fixture's (item 12, commit 71eca026e6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { OPENCODE_HOST_STORE_PATHS } from '../src/node/ambient/stores.js';
import { findCheckout } from './support/checkout.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === '<[REDACTED]>';
const pkg = fileURLToPath(new URL('..', import.meta.url));
const support = (name: string) => fileURLToPath(new URL(`./support/${name}`, import.meta.url));
/** The file the 2.2.5 recording names in another user's home (`GOOGLE_APPLICATION_CREDENTIALS`), which macOS's automounter serves. */
const RECORDED_HOME_FILE = '/home/someone/.config/gcloud/key.json';

test('a credential replay of the 2.2.5 recording, spawned and attached, reaches no host path: Claude Code\'s managed settings, the '
  + 'Kubernetes token and the recording\'s file under /home are each answered from the fixture, absent there', { timeout: 60_000 }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-host-reads-'));
  try {
    const checkout = findCheckout(pkg);
    assert.ok(checkout, 'the replay belongs to a pnpm workspace');
    const [reached, answered] = [join(scratch, 'reached.json'), join(scratch, 'answered.json')];
    const run = spawnSync(process.execPath, ['--import', support('hostReadSpy.mjs'), '--import', support('isolatedHome.mjs'), '--import', 'tsx',
      support('hostReadReplay.ts')], { cwd: pkg, encoding: 'utf8', timeout: 50_000, env: { ...process.env, AGEN_AI_HOST_READ_SPY: reached,
      AGEN_AI_HOST_READ_ANSWERED: answered, AGEN_AI_HOST_READ_SPY_ROOT: checkout } });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(reached, 'utf8')), [], 'no host path reached');
    const asked = JSON.parse(readFileSync(answered, 'utf8')) as string[];
    for (const path of [...OPENCODE_HOST_STORE_PATHS, RECORDED_HOME_FILE]) assert.ok(asked.includes(path), `${path} answered from the fixture`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('Claude Code\'s managed settings on both platforms and the Kubernetes token are the fixture\'s: each one it writes is learned', async () => {
  const host = {
    '/Library/Application Support/ClaudeCode/managed-settings.json': JSON.stringify({ env: { ANTHROPIC_API_KEY: 'test-value-0000-managed-library-key' } }),
    '/etc/claude-code/managed-settings.json': JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'test-value-0000-managed-etc-token' } }),
    '/var/run/secrets/kubernetes.io/serviceaccount/token': 'test-value-0000-cluster-token\n',
  };
  assert.deepEqual(Object.keys(host).sort(), [...OPENCODE_HOST_STORE_PATHS].sort(), 'the fixture gives every fixed host path');
  const scene = openCodeConfigurationScene({ report: openCodeProjectReport({ providers: { openai: { settings: {} } } }), host,
    env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', GOOGLE_APPLICATION_CREDENTIALS: '' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const value of ['test-value-0000-managed-library-key', 'test-value-0000-managed-etc-token', 'test-value-0000-cluster-token']) {
      assert.equal(hidden(guard, value), true, value);
    }
  } finally {
    scene.dispose();
  }
});
