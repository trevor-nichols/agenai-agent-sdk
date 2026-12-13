// ------------------------------------------------------------------------------------------------
//                program.ts - The public driver actions a recording implies, derived from its client events
// ------------------------------------------------------------------------------------------------
// A recorded prompt starts a turn, or steers the running one when it arrives before any result since
// that turn began. A steer follows the answer to the turn's latest earlier prompt (or the turn start);
// a recorded interrupt replaces the answer to the prompt that was open. Mode, model and effort changes
// recorded before the first prompt are configuration selections. Structured output follows the
// recorded options. A recorded input with a `priority` (send-now steering) is one the provider never
// sends (src/node/session/steering.ts), so `producible` cuts the turns up to and including the one that
// input entered, keeping the session header; only the steering recording has such an input.

import type { ClaudeCodeFixtureEvent, ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

export interface ReplayTurn {
  /** Prompt ordinals within the turn after whose answer a steering input is sent; -1 is the turn start. */
  readonly steers: readonly number[];
  /** The prompt ordinal at which the turn is interrupted instead of answered. */
  readonly interruptAt?: number;
}

export interface ReplayProgram {
  readonly structured: boolean;
  readonly configuration: readonly Readonly<{ key: 'model' | 'effort' | 'permission_mode'; optionId: string }>[];
  readonly turns: readonly ReplayTurn[];
  /** The application's turn id for each turn (default `replay-<n>`). */
  readonly turnId?: (index: number) => string;
}

const PROMPTS = new Set(['can_use_tool', 'elicitation', 'user_dialog']);

function selection(action: string): ReplayProgram['configuration'][number] | undefined {
  const [method, value = ''] = action.split(':');
  if (method === 'setPermissionMode') return { key: 'permission_mode', optionId: value };
  if (method === 'setModel') return { key: 'model', optionId: value === 'undefined' ? 'claude-default' : value };
  if (method === 'applyFlagSettings') return { key: 'effort', optionId: value === 'null' ? 'claude-default' : value };
  return undefined;
}

const isInput = (event: ClaudeCodeFixtureEvent) => event.kind === 'client' && event.action === 'push_user';

/** The recording as the provider's public actions can produce it. */
export function producible(fixture: ClaudeCodeSdkFixture): ClaudeCodeSdkFixture {
  const events = fixture.events;
  const last = events.findLastIndex((event) => isInput(event) && (event.message as { priority?: unknown }).priority !== undefined);
  if (last < 0) return fixture;
  const result = events.findIndex((event, index) => index > last && (event.message as { type?: string } | undefined)?.type === 'result');
  const resume = events.findIndex((event, index) => index > result && isInput(event));
  const first = events.findIndex(isInput);
  return { ...fixture, events: [...events.slice(0, first), ...(resume < 0 ? [] : events.slice(resume))] };
}

export function replayProgram(fixture: ClaudeCodeSdkFixture): ReplayProgram {
  const options = fixture.events.find((event) => event.kind === 'options')?.options as { outputFormat?: unknown } | undefined;
  const configuration: ReplayProgram['configuration'][number][] = [];
  const turns: { steers: number[]; interruptAt?: number }[] = [];
  let prompts = 0;
  let resulted = true;
  for (const event of fixture.events) {
    const action = String(event.action ?? '');
    if (event.kind === 'client' && action === 'push_user') {
      if (resulted || turns.length === 0) {
        turns.push({ steers: [] });
        prompts = 0;
        resulted = false;
      } else {
        turns.at(-1)!.steers.push(prompts - 1);
      }
    } else if (event.kind === 'client' && turns.length === 0) {
      const selected = selection(action);
      if (selected) configuration.push(selected);
    } else if (event.kind === 'client' && action.startsWith('interrupt') && turns.length > 0) {
      turns.at(-1)!.interruptAt = prompts - 1;
    } else if (PROMPTS.has(event.kind)) {
      prompts += 1;
    } else if (event.kind === 'message' && (event.message as { type?: string }).type === 'result') {
      resulted = true;
    }
  }
  return { structured: options?.outputFormat !== undefined, configuration, turns };
}
