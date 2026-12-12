import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { OpenCodeRecordedEvent } from '../../src/testing/index.js';
import { createOpenCodeHeldStream } from '../../src/node/credentialStream.js';
import { createOpenCodeAttachHarness } from './attachHarness.js';
import { openCodeGuardAfter } from './configurationScene.js';
import { logCredentialComparisons } from './credentialCaseLog.js';
import { credentialSourceFixtures, type CredentialFixture, type CredentialPlant, type Source } from './credentialSourceFixtures.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, runOpenCodeTurn } from './harness.js';
import { openCodeHostFiles } from './hostPaths.js';

function nativeParts(texts: readonly string[]): OpenCodeRecordedEvent[] {
  return texts.flatMap((text, ordinal) => {
    const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: `msg_source_${ordinal}`, ordinal: 0 };
    const cut = Math.ceil(text.length / 2);
    return [
      { event: { type: 'session.text.started', data } },
      { event: { type: 'session.text.delta', data: { ...data, delta: text.slice(0, cut) } } },
      { event: { type: 'session.text.delta', data: { ...data, delta: text.slice(cut) } } },
      { event: { type: 'session.text.ended', data: { ...data, text } } },
    ];
  });
}

async function withFixture<T>(source: Source, plant: CredentialPlant,
  run: (fixture: CredentialFixture, scene: Parameters<typeof openCodeGuardAfter>[0]) => Promise<T>): Promise<T> {
  const plantSource: (plant: CredentialPlant) => CredentialFixture = credentialSourceFixtures[source];
  const fixture = plantSource(plant);
  const root = mkdtempSync(join(tmpdir(), 'opencode-source-matrix-'));
  const [home, work] = [join(root, 'home'), join(root, 'work')];
  const removeHost = openCodeHostFiles(fixture.host ?? {});
  try {
    mkdirSync(home);
    mkdirSync(work);
    for (const [name, text] of Object.entries(fixture.files ?? {})) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
      AWS_EC2_METADATA_DISABLED: 'true', ...fixture.env };
    return await run(fixture, { project: work, env, report: fixture.scenario?.config ?? [],
      providers: fixture.scenario?.providers ?? { data: [] } });
  } finally {
    removeHost();
    rmSync(root, { recursive: true, force: true });
  }
}

export async function publish(source: Source, plant: CredentialPlant, texts: readonly string[]): Promise<readonly string[]> {
  return withFixture(source, plant, async (fixture, scene) => {
    const scenario = { ...fixture.scenario, events: [openCodeSyntheticTurn(nativeParts(texts))] };
    const harness = fixture.password === undefined
      ? await createOpenCodeHarness(scenario, { driverConfiguration: {
        credentials: fixture.credentials ?? 'harness-login',
        env: scene.env,
      }, options: { extraSecretValues: fixture.declared } })
      : await createOpenCodeAttachHarness(scenario, { password: fixture.password });
    try {
      const events = await runOpenCodeTurn(await harness.createSession(undefined, scene.project), openCodeTurn('Show the example.'));
      assert.deepEqual(events.flatMap((event) => event.type === 'turn.completed' ? [event.payload.outcome] : []), ['completed']);
      assert.equal(events.some((event) => event.type === 'runtime.warning' && event.payload.code === 'opencode_credential_read_late'), false);
      const outputs = new Map<string, string>();
      for (const event of events) {
        if (event.type === 'item.started' && event.payload.itemKind === 'assistant_message') outputs.set(event.payload.itemId, '');
        if (event.type === 'content.delta' && event.payload.streamKind === 'assistant_text') {
          const { itemId, delta } = event.payload;
          outputs.set(itemId, (outputs.get(itemId) ?? '') + delta);
        }
      }
      const actual = [...outputs.values()];
      logCredentialComparisons(texts, actual, texts.map((text) => Math.ceil(text.length / 2)));
      return actual;
    } finally {
      await harness.dispose();
    }
  });
}

/** Run the same credential reads and two-part stream without starting the scripted server each time. */
export const publishFromGuard = (source: Source, plant: CredentialPlant, texts: readonly string[]) =>
  withFixture(source, plant, async (fixture, scene) => {
    const guard = await openCodeGuardAfter(scene, fixture.password === undefined ? 'spawn' : 'attach', scene.env, undefined, fixture);
    try {
      return texts.map((text) => {
        const stream = createOpenCodeHeldStream();
        const cut = Math.ceil(text.length / 2);
        return guard.join([guard.hold(stream, text.slice(0, cut)), guard.hold(stream, text.slice(cut)),
          guard.settle(stream), guard.end(stream)]).text;
      });
    } finally {
      guard.dispose();
    }
  });
