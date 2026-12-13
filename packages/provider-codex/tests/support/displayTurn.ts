// ------------------------------------------------------------------------------------------------
//                displayTurn.ts - A Codex turn with traceable text in every field a member sees - Dependencies: fixesProbedInstance, providerExecutionReader
// ------------------------------------------------------------------------------------------------

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseAgentTurnId, type AgentCollaborationNode, type AgentEvent } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { CodexAppServerInboundMessage, CodexAppServerRequest, CodexJsonObject } from '../../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess, type CodexRecordedTurn } from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import { createProbedCodexInstance } from './fixesProbedInstance.js';
import { readEventsUntil, readOutputsEnd } from './providerExecutionReader.js';

// ------------------------------------------------------------------------------------------------
//                Traceable Codex Text
// ------------------------------------------------------------------------------------------------

/** The driver options' key, which Codex receives as `OPENAI_API_KEY` and every traced text quotes. Synthetic. */
export const DISPLAY_API_KEY = 'sk-synthetic-display-0123456789abcdef';

/**
 * Codex text with surrounding whitespace and an interior newline. Its name traces each published copy;
 * its count is how many times a counting display policy has seen it.
 */
export const nativeText = (name: string, count = 0): string => `  ⟦${name}:${count}⟧ first line ${DISPLAY_API_KEY}\n  second line  `;
/** What a member is shown of `nativeText`: Codex's text with only the key replaced. */
export const shownText = (name: string, count = 0): string => nativeText(name, count).replace(DISPLAY_API_KEY, '[REDACTED]');
export const NATIVE_TEXT_TOKEN = /⟦[a-z_]+:(\d)⟧/u;

/** A text field and whether its Agent Protocol field is canonical (trimmed, non-blank). */
export interface DisplayField { readonly name: string; readonly canonical: boolean }

export const DISPLAY_FIELDS: readonly DisplayField[] = [
  { name: 'assistant_text', canonical: false },
  { name: 'reasoning_summary', canonical: false },
  { name: 'reasoning_text', canonical: false },
  { name: 'plan_text', canonical: false },
  { name: 'plan_explanation', canonical: false },
  { name: 'plan_step', canonical: false },
  { name: 'command', canonical: true },
  { name: 'command_output', canonical: false },
  { name: 'web_query', canonical: true },
  { name: 'mcp_server', canonical: true },
  { name: 'mcp_tool', canonical: true },
  { name: 'mcp_progress', canonical: false },
  { name: 'dynamic_tool', canonical: true },
  { name: 'hook_event', canonical: false },
  { name: 'hook_status', canonical: false },
  { name: 'subagent_objective', canonical: true },
  { name: 'subagent_progress', canonical: true },
  { name: 'image_prompt', canonical: true },
  { name: 'review_target', canonical: true },
  { name: 'review_report', canonical: true },
  { name: 'item_title', canonical: false },
  { name: 'config_warning_summary', canonical: true },
  { name: 'config_warning_details', canonical: true },
  { name: 'warning', canonical: true },
  { name: 'retry_error', canonical: true },
];

const THREAD = 'thread-display';
const TURN = 'turn-display';
const at = { threadId: THREAD, turnId: TURN };
const note = (method: string, params: CodexJsonObject) => ({ method, params: { ...at, ...params } }) as CodexAppServerInboundMessage;
const item = (method: 'item/started' | 'item/completed', value: CodexJsonObject) => note(method, { item: value });
const both = (value: CodexJsonObject, completed: CodexJsonObject = {}) =>
  [item('item/started', value), item('item/completed', { ...value, ...completed })];
const completed = note('turn/completed', { turn: { id: TURN, items: [], status: 'completed' } });

