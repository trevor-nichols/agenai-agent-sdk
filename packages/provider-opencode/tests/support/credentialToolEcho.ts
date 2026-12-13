import assert from 'node:assert/strict';

import type { OpenCodeRecordedEvent } from '../../src/testing/index.js';
import { collectOpenCodeTurn, ofType, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn,
  type OpenCodeHarness } from './harness.js';

const CALL = 'call_credential_echo';

function toolEcho(parts: readonly string[], index: number): OpenCodeRecordedEvent[] {
  const ids = { id: `${CALL}_${index}`, sessionID: OPENCODE_TEST_SESSION, assistantMessageID: `msg_credential_echo_${index}` };
  return [
    { event: { type: 'session.tool.input.started', data: { ...ids, name: 'bash' } } },
    { event: { type: 'session.tool.called', data: { ...ids, input: { command: 'Show the example' }, executed: true } } },
    { event: { type: 'session.tool.success', data: { ...ids, content: parts.map((text) => ({ type: 'text', text })),
      executed: true, metadata: {} } } },
  ];
}

export const credentialToolEchoes = (results: readonly (readonly string[])[]) => openCodeSyntheticTurn(results.flatMap(toolEcho));
export const credentialToolEcho = (parts: readonly string[]) => credentialToolEchoes([parts]);

export async function readCredentialToolEchoes(harness: Pick<OpenCodeHarness, 'createSession'>, directory?: string) {
  const { events } = await collectOpenCodeTurn(await harness.createSession(undefined, directory), openCodeTurn('Show the example.'));
  assert.deepEqual(ofType(events, 'turn.completed').map(({ payload }) => payload.outcome), ['completed']);
  const outputs = new Map<string, string>();
  for (const event of ofType(events, 'content.delta')) {
    const id = event.providerRefs?.itemId;
    if (id?.startsWith(CALL)) outputs.set(id, (outputs.get(id) ?? '') + event.payload.delta);
  }
  return [...outputs.values()];
}

export const readCredentialToolEcho = async (harness: OpenCodeHarness, directory?: string) =>
  (await readCredentialToolEchoes(harness, directory)).join('');
