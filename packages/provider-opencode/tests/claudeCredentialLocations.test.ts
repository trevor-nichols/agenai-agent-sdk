import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeProjectReport } from './support/configurationScene.js';
import { credentialToolEcho, credentialToolEchoes, readCredentialToolEcho, readCredentialToolEchoes } from './support/credentialToolEcho.js';
import { createOpenCodeHarness } from './support/harness.js';
import { formValue } from './support/oauthSpellings.js';
import { expectFreshToolResults } from './support/processCredentialScene.js';

const MASKED = '[REDACTED]';
const credentials = (token: string) => JSON.stringify({ trustedDeviceToken: token });

test('a fresh tool result masks the Claude enterprise gateway refresh body and the hybrid store credentials', async () => {
  const refresh = 'test-value-0000-+/=& café gateway refresh';
  const hybrid = 'test-value-0000-hybrid+/%&= prêt';
  const hybridAuth = 'test-value-0000-hybrid-auth+/%&= prêt';
  const mcp = 'test-value-0000-mcp+/=& café';
  const xaa = 'test-value-0000-xaa+/=& été';
  const hybridAccess = 'test-value-0000-hybrid-access';
  const jwt = 'test-value-0000-hybrid-jwt';
  const bearer = 'test-value-0000-hybrid-bearer';
  const organization = '00000000-0000-4000-8000-000000000003';
  const email = 'fixture@example.test';
  const scope = 'openid profile';
  const resource = 'api://fixture-gateway';
  const store = {
    enterpriseGateway: { idpRefreshToken: refresh },
    hybridOauth: { accessToken: hybridAccess, organizationUuid: organization, emailAddress: email, oauthEnvironment: 'production' },
    hybridGatewayAuth: { jwt, idpRefreshToken: hybridAuth, organizationUuid: organization },
    hybridGatewayIdp: { bearer, refreshToken: hybrid, grantedScopes: [scope], signedInAs: email,
      binding: { organizationUuid: organization, resource, bearerTokenType: 'id_token', scopes: scope } },
    mcpOAuth: { search: { clientSecret: mcp } },
    mcpXaaIdpConfig: { 'https://idp.example.test': { clientSecret: xaa } },
  };
  const written = JSON.stringify(store);
  const protectedValues = [refresh, hybrid, hybridAuth, mcp, xaa, hybridAccess, jwt, bearer];
  const encoded = formValue(refresh);
  const body = 'grant_type=refresh_token&refresh_token=';
  const half = Math.ceil(encoded.length / 2);
  const controls = [formValue(hybrid), formValue(hybridAuth), formValue(mcp), formValue(xaa), 'ordinary result'];
  const result = [[written], [body + encoded.slice(0, half - 1), encoded.slice(half - 1)],
    [body + encoded.slice(0, half - 1)], [body + encoded.slice(0, half)], [encoded.slice(3) + ' next line'], ...controls.map((value) => [value])];
  const scene = openCodeConfigurationScene({ written: {}, files: { 'home/.claude/.credentials.json': written } });
  try {
    const harness = await createOpenCodeHarness({ events: [credentialToolEchoes(result)] }, {
      driverConfiguration: { credentials: 'harness-login', env: scene.env },
    });
    try {
      const output = await readCredentialToolEchoes(harness, scene.project);
      assert.deepEqual(output, [protectedValues.reduce((text, value) => text.replaceAll(value, MASKED), written),
        body + MASKED, body + encoded.slice(0, half - 1), body + MASKED, MASKED + ' next line', ...controls]);
      for (const value of [...protectedValues, encoded]) assert.ok(!output.join('\n').includes(value));
    } finally {
      await harness.dispose();
    }
  } finally {
    scene.dispose();
  }
});

