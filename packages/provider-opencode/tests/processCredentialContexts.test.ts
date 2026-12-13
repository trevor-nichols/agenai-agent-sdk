import test from 'node:test';
import { join } from 'node:path';

import { openCodeConfigurationScene, openCodeProjectReport } from './support/configurationScene.js';
import { formValue } from './support/oauthSpellings.js';
import { expectFreshToolResults, masked, mcpBasic, remoteMcp, serviceFile, writeSceneFiles } from './support/processCredentialScene.js';

const servicePath = 'home/.config/opencode/service.json';
const visible = (text: string) => [text, text] as const;
const hidden = (text: string) => [text, masked] as const;
const oauth = (id: string, secret: string) => ({ mcp: { servers: { [id]: remoteMcp({ client_id: id, client_secret: secret }) } } });
const form = (secret: string) => `client_secret=${formValue(secret)}`;
const requests = (id: string, secret: string) => [[mcpBasic(id, secret), `Basic ${masked}`], [form(secret), `client_secret=${masked}`]] as const;

test('MCP pairs come from both evaluations of the same project and the two process-only inline documents', async () => {
  const id = 'fixture-shared-client';
  const [launch, service, launchOnly, serviceOnly] = ['launch', 'service', 'launch-inline', 'service-inline']
    .map((actor) => `test-value-0000-${actor}-mcp+/=&`);
  const launchInline = oauth('fixture-launch-inline', launchOnly!);
  const scene = openCodeConfigurationScene({ written: oauth(id, '{env:PAIR_INPUT}'), report: (root) => [
    { type: 'document', path: join(root, 'home', 'launch-only.json'), info: oauth('fixture-launch-file', launch!) },
    ...openCodeProjectReport(oauth(id, launch!))(root), { type: 'document', info: launchInline },
  ], env: { PAIR_INPUT: launch!, OPENCODE_CONFIG: '../home/launch-only.json', OPENCODE_CONFIG_CONTENT: JSON.stringify(launchInline) },
  files: { 'home/launch-only.json': JSON.stringify(oauth('fixture-launch-file', '{env:PAIR_INPUT}')),
    [servicePath]: serviceFile({ PAIR_INPUT: service!, OPENCODE_CONFIG: '', OPENCODE_CONFIG_CONTENT: JSON.stringify(oauth('fixture-service-inline', serviceOnly!)) }) } });
  await expectFreshToolResults(scene, [...requests(id, launch!), ...requests(id, service!), ...requests('fixture-launch-inline', launchOnly!),
    ...requests('fixture-service-inline', serviceOnly!), ...requests('fixture-launch-file', launch!),
    visible(mcpBasic('fixture-launch-file', service!)), visible(mcpBasic('fixture-launch-inline', service!)), visible('ordinary authorization text')]);
});

const formAndLsp = (name: string, value: string) => ({
  formatter: { [name]: { command: ['fixture-formatter'], extensions: ['.test'], environment: { GITHUB_TOKEN: `format-${value}`, NODE_ENV: 'production' } } },
  lsp: { [name]: { command: ['fixture-lsp'], extensions: ['.test'], env: { GITHUB_TOKEN: `lsp-${value}`, NODE_ENV: 'development' } } },
});
const ordinaryFields = (key: string) => ({ provider: { fixture: { options: { apiKey: key } } } });

test('ordinary fields and both documented tool maps use the effective shared and process-only documents', async () => {
  const launchOnly = 'test-value-0000-launch-only-field';
  const launchInline = { ...formAndLsp('launch-only', launchOnly), ...ordinaryFields(launchOnly + '-scalar') };
  const serviceInline = { ...formAndLsp('service-only', 'test-value-0000-inline-{env:TOOL_TAIL}'), ...ordinaryFields('test-value-0000-service-{env:TOOL_TAIL}') };
  const scene = openCodeConfigurationScene({ written: { ...formAndLsp('shared', 'test-value-0000-{env:TOOL_TAIL}'),
    ...ordinaryFields('test-value-0000-ordinary-{env:TOOL_TAIL}') }, report: (root) => [
    ...openCodeProjectReport({ ...formAndLsp('shared', 'test-value-0000-lch'), ...ordinaryFields('test-value-0000-ordinary-lch') })(root),
    { type: 'document', info: launchInline },
  ], env: { TOOL_TAIL: 'lch', OPENCODE_CONFIG_CONTENT: JSON.stringify(launchInline) },
  files: { [servicePath]: serviceFile({ TOOL_TAIL: 'svc', OPENCODE_CONFIG_CONTENT: JSON.stringify(serviceInline) }) } });
  const controls = ['production', 'development', 'ordinary table output', 'format-test-value-0000-missing'];
  await expectFreshToolResults(scene, [hidden('test-value-0000-ordinary-lch'), hidden('test-value-0000-ordinary-svc'),
    hidden(launchOnly + '-scalar'), hidden('test-value-0000-service-svc'),
    ...['format-', 'lsp-'].flatMap((prefix) => [hidden(prefix + launchOnly), hidden(prefix + 'test-value-0000-lch'),
      hidden(prefix + 'test-value-0000-svc'), hidden(prefix + 'test-value-0000-inline-svc')]),
    ...controls.map(visible)]);
});

