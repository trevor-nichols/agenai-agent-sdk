// ------------------------------------------------------------------------------------------------
//                credentialLiterals.test.ts - Literals under credential names, and every documented credential field (round 20 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const PRIVATE_TOKEN = 'glpat-literal-value-0000';
const GITHUB_TOKEN = 'ghp-literal-value-0000';
const ACCESS_TOKEN = 'literal-access-token-00';
const AUTH_TOKEN = 'tok-1';
const TEAM = 'platform-team-0000';
const LOG_LEVEL = 'verbose-logging';

/** GitLab's documented `PRIVATE-TOKEN` header and a local MCP server's `GITHUB_TOKEN`, written as literals beside ordinary twins. */
const written = {
  provider: {
    gitlab: { options: { accessToken: ACCESS_TOKEN, headers: { 'PRIVATE-TOKEN': PRIVATE_TOKEN, 'X-Team': TEAM } } },
    gateway: { options: { authToken: AUTH_TOKEN } },
  },
  mcp: { github: { type: 'local', command: ['github-mcp'], environment: { GITHUB_TOKEN, LOG_LEVEL } } },
};
/** What OpenCode 2.2.5 reports for it: settings, and headers on the provider. */
const reported = {
  providers: {
    gitlab: { settings: { accessToken: ACCESS_TOKEN }, headers: { 'PRIVATE-TOKEN': PRIVATE_TOKEN, 'X-Team': TEAM } },
    gateway: { settings: { authToken: AUTH_TOKEN } },
  },
  mcp: { servers: { github: { type: 'local', command: ['github-mcp'], environment: { GITHUB_TOKEN, LOG_LEVEL } } } },
};

test('a literal under a credential-term name is a secret at eight characters, accessToken and authToken are credential fields at any '
  + 'length, and literals under other names stay ordinary and undeclared', async () => {
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(reported), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  try {
    for (const mode of ['spawn', 'attach'] as const) {
      const guard = await openCodeGuardAfter(scene, mode);
      assert.equal(guard.redact(`header ${PRIVATE_TOKEN}, env ${GITHUB_TOKEN}, access ${ACCESS_TOKEN}, auth ${AUTH_TOKEN}`),
        'header [REDACTED], env [REDACTED], access [REDACTED], auth [REDACTED]', mode);
      assert.equal(guard.redact(`team ${TEAM}, level ${LOG_LEVEL}`), `team ${TEAM}, level ${LOG_LEVEL}`, mode);
      assert.deepEqual(guard.protection(), { status: 'incomplete',
        reasons: [...(mode === 'attach' ? ['ambient_credentials_untraced'] : []), 'configuration_values_undeclared'] }, mode);
    }
  } finally {
    scene.dispose();
  }
});

test('a short literal under a credential-term name stays ordinary, so a flag never masks ordinary text', async () => {
  const short = { provider: { gitlab: { options: { headers: { 'PRIVATE-TOKEN': 'on' } } } } };
  const scene = openCodeConfigurationScene({ written: short, report: openCodeProjectReport({ providers: { gitlab: { headers: { 'PRIVATE-TOKEN': 'on' } } } }),
    env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(guard.redact('turned on'), 'turned on');
    assert.deepEqual(guard.protection(), { status: 'complete' });
  } finally {
    scene.dispose();
  }
});
