import test from 'node:test';

import { openCodeConfigurationScene, openCodeProjectReport } from './support/configurationScene.js';
import { expectFreshToolResults, masked, writeSceneFiles } from './support/processCredentialScene.js';

const ordinary = 'ordinary-edit-map-directory';
const component = 'test-value-0000-edit-map-component';
const provider = (apiKey: string) => ({ providers: { fixture: { settings: { apiKey, label: ordinary } } } });

function project(source: string, apiKey: string, env: Readonly<Record<string, string>>,
  files: Readonly<Record<string, string>> = {}) {
  const report = provider(apiKey);
  const scene = openCodeConfigurationScene({ written: report, report: openCodeProjectReport(report),
    env: { OPENCODE_CONFIG_CONTENT: '{}', ...env }, files });
  writeSceneFiles(scene, { 'proj/opencode.json': source });
  return scene;
}

test('a generated opening delimiter preserves the authored key body in a fresh tool result', async () => {
  const key = 'test-value-0000-generated-delimiter';
  const spelling = key.replace('delimiter', 'd\\u0065limiter');
  const source = JSON.stringify(provider(key)).replace('"' + key, '{env:KEY_DELIMITER}' + spelling);
  await expectFreshToolResults(project(source, key, { KEY_DELIMITER: '"' }),
    [[source, source.replace(spelling, masked)], [key, masked], [ordinary, ordinary]]);
});

test('a generated credential field preserves the independent file component', async () => {
  const prefix = 'fixture-long-prefix-for-structural-edit-provider-key-0000000000000000-';
  const assembled = prefix + component;
  const source = JSON.stringify(provider(assembled))
    .replace('"apiKey":"' + assembled, '{env:KEY_MEMBER}{file:./fixture-token}');
  await expectFreshToolResults(project(source, assembled, { KEY_MEMBER: '"apiKey":"' + prefix },
    { 'proj/fixture-token': component }), [[assembled, masked], [`file contained ${component}.`, `file contained ${masked}.`],
    [ordinary, ordinary]]);
});

test('an environment fragment selecting a file is visible beside its masked contents', async () => {
  // The two passes do not recursively substitute an expression with nested braces.
  const source = JSON.stringify(provider('{env:FILE_PREFIX}{env:DIRECTORY}/fixture-token}'));
  await expectFreshToolResults(project(source, component, { FILE_PREFIX: '{file:./', DIRECTORY: ordinary },
    { [`proj/${ordinary}/fixture-token`]: component }),
  [[`directory: ${ordinary}. file contained ${component}.`, `directory: ${ordinary}. file contained ${masked}.`]]);
});

test('inline bootstrap protects the accepted credential and leaves a substituted comment visible', async () => {
  const source = `{
  // {env:INLINE_LAYOUT}
  "providers": {"fixture": {"settings": {"apiKey": "${ordinary}"}}},
  // */
  "formatter": {"fixture": {"environment": {"GITHUB_TOKEN": "${component}"}}}
}`;
  const scene = openCodeConfigurationScene({ written: {}, report: () => [],
    env: { OPENCODE_CONFIG_CONTENT: source, INLINE_LAYOUT: '\n/*' } });
  await expectFreshToolResults(scene, [[ordinary, ordinary], [component, masked]]);
});