/** Every text-bearing item, delta, plan, progress and diagnostic Codex 0.167.2 sends, each with its own text. */
export const DISPLAY_TURN: CodexRecordedTurn = {
  threadId: THREAD,
  turnId: TURN,
  beforeApproval: [
    note('turn/started', { turn: { id: TURN, items: [], status: 'inProgress' } }),
    { method: 'configWarning', params: { summary: nativeText('config_warning_summary'), details: nativeText('config_warning_details'),
      path: '/workspace/.codex/config.toml', range: null } },
    item('item/started', { type: 'agentMessage', id: 'message-1', text: '' }),
    note('item/agentMessage/delta', { itemId: 'message-1', delta: nativeText('assistant_text') }),
    item('item/completed', { type: 'agentMessage', id: 'message-1', text: 'done' }),
    item('item/started', { type: 'reasoning', id: 'reasoning-1', summary: [], content: [] }),
    note('item/reasoning/summaryTextDelta', { itemId: 'reasoning-1', summaryIndex: 0, delta: nativeText('reasoning_summary') }),
    note('item/reasoning/textDelta', { itemId: 'reasoning-1', contentIndex: 0, delta: nativeText('reasoning_text') }),
    item('item/completed', { type: 'reasoning', id: 'reasoning-1', summary: [], content: [] }),
    item('item/started', { type: 'plan', id: 'plan-1', text: '' }),
    note('item/plan/delta', { itemId: 'plan-1', delta: nativeText('plan_text') }),
    item('item/completed', { type: 'plan', id: 'plan-1', text: 'done' }),
    note('turn/plan/updated', { explanation: nativeText('plan_explanation'), plan: [{ step: nativeText('plan_step'), status: 'inProgress' }] }),
    item('item/started', { type: 'commandExecution', id: 'command-1', command: nativeText('command'), cwd: '/workspace', status: 'inProgress', commandActions: [] }),
    note('item/commandExecution/outputDelta', { itemId: 'command-1', delta: nativeText('command_output') }),
    item('item/completed', { type: 'commandExecution', id: 'command-1', command: nativeText('command'), cwd: '/workspace', status: 'completed', exitCode: 0, commandActions: [] }),
    ...both({ type: 'webSearch', id: 'web-1', query: nativeText('web_query') }),
    item('item/started', { type: 'mcpToolCall', id: 'mcp-1', server: nativeText('mcp_server'), tool: nativeText('mcp_tool'), status: 'inProgress', arguments: {} }),
    note('item/mcpToolCall/progress', { itemId: 'mcp-1', message: nativeText('mcp_progress') }),
    item('item/completed', { type: 'mcpToolCall', id: 'mcp-1', server: nativeText('mcp_server'), tool: nativeText('mcp_tool'), status: 'completed', arguments: {}, result: { content: [] } }),
    item('item/completed', { type: 'dynamicToolCall', id: 'dynamic-1', tool: nativeText('dynamic_tool'), status: 'completed', arguments: {}, success: true }),
    note('hook/started', { run: { id: 'hook-run-1', eventName: nativeText('hook_event'), statusMessage: nativeText('hook_status'), displayOrder: 0,
      entries: [], executionMode: 'sync', handlerType: 'prompt', scope: 'turn', sourcePath: '/workspace/.codex/hooks.json', startedAt: 1789000000250, status: 'running' } }),
    item('item/completed', { type: 'hookPrompt', id: 'hook-prompt-1', fragments: [{ hookRunId: 'hook-run-1', text: 'Keep tests deterministic.' }] }),
    item('item/completed', { type: 'collabAgentToolCall', id: 'collab-1', tool: 'spawnAgent', status: 'completed', senderThreadId: THREAD,
      receiverThreadIds: ['thread-child'], agentsStates: { 'thread-child': { status: 'running', message: nativeText('subagent_progress') } },
      prompt: nativeText('subagent_objective'), model: 'gpt-5.6-sol', reasoningEffort: 'low' }),
    item('item/completed', { type: 'imageGeneration', id: 'image-1', status: 'completed', revisedPrompt: nativeText('image_prompt'),
      savedPath: '{{imagePath}}', generationId: 'generation-1', failure: null }),
    item('item/completed', { type: 'enteredReviewMode', id: 'review-1', review: nativeText('review_target') }),
    item('item/completed', { type: 'exitedReviewMode', id: 'review-2', review: nativeText('review_report') }),
    item('item/completed', { type: 'functionCallOutput', id: 'function-output-1', name: nativeText('item_title'), output: 'ok' }),
    note('warning', { message: nativeText('warning') }),
    note('error', { willRetry: true, error: { message: nativeText('retry_error'), codexErrorInfo: 'serverOverloaded', additionalDetails: null } }),
  ],
  afterApproval: [completed],
};

