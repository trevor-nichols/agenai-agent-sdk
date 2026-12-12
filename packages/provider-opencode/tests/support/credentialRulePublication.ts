import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after } from 'node:test';

import type { OpenCodeRecordedEvent } from '../../src/testing/index.js';
import { createOpenCodeAttachHarness } from './attachHarness.js';
import { openCodeConfigurationScene, openCodeProjectReport } from './configurationScene.js';
import { logCredentialComparisons } from './credentialCaseLog.js';
import { claimOracle, type D56Claim } from './d56Oracle.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration,
  openCodeSyntheticTurn, openCodeTurn } from './harness.js';

export type Document = Readonly<Record<string, unknown>>;
export type Fixture = Readonly<{
  effective: Document;
  authored?: Document;
  env?: Readonly<Record<string, string>>;
  files?: Readonly<Record<string, string>>;
  projectBytes?: Readonly<Record<string, Uint8Array>>;
  declared?: readonly string[];
  mode?: 'spawn' | 'attach';
}>;

let completedTurns = 0;
let comparisons = 0;
after(() => {
  process.stdout.write(`${completedTurns} completed turns, ${comparisons} public output comparisons\n`);
});

export async function verify(fixture: Fixture, probes: readonly string[], claims: readonly D56Claim[]) {
  const { effective, authored = effective, mode = 'spawn', files, declared, env } = fixture;
  const scene = openCodeConfigurationScene({ written: authored, report: openCodeProjectReport(effective), files,
    env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', ...env } });
  const frames = probes.flatMap((text, index): OpenCodeRecordedEvent[] => {
    const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_cred_rules_' + index, ordinal: 0 };
    const middle = Math.ceil(text.length / 2);
    return [
      { event: { type: 'session.text.started', data } },
      { event: { type: 'session.text.delta', data: { ...data, delta: text.slice(0, middle) } } },
      { event: { type: 'session.text.delta', data: { ...data, delta: text.slice(middle) } } },
      { event: { type: 'session.text.ended', data: { ...data, text } } },
    ];
  });
  assert.ok(Array.isArray(scene.report));
  const scenario = { config: scene.report, events: [openCodeSyntheticTurn(frames)] };
  try {
    for (const [path, bytes] of Object.entries(fixture.projectBytes ?? {})) writeFileSync(join(scene.project, path), bytes);
    const hostPath = env?.CLAUDE_CODE_HOST_CREDS_FILE;
    const launchEnv = hostPath?.startsWith('${root}/')
      ? { ...scene.env, CLAUDE_CODE_HOST_CREDS_FILE: hostPath.replace('${root}', scene.root) } : scene.env;
    if (hostPath?.startsWith('${root}/')) chmodSync(launchEnv.CLAUDE_CODE_HOST_CREDS_FILE!, 0o600);
    const harness = mode === 'attach' ? await createOpenCodeAttachHarness(scenario)
      : await createOpenCodeHarness(scenario, { driverConfiguration: { credentials: 'harness-login', env: launchEnv },
        options: { extraSecretValues: declared } });
    try {
      const session = await harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: scene.project,
        configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined });
      try {
        const { events } = await collectOpenCodeTurn(session, openCodeTurn('Show the examples.'));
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
        assert.equal(outputs.size, probes.length);
        const actual = [...outputs.values()];
        for (const [index, probe] of probes.entries()) assert.equal(actual[index], claimOracle([probe], claims), JSON.stringify(probe));
        logCredentialComparisons(probes, actual, probes.map((probe) => Math.ceil(probe.length / 2)));
        completedTurns += 1;
        comparisons += probes.length;
      } finally {
        await session.close({ reason: 'shutdown' });
      }
    } finally {
      await harness.dispose();
    }
  } finally {
    scene.dispose();
  }
}

export const fromProvider = (apiKey: string): Document => ({ provider: { fixture: { options: { apiKey } } } });
export const fromMcp = (url: string): Document => ({ mcp: { servers: { fixture: { type: 'remote', url } } } });
export const shellRef = '${TEST_VALUE_0000}';
