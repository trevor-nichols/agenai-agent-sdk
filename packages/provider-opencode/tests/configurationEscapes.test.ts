// ------------------------------------------------------------------------------------------------
//                configurationEscapes.test.ts - Every form OpenCode 2.2.5 makes of a substituted value, and what it cannot be traced to (round 19 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { parseOpenCodeConfigurationText } from '../src/node/configurationDocuments.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const shown = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === `<${value}>`;

test('an MCP environment value carrying JSON escapes is protected as OpenCode decodes it where the verbatim substitution parses '
  + '(`pa\\tss-value-0000` becomes a tab), and as written in the inline document, which a raw quote makes OpenCode escape', async () => {
  const scene = openCodeConfigurationScene();
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    for (const value of ['pa\tss-value-0000', 'uniAcode-value-01', 'back\\slash/value-01', 'quo"ted-value-0001', 'pa\\tss-value-0000',
      'uni\\u0041code-value-01', 'brea"ks-value-0001']) assert.equal(shown(guard, value), false, JSON.stringify(value));
    assert.deepEqual(guard.protection(), { status: 'complete' });
  } finally {
    scene.dispose();
  }
});

test('the reviewer\'s reproduction: `DB_PASSWORD: "{env:DB_PASSWORD}"` launched with `pa\\tss-value-0000` publishes neither form, as '
  + 'its twin `pa-tss-value-0000` publishes neither', async () => {
  for (const value of ['pa\\tss-value-0000', 'pa-tss-value-0000']) {
    const resolved = JSON.parse(`"${value}"`) as string;
    const scene = openCodeConfigurationScene({ written: { mcp: { db: { type: 'local', command: ['db'], environment: { DB_PASSWORD: '{env:DB_PASSWORD}' } } } },
      report: openCodeProjectReport({ mcp: { servers: { db: { type: 'local', command: ['db'], environment: { DB_PASSWORD: resolved } } } } }),
      env: { DB_PASSWORD: value } });
    try {
      const guard = await openCodeGuardAfter(scene, 'spawn');
      assert.equal(guard.redact(`stderr: connecting with ${resolved}`), 'stderr: connecting with [REDACTED]', value);
      assert.equal(guard.redact(`launched with ${value}`), 'launched with [REDACTED]', value);
    } finally {
      scene.dispose();
    }
  }
});

test('a value that decodes only with the text after it (a trailing backslash before `n`) is untraced: protection is incomplete', async () => {
  const scene = openCodeConfigurationScene({ written: { mcp: { db: { type: 'local', command: ['db'], environment: { DB_PASSWORD: '{env:TRAILING}n' } } } },
    report: openCodeProjectReport({ mcp: { servers: { db: { type: 'local', command: ['db'], environment: { DB_PASSWORD: 'trailing-value-00\n' } } } } }),
    env: { TRAILING: 'trailing-value-00\\' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(shown(guard, 'trailing-value-00\\'), false);
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced'] });
  } finally {
    scene.dispose();
  }
});

test('a reference nested deeper than the walk goes (24 levels in provider options) is untraced: protection is incomplete', async () => {
  const deep = (depth: number): unknown => (depth === 0 ? '{env:DEEP_TOKEN}' : { [`level${depth}`]: deep(depth - 1) });
  const scene = openCodeConfigurationScene({ written: { provider: { openai: { options: deep(24) as never } } },
    report: openCodeProjectReport({ providers: { openai: { options: {} } } }), env: { DEEP_TOKEN: 'deep-token-value-0001' } });
  try {
    for (const mode of ['spawn', 'attach'] as const) {
      assert.deepEqual((await openCodeGuardAfter(scene, mode)).protection(), { status: 'incomplete',
        reasons: ['configuration_values_untraced', ...(mode === 'attach' ? ['ambient_credentials_untraced'] : [])] }, mode);
    }
  } finally {
    scene.dispose();
  }
});

test('a `{file:~/…}` launched without HOME, which OpenCode resolves against its account\'s home, is untraced, never read', async () => {
  const scene = openCodeConfigurationScene({ written: { provider: { openai: { options: { apiKey: '{file:~/.tok}' } } } },
    report: openCodeProjectReport({ providers: { openai: { options: { apiKey: 'home-file-value-0002' } } } }) });
  try {
    // npm's configuration and AWS's shared files and login cache, which need a home too, are given their own locations;
    // AWS's SSO cache has none, so the stores are untraced as well as the `~/`.
    const { HOME: _home, ...rest } = scene.env;
    const withoutHome = { ...rest, npm_config_userconfig: join(scene.root, 'npmrc-absent'), XDG_CACHE_HOME: join(scene.root, 'cache'),
      AWS_CONFIG_FILE: join(scene.root, 'aws-config-absent'), AWS_SHARED_CREDENTIALS_FILE: join(scene.root, 'aws-credentials-absent'),
      AWS_LOGIN_CACHE_DIRECTORY: join(scene.root, 'aws-login-absent') };
    const guard = await openCodeGuardAfter({ ...scene, env: withoutHome }, 'spawn');
    assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['configuration_values_untraced', 'ambient_credentials_untraced'] });
    // The reported credential field still teaches the value OpenCode read.
    assert.equal(shown(guard, 'home-file-value-0002'), false);
  } finally {
    scene.dispose();
  }
});

test('JSONC comments end at CR or LF and preserve surrounding token boundaries', () => {
  for (const ending of ['\r', '\n', '\r\n']) {
    assert.deepEqual(parseOpenCodeConfigurationText(`{ "a": "x, }", "b": ["y,]", ], // c, }${ending} "c": "z" /* , ] */, }`),
      { a: 'x, }', b: ['y,]'], c: 'z' });
  }
  assert.equal(parseOpenCodeConfigurationText('{"flag": tru/* comment */e}'), undefined);
  assert.equal(parseOpenCodeConfigurationText('{} /* unterminated'), undefined);
  assert.equal(parseOpenCodeConfigurationText('{"object": { /* comment */ , }}'), undefined);
  assert.equal(parseOpenCodeConfigurationText('{"array": [ /* comment */ , ]}'), undefined);
});