const requestTurn = (approval: CodexJsonObject): CodexRecordedTurn => ({
  threadId: THREAD,
  turnId: TURN,
  beforeApproval: [note('turn/started', { turn: { id: TURN, items: [], status: 'inProgress' } })],
  approval: { id: 'request-1', ...approval } as unknown as CodexAppServerRequest,
  afterApproval: [completed],
});

/** Request text in each request family a member answers: an approval, a question and an MCP form. */
export const REQUEST_TURNS: Readonly<Record<string, CodexRecordedTurn>> = {
  approval: requestTurn({ method: 'item/commandExecution/requestApproval', params: { ...at, itemId: 'command-2', startedAtMs: 1789000000700,
    reason: nativeText('approval_reason'), command: nativeText('approval_command'), cwd: '/workspace', availableDecisions: ['accept', 'decline'] } }),
  question: requestTurn({ method: 'item/tool/requestUserInput', params: { ...at, itemId: 'tool-1', isBlocking: true, questions: [{
    id: 'scope', header: nativeText('question_header'), question: nativeText('question_text'), isOther: false, isSecret: false,
    options: [{ label: nativeText('option_label'), description: nativeText('option_description') }],
  }] } }),
  elicitation: requestTurn({ method: 'mcpServer/elicitation/request', params: { ...at, serverName: nativeText('elicitation_server'),
    mode: 'form', message: nativeText('elicitation_message'), requestedSchema: { type: 'object', properties: {
      title: { type: 'string', title: nativeText('elicitation_field'), description: nativeText('elicitation_field_description') },
    } } } }),
};

// ------------------------------------------------------------------------------------------------
//                What A Member Sees
// ------------------------------------------------------------------------------------------------

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** What a member sees of a turn: its events, and each collaboration node they name as inspecting it returns it. */
export interface DisplayPublication {
  readonly events: readonly AgentEvent[];
  readonly inspected: readonly AgentCollaborationNode[];
}

/** Runs `turn` through the public driver, configured with the key, and returns its publication through the terminal or the request. */
export async function publishDisplayTurn(turn: CodexRecordedTurn, policy: ProviderDisplayPolicy | undefined): Promise<DisplayPublication> {
  const harness = await createProbedCodexInstance({
    session: (workingDirectory) => {
      const respond = createCodexScriptResponder({ turns: [turn], imagePath: join(workingDirectory, 'generated.png') });
      return createScriptedCodexProcess([], (message, codex) => {
        for (const answer of respond(message)) codex.push(answer);
      });
    },
    options: { credentials: { apiKey: DISPLAY_API_KEY }, ...(policy === undefined ? {} : { displayPolicy: policy }) },
  });
  try {
    await writeFile(join(harness.workingDirectory, 'generated.png'), ONE_PIXEL_PNG);
    const session = await harness.adapter.createSession(codexSessionInput(harness));
    const execution = session.startTurn({
      turnId: parseAgentTurnId('codex-display-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
    });
    const request = turn.approval !== undefined;
    const events = await readEventsUntil(execution.outputs, (event) => event.type === (request ? 'request.opened' : 'turn.completed'),
      request ? 'the request' : 'the turn to complete');
    if (!request) await readOutputsEnd(execution.outputs);
    const { collaboration } = session;
    if (collaboration.kind !== 'supported') throw new Error('Codex sessions inspect their collaborations.');
    const inspected = await Promise.all([...new Set(events.flatMap((event) =>
      event.type === 'collaboration.updated' ? [event.payload.node.collaborationId] : []))].map((collaborationId) =>
      collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId } })));
    return { events, inspected };
  } finally {
    await harness.dispose();
  }
}

/** Every string in the events' payloads and the inspected nodes; provider references are Codex's identities, never display text. */
export function publishedStrings(publication: DisplayPublication): string[] {
  const strings: string[] = [];
  const walk = (value: unknown, key: string): void => {
    if (key === 'providerRefs') return;
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) for (const entry of value) walk(entry, key);
    else if (value !== null && typeof value === 'object') for (const [child, entry] of Object.entries(value)) walk(entry, child);
  };
  for (const event of publication.events) walk(event.payload, '');
  walk(publication.inspected, '');
  return strings;
}
