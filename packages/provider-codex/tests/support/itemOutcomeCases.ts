// ------------------------------------------------------------------------------------------------
//                itemOutcomeCases.ts - Each Codex item kind's evidence, every value with the meaning Codex gives it - Dependencies: none
// ------------------------------------------------------------------------------------------------

// ------------------------------------------------------------------------------------------------
//                Evidence Values
// ------------------------------------------------------------------------------------------------

/** What a value says about how its item ended, as codex-cli 0.167.2's source sets it; `none` says nothing either way. */
export type Meaning = 'success' | 'failure' | 'decline' | 'unknown-status' | 'none';
export type Outcome = 'completed' | 'failed' | 'canceled' | 'unknown';

type Fields = Readonly<Record<string, unknown>>;
type Values = readonly (readonly [Fields, Meaning])[];

interface Dimension {
  /** Success needs this evidence's success; otherwise the evidence only adds a failure or a decline. */
  readonly required: boolean;
  readonly values: Values;
}

export interface OutcomeCase {
  readonly kind: string;
  readonly item: Fields;
  readonly expected: Outcome;
}

const ABSENT: Fields = {};

const status = (values: readonly (readonly [unknown, Meaning])[]): Dimension => ({
  required: true,
  values: values.map(([value, meaning]) => [value === undefined ? ABSENT : { status: value }, meaning]),
});

/** On `item/completed`: an open status, another spelling, a newer value, absent and null. */
const NOT_ENDED: readonly (readonly [unknown, Meaning])[] = [
  ['inProgress', 'unknown-status'], ['COMPLETED', 'unknown-status'], ['syntheticNewerStatus', 'unknown-status'], [undefined, 'none'], [null, 'none'],
];

const states = (...statuses: readonly unknown[]): Fields => ({
  agentsStates: Object.fromEntries(statuses.map((value, index) => [`child-${index}`, typeof value === 'string' ? { status: value, message: null } : value])),
});

// ------------------------------------------------------------------------------------------------
//                Kinds
// ------------------------------------------------------------------------------------------------

/** Kinds whose schema has no status, result or error; Codex sends their `item/completed` once they ended. */
const SELF_EVIDENT: readonly (readonly [string, Fields])[] = [
  ['userMessage', { content: [] }], ['hookPrompt', { fragments: [] }], ['agentMessage', { text: 'Done.' }],
  ['functionCallOutput', { name: 'exec', output: 'ok' }], ['plan', { text: 'Plan.' }], ['reasoning', { summary: [], content: [] }],
  ['webSearch', { query: 'parser' }], ['imageView', { path: '/workspace/a.png' }], ['sleep', { durationMs: 1 }],
  ['enteredReviewMode', { review: 'the diff' }], ['exitedReviewMode', { review: 'Looks fine.' }], ['contextCompaction', {}],
];