test('the service-only WebSocket and HTTP pairs follow its own merged environment', async () => {
  const [launchHttp, launchWs, serviceHttp, serviceWs, fallback] = ['launch-http', 'launch-ws', 'service-http', 'service-ws', 'fallback']
    .map((actor) => `test-value-0000-${actor}-proxy`);
  const proxy = (id: string, password: string) => `http://${id}:${password}@proxy.example:3128/`;
  const query = 'http://proxy.example:3128/?token_format=plaintext';
  const scene = openCodeConfigurationScene({ written: {}, report: openCodeProjectReport({}), env: {
    http_proxy: proxy('launch-http', launchHttp!), WSS_PROXY: proxy('launch-ws', launchWs!), WS_PROXY: query,
  }, files: { [servicePath]: serviceFile({ http_proxy: proxy('service-http', serviceHttp!),
    wss_proxy: proxy('unused-lower', fallback!), WSS_PROXY: proxy('service-ws', serviceWs!), WS_PROXY: query }) } });
  const encoded = (id: string, password: string) => [mcpBasic(id, password), `Basic ${masked}`] as const;
  await expectFreshToolResults(scene, [encoded('launch-http', launchHttp!), encoded('launch-ws', launchWs!),
    encoded('service-http', serviceHttp!), encoded('service-ws', serviceWs!), hidden(serviceWs!),
    visible(mcpBasic('unused-lower', fallback!)), visible(mcpBasic('launch-ws', serviceWs!)), visible(query), visible('The format is plaintext.')]);
});

test('the service reads its secure-storage file and connection settings alongside the launch stores', async () => {
  const claude = (configDir: string, provider = 'claude-agent') => ({ providers: { [provider]: { settings: { configDir } } } });
  const scene = openCodeConfigurationScene({ written: claude('{env:CLAUDE_ACCOUNT_PATH}', '{env:FIXTURE_PROVIDER_NAME}'),
    report: openCodeProjectReport(claude('../launch-account')), env: { CLAUDE_CONFIG_DIR: '../launch-parent',
      CLAUDE_ACCOUNT_PATH: '../launch-account', FIXTURE_PROVIDER_NAME: 'claude-agent', OPENCODE_CONFIG_CONTENT: '{}' } });
  const token = (label: string) => `test-value-0000-${label}-claude`;
  const store = (label: string) => JSON.stringify({ trustedDeviceToken: token(label) });
  const settings = (label: string) => JSON.stringify({ env: { GITHUB_TOKEN: token(label), NODE_ENV: 'production' } });
  writeSceneFiles(scene, { [servicePath]: serviceFile({ CLAUDE_CONFIG_DIR: 'service-parent', CLAUDE_ACCOUNT_PATH: 'shared-account',
    CLAUDE_SECURESTORAGE_CONFIG_DIR: join(scene.home, 'service-secure'), OPENCODE_CONFIG_CONTENT: JSON.stringify(claude('inline-account')) }),
    'launch-parent/.credentials.json': store('parent'), 'launch-account/.credentials.json': store('launch-account'),
    'home/service-secure/.credentials.json': store('service-secure'), 'home/service-secure/settings.json': settings('unused-settings'),
    'home/service-parent/.credentials.json': store('service-parent'), 'home/service-parent/settings.json': settings('service-parent-settings'),
    'home/shared-account/.credentials.json': store('service-shared'), 'home/shared-account/settings.json': settings('service-shared-settings'),
    'home/inline-account/settings.json': settings('service-inline-settings') });
  await expectFreshToolResults(scene, [
    ...['parent', 'launch-account', 'service-secure', 'service-parent', 'service-shared',
      'service-parent-settings', 'service-shared-settings', 'service-inline-settings']
      .map((label) => hidden(token(label))),
    visible(token('unused-settings')), visible('production'),
  ]);
});

