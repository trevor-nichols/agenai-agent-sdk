import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { openCodeConfigurationScene, openCodeProjectReport } from './support/configurationScene.js';

type Plant = Readonly<{
  written?: Readonly<Record<string, unknown>>;
  files?: Readonly<Record<string, string>>;
  env?: Readonly<Record<string, string>>;
  attach?: boolean;
  inline?: Readonly<Record<string, unknown>>;
}>;

const mcp = (name: string, value: string) => ({ mcp: { search: { type: 'remote', url: 'https://search.invalid/mcp', headers: { [name]: value } } } });
const GOOGLE = 'home/.config/gcloud/application_default_credentials.json';
const CLAUDE = 'home/.claude.json';
const settings = (env: Readonly<Record<string, string>>) => ({ files: { 'home/.claude/settings.json': JSON.stringify({ env }) } });
const telemetry = (name: string, value: string) => ({ OTEL_EXPORTER_OTLP_HEADERS: `${name}=${encodeURIComponent(value)}` });
const anthropic = (name: string, value: string) => ({ ANTHROPIC_CUSTOM_HEADERS: `${name}: ${value}` });

const environmentHeaders = {
  'inherited OpenTelemetry': (name: string, value: string) => ({ env: telemetry(name, value) }),
  'OpenTelemetry in settings': (name: string, value: string) => settings(telemetry(name, value)),
  'inherited Anthropic': (name: string, value: string) => ({ env: anthropic(name, value) }),
  'Anthropic in settings': (name: string, value: string) => settings(anthropic(name, value)),
};
const sources: Readonly<Record<string, (name: string, value: string) => Plant>> = {
  project: (name, value) => ({ written: mcp(name, value) }),
  attach: (name, value) => ({ written: mcp(name, value), attach: true }),
  inline: (name, value) => ({ env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(mcp(name, value)) }, inline: mcp(name, value) }),
  provider: (name, value) => ({ written: { provider: { openai: { options: { headers: { [name]: value } } } } } }),
  Claude: (name, value) => ({ files: { [CLAUDE]: JSON.stringify({ mcpServers: { search: { headers: { [name]: value } } } }) } }),
  service: (name, value) => ({ files: { 'home/.config/opencode/service.json': JSON.stringify({ env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(mcp(name, value)) } }) } }),
  Google: (name, value) => ({ files: { [GOOGLE]: JSON.stringify({ type: 'external_account', audience: 'fixture-audience', credential_source: { url: 'http://127.0.0.1:1/token', headers: { [name]: value } } }) } }),
  ...environmentHeaders,
};

async function outputs({ written = {}, files = {}, env = {}, attach, inline }: Plant,
  texts: readonly string[], declared: readonly string[] = []): Promise<string[]> {
  const scene = openCodeConfigurationScene({ files, written, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', ...env },
    report: (root) => [...openCodeProjectReport(written)(root), ...inline ? [{ type: 'document', info: inline }] : []] });
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration(attach
    ? { server: { kind: 'attach', url: 'http://127.0.0.1:4096' } } : { credentials: 'harness-login', env: scene.env }), declared);
  try {
    await guard.observeReports({ configuration: scene.report }, { directory: scene.project, ...attach ? {} : { launched: { env: scene.env, cwd: scene.project } } });
    return texts.map((text) => guard.settleValue(text).text);
  } finally {
    guard.dispose();
    scene.dispose();
  }
}

for (const [source, plant] of Object.entries(sources)) {
  test(`${source}: an authorization default can teach a credential and leaves a public scheme word visible`, async () => {
    const ordinary = 'Please use Negotiate here.';
    const actual: string[][] = [];
    for (const name of ['Authorization', 'Proxy-Authorization']) {
      actual.push(await outputs(plant(name, 'prefix ${X:-Negotiate} ${Y:-test-value-0000-default}'), [ordinary, 'Show test-value-0000-default today.']));
    }
    assert.deepEqual(actual, [[ordinary, 'Show [REDACTED] today.'], [ordinary, 'Show [REDACTED] today.']]);
  });
}

for (const [source, plant] of Object.entries(environmentHeaders)) {
  test(`${source}: an ordinary header leaves a declared scheme value's token cut protected`, async () => {
    const value = 'Bearer abcdef';
    const cuts = ['Show Bearer a', 'Show Bearer abc'];
    assert.deepEqual(await outputs(plant('X-Note', value), cuts, [value]), ['Show Bearer a', 'Show [REDACTED]']);
    assert.deepEqual(await outputs(plant('X-Note', value), ['Show Bearer a', `Show ${value} today.`]),
      ['Show Bearer a', `Show ${value} today.`]);
    assert.deepEqual(await outputs(plant('Authorization', value), cuts, [value]), ['Show Bearer a', 'Show [REDACTED]']);
  });
}

for (const [source, plant] of Object.entries({ inherited: environmentHeaders['inherited OpenTelemetry'], settings: environmentHeaders['OpenTelemetry in settings'] })) {
  test(`${source} OpenTelemetry protects its decoded credential and its exact percent spelling`, async () => {
    const token = 'test-value-0000/example';
    const written = 'test-value-0000%2Fexample';
    assert.deepEqual(await outputs(plant('Authorization', `Bearer ${token}`),
      [`Show ${token} now.`, `Show ${written} now.`, 'Show Bearer%20test']), ['Show [REDACTED] now.', 'Show [REDACTED] now.', 'Show Bearer%20test']);
  });
}

for (const [source, path, file] of [
  ['Google', GOOGLE, String.raw`{"type":"external_account","audience":"fixture-audience","credential_source":{"url":"http://127.0.0.1:1/token","headers":{"Authorization":"Signature keyId=x\u0078"}}}`],
  ['Claude MCP', CLAUDE, String.raw`{"mcpServers":{"search":{"headers":{"Authorization":"Signature keyId=x\u0078"}}}}`],
] as const) {
  test(`${source}: the JSON-written spelling uses the header token's cut position`, async () => {
    const underHalf = 'Show Signature ke';
    assert.deepEqual(await outputs({ files: { [path]: file } },
      [underHalf, 'Show Signature keyId', String.raw`Show Signature keyId=x\u`, String.raw`Show keyId=x\u0078 today.`]),
    [underHalf, 'Show [REDACTED]', 'Show [REDACTED]', 'Show [REDACTED] today.']);
  });
}

test('an escaped or decoded trailing tab contributes no token characters to a D56 cut', async () => {
  const file = String.raw`{"mcpServers":{"search":{"headers":{"Authorization":"Signature t\u0009"}}}}`;
  const inputs = ['\t denotes a tab.', String.raw`\t denotes JSON padding.`, String.raw`\u0009 denotes written padding.`,
    String.raw`Show Signature t\u0009 today.`];
  assert.deepEqual(await outputs({ files: { [CLAUDE]: file } }, inputs), [...inputs.slice(0, 3), 'Show [REDACTED] today.']);
});