const KINDS: readonly (readonly [string, Fields, readonly Dimension[]])[] = [
  // core/src/tools/events.rs:524-556: completed only for exit code 0, failed otherwise, declined on a rejection.
  ['commandExecution', { command: 'pnpm test', cwd: '/workspace', commandActions: [] }, [
    status([['completed', 'success'], ['failed', 'failure'], ['declined', 'decline'], ...NOT_ENDED]),
    { required: true, values: [[{ exitCode: 0 }, 'success'], [{ exitCode: 1 }, 'failure'], [{ exitCode: -1 }, 'failure'],
      [ABSENT, 'none'], [{ exitCode: null }, 'none']] },
  ]],
  ['fileChange', { changes: [] }, [status([['completed', 'success'], ['failed', 'failure'], ['declined', 'decline'], ...NOT_ENDED])]],
  // core/src/mcp_tool_call.rs:1103-1113: a result on success, a result flagged `isError` or an error on failure.
  ['mcpToolCall', { server: 'docs', tool: 'search', arguments: {} }, [
    status([['completed', 'success'], ['failed', 'failure'], ['declined', 'unknown-status'], ...NOT_ENDED]),
    { required: true, values: [[{ result: { content: [] } }, 'success'], [{ result: { content: [], isError: false } }, 'success'],
      [{ result: { content: [], isError: true } }, 'success'], [{ result: {} }, 'none'],
      [{ result: null }, 'none'], [ABSENT, 'none'], [{ result: 'ok' }, 'none']] },
    { required: false, values: [[ABSENT, 'none'], [{ error: null }, 'none'], [{ error: { message: 'user rejected MCP tool call' } }, 'failure']] },
  ]],
  // app-server-protocol/src/protocol/event_mapping.rs:38-43: completed exactly when the tool reported success.
  ['dynamicToolCall', { namespace: 'browser', tool: 'open', arguments: {} }, [
    status([['completed', 'success'], ['failed', 'failure'], ...NOT_ENDED]),
    { required: true, values: [[{ success: true }, 'success'], [{ success: false }, 'failure'], [{ success: null }, 'none'],
      [ABSENT, 'none'], [{ success: 'true' }, 'none']] },
  ]],
  // event_mapping.rs:99-107, 229-239: a spawn without a receiver, or an errored or missing subagent, fails the call.
  ['collabAgentToolCall', { senderThreadId: 'thread-outcomes' }, [
    status([['completed', 'success'], ['failed', 'failure'], ['interrupted', 'decline'], ...NOT_ENDED]),
    { required: true, values: [[states(), 'success'], [states('running'), 'success'], [states('completed', 'shutdown'), 'success'],
      [states('errored'), 'failure'], [states('notFound'), 'failure'], [states('running', 'errored'), 'failure'],
      [states('crashed'), 'none'], [states('completed', 'crashed'), 'none'], [states({ message: null }), 'none'],
      [states('crashed', 'notFound'), 'failure'], [ABSENT, 'none']] },
    { required: true, values: [[{ tool: 'spawnAgent', receiverThreadIds: ['child-0'] }, 'success'],
      [{ tool: 'spawnAgent', receiverThreadIds: [] }, 'none'], [{ tool: 'wait', receiverThreadIds: [] }, 'success']] },
  ]],
  // ext/image-generation/src/tool.rs:166-305: `failed` with a failure and an empty result, `completed` with the image.
  ['imageGeneration', { revisedPrompt: null }, [
    status([['completed', 'success'], ['failed', 'failure'], ['in_progress', 'unknown-status'], ['generating', 'unknown-status'], ...NOT_ENDED]),
    { required: false, values: [[ABSENT, 'none'], [{ failure: null }, 'none'],
      [{ failure: { type: 'usageLimitExceeded', limitId: 'images', resetsAt: null } }, 'failure'], [{ failure: { type: 'syntheticNewerFailure' } }, 'failure']] },
    { required: true, values: [[ABSENT, 'none'], [{ result: '' }, 'none'], [{ result: 'aW1hZ2U=' }, 'none'], [{ fileId: 'file-1' }, 'none'],
      [{ savedPath: '/nonexistent/agenai-outcome.png' }, 'success']] },
  ]],
  ...SELF_EVIDENT.map(([kind, base]): readonly [string, Fields, readonly Dimension[]] => [kind, base, [status([
    [undefined, 'success'], [null, 'success'], ['completed', 'success'], ['failed', 'success'], ['declined', 'success'],
    ['interrupted', 'success'], ['notYetKnown', 'success'], ['COMPLETED', 'success'], ['inProgress', 'success'],
  ])]]),
  // A kind this provider does not know: nothing it carries is known success.
  ['syntheticFutureItem', {}, [status([['completed', 'none'], ['failed', 'none'], ['declined', 'none'], ['interrupted', 'none'],
    [undefined, 'none'], [null, 'none'], ['COMPLETED', 'none']])]],
];

// ------------------------------------------------------------------------------------------------
//                Reference
// ------------------------------------------------------------------------------------------------

/** The checklist's rule: a decline cancels, any failure fails, success needs every required success and nothing else is known. */
export function referenceOutcome(evidence: readonly (readonly [Meaning, boolean])[]): Outcome {
  if (evidence.some(([meaning]) => meaning === 'unknown-status')) return 'unknown';
  if (evidence.some(([meaning]) => meaning === 'decline')) return 'canceled';
  if (evidence.some(([meaning]) => meaning === 'failure')) return 'failed';
  return evidence.every(([meaning, required]) => !required || meaning === 'success') ? 'completed' : 'unknown';
}

function product(dimensions: readonly Dimension[]): readonly (readonly [Fields, readonly (readonly [Meaning, boolean])[]])[] {
  return dimensions.reduce<readonly (readonly [Fields, readonly (readonly [Meaning, boolean])[]])[]>((combinations, dimension) =>
    combinations.flatMap(([fields, evidence]) => dimension.values.map(([value, meaning]) =>
      [{ ...fields, ...value }, [...evidence, [meaning, dimension.required]]] as const)), [[{}, []]]);
}

/** Every combination of every kind's evidence values, each a whole item with its own id and the reference's outcome. */
export const OUTCOME_CASES: readonly OutcomeCase[] = KINDS.flatMap(([kind, base, dimensions]) =>
  product(dimensions).map(([fields, evidence], index) => ({
    kind,
    item: { type: kind, id: `${kind}-${index}`, ...base, ...fields },
    expected: referenceOutcome(evidence),
  })));
