// ------------------------------------------------------------------------------------------------
//                referenceSources.test.ts - Item 6's value rules at every learning source the guard has, one registry the matrix iterates (Codex's review 36 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { openCodeConfigurationScene } from './support/configurationScene.js';

type Plant = Readonly<{ config?: unknown; password?: string; files?: Readonly<Record<string, string>>; env?: Readonly<Record<string, string>>;
  integrations?: unknown; saved?: unknown; providers?: unknown; inline?: unknown }>;
const remote = (rest: Readonly<Record<string, unknown>>) => ({ mcp: { search: { type: 'remote', url: 'https://search.invalid/mcp', ...rest } } });
const SERVICE = 'home/.config/opencode/service.json';

/**
 * Every way a value reaches the guard's one learning path (`credentialSet.add`, whose value rules live in
 * `credentialNames.ts`): OpenCode's reported configuration (header maps, MCP environments, named credential fields,
 * provider options), its stores (its auth store, Claude Code's), the saved accounts and providers it answers with, and
 * a variable its integration catalog names. A source added to the guard joins this registry.
 */
const SOURCES: Readonly<Record<string, (value: string) => Plant>> = {
  'an attach password': (password) => ({ password }),
  'an npm registry token substituted from the environment': (value) => ({ env: { BUILD_INPUT: value },
    files: { 'home/.npmrc': '//localhost/:_authToken=${BUILD_INPUT}\n' } }),
  'a bundled library token': (value) => ({ env: { CLAUDE_CODE_SLACK_TAG_TOKEN: value } }),
  'a Google refresh token': (value) => ({ files: { 'home/.config/gcloud/application_default_credentials.json': JSON.stringify({
    type: 'authorized_user', client_id: 'fake', client_secret: 'fake', refresh_token: value }) } }),
  'an MCP server header': (value) => ({ config: remote({ headers: { 'X-Api-Key': value } }) }),
  'an MCP server environment': (value) => ({ config: { mcp: { search: { type: 'local', command: ['search-mcp'], environment: { SEARCH_TOKEN: value } } } } }),
  'an MCP OAuth client secret': (value) => ({ config: remote({ oauth: { clientId: 'search-client', clientSecret: value } }) }),
  'a provider apiKey option': (value) => ({ config: { provider: { openai: { options: { apiKey: value } } } } }),
  'a provider header map': (value) => ({ config: { provider: { openai: { options: { headers: { 'X-Api-Key': value } } } } } }),
  'OpenCode\'s auth store, an API key': (value) => ({ files: { 'home/.local/share/opencode/auth.json': JSON.stringify({ openai: { type: 'api', key: value } }) } }),
  'OpenCode\'s auth store, an OAuth refresh token': (value) => ({ files: { 'home/.local/share/opencode/auth.json': JSON.stringify({
    anthropic: { type: 'oauth', refresh: value, access: 'tv0000-unrelated-access-0038', expires: 1 } }) } }),
  'Claude Code\'s store, an MCP client secret': (value) => ({ files: { 'home/.claude/.credentials.json': JSON.stringify({
    mcpXaaIdpConfig: { 'https://idp.corp.example': { clientSecret: value } } }) } }),
  'a saved account OpenCode answers with': (value) => ({ saved: { data: [{ value: { key: value } }] } }),
  'a provider setting OpenCode reports': (value) => ({ providers: { data: [{ id: 'openai', integrationID: 'openai', name: 'OpenAI', activation: 'auto',
    package: '@opencode/ai/providers/openai/responses', settings: { apiKey: value } }] } }),
  'a variable OpenCode\'s integration catalog names': (value) => ({ env: { ACME_API_KEY: value },
    integrations: { data: [{ id: 'acme', methods: [{ type: 'env', names: ['ACME_API_KEY'] }] }] } }),
  // Review 32 B: the paths its matrix covered beyond the registry.
  'the inline configuration': (value) => ({ inline: { provider: { groq: { options: { apiKey: value } } } } }),
  'the background service\'s environment': (value) => ({ files: { [SERVICE]: JSON.stringify({ hostname: '127.0.0.1', port: 49374, env: { SEARCH_TOKEN: value } }) } }),
  'a designated variable only the service holds': (value) => ({ files: { [SERVICE]: JSON.stringify({ hostname: '127.0.0.1', port: 49374, env: { ACME_API_KEY: value } }) },
    integrations: { data: [{ id: 'acme', methods: [{ type: 'env', names: ['ACME_API_KEY'] }] }] } }),
  'a variable a provider\'s env list names': (value) => ({ env: { ACME_GATEWAY_KEY: value }, config: { provider: { acme: { env: ['ACME_GATEWAY_KEY'] } } } }),
  'Claude Code\'s settings env': (value) => ({ files: { 'home/.claude/settings.json': JSON.stringify({ env: { SEARCH_TOKEN: value } }) } }),
  'an OpenTelemetry header': (value) => ({ env: { OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${encodeURIComponent(value)}` } }),
  'an MCP server Authorization header': (value) => ({ config: remote({ headers: { Authorization: value } }) }),
  // Review 33 B: every other `Authorization` source takes the same rule.
  'an MCP server Proxy-Authorization header': (value) => ({ config: remote({ headers: { 'Proxy-Authorization': value } }) }),
  'an OpenTelemetry authorization header': (value) => ({ env: { OTEL_EXPORTER_OTLP_HEADERS: `authorization=${encodeURIComponent(value)}` } }),
  'an ANTHROPIC_CUSTOM_HEADERS Authorization line': (value) => ({ env: { ANTHROPIC_CUSTOM_HEADERS: `Authorization: ${value}` } }),
};
/**
 * In `Authorization` and `Proxy-Authorization` the scheme is a genuine scheme's name at any length or any other word
 * shorter than the floor: it and only references learn nothing. A first word at the floor or longer may be a raw token,
 * never a scheme: the whole value, its token and that word alone are protected (round 40, review 33 B, item 6).
 */
const AUTHORIZATION = new Set(['an MCP server Authorization header', 'an MCP server Proxy-Authorization header', 'an OpenTelemetry authorization header',
  'an ANTHROPIC_CUSTOM_HEADERS Authorization line']);
/**
 * Raw values: a store's tokens and keys (review 34 B), and what the environment OpenCode inherits holds for a variable
 * the guard learns by name (MS011 round 13). Reference syntax is judged only in text the user configured, so each is
 * learned whole whatever its shape. Shell operators within raw bytes have no independent meaning.
 */
const RAW = new Set(['an attach password', 'an npm registry token substituted from the environment', 'a Google refresh token', 'a bundled library token', 'OpenCode\'s auth store, an API key', 'OpenCode\'s auth store, an OAuth refresh token', 'Claude Code\'s store, an MCP client secret',
  'a saved account OpenCode answers with', 'a variable OpenCode\'s integration catalog names',
  'a variable a provider\'s env list names']);
const DOCUMENTED_FIELDS = new Set(['an MCP OAuth client secret', 'a provider apiKey option', 'the inline configuration']);

/** Item 6's value rules: what a form learns, as the text printed alone shows it, elsewhere and at an `Authorization` source. */
const FORMS: readonly (readonly [form: string, value: string, printed: string, learned: boolean, underAuthorization: boolean])[] = [
  ['a literal', 'tv0000literal-value-0038', 'tv0000literal-value-0038', true, true],
  ['only a reference', '${ACME_KEY}', '${ACME_KEY}', false, false],
  ['only an empty default', '${ACME_KEY:-}', '${ACME_KEY:-}', false, false],
  ['only a brace-less name', '$ACME_KEY', '$ACME_KEY', false, false],
  ['a reference after a genuine scheme', 'Bearer ${ACME_KEY}', 'Bearer ${ACME_KEY}', false, false],
  ['a reference after a genuine scheme at the floor or longer', 'Negotiate ${ACME_KEY}', 'Negotiate ${ACME_KEY}', false, false],
  ['a literal mixed with a reference', 'tv0000mixed-value-0038 ${ACME_KEY}', 'tv0000mixed-value-0038 ${ACME_KEY}', true, true],
  ['a default containing a public scheme word', 'prefix ${X:-Negotiate}', 'Negotiate', false, false],
  ['a default', '${ACME_KEY:-tv0000default-value-0038}', 'tv0000default-value-0038', true, true],
  ['a nested default', '${ACME_KEY:-${ACME_ALT:-tv0000nested-value-0038}}', 'tv0000nested-value-0038', true, true],
  ['a default that is only a reference', '${ACME_KEY:-${ACME_ALT}}', '${ACME_KEY:-${ACME_ALT}}', false, false],
  ['a nested empty default', '${ACME_KEY:-${ACME_ALT:-}}', '${ACME_KEY:-${ACME_ALT:-}}', false, false],
  ['two references side by side', '${ACME_KEY}${ACME_ALT}', '${ACME_KEY}${ACME_ALT}', false, false],
  // Review 38 B: references and the whitespace between them, the first a scheme's place under Authorization, are no text.
  ['two references apart', '${ACME_SCHEME} ${ACME_KEY}', '${ACME_SCHEME} ${ACME_KEY}', false, false],
  ['two references apart, the first printed alone', '${ACME_SCHEME} ${ACME_KEY}', '${ACME_SCHEME}', false, false],
  ['two references after a genuine scheme', 'Bearer ${ACME_KEY} ${ACME_ALT}', 'Bearer ${ACME_KEY} ${ACME_ALT}', false, false],
  ['a reference after a short word', 'Bot ${ACME_KEY}', 'Bot ${ACME_KEY}', false, false],
  ['two references after a short word', 'Bot ${ACME_KEY} ${ACME_ALT}', 'Bot ${ACME_KEY} ${ACME_ALT}', false, false],
  ['a reference after a word at the floor', 'SharedKey ${ACME_KEY}', 'SharedKey ${ACME_KEY}', true, true],
  ['a raw token before a reference', 'tv0000raw-token-0040 ${ACME_KEY}', 'tv0000raw-token-0040 ${ACME_KEY}', true, true],
  ['a raw token before a reference, printed alone', 'tv0000raw-token-0040 ${ACME_KEY}', 'tv0000raw-token-0040', false, true],
  ['a raw first word before a literal token', 'tv0000raw-first-0040 tv0000raw-token-0040', 'tv0000raw-first-0040 tv0000raw-token-0040', true, true],
  ['a raw first word before a literal token, the word printed alone', 'tv0000raw-first-0040 tv0000raw-token-0040', 'tv0000raw-first-0040', false, true],
  ['an alternate', '${ACME_KEY:+tv0000alternate-value-0038}', 'tv0000alternate-value-0038', true, true],
  ['a message', '${ACME_KEY:?tv0000message-value-0038}', 'tv0000message-value-0038', true, true],
  ['a lower-case word after $', '$ecretvalue0000literal38', '$ecretvalue0000literal38', true, true],
];

async function shown(plant: Plant, printed: string, native = false): Promise<string> {
  const inline = plant.inline === undefined ? [] : [{ type: 'document', info: plant.inline }];
  const scene = openCodeConfigurationScene({ files: plant.files ?? {}, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(plant.inline ?? {}), AWS_EC2_METADATA_DISABLED: 'true',
    ...plant.env }, report: (root) => [{ type: 'document', path: join(root, 'proj', 'opencode.json'), info: plant.config ?? {} }, ...inline] });
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration(plant.password
    ? { server: { kind: 'attach', url: 'http://127.0.0.1:4096', password: plant.password } } : { credentials: 'harness-login', env: scene.env }), []);
  try {
    const context = { directory: scene.project, launched: { env: scene.env, cwd: scene.project } };
    if (plant.integrations) guard.observeIntegrations(plant.integrations);
    if (plant.saved) guard.observeSavedAccounts(plant.saved);
    await guard.observeReports({ configuration: scene.report }, context);
    if (plant.providers) await guard.observeReports({ providers: plant.providers }, context);
    return native ? guard.settleValue(printed).text : guard.redact(`<${printed}>`);
  } finally {
    guard.dispose();
    scene.dispose();
  }
}

/**
 * The census: each of the guard's learning entry points, by the sources above that reach it, or why it learns nothing a
 * reference could be. A new entry point fails the census until it is classified here.
 */
const ENTRY_POINTS: Readonly<Record<string, string>> = {
  observeReports: 'configuration documents, the provider reports and the stores selected by those reports (above)',
  observeSavedAccounts: 'the saved accounts OpenCode answers with (above)',
  observeIntegrations: 'the variables its catalog names, learned from its process environment (above)',
  observeDocument: 'OpenCode\'s OpenAPI document: which members are identifiers, never values',
  observeRoutesRead: 'whether a directory\'s routes were read: no value',
  observeCatalogChanged: 'a catalog change: what it changed is read again through the entry points above',
  addServerPassword: 'the generated or supplied password, covered by the attach-password source above',
};

test('the census of the guard\'s learning entry points: each is a source the reference matrix reaches, or learns nothing a reference could be', () => {
  const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent-reference-sources', OPENCODE_CONFIG_CONTENT: '{}' };
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env }), []);
  try {
    const entries = Object.keys(guard).filter((key) => /^(?:observe|add|learn)/u.test(key) && typeof (guard as unknown as Record<string, unknown>)[key] === 'function');
    assert.deepEqual(entries.sort(), Object.keys(ENTRY_POINTS).sort());
  } finally {
    guard.dispose();
  }
});

test('every value form, at every source the guard learns from, takes item 6\'s one rule: a literal, a mixed value, a default (nested too), an '
  + 'alternate and a message protected; references alone, or after a genuine scheme (in Authorization, after a word shorter than the floor too), learned as nothing '
  + 'in configured text, and a raw value (a store\'s, the environment\'s) learned whole whatever its shape', { timeout: 120_000 }, async () => {
  const departures: string[] = [];
  for (const [source, plant] of Object.entries(SOURCES)) {
    for (const [form, value, printed, learned, underAuthorization] of FORMS) {
      const got = await shown(plant(value), printed);
      const documented = DOCUMENTED_FIELDS.has(source) && value.startsWith('Bot ');
      const protects = AUTHORIZATION.has(source) ? underAuthorization : RAW.has(source) ? printed === value : learned || documented;
      if (got !== (protects ? '<[REDACTED]>' : `<${printed}>`)) departures.push(`${source}, ${form}: ${got}`);
    }
  }
  assert.deepEqual(departures, []);
});

test('the keys the providers OpenCode reports are learned at the floor, in every form: its placeholder `public` stays text', async () => {
  const key = 'sk-reported\\"0039-provider-key';
  const providers = { data: [
    { id: 'opencode', integrationID: 'opencode', name: 'OpenCode Zen', activation: 'enabled', package: '@opencode/ai/providers/opencode', settings: { apiKey: 'public', baseURL: 'https://opencode.ai/zen/v1' } },
    { id: 'anthropic', integrationID: 'anthropic', name: 'Anthropic', activation: 'auto', package: '@opencode/ai/providers/anthropic',
      settings: { authToken: `  ${key}  ` }, models: { sonnet: { settings: { apiKey: 'tv0000-model-key-0039' } } } },
  ] };
  const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent-reference-sources', OPENCODE_CONFIG_CONTENT: '{}' };
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env }), []);
  try {
    await guard.observeReports({ providers: providers }, { directory: '/reference-sources' });
    assert.deepEqual([guard.redact('free model, key public'), guard.redact(`key <${key}>`), guard.redact(`json <${JSON.stringify(key).slice(1, -1)}>`),
      guard.redact('model <tv0000-model-key-0039>')], ['free model, key public', 'key <[REDACTED]>', 'json <[REDACTED]>', 'model <[REDACTED]>']);
  } finally {
    guard.dispose();
  }
});

const googleSource = 'home/.config/gcloud/application_default_credentials.json';
const settings = (env: Readonly<Record<string, string>>) => ({ files: { 'home/.claude/settings.json': JSON.stringify({ env }) } });
const schemeHeaders = {
  google: { files: { [googleSource]: JSON.stringify({ type: 'external_account', audience: 'fixture-audience', credential_source: { url: 'http://127.0.0.1:1/token', headers: { Authorization: 'Signature keyId=xx' } } }) } },
  ANTHROPIC_CUSTOM_HEADERS: settings({ ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Signature keyId=xx' }),
  OTEL_EXPORTER_OTLP_HEADERS: settings({ OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Signature%20keyId%3Dxx' }),
};
for (const [name, plant] of Object.entries(schemeHeaders)) {
  test(`the authorization scheme in ${name} stays visible when native text ends after the scheme`, async () => {
    assert.equal(await shown(plant, 'Signature', true), 'Signature');
    assert.equal(await shown(plant, 'keyId=xx', true), '[REDACTED]');
  });
}
