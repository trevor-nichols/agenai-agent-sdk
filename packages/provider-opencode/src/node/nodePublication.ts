// ------------------------------------------------------------------------------------------------
//                nodePublication.ts - Collaboration nodes as published: identity fixed when it leaves the instance, late credentials told (D56)
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { parseAgentCollaborationNode, type AgentCollaborationNode } from '@agen-ai/agent-protocol';
import { AgentCollaborationNodeSchema } from '@agen-ai/agent-protocol/zod';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { guardProtocolValue } from './credentialFields.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { openCodeFittedAt, openCodeFittedOf, openCodeHoldFitted } from './fittedPositions.js';
import { openCodeTextOf, type OpenCodeFittedText } from './fittedText.js';
import type { ProtocolSchema } from './protocolShapes.js';

export type OpenCodePublishedNodeField = 'title' | 'objective' | 'progress' | 'outcome';

export type OpenCodeCollaborationIdentity = Readonly<{ title: string | OpenCodeFittedText; objective: string | OpenCodeFittedText }>;

/** Collaboration nodes whose first-published identity a publication remembers before the oldest is dropped. */
const IDENTITIES_MAX = 4_096;

export interface OpenCodeNodePublication {
  /**
   * One observation of a node, from an event or a control's answer, guarded and shown; `final` when it leaves the
   * instance (an event as it is released, a control's answer), which fixes its identity and a set outcome.
   */
  readonly observe: (source: AgentCollaborationNode, final?: boolean) => AgentCollaborationNode;
  /** The state a node published as `shown` was observed from; `shown` itself for any other. */
  readonly sourceOf: (shown: AgentCollaborationNode) => AgentCollaborationNode;
  /** How a node not yet released shows its title and objective: rendered from OpenCode's text with the credentials known then. */
  readonly name: (collaborationId: string, identity: () => OpenCodeCollaborationIdentity) => void;
  /**
   * Fields of released nodes fixed before the credential set last grew (identity at first release, a set outcome's
   * message, progress at the latest) in which the settlement rule would now replace something, each value named once.
   */
  readonly lateFields: () => readonly Readonly<{ collaborationId: string; field: OpenCodePublishedNodeField }>[];
}

