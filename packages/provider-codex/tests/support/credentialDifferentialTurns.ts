// ------------------------------------------------------------------------------------------------
//                credentialDifferentialTurns.ts - Codex turns replayed with a credential and with an ordinary value - Dependencies: credentialDifferential, plantedTurns, subagentTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import type { AgentElicitationAnswer, AgentElicitationField, AgentRequestChoice } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexAppServerRequest } from '../../src/node/protocol.js';
import type { CodexRecordedTurn } from '../../src/testing/index.js';
import { baselineDifferences, differences, replay, type Differences, type DifferentialRun } from './credentialDifferential.js';
import { PLANTED_CREDENTIALS, PLANT_POSITIONS, matrixCredentialRoutes, plantValue, type PlantPosition, type PlantingInstanceInput } from './displayPlanting.js';
import { inBatches, playTurn, plantings, PLANTING_TURNS, type Planting, type RequestAnswer } from './plantedTurns.js';
import { CHILD_APPROVAL, CHILD_ELICITATION, CHILD_PERMISSIONS, SPAWN_CHILD, resolved, turnCompleted, turnStarted } from './subagentTurn.js';

const MARKED = /\[REDACTED\]/u;

/**
 * What an application answers when it sees the planted value as the placeholder: the option or
 * choice that shows it, else the first. Both runs therefore pick the same option, and the planted one when
 * the value is in an option, so its answer must reach Codex as Codex's own value.
 */
export function answerAsShown(planted: string): RequestAnswer {
  const marked = (value: unknown) => MARKED.test(JSON.stringify(value).split(planted).join('[REDACTED]'));
  const pick = <T>(options: readonly T[]): T | undefined => options.find(marked) ?? options[0];
  const choice = (options: readonly AgentRequestChoice[]) => pick(options)?.value;
  const answer = (field: AgentElicitationField): AgentElicitationAnswer => {
    switch (field.kind) {
      case 'text': return { fieldId: field.fieldId, kind: 'text', value: 'A planted answer.' };
      case 'single_select': {
        const value = choice(field.options);
        return value === undefined ? { fieldId: field.fieldId, kind: 'single_select', other: 'A planted answer.' } : { fieldId: field.fieldId, kind: 'single_select', value };
      }
      case 'multi_select': return { fieldId: field.fieldId, kind: 'multi_select', values: field.options.length > 0 ? [choice(field.options)!] : [] };
      case 'boolean': return { fieldId: field.fieldId, kind: 'boolean', value: true };
      case 'confirmation': return { fieldId: field.fieldId, kind: 'confirmation', confirmed: true };
    }
  };
  return (request) => {
    if (request.requestKind === 'elicitation') {
      return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: request.fields.map(answer) };
    }
    const option = pick(request.options);
    return option === undefined
      ? { requestKind: 'approval', requestId: request.requestId, disposition: 'canceled' }
      : { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
  };
}

/** One turn replayed in an instance of its own, each request answered as an application seeing the placeholder would. */
export function replayTurn(turn: CodexRecordedTurn, planted: string, input: Omit<PlantingInstanceInput, 'turnsByPrompt'> = {}): Promise<DifferentialRun> {
  return replay({ ...input, turnsByPrompt: { planted: turn } }, async (codex) => (await playTurn(codex, 'planted', answerAsShown(planted))).published);
}

export interface TurnDifference extends Differences {
  readonly name: string;
  /** Whether the ordinary run's turn completed, so the comparison is not of two runs that failed alike. */
  readonly completed: boolean;
}

const completedIn = (run: DifferentialRun) => run.published.some((output) => (output as { event?: { type?: unknown } } | null)?.event?.type === 'turn.completed');

