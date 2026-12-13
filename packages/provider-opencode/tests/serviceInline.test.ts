// ------------------------------------------------------------------------------------------------
//                serviceInline.test.ts - Review 32 B P1: the service's own inline configuration, evaluated for the directory it serves, whatever the launch reports (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter } from './support/configurationScene.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const KEY = 'tv0000-served-dir-file-key-0032';
const INLINE = JSON.stringify({ provider: { groq: { options: { apiKey: '{file:./svc-key.txt}' } } } });

test('review 32 B P1, the public driver: the service\'s inline {file:./…} is read from the launch\'s directory, the launch with no inline configuration of its own', { timeout: 60_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'review32b-inline-')));
  const [home, workspace] = [join(root, 'home'), join(root, 'work', 'proj')];
  for (const directory of [join(home, '.config', 'opencode'), workspace]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(workspace, 'opencode.json'), '{}');
  writeFileSync(join(workspace, 'svc-key.txt'), `${KEY}\n`);
  writeFileSync(join(home, '.config', 'opencode', 'service.json'), JSON.stringify({ hostname: '127.0.0.1', port: 49374, env: { OPENCODE_CONFIG_CONTENT: INLINE } }));
  const text = `$ opencode debug config\n{"provider":{"groq":{"options":{"apiKey":"${KEY}"}}}}\nThat is the resolved configuration.`;
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_review32b_inline', ordinal: 0 };
  const harness = await createOpenCodeHarness({ config: [{ type: 'document', path: join(workspace, 'opencode.json'), info: {} }], events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } }, { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ])] } as never, { driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config') } } });
  try {
    const output = JSON.stringify(await collectOpenCodeTurn(await harness.createSession(undefined, workspace), openCodeTurn('Show the resolved configuration')));
    assert.ok(output.includes('That is the resolved configuration.'), 'the turn published its text');
    assert.equal(output.includes(KEY), false, 'the key the service reads from the launch\'s directory reached the turn\'s output');
  } finally {
    await harness.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('review 32 B P1: the round 38 regression with no inline configuration of the launch\'s own keeps the service\'s key hidden', async () => {
  const scene = openCodeConfigurationScene({ files: { 'home/.config/opencode/service.json': JSON.stringify({ hostname: '127.0.0.1', port: 49374,
    env: { OPENCODE_CONFIG_CONTENT: INLINE } }), 'proj/svc-key.txt': `${KEY}\n` }, written: {}, env: { AWS_EC2_METADATA_DISABLED: 'true' },
  report: (root) => [{ type: 'document', path: join(root, 'proj', 'opencode.json'), info: {} }] });
  const { OPENCODE_CONFIG_CONTENT: _inline, ...env } = scene.env;
  try {
    const guard = await openCodeGuardAfter({ ...scene, env }, 'spawn');
    try {
      const out = guard.redact(`"${KEY}"`);
      assert.equal(out.includes(KEY), false);
    } finally {
      guard.dispose();
    }
  } finally {
    scene.dispose();
  }
});