export function createOpenCodeNodePublication(input: Readonly<{
  credentials: OpenCodeCredentialGuard;
  policy?: ProviderDisplayPolicy;
  /** `value` read by `schema` with its prose shown, holding what it publishes by position. */
  showAll: <T>(value: T, schema: ProtocolSchema) => T;
}>): OpenCodeNodePublication {
  /** Each collaboration node's title and objective as first published. */
  const identities = new Map<string, OpenCodeCollaborationIdentity>();
  /** Each terminal node's outcome as first published, which every later observation keeps. */
  const outcomes = new Map<string, NonNullable<AgentCollaborationNode['outcome']>>();
  const sources = new Map<string, () => OpenCodeCollaborationIdentity>();
  /** Each node as last published, with the graph's node it came from: published again, it comes back exactly so. */
  const observed = new Map<string, Readonly<{ source: AgentCollaborationNode; shown: AgentCollaborationNode }>>();
  /** Published field values already named in a late-credential warning, by node and field. */
  const named = new Map<string, true>();
  const remember = <V>(map: Map<string, V>, key: string, value: V) => {
    map.set(key, value);
    if (map.size > IDENTITIES_MAX) map.delete(map.keys().next().value!);
  };
  /**
   * An identity is final once a node carrying it leaves the instance (`final`): until then each observation renders it
   * again from OpenCode's text with the credentials known now, so one released after a credential was learned has it.
   */
  const restoreIdentity = <N extends Pick<AgentCollaborationNode, 'collaborationId' | 'title' | 'objective'>>(node: N, final: boolean): N => {
    const own = { title: openCodeFittedAt(node, 'title', node.title) ?? node.title, objective: openCodeFittedAt(node, 'objective', node.objective) ?? node.objective };
    const { title, objective } = identities.get(node.collaborationId) ?? sources.get(node.collaborationId)?.() ?? own;
    if (final && !identities.has(node.collaborationId)) {
      remember(identities, node.collaborationId, { title, objective });
      sources.delete(node.collaborationId);
    }
    const fitted = new Map(openCodeFittedOf(node) ?? []);
    for (const [key, value] of [['title', title], ['objective', objective]] as const) {
      if (typeof value === 'string') fitted.delete(key);
      else fitted.set(key, value);
    }
    const restored = openCodeTextOf(title) === node.title && openCodeTextOf(objective) === node.objective ? node
      : { ...node, title: openCodeTextOf(title), objective: openCodeTextOf(objective) };
    return openCodeHoldFitted(restored, fitted);
  };
  /** The credential set's revision and the count of released observations at the last scan for late fields. */
  let scanned: string | undefined;
  let releases = 0;
  /**
   * A node's state published again (an `inspect`, a steer's or a stop's answer, a terminal state an event repeats) comes
   * back exactly as it was published, never guarded again: the runtime refuses a changed state without a newer one. A
   * new state is a new observation, rendered with the credentials known now.
   */
  const republished = (node: AgentCollaborationNode) => {
    const last = observed.get(node.collaborationId);
    return last !== undefined && isDeepStrictEqual(last.source, node) ? last.shown : undefined;
  };

  /**
   * One observation of a node, from an event or a control's answer. Published again, it is returned exactly as it was,
   * before any guard or policy call. A new one is guarded and shown; its identity, and its outcome once set, are the
   * ones first published, never rendered or shown to the policy again.
   */
  function observeNode(source: AgentCollaborationNode, final = true): AgentCollaborationNode {
    const again = republished(source);
    if (again && identities.has(source.collaborationId)) return markReleased(again, final);
    const outcome = source.outcome === undefined ? undefined : outcomes.get(source.collaborationId);
    const { outcome: _native, ...unsettled } = source;
    const open = outcome === undefined ? source : unsettled;
    const safe = restoreIdentity(guardProtocolValue(input.credentials, open, AgentCollaborationNodeSchema), final);
    const shown = input.policy ? restoreIdentity(input.showAll(safe, AgentCollaborationNodeSchema), final) : safe;
    const node = parseAgentCollaborationNode(outcome === undefined ? shown : { ...shown, outcome });
    remember(observed, source.collaborationId, { source, shown: node });
    return markReleased(openCodeHoldFitted(node, openCodeFittedOf(shown)), final);
  }

  /**
   * The credential set's revision when each node's fields were fixed as released: its identity at its first release, its
   * outcome at the release that set it (kept for good from then), its progress at its latest. Only a field fixed before
   * the set grew can hold a credential learned since.
   */
  const released = new Map<string, Readonly<{ identity: number; outcome?: number; progress: number }>>();
  const markReleased = (node: AgentCollaborationNode, final: boolean) => {
    if (!final) return node;
    const revision = input.credentials.revision();
    const before = released.get(node.collaborationId);
    if (node.outcome !== undefined && !outcomes.has(node.collaborationId)) remember(outcomes, node.collaborationId, node.outcome);
    const outcome = before?.outcome ?? (node.outcome === undefined ? undefined : revision);
    released.delete(node.collaborationId);
    remember(released, node.collaborationId, { identity: before?.identity ?? revision, progress: revision, ...(outcome === undefined ? {} : { outcome }) });
    releases += 1;
    return node;
  };


  return Object.freeze({
    observe: observeNode,
    sourceOf(shown: AgentCollaborationNode) {
      const last = observed.get(shown.collaborationId);
      return last !== undefined && isDeepStrictEqual(last.shown, shown) ? last.source : shown;
    },
    name(collaborationId: string, identity: () => OpenCodeCollaborationIdentity) {
      if (!identities.has(collaborationId)) remember(sources, collaborationId, identity);
    },
    lateFields() {
      // A node released after the last scan is scanned too, whatever revision the set is at.
      if (scanned === `${input.credentials.revision()}:${releases}`) return [];
      scanned = `${input.credentials.revision()}:${releases}`;
      const late: { collaborationId: string; field: OpenCodePublishedNodeField }[] = [];
      for (const [collaborationId, { shown }] of observed) {
        const at = released.get(collaborationId);
        if (at === undefined) continue;
        const before = (fixed: number | undefined) => fixed !== undefined && fixed < input.credentials.revision();
        const fields = { title: before(at.identity) ? shown.title : undefined, objective: before(at.identity) ? shown.objective : undefined,
          progress: before(at.progress) ? shown.progress : undefined,
          outcome: before(at.outcome) && shown.outcome?.kind === 'failed' ? shown.outcome.error.message : undefined };
        for (const [field, value] of Object.entries(fields) as [OpenCodePublishedNodeField, string | undefined][]) {
          const key = `${collaborationId}\u0000${field}\u0000${value}`;
          // D56's view of OpenCode's value as it was first published, ends included: this only tells, and publishes nothing.
          if (value === undefined || named.has(key) || input.credentials.redact(value) === value) continue;
          remember(named, key, true);
          late.push({ collaborationId, field });
        }
      }
      return late;
    },
  });
}