/** The credential planting against the ordinary planting at the same position. */
export async function turnDifference(
  credential: Planting,
  ordinary: Planting,
  input: Omit<PlantingInstanceInput, 'turnsByPrompt'>,
  options: Readonly<{ streams?: boolean }> = {},
): Promise<TurnDifference> {
  const [ordinaryRun, plantedRun] = await Promise.all([replayTurn(ordinary.turn, ordinary.value, input), replayTurn(credential.turn, credential.value, input)]);
  const found = differences({ run: ordinaryRun, value: ordinary.value }, { run: plantedRun, value: credential.value }, options);
  return { name: credential.name, ...found, completed: completedIn(ordinaryRun) };
}

export const WHOLE_TURN_PARTS = [1, 2, 3, 4] as const;
export type WholeTurnPart = typeof WHOLE_TURN_PARTS[number];
type TurnSplit = 'whole' | 'delta';
type TurnInput = Omit<PlantingInstanceInput, 'turnsByPrompt'>;
const wholeCasesPerGroup = 633;

function turnPlantingGroups(part?: WholeTurnPart) {
  const groups = matrixCredentialRoutes().flatMap(([credential, ordinary], route) =>
    PLANT_POSITIONS.map((position) => ({ route, credential, ordinary, position })));
  if (part === undefined) return groups;
  // Keep consecutive route/position groups and their original case order intact.
  const boundary = (index: number) => Math.floor(groups.length * index / WHOLE_TURN_PARTS.length);
  return groups.slice(boundary(part - 1), boundary(part));
}

type TurnPlantingGroup = ReturnType<typeof turnPlantingGroups>[number];
type PlantingPair = readonly [Planting, Planting];

function pairedTurnPlantings(split: TurnSplit, { credential, ordinary, position }: TurnPlantingGroup) {
  const planted = plantings(credential, split, position);
  const kept = plantings(ordinary, split, position);
  const counts = Object.fromEntries(Object.keys(PLANTING_TURNS).map((name) => [
    name, planted.filter((planting) => planting.name.startsWith(`${name} `)).length,
  ]));
  assert.deepEqual(counts, split === 'whole'
    ? { 'native-subagent-turn': 172, 'file-change-turn': 351, 'runtime-events approval': 94, 'runtime-events question': 16 }
    : { 'native-subagent-turn': 0, 'file-change-turn': 61, 'runtime-events approval': 5, 'runtime-events question': 0 });
  assert.deepEqual(planted.map(({ name }) => name), kept.map(({ name }) => name));
  return planted.map((planting, index) => [planting, kept[index]!] as const);
}

function wholeTurnCaseKey(route: number, position: PlantPosition, ordinal: number, pair: PlantingPair): string {
  return createHash('sha256').update(JSON.stringify([route, position, ordinal, pair])).digest('hex');
}

/** Slice the original ordered route/position enumeration independently of the replay selector. */
export function expectedWholeTurnCaseKeys(part?: WholeTurnPart): string[] {
  const routes = matrixCredentialRoutes();
  const size = routes.length * PLANT_POSITIONS.length;
  const from = part === undefined ? 0 : Math.floor(size * (part - 1) / WHOLE_TURN_PARTS.length);
  const through = part === undefined ? size : Math.floor(size * part / WHOLE_TURN_PARTS.length);
  const keys = routes.flatMap(([credential, ordinary], route) => PLANT_POSITIONS.flatMap((position, positionIndex) => {
    const groupIndex = route * PLANT_POSITIONS.length + positionIndex;
    if (groupIndex < from || groupIndex >= through) return [];
    const ordinaryCases = plantings(ordinary, 'whole', position);
    return plantings(credential, 'whole', position).map((planting, ordinal) =>
      wholeTurnCaseKey(route, position, ordinal, [planting, ordinaryCases[ordinal]!]));
  }));
  assert.equal(keys.length, (through - from) * wholeCasesPerGroup);
  return keys;
}

export interface CompletedWholeTurnCase {
  readonly key: string;
  readonly difference: TurnDifference;
}

