// ------------------------------------------------------------------------------------------------
//                mapperParityExcuses.ts - What an unknown classification alone may change in published output - Dependencies: matrixCases
// ------------------------------------------------------------------------------------------------

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../../src/node/protocol.js';
import { UNKNOWN_KIND } from './mapperMatrix.js';
import type { PlayedMatrixTurn } from './mapperMatrixRun.js';
import { leafCounts } from './mapperParityLeaves.js';
import { changesClassification, type MatrixCase } from './matrixCases.js';

interface Output {
  readonly kind: 'event';
  readonly event: AgentEvent & { readonly providerRefs?: { readonly itemId?: string } };
  readonly evidence?: { readonly source?: string; readonly data?: unknown };
}

interface Rule {
  /** Why the classification alone decides these fields. */
  readonly why: string;
  readonly outputs: (output: Output) => boolean;
  /** The fields of those outputs, by path from the output; an absent pattern takes the whole output. */
  readonly fields?: RegExp;
  /** The outputs leave the recorded replay's sequence of event types as well. */
  readonly withheld?: boolean;
  /** Outputs of the changed replay left out of its sequence of event types. */
  readonly added?: (output: Output) => boolean;
}

export interface ParityExcuses {
  /** Leaves of the recorded replay's changed turn the changed replay may withhold. */
  readonly leaves: ReadonlyMap<string, number>;
  /** Events of the recorded replay's changed turn, by index, the changed replay may withhold. */
  readonly withheldEvents: ReadonlySet<number>;
  /** Events of the changed replay's changed turn, by index, it may add. */
  readonly addedEvents: ReadonlySet<number>;
}

const params = (message: CodexAppServerInboundMessage) => ((message as { params?: CodexJsonObject }).params ?? {}) as {
  item?: { id?: unknown; type?: unknown }; itemId?: unknown;
};
const methodOf = (message: CodexAppServerInboundMessage) => (message as { method?: string }).method;
const outputsOf = (turn: PlayedMatrixTurn | undefined) => (turn?.published ?? []).filter((output): output is Output => (output as Output).kind === 'event');
/** The usage observation a turn's end settles: one whose evidence is the outcome, or a failed turn's incomplete checkpoint. */
const settlement = (output: Output) => output.event.type === 'usage.observed'
  && (Object.hasOwn((output.evidence?.data ?? {}) as object, 'outcome')
    || JSON.stringify((output.event.payload as { measurement?: unknown }).measurement ?? null).includes('"native_result_incomplete"'));
const nodeOf = (output: Output) => (output.event.payload as { node?: { collaborationId?: string } }).node?.collaborationId;

/** An approval of an item's method classifies the item before Codex starts it. */
const APPROVAL_ITEM_METHODS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']);

/** Whether the changed type is the first to classify its item, the classification the item keeps. */
function classifiesItem(matrixCase: MatrixCase, itemId: unknown): boolean {
  const { turn } = matrixCase;
  const first = [...turn.beforeApproval, ...turn.approval ? [turn.approval] : [], ...turn.afterApproval].find((message) =>
    ((methodOf(message) === 'item/started' || methodOf(message) === 'item/completed') && params(message).item?.id === itemId)
    || (APPROVAL_ITEM_METHODS.has(methodOf(message) ?? '') && params(message).itemId === itemId));
  return first !== undefined && params(first).item?.type === UNKNOWN_KIND;
}

