// ------------------------------------------------------------------------------------------------
//                turnPublication.ts - One turn's outputs in order, the items they leave open, and their close
// ------------------------------------------------------------------------------------------------

import { parseAgentProviderRefs, type AgentEvent, type AgentItemSnapshot, type AgentProviderRefs, type AgentTokenUsageObservation } from '@agen-ai/agent-protocol';
import { createAgentEventOutput, type AgentProviderOutput } from '@agen-ai/agent-runtime';

import { openCodeEventOutput } from './fittedPositions.js';
import { OPENCODE_WARNING_WITHHELD_MESSAGE } from './constants.js';
import type { OpenCodeDisplay } from './displayText.js';
import { createOpenCodePublication } from './publication.js';
import { completeOpenCodeCompaction } from './events/compactionItems.js';
import { completeOpenCodeContent } from './events/content.js';
import { openCodeClosedStatus } from './events/toolOutcome.js';
import { closeOpenCodeTools, type OpenCodeToolMappingInput } from './events/tools.js';
import { openCodeOutput, openCodeProviderRefs, openCodeSessionScope, openCodeSessionScopes } from './events/types.js';

type Outcome = 'completed' | 'failed' | 'canceled';

/** The provider references an event may go without: OpenCode's item and request ids, which nothing hands back. */
const OMISSIBLE_REFERENCES: ReadonlySet<string> = new Set(['itemId', 'requestId']);

export interface OpenCodeTurnPublication {
  /** Publishes a batch through the display boundary, all of it or none, recording the items it starts and ends. */
  readonly publish: (outputs: readonly AgentProviderOutput[]) => readonly AgentProviderOutput[];
  /** A batch published for inspection; only `commit` records it and hands it to the turn. */
  readonly stage: (outputs: readonly AgentProviderOutput[], publishOutput?: OpenCodeDisplay['publishOutput']) => Readonly<{
    outputs: readonly AgentProviderOutput[];
    commit: () => readonly AgentProviderOutput[];
  }>;
  /**
   * The one end of a turn or operation, on every exit: what OpenCode reported and the turn still holds is published
   * first, then every item still open ends, then the usage aggregate. Text a session's state holds is released (its
   * credential-held tail included), and its tools end at their outcome over every detail OpenCode reported for them,
   * through the state of the session that owns them, the bound session's or a subagent's; anything else ends from the
   * snapshot last published for it. Nothing an item showed is lost, and none is left open, success never claimed
   * without OpenCode's own evidence. When OpenCode ended the turn's execution and the connection stays, a subagent's
   * open part or call ends here as this turn's segment and continues in the next turn, whose items link to it; on any
   * other exit what earlier turns carried ends too. Nothing is published after the turn completed.
   */
  readonly teardown: (mapping: OpenCodeToolMappingInput, outcome: Outcome, usage?: () => AgentTokenUsageObservation | undefined)
    => readonly AgentProviderOutput[];
}

/**
 * Every output a turn or operation yields passes through one of these, so whatever started an item, every exit ends it
 * through `teardown`: the turn's end, a stream failure or crash, a refused publication, a cancel, an interrupt or a close.
 */
