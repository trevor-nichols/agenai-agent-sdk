import {
  AGENT_COLLABORATION_PROGRESS_MAX_LENGTH,
  type AgentCollaborationId,
  type AgentCollaborationNode,
  type AgentProviderRefs,
} from '@agen-ai/agent-protocol';
import { createAgentEventOutput, createAgentProviderEvidence, type AgentProviderEventOutput } from '@agen-ai/agent-runtime';

import type { CodexCredentialSet } from './credentials.js';
import { codexFailureWithoutExit } from './diagnostics.js';
import type { CodexProviderDiagnostic } from './options.js';

type Field = NonNullable<CodexProviderDiagnostic['field']>;
type Identity = Pick<AgentCollaborationNode, 'title' | 'objective'>;
interface Sources {
  readonly readIdentity?: () => Identity;
  readonly readProgress?: (maxLength?: number) => string | undefined;
}

interface Publication {
  readIdentity?: Sources['readIdentity'];
  node?: AgentCollaborationNode;
  readonly wording: Map<Field, Set<string>>;
  readonly warnings: Field[];
}

interface Observation {
  readonly publication: Publication;
  readonly readProgress?: Sources['readProgress'];
  shown?: AgentCollaborationNode;
}

const observations = new WeakMap<object, Observation>();
const published = new WeakSet<object>();

/** The mapper's parsed copy refers to the same native observation as the graph node. */
export function trackCodexCollaborationPublication(node: AgentCollaborationNode, previous: unknown, sources?: Sources): void {
  const prior = previous !== null && typeof previous === 'object' ? observations.get(previous) : undefined;
  if (prior && !sources) {
    observations.set(node, prior);
    return;
  }
  observations.set(node, {
    publication: prior?.publication ?? { readIdentity: sources?.readIdentity, wording: new Map(), warnings: [] },
    readProgress: sources?.readProgress,
  });
}

export function lastPublishedCodexCollaboration(node: AgentCollaborationNode): AgentCollaborationNode | undefined {
  return observations.get(node)?.publication.node;
}

function warningCode(field: Field): string {
  return field === 'title' || field === 'objective' ? 'codex_collaboration_identity_credential_learned'
    : 'codex_collaboration_observation_credential_learned';
}

/** Notice even between turns, without changing the published cache or scheduling a synthetic observation. */
export function observeCodexCollaborationWording(
  credentials: CodexCredentialSet, notify: (diagnostic: CodexProviderDiagnostic) => void,
) {
  type Entry = Readonly<{ reference: WeakRef<Publication>; collaborationId: AgentCollaborationId }>;
  const entries = new Set<Entry>();
  const collected = new FinalizationRegistry<Entry>((entry) => { entries.delete(entry); });
  let known = new Set(credentials.values());
  credentials.onLearned(() => {
    const current = credentials.values();
    const newlyLearned = current.filter((value) => !known.has(value));
    known = new Set(current);
    for (const { reference, collaborationId } of entries) {
      const record = reference.deref();
      if (!record) continue;
      for (const [field, wording] of record.wording) {
        for (const value of newlyLearned) {
          // A published observation is already settled. Only new whole matches affect it.
          if (![...wording].some((word) => word.includes(value))) continue;
          record.warnings.push(field);
          notify(Object.freeze({ ...codexFailureWithoutExit(warningCode(field)), collaborationId, field }));
        }
      }
    }
  });
  return (record: Publication, collaborationId: AgentCollaborationId) => {
    const entry = { reference: new WeakRef(record), collaborationId };
    entries.add(entry);
    collected.register(record, entry);
  };
}

function rememberWording(record: Publication, node: AgentCollaborationNode): void {
  const failed = node.outcome?.kind === 'failed' ? node.outcome.error.message : undefined;
  const fields = [
    ['title', node.title], ['objective', node.objective], ['progress', node.progress], ['outcome.error.message', failed],
  ] as const;
  for (const [field, word] of fields) {
    if (word === undefined) continue;
    let history = record.wording.get(field);
    if (!history) {
      history = new Set();
      record.wording.set(field, history);
    }
    history.add(word);
  }
}

/** Inspect and repeat delivery use the exact published node. Only a native observation renders fresh wording. */
export function publishCodexCollaborationNode(
  original: object, credentials: CodexCredentialSet, observe: ReturnType<typeof observeCodexCollaborationWording>,
  guard: (node: object, resolved?: readonly string[]) => object,
): object {
  if (published.has(original)) return original;
  const observation = observations.get(original);
  if (!observation) return guard(original);
  if (observation.shown) return observation.shown;

  const record = observation.publication;
  const previous = record.node;
  const source = original as AgentCollaborationNode;
  const resolved = credentials.values();
  const progress = observation.readProgress?.(AGENT_COLLABORATION_PROGRESS_MAX_LENGTH);
  const message = source.outcome?.kind === 'failed' && !previous?.outcome ? observation.readProgress?.() : undefined;
  const candidate = {
    ...source,
    ...(!previous ? record.readIdentity?.() : {}),
    ...(progress === undefined ? {} : { progress }),
    ...(message === undefined || source.outcome?.kind !== 'failed' ? {} : {
      outcome: { ...source.outcome, error: { ...source.outcome.error, message } },
    }),
  };
  const guarded = guard(candidate, resolved) as AgentCollaborationNode;
  const node = Object.freeze({
    ...guarded,
    ...(previous ? { title: previous.title, objective: previous.objective } : {}),
    ...(previous?.outcome ? { outcome: previous.outcome } : {}),
  });
  observation.shown = node;
  record.node = node;
  record.readIdentity = undefined;
  published.add(node);
  rememberWording(record, node);
  if (!previous) observe(record, node.collaborationId);
  return node;
}

/** A later native update carries the notice without changing the node or overtaking its preceding items. */
export function codexCollaborationCredentialWarning(
  value: unknown, guardRefs: (refs: AgentProviderRefs) => AgentProviderRefs | undefined,
): AgentProviderEventOutput | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const output = value as Partial<AgentProviderEventOutput>;
  if (output.kind !== 'event' || output.event?.type !== 'collaboration.updated') return undefined;
  const { protocolVersion, sessionId, turnId, occurredAt, providerRefs, payload } = output.event;
  const record = observations.get(payload.node)?.publication;
  const node = record?.node;
  const field = record?.warnings.shift();
  if (!record || !node || field === undefined) return undefined;
  const refs = providerRefs && guardRefs(providerRefs);
  return createAgentEventOutput({
    protocolVersion, sessionId, turnId, occurredAt,
    type: 'runtime.warning',
    ...(refs ? { providerRefs: refs } : {}),
    payload: {
      code: warningCode(field),
      message: 'A credential learned after publication affects a displayed Codex collaboration field.',
      context: { operation: field, component: 'codex_app_server' },
    },
  }, {
    evidence: createAgentProviderEvidence({
      category: 'provider_event',
      source: 'codex/collaboration/credentialLearned',
      data: { collaborationId: node.collaborationId, field },
    }),
  });
}
