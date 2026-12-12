// ------------------------------------------------------------------------------------------------
//                credentialFieldPlants.ts - A key planted at the ends of native strings the provider publishes (D56, checklist 6)
// ------------------------------------------------------------------------------------------------
// The key's prefix ending a string and its suffix starting one, at every length, planted in native-turn's Bash command and
// Claude's suggested rule, and in its Write's content and Edit's old text; what the turn published outside its deltas,
// and its file-change streams (tests/credentialFields.test.ts, tests/credentialFieldDiffs.test.ts).

import type test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { approve, openTestInstance, openTestSession, runTestTurn } from './harness.js';
import { editedRecording } from './recordings.js';
import { CREDENTIAL } from './routes.js';

export const NESTED = 'FAKE-PLANTED';
export const VALUES = [CREDENTIAL, NESTED];

/** The key's prefix ending a string, and its suffix starting one, at every length. */
export const PLANTS = [
  ...Array.from({ length: CREDENTIAL.length }, (_, index) => ({ shape: `prefix ${index + 1}`, around: (value: string, text: string) => `${text}${value.slice(0, index + 1)}` })),
  ...Array.from({ length: CREDENTIAL.length }, (_, index) => ({ shape: `suffix ${index}`, around: (value: string, text: string) => `${value.slice(index)} ${text}` })),
];

/** native-turn's permission-checked Bash call (its tool_use, Claude's prompt and the recorded reply) with `command`, and Claude's suggested `rule`. */
export const bash = (command: string, rule: string) => editedRecording('native-turn', (events) => {
  const input = { command, description: 'Run the check' };
  events[33]!.message.message.content[0].input = input;
  Object.assign(events[35]!, { input });
  events[35]!.options.suggestions[0].rules[0].ruleContent = rule;
  Object.assign(events[36]!.reply, { updatedInput: input });
});

/** native-turn's Write (tool_use, prompt, reply and result) with `content`, and its Edit (tool_use and result) of `old`. */
export const files = (content: string, old: string) => editedRecording('native-turn', (events) => {
  for (const input of [events[53]!.message.message.content[0].input, events[55]!.input, events[56]!.reply.updatedInput]) input.content = content;
  events[60]!.message.tool_use_result.content = content;
  events[88]!.message.message.content[0].input.old_string = old;
  Object.assign(events[92]!.message.tool_use_result, { oldString: old, originalFile: old });
  events[92]!.message.tool_use_result.structuredPatch[0].lines[0] = `-${old}`;
});

/** Every string the turn published outside stream deltas. */
export function fields(events: readonly AgentEvent[]): readonly string[] {
  const found: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === 'string') found.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  for (const event of events) if (event.type !== 'content.delta') walk(event);
  return found;
}

/** Each item's file-change stream as the application assembles it. */
export function fileStreams(events: readonly AgentEvent[]): readonly string[] {
  const streams = new Map<string, string>();
  for (const event of events) {
    const payload = event.payload as { itemId?: string; streamKind?: string; delta?: string };
    if (event.type === 'content.delta' && payload.streamKind === 'file_change_output') streams.set(payload.itemId!, (streams.get(payload.itemId!) ?? '') + payload.delta);
  }
  return [...streams.values()];
}

export async function run(t: test.TestContext, fixture: ReturnType<typeof bash>): Promise<readonly AgentEvent[]> {
  const { instance, directory } = await openTestInstance(t, [fixture], { credentials: { apiKey: CREDENTIAL }, extraSecretValues: [NESTED] });
  const { session } = await openTestSession(instance, directory);
  const { events } = await runTestTurn(session as never, 'Go.', approve('allow-once'), 'turn-1');
  await session.close({ reason: 'shutdown' });
  return events;
}