test('service-only mixed provider sections choose the native entry in both file orders', async () => {
  const scene = openCodeConfigurationScene({ written: ordinaryFields('test-value-0000-launch-native-control'),
    report: openCodeProjectReport(ordinaryFields('test-value-0000-launch-native-control')), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  const file = (id: string, nativeFirst: boolean) => {
    const legacy = { provider: { [id]: { options: { apiKey: `test-value-0000-losing-${id}` } } } };
    const native = { providers: { [id]: { settings: { apiKey: `test-value-0000-selected-${id}` } } } };
    return JSON.stringify(nativeFirst ? { ...native, ...legacy } : { ...legacy, ...native });
  };
  writeSceneFiles(scene, { [servicePath]: serviceFile({}), 'home/opencode.json': file('az', true),
    'home/.opencode/opencode.json': file('vz', false) });
  await expectFreshToolResults(scene, [hidden('test-value-0000-launch-native-control'),
    ...['az', 'vz'].flatMap((id) => [hidden(`test-value-0000-selected-${id}`), visible(`test-value-0000-losing-${id}`)])]);
});

test('absolute OPENCODE_CONFIG_DIR selects both the service record and its project overlays', async () => {
  const key = 'test-value-0000-custom-root-password';
  const value = 'test-value-0000-custom-root-overlay';
  const control = 'ordinary custom-root overlay text';
  const scene = openCodeConfigurationScene({ written: {}, report: openCodeProjectReport({}), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  writeSceneFiles(scene, {
    'custom/service.json': JSON.stringify({ password: key, env: {} }),
    'custom/project/fixture/opencode.json': JSON.stringify(ordinaryFields(value)),
    'home/.config/opencode/project/fixture/opencode.json': JSON.stringify(ordinaryFields(control)),
  });
  await expectFreshToolResults({ ...scene, env: { ...scene.env, OPENCODE_CONFIG_DIR: join(scene.root, 'custom') } },
    [hidden(key), hidden(value), visible(control)]);
});

test('recorded service discovery uses both merged and startup homes for relative files', async () => {
  const current = 'test-value-0000-merged-home';
  const original = 'test-value-0000-startup-home';
  const decoy = 'ordinary value from an unrelated config';
  const scene = openCodeConfigurationScene({ written: {}, report: openCodeProjectReport({}), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  writeSceneFiles(scene, {
    [servicePath]: serviceFile({ HOME: join(scene.root, 'service-home'), OPENCODE_CONFIG: 'alternate.json' }),
    'service-home/alternate.json': JSON.stringify(ordinaryFields(current)),
    'home/alternate.json': JSON.stringify(ordinaryFields(original)),
    'proj/alternate.json': JSON.stringify(ordinaryFields(decoy)),
  });
  await expectFreshToolResults({ ...scene, env: { ...scene.env, XDG_CONFIG_HOME: join(scene.home, '.config') } },
    [hidden(current), hidden(original), visible(decoy)]);
});

test('service-only provider designations leave the launch value ordinary', async () => {
  const label = 'ordinary build label for the launch';
  const name = 'FIXTURE_ACCESS';
  const key = 'test-value-0000-scoped-service-designation';
  const sharedLaunch = 'test-value-0000-shared-launch-designation';
  const sharedService = 'test-value-0000-shared-service-designation';
  const written = { providers: { shared: { env: ['SHARED_ACCESS'] } } };
  const scene = openCodeConfigurationScene({ written, report: openCodeProjectReport(written),
    env: { [name]: label, SHARED_ACCESS: sharedLaunch, OPENCODE_CONFIG_CONTENT: '{}' },
    files: { [servicePath]: serviceFile({ [name]: key, SHARED_ACCESS: sharedService, OPENCODE_CONFIG_CONTENT:
      JSON.stringify({ providers: { isolated: { env: [name] } } }) }) } });
  await expectFreshToolResults(scene, [hidden(key), visible(label), hidden(sharedLaunch), hidden(sharedService)]);
});
