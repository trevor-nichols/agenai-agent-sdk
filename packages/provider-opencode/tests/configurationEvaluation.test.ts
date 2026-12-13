// ------------------------------------------------------------------------------------------------
//                configurationEvaluation.test.ts - A launched OpenCode's references, evaluated as OpenCode substitutes them (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeSecretVariable } from '../src/node/credentialRoutes.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const shown = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === `<${value}>`;

test('OpenCode 2.2.5 renames and reshapes sections in its report; a launched server\'s references are evaluated where written, '
  + 'so a command\'s template, an agent\'s prompt, options and headers, a mode, a model\'s options and variants are learned', async () => {
  const scene = openCodeConfigurationScene();
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const value of ['cmd-token-value-0001', 'agent-prompt-value', 'agent-header-value-01', 'agent-option-value-01', 'mode-prompt-value',
      'api-key-value-0001', 'provider-header-value', 'model-option-value-01', 'variant-value-0001', 'mcp-arg-value-0001', 'mcp-env-value-0001',
      'fmt-value-0001', 'lsp-value-0001', 'file-secret-value-0001', 'padded-value-0001']) {
      assert.equal(shown(guard, value), false, `${value} is protected`);
    }
    // A prompt file OpenCode inserted verbatim: its own `{env:…}` text is never substituted, so its variable is not learned.
    for (const value of ['inner-env-value-01', 'home-file-value-0002', 'abs-file-value-0003', 'inline-file-value-0004']) assert.ok(shown(guard, value), value);
    assert.deepEqual(guard.protection(), { status: 'complete' });
  } finally {
    scene.dispose();
  }
});

test('a launched server\'s `command.c.template: "run {env:CMD_TOKEN}"`, which OpenCode 2.2.5 reports as `commands.c`, is learned', async () => {
  const scene = openCodeConfigurationScene({ written: { command: { c: { template: 'run {env:CMD_TOKEN}' } } },
    report: openCodeProjectReport({ commands: { c: { template: 'run cmd-token-value-0009' } } }), env: { CMD_TOKEN: 'cmd-token-value-0009' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn', { PATH: '/usr/bin' });
    assert.equal(guard.redact('ran with cmd-token-value-0009'), 'ran with [REDACTED]');
    assert.deepEqual(guard.protection(), { status: 'complete' });
  } finally {
    scene.dispose();
  }
});

test('each reference of a string holding several is evaluated on its own: `{env:DB_PASSWORD}@{env:DB_HOST}` and '
  + '`{env:GH_TOKEN}{env:USER}` protect the secret, however its value splits', async () => {
  const scene = openCodeConfigurationScene();
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(guard.redact('auth failed for pa@ss-value-0000 at db.internal'), 'auth failed for [REDACTED] at [REDACTED]');
    assert.equal(guard.redact('token gh-token-value-0001 for someone'), 'token [REDACTED] for someone');
  } finally {
    scene.dispose();
  }
});

test('a reference in a map key is substituted by OpenCode, so it is learned: a formatter\'s `{env:EXP_KEY_TOKEN}` key', async () => {
  const scene = openCodeConfigurationScene();
  try {
    assert.equal(shown(await openCodeGuardAfter(scene, 'spawn'), 'key-token-value-0001'), false);
  } finally {
    scene.dispose();
  }
});

test('one classifier everywhere: in an environment map, a location-suffixed or shell variable is configuration on either side, '
  + 'so `SSH_KEY_PATH` and `GOOGLE_APPLICATION_CREDENTIALS` keep their paths published', async () => {
  const scene = openCodeConfigurationScene();
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.ok(shown(guard, '/home/someone/.ssh/id_ed25519'));
    assert.ok(shown(guard, '/home/someone/.config/gcloud/key.json'));
    assert.deepEqual(['SSH_KEY_PATH', 'TOKEN_CACHE_DIR', 'GOOGLE_APPLICATION_CREDENTIALS', 'DOCS_TOKEN', 'PWD'].map(openCodeSecretVariable),
      [false, false, false, true, false]);
  } finally {
    scene.dispose();
  }
});