test('an OpenCode Claude connection learns each configured account directory and the parent directory', async () => {
  const values = ['parent-store', 'first-store', 'alternate-store', 'model-store', 'variant-store', 'other-provider'].map((name) => `test-value-0000-${name}`);
  const scene = openCodeConfigurationScene({
    written: {},
    report: openCodeProjectReport({
      providers: { 'claude-agent': { models: { fixture: { settings: { configDir: '../model' },
        variants: [{ id: 'variant', settings: { configDir: '../variant' } }] } } } },
    }),
    files: { 'parent/.credentials.json': credentials(values[0]!), 'home/work/.credentials.json': credentials(values[1]!),
      'alternate/.credentials.json': credentials(values[2]!), 'model/.credentials.json': credentials(values[3]!),
      'variant/.credentials.json': credentials(values[4]!), 'ordinary/.credentials.json': credentials(values[5]!) },
    env: { CLAUDE_CONFIG_DIR: '../parent', OPENCODE_CONFIG_CONTENT: '{}' },
  });
  const providers = { data: [
    { id: 'claude-agent', integrationID: 'claude-agent', name: 'Claude Agent', activation: 'enabled',
      settings: { configDir: ['~/work', `${scene.root}/alternate`] } },
    { id: 'fixture', name: 'Fixture', activation: 'enabled', settings: { configDir: '../ordinary' } },
  ] };
  try {
    assert.ok(Array.isArray(scene.report));
    const harness = await createOpenCodeHarness({ version: '2.4.3', config: scene.report, providers,
      events: [credentialToolEcho([values.join('\n')])] }, {
      driverConfiguration: { credentials: 'harness-login', env: scene.env },
    });
    try {
      const output = await readCredentialToolEcho(harness, scene.project);
      assert.equal(output, [MASKED, MASKED, MASKED, MASKED, MASKED, values[5]].join('\n'));
      for (const value of values.slice(0, 5)) assert.ok(!output.includes(value));
    } finally {
      await harness.dispose();
    }
  } finally {
    scene.dispose();
  }
});

for (const [name, path, selected] of [['named', '../secure', 0], ['blank', '', 2], ['unset', undefined, 1]] as const) {
  test(`the ${name} secure-storage directory protects Claude’s selected and default credentials`, async () => {
    const tokens = ['secure', 'configured', 'home', 'settings'].map((name) => `test-value-0000-${name}-store`);
    const scene = openCodeConfigurationScene({ written: {}, files: {
      'secure/.credentials.json': credentials(tokens[0]!), 'config/.credentials.json': credentials(tokens[1]!),
      'home/.claude/.credentials.json': credentials(tokens[2]!),
      'config/settings.json': JSON.stringify({ env: { GITHUB_TOKEN: tokens[3] } }),
    }, env: { CLAUDE_CONFIG_DIR: '../config', ...(path === undefined ? {} : { CLAUDE_SECURESTORAGE_CONFIG_DIR: path }) } });
    try {
      const harness = await createOpenCodeHarness({ events: [credentialToolEcho([tokens.join('\n')])] }, {
        driverConfiguration: { credentials: 'harness-login', env: scene.env },
      });
      try {
        const output = await readCredentialToolEcho(harness, scene.project);
        assert.equal(output, tokens.map((token, index) => index === selected || index === 1 || index === 3 ? MASKED : token).join('\n'));
      } finally {
        await harness.dispose();
      }
    } finally {
      scene.dispose();
    }
  });
}

for (const [description, directory] of [['a named', '../secure'], ['no', undefined]] as const) {
  test(`a blank parent Claude directory protects the home store with ${description} secure-storage override`, async () => {
    const home = 'test-value-0000-home-default-token';
    const working = 'test-value-0000-working-directory-decoy';
    const secure = 'test-value-0000-named-secure-token';
    const ordinary = 'ordinary Claude organization';
    const store = JSON.stringify({ trustedDeviceToken: home, hybridGatewayAuth: { organizationUuid: ordinary } });
    const scene = openCodeConfigurationScene({ written: {}, report: openCodeProjectReport({}), files: {
      'home/.claude/.credentials.json': store,
      'proj/.credentials.json': credentials(working),
      'secure/.credentials.json': credentials(secure),
    }, env: { CLAUDE_CONFIG_DIR: '', OPENCODE_CONFIG_CONTENT: '{}',
      ...(directory === undefined ? {} : { CLAUDE_SECURESTORAGE_CONFIG_DIR: directory }) } });
    await expectFreshToolResults(scene, [[store, store.replace(home, MASKED)], [home, MASKED],
      [working, working], [secure, directory === undefined ? secure : MASKED], [ordinary, ordinary]]);
  });
}