export function createOpenCodeTurnPublication(display: OpenCodeDisplay): OpenCodeTurnPublication {
  const open = new Map<string, Readonly<{ providerRefs?: AgentProviderRefs; snapshot: AgentItemSnapshot }>>();
  /** The instance's credentials alone, no display policy: what the provider's own fixed forms go through. */
  const plain = createOpenCodePublication(display.credentials).publishOutput;
  let ended = false;

  function record(outputs: readonly AgentProviderOutput[]): void {
    for (const output of outputs) {
      if (output.kind !== 'event') continue;
      const { event } = output;
      if (event.type === 'item.started' || event.type === 'item.updated') {
        open.set(event.payload.itemId, { ...(event.providerRefs ? { providerRefs: event.providerRefs } : {}), snapshot: event.payload });
      } else if (event.type === 'item.completed') open.delete(event.payload.itemId);
      else if (event.type === 'turn.completed') ended = true;
    }
  }

  /**
   * A warning the provider generated, published as written; when that fails, its fixed form: the same code, context,
   * references and evidence (what it names, which no display policy rewrites) with the prose withheld; when even that
   * fails, left out.
   * A provider's warning never blocks, reorders or holds back OpenCode's events.
   */
  function warning(output: Extract<AgentProviderOutput, { kind: 'event' }>, publishOutput: typeof display.publishOutput): AgentProviderOutput[] {
    try {
      return [publishOutput(output)];
    } catch {
      try {
        const { event: native, kind: _kind, ...wrappers } = output;
        const event = native as Extract<AgentEvent, { type: 'runtime.warning' }>;
        const { context } = event.payload;
        return [plain(createAgentEventOutput({ ...event, payload: { code: event.payload.code, message: OPENCODE_WARNING_WITHHELD_MESSAGE,
          ...(context === undefined ? {} : { context }) } } as AgentEvent, wrappers))];
      } catch {
        return [];
      }
    }
  }

  /**
   * Identifiers pass verbatim; an optional provider reference (an item's or a request's) that is, as a whole, one of the
   * instance's credentials (item 6's one exception) is left out of its event, which is published beside the content-free
   * refusal warning naming the field: after it, or before it when it ends the turn. What the application supplied or
   * hands back (its turn, OpenCode's session, a history anchor to fork or revert at) is never left out.
   */
  function withoutProtectedReferences(output: AgentProviderOutput): AgentProviderOutput[] {
    if (output.kind !== 'event' || !output.event.providerRefs) return [output];
    const { event: { providerRefs, ...event }, kind: _kind, ...wrappers } = output;
    const withheld = Object.entries(providerRefs).filter(([field, value]) => OMISSIBLE_REFERENCES.has(field) && typeof value === 'string'
      && display.credentials.protects(value)).map(([field]) => field);
    if (withheld.length === 0) return [output];
    const kept = Object.fromEntries(Object.entries(providerRefs).filter(([field]) => !withheld.includes(field)));
    const { protocolVersion, sessionId, occurredAt } = event;
    const turn = 'turnId' in event && event.turnId !== undefined ? { turnId: event.turnId } : {};
    const published = openCodeEventOutput({ ...event, ...(Object.keys(kept).length ? { providerRefs: parseAgentProviderRefs(kept) } : {}) } as AgentEvent, wrappers, event);
    const notice = createAgentEventOutput({ protocolVersion, sessionId, ...turn, occurredAt, type: 'runtime.warning', payload: { code: 'opencode_identifier_withheld',
      message: 'An OpenCode identifier for this event is one of the instance\'s credentials, so it is left out.',
      context: { component: 'providerRefs', operation: withheld.join(',') } } } as AgentEvent);
    return event.type === 'turn.completed' ? [notice, published] : [published, notice];
  }

  function stage(outputs: readonly AgentProviderOutput[], publishOutput = display.publishOutput) {
    const published = outputs.flatMap(withoutProtectedReferences).flatMap((output) => (output.kind === 'event' && output.event.type === 'runtime.warning'
      ? warning(output, publishOutput) : [publishOutput(output)]));
    return Object.freeze({ outputs: published, commit: () => { record(outputs); return published; } });
  }

  /**
   * Closes only items the turn published, or the continuation of a part an earlier turn carried, each after the text it
   * still held; a start or text that cannot be published is left to the next pass. An item always completes: a close
   * whose details cannot be published completes the item with its identity, kind and status alone, and says so.
   */
  function attempt(outputs: () => readonly AgentProviderOutput[]): readonly AgentProviderOutput[] {
    let built: readonly AgentProviderOutput[];
    try { built = outputs(); } catch { return []; }
    const published: AgentProviderOutput[] = [];
    for (const output of built) {
      if (output.kind !== 'event') continue;
      const { event } = output;
      if (event.type !== 'item.started' && !((event.type === 'item.completed' || event.type === 'content.delta') && open.has(event.payload.itemId))) continue;
      try {
        published.push(...stage([output]).commit());
      } catch {
        if (event.type === 'item.completed') published.push(...withheld(event));
      }
    }
    return published;
  }

  /**
   * An item's end without the details its publication refused: its identity, kind (fixed when first published), status
   * and OpenCode's references only, and a content-free warning, through no display policy, which may be what failed.
   */
  function withheld(event: Extract<AgentEvent, { type: 'item.completed' }>): readonly AgentProviderOutput[] {
    const { itemId, itemKind, status } = event.payload;
    const outputs = [createAgentEventOutput({ ...event, payload: { itemId, itemKind, status } as typeof event.payload }),
      createAgentEventOutput({ ...event, type: 'runtime.warning', payload: { code: 'opencode_item_details_withheld',
        message: `OpenCode item ${itemId} ended without the details its publication refused.` } } as AgentEvent)];
    try {
      const published = outputs.flatMap(withoutProtectedReferences).map(plain);
      record(outputs);
      return published;
    } catch {
      return [];
    }
  }

  return Object.freeze<OpenCodeTurnPublication>({
    publish: (outputs) => stage(outputs).commit(),
    stage,
    teardown(mapping, outcome, usage) {
      if (ended) return [];
      const rest = openCodeClosedStatus(outcome);
      // OpenCode ended the turn's execution and keeps the connection, so its subagents keep running in the background.
      const continuing = mapping.state.terminal !== undefined;
      if (!continuing) {
        const sessions = [...mapping.state.carried.steps.keys(), ...mapping.state.carried.tools.keys()].map((key) => key.slice(0, key.indexOf('\u0000')));
        for (const sessionId of [...sessions, ...mapping.state.carried.compactions.keys()]) {
          if (sessionId && sessionId !== mapping.context.nativeSessionId) openCodeSessionScope(mapping, sessionId);
        }
      }
      const scopes = openCodeSessionScopes(mapping);
      const closed = [
        ...scopes.flatMap((scope) => attempt(() => completeOpenCodeContent({ ...scope, closedBy: outcome, continuing }))),
        ...scopes.flatMap((scope) => attempt(() => closeOpenCodeTools({ ...scope, closedBy: outcome, continuing }))),
        ...scopes.flatMap((scope) => attempt(() => completeOpenCodeCompaction({ ...scope, closedBy: outcome, continuing }))),
        ...[...open.values()].flatMap((item) => attempt(() => [openCodeOutput(mapping.context, mapping.occurredAt, {
          type: 'item.completed', ...(item.providerRefs ? { providerRefs: item.providerRefs } : {}), payload: { ...item.snapshot, status: rest },
        })])),
      ];
      const observed = usage?.();
      if (!observed) return closed;
      return [...closed, ...stage([openCodeOutput(mapping.context, mapping.occurredAt, {
        type: 'usage.observed', providerRefs: openCodeProviderRefs(mapping.context), payload: observed })]).commit()];
    },
  });
}
