// ------------------------------------------------------------------------------------------------
//                plan.ts - OpenCode todos and its plan agent's answer as canonical plans and artifacts
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import { AGENT_PROTOCOL_EVENT_BYTES_LIMIT, AGENT_PROTOCOL_TEXT_MAX_LENGTH, agentProtocolSerializedJsonBytes, parseAgentArtifactId,
  type AgentPlanStep } from '@agen-ai/agent-protocol';
import { chunkAgentCanonicalText, type AgentProviderOutput } from '@agen-ai/agent-runtime';

import { assertProviderPlanMarkdown, createProviderPlanArtifactCandidate } from '@agen-ai/provider-kit/node';

import { OPENCODE_CREDENTIAL_PLACEHOLDER } from '../credentialStream.js';
import { openCodeHoldFitted, type OpenCodeDraft } from '../fittedPositions.js';
import { openCodeTextOf } from '../fittedText.js';
import { OPENCODE_TODO_PRIORITY, OPENCODE_TODO_STATUS } from '../tolerance.js';
import type { OpenCodeEvent } from './stream.js';
import {
  nativeId,
  nativeRecord,
  openCodeItemId,
  openCodeLocalId,
  openCodeOutput,
  openCodeProviderRefs,
  type OpenCodeTurnContext,
  type OpenCodeTurnState,
} from './types.js';

const PLAN_STEPS_MAX = 100;
const PLAN_STEP_TEXT_MAX = AGENT_PROTOCOL_TEXT_MAX_LENGTH;
/** What a plan event's envelope (its ids, timestamp and references) may take of the protocol's event bytes. */
const PLAN_ENVELOPE_BYTES = 2_048;
/** The bytes a step's text adds to its event's JSON. */
const textBytes = (text: string) => agentProtocolSerializedJsonBytes(text) - 2;

interface TodoInput {
  readonly context: OpenCodeTurnContext;
  readonly state: OpenCodeTurnState;
  readonly occurredAt: string;
  readonly event: OpenCodeEvent;
}

/** OpenCode's own text markers for a todo's status (`packages/tui/src/util/todo.ts`, `todoMarker` in ASCII). */
const MARKERS: Readonly<Record<AgentPlanStep['status'], string>> = Object.freeze({
  completed: '[x]', in_progress: '[>]', canceled: '[-]', pending: '[ ]',
});

/**
 * A subagent's list is its own session's plan, never the turn's: it is a `plan` item of the subagent, one for each list
 * OpenCode changed, its `plan_text` one line per step, OpenCode's marker for the step's status before the step's text.
 */
function subagentPlan(input: TodoInput, steps: readonly OpenCodeDraft<AgentPlanStep>[]): readonly AgentProviderOutput[] {
  const callId = nativeId(input.event.data.id);
  if (!callId) return [];
  const itemId = openCodeItemId(input.context, 'plan', callId);
  const refs = openCodeProviderRefs(input.context, callId);
  const item = (status: 'in_progress' | 'completed') => ({ itemId, itemKind: 'plan', status, title: 'Todo list' } as const);
  const chunks = chunkAgentCanonicalText(steps.map((step) => `${MARKERS[step.status]} ${openCodeTextOf(step.text)}`).join('\n'));
  return [
    openCodeOutput(input.context, input.occurredAt, { type: 'item.started', providerRefs: refs, payload: item('in_progress') }, input.event),
    ...chunks.map((delta) => openCodeOutput(input.context, input.occurredAt, {
      type: 'content.delta', providerRefs: refs, payload: { itemId, streamKind: 'plan_text', delta } }, input.event)),
    openCodeOutput(input.context, input.occurredAt, { type: 'item.completed', providerRefs: refs, payload: item('completed') }, input.event),
  ];
}

/**
 * OpenCode's `todowrite` (on when the member enables `experimental.todo`) replaces the whole list each time; the list
 * OpenCode reports with a tool's result (`metadata.todos`, whatever the tool is named) becomes the plan of the session
 * that wrote it whenever OpenCode changed it: the turn's for the bound session, a subagent's own plan item otherwise. A
 * step the display policy omits reads `[REDACTED]` and a status the provider does not know reads `pending`, so
 * OpenCode's step count and every update stay intact; the empty list OpenCode reports as "Todos cleared" is the empty plan.
 * A subagent's plan is text and carries every step whole. The turn's plan carries what the protocol's bounds take (100
 * steps of 4,000 characters), a cut step ending in `…`, and a `runtime.warning` says what was left out.
 */
