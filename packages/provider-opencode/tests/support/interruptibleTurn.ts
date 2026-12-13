// ------------------------------------------------------------------------------------------------
//                interruptibleTurn.ts - A turn OpenCode ends only once interrupted, started and held, for close tests - Dependencies: harness
// ------------------------------------------------------------------------------------------------

import type { OpenCodeRecordedEvent } from '../../src/testing/index.js';
import { OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './harness.js';

/** What a close or disposal settled with: `closed`, or its failure's reason code (else message). */
export const settle = (work: unknown) => Promise.resolve(work).then(() => 'closed', (error: { reasonCode?: string; message?: string }) => error.reasonCode ?? error.message);

/** A turn OpenCode ends only once interrupted. */
export const interruptible = (message: string, body: readonly OpenCodeRecordedEvent[] = []) => [[...openCodeSyntheticTurn(body, message).slice(0, -1),
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: OPENCODE_TEST_SESSION } } }]];

/** Starts a turn on `session` and returns its outputs once it has started. */
export async function started(session: { startTurn(input: unknown): { outputs: AsyncIterable<unknown> } }, ...input: Parameters<typeof openCodeTurn>) {
  const outputs = session.startTurn(openCodeTurn(...input)).outputs[Symbol.asyncIterator]();
  for (let step = await outputs.next(); !step.done; step = await outputs.next()) {
    if ((step.value as { event?: { type?: string } }).event?.type === 'turn.started') break;
  }
  return outputs;
}