test('a launched server\'s references resolve against the environment the provider passed it, not the application\'s own', async () => {
  const scene = openCodeConfigurationScene();
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn', { PATH: '/usr/bin' });
    assert.equal(shown(guard, 'cmd-token-value-0001'), false);
  } finally {
    scene.dispose();
  }
});

test('a referenced file that is not a regular file (a FIFO) is never waited on: it is untraced, and a missing one is empty, as '
  + 'OpenCode reads it', { timeout: 10_000 }, async () => {
  const written = { formatter: { f: { command: ['fmt'], environment: { A_TOKEN: '{file:./pipe}', B_TOKEN: '{file:./gone.txt}' } } } };
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport({ formatter: { f: { command: ['fmt'], environment: { A_TOKEN: '', B_TOKEN: '' } } } }) });
  try {
    execFileSync('mkfifo', [join(scene.project, 'pipe')]);
    const started = performance.now();
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.ok(performance.now() - started < 2_000, `${Math.round(performance.now() - started)} ms`);
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced'] });
  } finally {
    scene.dispose();
  }
});

test('every environment map follows one rule: a credential name on either side makes a value a credential, both naming '
  + 'configuration leave it ordinary, and an unclassified one fails closed', async () => {
  const environment = { FMT_VALUE: '{env:SERVICE_KEY}', HOME: '{env:HOME}', LOG_LEVEL: '{env:DOCS_OPAQUE}', FMT_TOKEN: '{env:DOCS_MODE}' };
  const scene = openCodeConfigurationScene({ written: { formatter: { docsfmt: { command: ['docsfmt'], environment } } },
    report: openCodeProjectReport({ formatter: { docsfmt: { command: ['docsfmt'], environment: {} } } }),
    env: { SERVICE_KEY: 'service-key-value-0123', DOCS_OPAQUE: 'opaque-value-0123456', DOCS_MODE: 'signing-mode-value-01' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(guard.redact(`refused service-key-value-0123, opaque-value-0123456 and signing-mode-value-01 in ${scene.home}`),
      `refused [REDACTED], [REDACTED] and [REDACTED] in ${scene.home}`);
  } finally {
    scene.dispose();
  }
});

test('a relative file reference in OPENCODE_CONFIG_CONTENT resolves against the server\'s directory, as OpenCode resolves it', async () => {
  const scene = openCodeConfigurationScene({ files: { 'proj/token.txt': 'docs-token-value-0123\n' },
    env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { docs: { type: 'local', command: ['docs-mcp', '--token', '{file:./token.txt}'] } } }) },
    report: () => [{ type: 'document', info: { mcp: { servers: { docs: { type: 'local', command: ['docs-mcp', '--token', 'docs-token-value-0123'] } } } } }] });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(guard.redact('token docs-token-value-0123'), 'token [REDACTED]');
    assert.deepEqual(guard.protection(), { status: 'complete' });
  } finally {
    scene.dispose();
  }
});

test('the process\'s own variables are configuration, `PWD` included: substituted into a command, a cwd or an environment, the '
  + 'working directory is never masked', async () => {
  const cwd = '/home/someone/projects/docs-site';
  const scene = openCodeConfigurationScene({ env: { PWD: cwd },
    written: { mcp: { docs: { type: 'local', command: ['{env:PWD}/bin/docs-mcp'], cwd: '{env:PWD}', environment: { PWD: '{env:PWD}', OLDPWD: '{env:PWD}' } } } },
    report: openCodeProjectReport({ mcp: { servers: { docs: { type: 'local', command: [`${cwd}/bin/docs-mcp`] } } } }) });
  try {
    assert.equal((await openCodeGuardAfter(scene, 'spawn')).redact(`started in ${cwd}`), `started in ${cwd}`);
  } finally {
    scene.dispose();
  }
});
