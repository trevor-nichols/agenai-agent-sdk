// ------------------------------------------------------------------------------------------------
//                serviceDiscovery.test.ts - What OpenCode's background service loads for the launch's directory and its home, in its own environment (item 6, review 31 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter } from './support/configurationScene.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const SERVICE = 'home/.config/opencode/service.json';
const service = (env: Readonly<Record<string, string>>) => JSON.stringify({ hostname: '127.0.0.1', port: 49374, env });
const designation = (variable: string) => JSON.stringify({ provider: { openai: { options: { apiKey: `{env:${variable}}` } } } });

/** A turn printing the service record, the launch reporting `where` (a file under a root holding `home/`) for `project`. */
async function published(where: string, project: string, launchEnv: Readonly<Record<string, string>>) {
  const KEY = 'tv0000-svc-only-openai-alt-0031';
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-service-project-')));
  const [home, workspace, file] = [join(root, 'home'), join(root, project), join(root, where)];
  for (const directory of [join(home, '.config', 'opencode'), workspace, dirname(file)]) mkdirSync(directory, { recursive: true });
  writeFileSync(file, designation('OPENAI_ALT'));
  const record = JSON.stringify({ hostname: '127.0.0.1', port: 49374, env: { OPENAI_ALT: KEY } }, null, 2);
  writeFileSync(join(home, '.config', 'opencode', 'service.json'), record);
  const text = `$ cat ~/.config/opencode/service.json\n${record}\nThat is the background service's record.`;
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_service_project', ordinal: 0 };
  const reported = { provider: { openai: { options: { apiKey: launchEnv.OPENAI_ALT ?? '' } } } };
  const harness = await createOpenCodeHarness({ config: [{ type: 'document', path: file, info: reported }], events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } }, { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ])] } as never, { driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...launchEnv } } });
  try {
    const output = JSON.stringify(await collectOpenCodeTurn(await harness.createSession(undefined, workspace), openCodeTurn('Show the background service record')));
    assert.ok(output.includes("That is the background service's record."), 'the turn published its text');
    return output.includes(KEY);
  } finally {
    await harness.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}

for (const [label, where, project, launchEnv] of [
  ['the global configuration', 'home/.config/opencode/opencode.json', 'work/proj', {}],
  ['the project\'s opencode.json', 'work/proj/opencode.json', 'work/proj', {}],
  ['the project\'s .opencode/opencode.json', 'work/proj/.opencode/opencode.json', 'work/proj', {}],
  ['the home\'s .opencode/opencode.json, the project under the home', 'home/.opencode/opencode.json', 'home/code/proj', {}],
  ['the project\'s opencode.json, the launch holding another value', 'work/proj/opencode.json', 'work/proj', { OPENAI_ALT: 'tv0000-launch-openai-alt-0031' }],
] as const) {
  test(`review31BServiceProject: ${label} designates OPENAI_ALT, which the service's env sets: never in a turn's output`, { timeout: 60_000 }, async () => {
    assert.equal(await published(where, project, launchEnv), false);
  });
}

/** Which of `secrets` the guard shows after a spawned launch whose root holds `files`, its project at `proj/` (its `opencode.json` `written`). */
async function shown(files: Readonly<Record<string, string>>, secrets: Readonly<Record<string, string>>, env: Readonly<Record<string, string>> = {},
  written?: Readonly<Record<string, unknown>>) {
  const scene = openCodeConfigurationScene({ files, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', ...env }, ...(written ? { written } : {}),
    report: (root) => [...(files['home/.config/opencode/opencode.json'] ? [{ type: 'document', path: join(root, 'home/.config/opencode/opencode.json'), info: {} }] : []),
      { type: 'document', path: join(root, 'proj', 'opencode.json'), info: written ?? {} }, { type: 'document', info: {} }] });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    try {
      const out = guard.redact(Object.values(secrets).map((value) => `"${value}"`).join('\n'));
      return { leaked: Object.entries(secrets).filter(([, value]) => out.includes(value)).map(([name]) => name), protection: guard.protection() };
    } finally {
      guard.dispose();
    }
  } finally {
    scene.dispose();
  }
}

test('review31BServiceDirectory: for the launch\'s directory the service resolves its inline {file:./…} there, and every document the launch loaded against its env', async () => {
  const cases = [
    shown({ [SERVICE]: service({ OPENAI_ALT: 'tv0000-svc-value-openai-0031' }), 'home/.config/opencode/opencode.json': designation('OPENAI_ALT') },
      { service: 'tv0000-svc-value-openai-0031', launch: 'tv0000-launch-value-openai-0031' }, { OPENAI_ALT: 'tv0000-launch-value-openai-0031' }),
    shown({ [SERVICE]: service({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { groq: { options: { apiKey: '{file:./svc-key.txt}' } } } }) }),
      'proj/svc-key.txt': 'tv0000-project-dir-file-key-031\n' }, { project: 'tv0000-project-dir-file-key-031' }),
    shown({ [SERVICE]: service({ OPENAI_ALT: 'tv0000-svc-only-project-0031' }) }, { service: 'tv0000-svc-only-project-0031' }, {},
      JSON.parse(designation('OPENAI_ALT'))),
    // A baseURL's variable is a secret as its name says (item 6), for the service as for the launch: here it says so.
    shown({ [SERVICE]: service({ GATEWAY_API_KEY: 'tv0000-svc-only-baseurl-0031' }) }, { service: 'tv0000-svc-only-baseurl-0031' }, {},
      { provider: { gw: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'https://gw.invalid/v1?k=${GATEWAY_API_KEY}' } } } }),
  ];
  for (const result of await Promise.all(cases)) assert.deepEqual(result.leaked, []);
});

test('the instance the service serves for its own home: a home file and a project overlay the launch never loaded resolve against its env', async () => {
  const result = await shown({ [SERVICE]: service({ SVC_HOME_ALT: 'tv0000-svc-home-file-0031', SVC_OVERLAY_ALT: 'tv0000-svc-overlay-0031' }),
    'home/opencode.json': designation('SVC_HOME_ALT'), 'home/.config/opencode/project/a1b2c3/opencode.json': designation('SVC_OVERLAY_ALT') },
  { home: 'tv0000-svc-home-file-0031', overlay: 'tv0000-svc-overlay-0031' });
  assert.deepEqual(result.leaked, []);
});

test('a background service already running, which the provider did not start, runs in an environment it cannot know: protection partial', async () => {
  const result = await shown({ 'home/.local/state/opencode/service.json': JSON.stringify({ password: 'tv0000-svc-running-password-31' }) }, {});
  assert.deepEqual(result.protection, { status: 'incomplete', reasons: ['ambient_credentials_untraced'] });
});