export function mapOpenCodeTodoEvent(input: TodoInput): readonly AgentProviderOutput[] {
  if (input.event.type !== 'session.tool.success') return [];
  const todos = nativeRecord(input.event.data.metadata)?.todos;
  if (!Array.isArray(todos)) return [];
  const records = todos.flatMap((todo) => {
    const record = nativeRecord(todo);
    return record ? [record] : [];
  });
  if (records.length === 0 && todos.length > 0) return [];
  const digest = createHash('sha256').update(JSON.stringify(todos)).digest('hex');
  if (digest === input.state.planStepsDigest) return [];
  input.state.planStepsDigest = digest;
  const subagent = input.context.boundSessionId !== undefined;
  const kept = subagent ? records : records.slice(0, PLAN_STEPS_MAX);
  const cuts = new Set<number>();
  const steps: OpenCodeDraft<AgentPlanStep>[] = kept.map((record, index) => {
    const priority = OPENCODE_TODO_PRIORITY.read(record.priority);
    const { display } = input.context;
    const shown = display.text(record.content, Number.MAX_SAFE_INTEGER, 'plan.step');
    const over = !subagent && shown !== undefined && shown.text.length > PLAN_STEP_TEXT_MAX;
    if (over) cuts.add(index);
    const kept = over ? display.text(record.content, PLAN_STEP_TEXT_MAX - '…'.length, 'plan.step') : undefined;
    return {
      stepId: openCodeLocalId('plan-step', `${input.context.nativeSessionId}\u0000${index}`),
      text: !over ? shown ?? display.credentials.published({ text: OPENCODE_CREDENTIAL_PLACEHOLDER, spans: [[0, OPENCODE_CREDENTIAL_PLACEHOLDER.length]] })
        : kept === undefined ? display.credentials.published({ text: '…', spans: [] }) : display.compose`${kept}…`,
      status: OPENCODE_TODO_STATUS.read(record.status),
      ...(priority ? { priority } : {}),
    };
  });
  if (subagent) return subagentPlan(input, steps);
  const carried = withinEventBytes(input.context.display, steps);
  if (carried.cut !== undefined) cuts.add(carried.cut);
  const cut = [...cuts].filter((index) => index < carried.steps.length).length;
  const omitted = records.length - carried.steps.length;
  const truncated = omitted === 0 && cut === 0 ? [] : [openCodeOutput(input.context, input.occurredAt, {
    type: 'runtime.warning', providerRefs: openCodeProviderRefs(input.context), payload: { code: 'opencode_plan_truncated',
      message: `OpenCode's todo list is longer than a plan can carry: ${omitted} of its ${records.length} steps are left out, and ${cut} `
        + `step${cut === 1 ? ' is' : 's are'} cut to fit, ending in "…".` } }, input.event)];
  return [openCodeOutput(input.context, input.occurredAt, {
    type: 'turn.plan.updated', providerRefs: openCodeProviderRefs(input.context), payload: { steps: carried.steps },
  }, input.event), ...truncated];
}

/**
 * The steps a plan event carries within the protocol's event bytes: in order, the first whose text does not fit cut by
 * the one fitter to what is left, ending in `…`, and the rest left out.
 */
function withinEventBytes(display: OpenCodeTurnContext['display'], steps: readonly OpenCodeDraft<AgentPlanStep>[]): Readonly<{ steps: OpenCodeDraft<AgentPlanStep>[]; cut?: number }> {
  let room = AGENT_PROTOCOL_EVENT_BYTES_LIMIT - PLAN_ENVELOPE_BYTES - agentProtocolSerializedJsonBytes(steps.map((step) => ({ ...step, text: '' })));
  const kept: OpenCodeDraft<AgentPlanStep>[] = [];
  for (const [index, step] of steps.entries()) {
    const text = typeof step.text === 'string' ? display.credentials.published({ text: step.text, spans: [] }) : step.text;
    const bytes = textBytes(text.text);
    if (bytes <= room) {
      kept.push(step);
      room -= bytes;
      continue;
    }
    const left = room - textBytes('…');
    const shortened = display.excerpt(text, text.text.length, 'verbatim', (cut) => textBytes(cut) <= left);
    if (shortened !== undefined) kept.push({ ...step, text: display.compose`${shortened}…` });
    return shortened === undefined ? { steps: kept } : { steps: kept, cut: index };
  }
  return { steps: kept };
}

/**
 * A turn OpenCode's own `plan` agent answered leaves its final answer as a plan artifact, OpenCode's Markdown byte for
 * byte; a plan the display policy does not show exactly as written, or the artifact policy refuses, is not offered (the
 * answer stays the transcript, as the policy showed it).
 */
export function openCodePlanArtifactOutputs(input: {
  readonly context: OpenCodeTurnContext;
  readonly state: OpenCodeTurnState;
}): readonly AgentProviderOutput[] {
  const plan = input.state.planText;
  const markdown = plan?.text;
  if (!plan || !markdown?.trim() || !input.context.display.showsAsWritten(plan, 'plan.markdown')) return [];
  try {
    assertProviderPlanMarkdown({ markdown, providerIdentifiers: [input.context.nativeSessionId] });
  } catch {
    return [];
  }
  const digest = createHash('sha256').update(markdown, 'utf8').digest('hex');
  const artifactId = parseAgentArtifactId(openCodeLocalId('plan', [input.context.sessionId, input.context.turnId, digest].join('\0')));
  // Its bytes are the answer as the stream published it: fitted text, held at the candidate's bytes.
  return [{ kind: 'artifact', candidate: openCodeHoldFitted(createProviderPlanArtifactCandidate({
    artifactId, displayName: 'OpenCode plan', summary: "OpenCode's plan agent proposed this plan.", markdown,
  }), new Map([['source/bytes', plan]])) }];
}