function rules(matrixCase: MatrixCase, recorded: readonly Output[]): readonly Rule[] {
  const at = matrixCase.position!.path.join('.');
  const carriers = matrixCase.messages ?? [];
  const methods = new Set(carriers.map(methodOf));
  const itemId = carriers.length > 0 ? params(carriers[0]!).item?.id : undefined;
  const ofItem = (output: Output) => itemId !== undefined && output.event.providerRefs?.itemId === itemId;
  const itemEvent = (output: Output) => ofItem(output) && output.event.type.startsWith('item.');
  const fromCarriers = (output: Output) => methods.has(output.evidence?.source) && (itemId === undefined || ofItem(output));
  const leftOpen = (output: Output) => itemEvent(output) && output.event.type === 'item.updated' && output.evidence?.source === 'item/completed';
  const outcome: readonly Rule[] = [{
    why: 'An item\'s outcome comes from all of its evidence; without known success its turn\'s end settles it, never as a success.',
    outputs: itemEvent,
    fields: /^event\.payload\.status$/u,
  }, {
    why: 'An item its completion leaves open is updated, not completed, in either replay.',
    outputs: leftOpen,
    withheld: true,
  }];
  const index = (pattern: RegExp) => pattern.exec(at)?.[1];
  if (matrixCase.position?.kind === 'object') {
    // An added key of Codex's map of subagent states is a subagent whose state has no status.
    return at === 'params.item.agentsStates' ? outcome : [];
  }
  if (at === 'params.turn.status') {
    return [{
      why: 'A turn status this provider does not know ends the turn as failed (D36), which has no history anchor.',
      outputs: (output) => output.event.type === 'turn.completed',
      fields: /^event\.(?:payload\.outcome|providerRefs\.historyAnchor)$/u,
    }, {
      why: 'The usage a turn\'s end settles records its outcome, and a failed turn settles a usage observation of its own.',
      outputs: settlement,
      fields: /^(?:event\.payload\.measurement\.reasons\.\d+|evidence\.data\.outcome)$/u,
      withheld: true,
    }];
  }
  if (at === 'params.item.status') {
    return [...outcome, {
      why: 'An image whose status this provider does not know stays pending, whatever Codex saved.',
      outputs: (output) => output.event.type === 'resource.updated' && fromCarriers(output)
        && (output.event.payload as { resource?: { status?: string } }).resource?.status !== 'pending',
      withheld: true,
    }];
  }
  if (/^params\.item\.(?:agentsStates\.[^.]+\.status|kind)$/u.test(at)) {
    return [...outcome, {
      why: 'A subagent state maps to the collaboration node\'s status and, once terminal, its outcome.',
      outputs: (output) => output.event.type === 'collaboration.updated' && fromCarriers(output),
      fields: /^event\.payload\.node\.(?:status|outcome\..+)$/u,
    }];
  }
  if (at === 'params.item.tool') {
    return [{ why: 'A collaboration tool names the action the item summarizes.', outputs: fromCarriers, fields: /^event\.payload\.details\.actionSummary$/u }];
  }
  const change = index(/^params\.item\.changes\.(\d+)\.kind\.type$/u);
  if (change !== undefined) {
    return [{ why: 'A change kind maps to the change\'s kind.', outputs: fromCarriers, fields: new RegExp(`^event\\.payload\\.details\\.changes\\.${change}\\.changeKind$`, 'u') }];
  }
  const step = index(/^params\.plan\.(\d+)\.status$/u);
  if (step !== undefined) {
    return [{ why: 'A plan step status maps to the step\'s status.', outputs: fromCarriers, fields: new RegExp(`^event\\.payload\\.steps\\.${step}\\.status$`, 'u') }];
  }
  const decision = index(/^params\.availableDecisions\.(\d+)(?:\.|$)/u);
  if (decision !== undefined) {
    const decisionTag = index(/^params\.availableDecisions\.\d+\.(acceptWithExecpolicyAmendment|applyNetworkPolicyAmendment)$/u);
    return [{
      why: 'An approval decision decides its option\'s label, description, whether it approves, and what Codex remembers.',
      outputs: (output) => output.event.type === 'request.opened' && fromCarriers(output),
      fields: new RegExp(`^event\\.payload\\.request\\.options\\.${decision}\\.(?:label|description|decision|consequence\\..+)$`, 'u'),
    }, ...(matrixCase.position?.kind === 'tag' && decisionTag !== undefined ? [{
      why: 'An unfamiliar decision stays available for replying. Its undeclared variant is omitted from source evidence.',
      outputs: fromCarriers,
      fields: new RegExp(`^evidence\\.data\\.availableDecisions\\.${decision}\\.${decisionTag}(?:\\.|$)`, 'u'),
    }] : [])];
  }
  if (at !== 'params.item.type') return [];
  const summarized: Rule = {
    why: 'The evidence of a known file change counts its changes instead of copying them.',
    outputs: (output) => itemEvent(output) && fromCarriers(output),
    fields: /^evidence\.data\.item\.changes\.fileCount$/u,
  };
  const diffs: Rule = {
    why: 'Only a message that names its item a file change carries a diff, published where Codex names it one.',
    outputs: (output) => ofItem(output) && output.event.type === 'content.delta'
      && (output.event.payload as { streamKind?: string }).streamKind === 'file_change_output',
    withheld: true,
  };
  if (!classifiesItem(matrixCase, itemId)) return [summarized, diffs];
  const derived = (output: Output) => fromCarriers(output) && (output.event.type === 'collaboration.updated' || output.event.type === 'resource.updated');
  const started = new Set<string | undefined>(recorded.filter(derived).map(nodeOf).filter((node) => node !== undefined));
  const published = recorded.some(itemEvent);
  return [summarized, diffs, ...outcome, {
    why: 'The observation whose native type was changed carries no details. A later known lifecycle observation reclassifies it.',
    outputs: (output) => itemEvent(output) && fromCarriers(output),
    fields: /^event\.payload\.(?:itemKind|details\..+)$/u,
    added: (output) => !published && itemEvent(output),
  }, {
    why: 'Only a known item type tells a collaboration or a generated image apart.',
    outputs: derived,
    withheld: true,
  }, {
    why: 'A subagent a collaboration item of an unknown type started has no objective the provider knows.',
    outputs: (output) => !derived(output) && output.event.type === 'collaboration.updated' && started.has(nodeOf(output)),
    fields: /^event\.payload\.node\.objective$/u,
  }];
}

/** What the recorded replay published that the changed one may withhold or change, each for the reason its rule states. */
export function parityExcuses(matrixCase: MatrixCase, recorded: PlayedMatrixTurn | undefined, changed: PlayedMatrixTurn | undefined): ParityExcuses {
  const leaves = new Map<string, number>();
  const withheldEvents = new Set<number>();
  const addedEvents = new Set<number>();
  const addsField = matrixCase.position?.kind === 'object' && matrixCase.answer === undefined;
  if (!changesClassification(matrixCase) && !addsField) return { leaves, withheldEvents, addedEvents };
  const applied = rules(matrixCase, outputsOf(recorded));
  outputsOf(recorded).forEach((output, index) => {
    for (const rule of applied.filter((candidate) => candidate.outputs(output))) {
      leafCounts(output, leaves, rule.fields);
      if (rule.withheld) withheldEvents.add(index);
    }
  });
  outputsOf(changed).forEach((output, index) => {
    if (applied.some((rule) => (rule.withheld && rule.outputs(output)) || rule.added?.(output))) addedEvents.add(index);
  });
  return { leaves, withheldEvents, addedEvents };
}