export async function plantedWholeTurnDifferences(
  input: TurnInput,
  part: WholeTurnPart,
  compare: typeof turnDifference = turnDifference,
): Promise<CompletedWholeTurnCase[]> {
  const completed: CompletedWholeTurnCase[] = [];
  for (const group of turnPlantingGroups(part)) {
    const cases = Array.from(pairedTurnPlantings('whole', group).entries());
    const run = await inBatches(cases, 32, async ([ordinal, pair]) => {
      const difference = await compare(...pair, {
        ...input, harnessLogin: group.credential === PLANTED_CREDENTIALS.openAiEnvironment,
      });
      assert.equal(difference.name, pair[0].name);
      return { key: wholeTurnCaseKey(group.route, group.position, ordinal, pair), difference };
    });
    completed.push(...run);
  }
  return completed;
}

export async function plantedDeltaTurnDifferences(input: TurnInput): Promise<TurnDifference[]> {
  const groups = turnPlantingGroups();
  const results: TurnDifference[] = [];
  for (const group of groups) {
    const run = await inBatches(pairedTurnPlantings('delta', group), 32, ([secret, text]) => turnDifference(secret, text, {
      ...input, harnessLogin: group.credential === PLANTED_CREDENTIALS.openAiEnvironment,
    }, { streams: true }));
    results.push(...run);
  }
  assert.equal(results.length, groups.length * 66);
  return results;
}

export async function recordedTurnBaselines(): Promise<TurnDifference[]> {
  return Promise.all(Object.entries(PLANTING_TURNS).map(async ([name, turn]) => {
    const [baseline, configured] = await Promise.all([
      replayTurn(turn, '', { withoutCredentials: true, harnessLogin: true }),
      replayTurn(turn, '', { harnessLogin: true }),
    ]);
    return { name, ...baselineDifferences(baseline, configured), completed: completedIn(baseline) };
  }));
}

// ------------------------------------------------------------------------------------------------
//                Scripted Requests
// ------------------------------------------------------------------------------------------------

/** A parent turn with one request from its subagent, the request's resolution, and the parent's end. */
function subagentRequest(request: CodexAppServerInboundMessage): CodexRecordedTurn {
  const { id } = request as CodexAppServerRequest;
  return {
    threadId: 'thread-parent', turnId: 'turn-parent',
    beforeApproval: [turnStarted('thread-parent', 'turn-parent'), SPAWN_CHILD],
    approval: request as CodexAppServerRequest,
    afterApproval: [resolved('thread-child', String(id)), turnCompleted('thread-parent', 'turn-parent')],
  };
}

const childApproval = CHILD_APPROVAL as CodexAppServerRequest;
const childElicitation = CHILD_ELICITATION as CodexAppServerRequest;

/** Request kinds Codex sends that no recording holds: a subagent's command approval with an approval id, its permissions prompt, and its MCP form. */
export const SCRIPTED_REQUEST_TURNS: Readonly<Record<string, CodexRecordedTurn>> = {
  'subagent command approval': subagentRequest({ ...childApproval, params: {
    ...childApproval.params, approvalId: 'child-approval-id',
    availableDecisions: ['accept', 'acceptForSession', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['pnpm', 'test'] } }, 'decline', 'cancel'],
  } }),
  'subagent permissions': subagentRequest(CHILD_PERMISSIONS),
  'subagent MCP form': subagentRequest({ ...childElicitation, params: {
    ...childElicitation.params,
    requestedSchema: { type: 'object', required: ['ticketTitle'], properties: {
      ticketTitle: { type: 'string', title: 'Title' },
      ticketPriority: { type: 'string', title: 'Priority', enum: ['priority-low', 'priority-high'] },
      ticketLabels: { type: 'array', title: 'Labels', items: { type: 'string', enum: ['label-bug', 'label-feature'] } },
    } },
  } }),
};

/** The turn with every occurrence of the native identifier `from` (as a value or a key) followed by `value`, as a Codex that issued it would. */
export function renamedIn(turn: CodexRecordedTurn, from: string, value: string, position: PlantPosition = 'end'): CodexRecordedTurn {
  return JSON.parse(JSON.stringify(turn).replaceAll(JSON.stringify(from), JSON.stringify(plantValue(from, value, position)))) as CodexRecordedTurn;
}
