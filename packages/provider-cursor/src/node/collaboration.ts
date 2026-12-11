// ------------------------------------------------------------------------------------------------
//                collaboration.ts - Native task identity, parentage and inspection
// ------------------------------------------------------------------------------------------------

import {
  AGENT_COLLABORATION_GRAPH_LIMITS, AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH,
  AGENT_COLLABORATION_RESULT_REFERENCES_MAX_LENGTH, AGENT_COLLABORATION_TITLE_MAX_LENGTH, compareStringsByUnicodeCodePoint,
  parseAgentCollaborationId, parseAgentIsoDateTime,
  type AgentArtifactId, type AgentCollaborationNode, type AgentCollaborationOutcome,
} from '@agen-ai/agent-protocol';
import { createCursorChildSteps, type ChildTextKind } from './childSteps.js';
import type { CursorDisplay } from './display.js';
import { cursorError, record, renderCursorErrorText, string, type CursorErrorText } from './native.js';
import type { CursorPublication, CursorReferences } from './publication.js';
import { cursorPublishedCredentialMatch, cursorPublishedText, type CursorPublishedText } from './textGuard.js';

type TranscriptKind = ChildTextKind;
type SegmentOutcome = 'completed' | 'failed' | 'canceled';
type TaskDisplayFields = Partial<Record<'title' | 'objective' | 'progress' | 'outcome_message', CursorPublishedText>>;

export type CursorTaskObservation = {
  callId: string;
  parent?: string;
  args: unknown;
  result?: unknown;
  phase: 'running' | 'terminal' | 'unknown';
  outcome?: AgentCollaborationOutcome;
  failure?: CursorErrorText;
};

export function cursorTaskStreamOutcome(status: unknown): AgentCollaborationOutcome | undefined {
  switch (status) {
    case 'completed': case 'finished': return { kind: 'completed' };
    case 'error': case 'failed': return { kind: 'failed', error: cursorError('cursor_subagent_failed', 'Cursor reported a subagent failure.') };
    case 'cancelled': case 'canceled': return { kind: 'canceled', reason: 'other' };
    default: return undefined;
  }
}

export function createCursorCollaboration(display: CursorDisplay) {
  const nodes = new Map<string, AgentCollaborationNode>();
  const displayed = new Map<string, TaskDisplayFields>();
  const observedAt = (previous?: AgentCollaborationNode) => parseAgentIsoDateTime(
    new Date(Math.max(Date.now(), previous ? Date.parse(previous.updatedAt) + 1 : 0)).toISOString(),
  );
  const agentIds = new Map<string, string>();
  const nativeIds = new Map<string, string>();
  const provisional = new Map<string, string>();
  const attached = new Map<string, string>();
  const publishedConversation = new Map<string, string | undefined>();
  const lastUpdate = new Map<string, number>();
  let sequence = 0;
  type Final = { outcome?: AgentCollaborationOutcome; failure?: CursorErrorText; message?: CursorPublishedText; publication: CursorPublication };
  const finals = new Map<string, Final>();
  const aliases = new Map<string, string>();
  const childOwner = (call: string) => aliases.get(call) ?? call;
  const background = new Set<string>();
  const unconfirmed = new Set<string>();
  const parents = new Map<string, string>();
  const nativeCalls = new Map<string, string>();
  function callKey(id: string, parent?: string) {
    const key = parent === undefined ? id : JSON.stringify([parent, id]);
    if (parent !== undefined) parents.set(key, parent);
    nativeCalls.set(key, id);
    return key;
  }
  const positions = new Map<string, ReturnType<typeof createCursorChildSteps>>();
  function steps(child: string) {
    let owned = positions.get(child);
    if (!owned) {
      owned = createCursorChildSteps(display, () => childReference(child), child, () => ++sequence);
      positions.set(child, owned);
    }
    return owned;
  }
  const enteredChildren = new WeakMap<CursorPublication, Set<string>>();
  const artifacts = new Map<string, AgentArtifactId[]>();
  const warnings = new Map<string, { key: string; field: string; id: AgentCollaborationNode['collaborationId'] }>();
  let warningOutput: { pub: CursorPublication; diagnose: () => void } | undefined;
  const unwatch = display.onCredentialLearned((secrets) => {
    const credentials = { secrets, tokens: display.schemeTokens() };
    for (const [key, fields] of displayed) {
      for (const [field, text] of Object.entries(fields)) {
        if (cursorPublishedCredentialMatch(credentials, text, field !== 'progress')) {
          warnings.set(JSON.stringify([key, field]), { key, field, id: nodes.get(key)!.collaborationId });
        }
      }
    }
    flushWarnings();
  });

  function flushWarnings() {
    if (!warningOutput) return;
    for (const [entry, { key, field, id }] of warnings) {
      try {
        warningOutput.pub.event('runtime.warning', {
          code: `cursor_subagent_${field}_credential`,
          message: `A credential was learned after publishing this Cursor subagent's ${field === 'outcome_message' ? 'outcome message' : field}.`,
          context: { component: 'collaboration', operation: id },
        }, childReference(key));
        warnings.delete(entry);
      } catch {
        warningOutput.diagnose();
        break;
      }
    }
  }

  function enter(pub: CursorPublication, child: string) {
    const entered = enteredChildren.get(pub) ?? new Set<string>();
    entered.add(child);
    enteredChildren.set(pub, entered);
  }

  function terminalProgress(pub: CursorPublication, key: string, outcome: SegmentOutcome) {
    const transcript = steps(key);
    transcript.finish(pub, outcome);
    // An unattached provisional can be linked in a later turn. Retain
    // its positions so that attachment and replay cannot repeat its text.
    if (provisional.get(nativeIds.get(key) ?? '') !== key) positions.delete(key);
    return transcript.progress();
  }

  function resultReferences(key: string) {
    const ids = artifacts.get(key);
    artifacts.delete(key);
    return ids?.length ? { artifactIds: ids.sort(compareStringsByUnicodeCodePoint) } : {};
  }
  const publish = (pub: CursorPublication, key: string, node: AgentCollaborationNode, text?: TaskDisplayFields) => {
    const { title, objective } = nodes.get(key) ?? node;
    const visible = { ...node, title, objective };
    const refs = childReference(key);
    publishedConversation.set(key, refs.conversationId);
    pub.event('collaboration.updated', { node: visible }, refs);
    nodes.set(key, visible);
    if (text) displayed.set(key, { ...displayed.get(key), ...text });
  };

  function ensure(pub: CursorPublication, key: string, raw?: unknown, parentKey?: string): AgentCollaborationNode | undefined {
    const existing = nodes.get(key);
    if (existing) return existing;
    if (nodes.size >= AGENT_COLLABORATION_GRAPH_LIMITS.maxNodes) return;
    const args = record(raw);
    const ancestor = parentKey ?? parents.get(key);
    const parent = ancestor === undefined ? undefined : ensure(pub, ancestor);
    const now = observedAt();
    const collaborationId = parseAgentCollaborationId(display.localId('task', key));
    const title = display.memo('task.title', args.description)?.fit({ limit: AGENT_COLLABORATION_TITLE_MAX_LENGTH, trim: true });
    const shownTitle = title?.text ? title : cursorPublishedText('Cursor subagent');
    const objective = display.memo('task.objective', args.prompt)?.fit({ limit: AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH, trim: true });
    const shownObjective = objective?.text ? objective : shownTitle;
    const node = {
      collaborationId, rootCollaborationId: parent?.rootCollaborationId ?? collaborationId,
      ...(parent ? { parentCollaborationId: parent.collaborationId } : {}),
      role: 'delegate', title: shownTitle.text, objective: shownObjective.text, status: 'running', usage: { kind: 'unavailable' },
      createdAt: now, updatedAt: now,
    } as const;
    publish(pub, key, node, { title: shownTitle, objective: shownObjective });
    return nodes.get(key);
  }

  const priority = { completed: 0, canceled: 1, failed: 2 } as const;
  function recordFinal(pub: CursorPublication, key: string, outcome?: AgentCollaborationOutcome,
    failure?: CursorErrorText, message?: CursorPublishedText) {
    const final = finals.get(key) ?? { publication: pub };
    if (outcome && (!final.outcome || priority[outcome.kind] > priority[final.outcome.kind])) final.outcome = outcome;
    if (failure !== undefined) final.failure ??= failure;
    if (message !== undefined) final.message ??= message;
    finals.set(key, final);
  }

  function publishProgress(pub: CursorPublication, key: string, existing: AgentCollaborationNode, transcript = steps(key)) {
    const progress = transcript.progress();
    if (progress !== undefined && progress.text !== existing.progress) {
      publish(pub, key, { ...existing, progress: progress.text, updatedAt: observedAt(existing) }, { progress });
    }
  }

  function task(pub: CursorPublication, input: CursorTaskObservation) {
    const key = childOwner(input.callId);
    const existing = ensure(pub, key, input.args, input.parent);
    if (!existing || existing.outcome) return;
    enter(pub, key);
    const result = record(input.result);
    const terminal = input.phase === 'terminal' && result.isBackground !== true;
    const snapshot = Array.isArray(result.conversationSteps) ? result.conversationSteps : undefined;
    const suffix = string(result.resultSuffix);
    // The first copy selects the fold's order, even if its classification
    // is unfamiliar and only a later copy can establish its outcome.
    if (input.outcome || snapshot || suffix !== undefined) recordFinal(pub, key, input.outcome, input.failure);
    if (input.phase === 'terminal' && result.isBackground === true) {
      background.add(key);
      steps(key).detach();
    }
    if (snapshot || suffix !== undefined) {
      steps(key).snapshot(pub, snapshot, suffix, background.has(key), terminal);
      publishProgress(pub, key, existing);
    }
  }

  function settle(pub: CursorPublication, release: (action: () => void) => void) {
    for (const [key, final] of finals) {
      if (final.publication !== pub) continue;
      finals.delete(key);
      const outcome = final.outcome;
      if (!outcome) continue;
      release(() => {
        const existing = nodes.get(key);
        if (!existing || existing.outcome) return;
        background.delete(key);
        unconfirmed.delete(key);
        const now = observedAt(existing);
        const progress = terminalProgress(pub, key, outcome.kind);
        const failure = outcome.kind === 'failed' && final.failure
          ? renderCursorErrorText(display, 'task.outcome.message', final.failure) : undefined;
        const message = outcome.kind !== 'failed' ? undefined : failure?.text ? failure
          : final.message ? display.derived(final.message, { trim: true }) : cursorPublishedText(outcome.error.message);
        const settled = outcome.kind === 'failed' && message
          ? { ...outcome, error: { ...outcome.error, message: message.text } } : outcome;
        publish(pub, key, {
          ...existing, ...(progress === undefined ? {} : { progress: progress.text }), updatedAt: now,
          outcome: settled, status: outcome.kind, terminalAt: now, ...resultReferences(key),
        }, {
          ...(progress ? { progress } : {}), ...(message ? { outcome_message: message } : {}),
        });
      });
    }
  }

  function childReference(key: string): CursorReferences {
    const nativeId = nativeIds.get(key);
    const call = attached.get(key) ?? key;
    return {
      itemId: nativeCalls.get(call) ?? display.localId('provisional-ref', call),
      ...(nativeId ? { conversationId: nativeId } : {}),
    };
  }

  function bind(call: string, agentId: string) {
    if (nativeIds.has(call) || aliases.has(call)) return;
    const owner = agentIds.get(agentId);
    if (owner === undefined) agentIds.set(agentId, call);
    // A resumed live child keeps its first native call as the owner.
    // Independent calls can resume a previously finished conversation.
    if (owner !== undefined && call !== owner &&
      (background.has(owner) || (!nodes.get(owner)?.outcome && !finals.get(owner)?.outcome))) aliases.set(call, owner);
    nativeIds.set(call, agentId);
  }

  function publishLink(pub: CursorPublication, key: string, node: AgentCollaborationNode) {
    const progress = node.outcome ? undefined : positions.get(key)?.progress();
    if (progress && progress.text !== node.progress) {
      publish(pub, key, { ...node, progress: progress.text, updatedAt: observedAt(node) }, { progress });
    } else publish(pub, key, node);
  }

  function attachNode(pub: CursorPublication, previous: string, key: string, agentId: string) {
    const old = nodes.get(previous);
    if (!old || attached.has(previous)) return;
    ensure(pub, key);
    enter(pub, key);
    attached.set(previous, key);
    nativeIds.set(previous, agentId);
    publishLink(pub, previous, old);
    const transcript = positions.get(previous);
    if (transcript) {
      const existing = positions.get(key);
      if (existing) existing.adopt(transcript.take(), (lastUpdate.get(previous) ?? 0) > (lastUpdate.get(key) ?? 0));
      else positions.set(key, transcript);
      lastUpdate.set(key, Math.max(lastUpdate.get(key) ?? 0, lastUpdate.get(previous) ?? 0));
      positions.delete(previous);
    }
    const final = finals.get(previous);
    if (final) {
      recordFinal(pub, key, final.outcome, final.failure, final.message);
      finals.delete(previous);
    } else if (old.outcome) recordFinal(pub, key, old.outcome, undefined, displayed.get(previous)?.outcome_message);
    if (background.delete(previous)) {
      background.add(key);
      steps(key).detach();
    }
    const references = artifacts.get(previous);
    if (references) {
      const combined = [...new Set([...(artifacts.get(key) ?? []), ...references])];
      artifacts.set(key, combined.slice(0, AGENT_COLLABORATION_RESULT_REFERENCES_MAX_LENGTH));
      artifacts.delete(previous);
    }
  }

  function attach(pub: CursorPublication, call: string) {
    const key = childOwner(call);
    const agentId = nativeIds.get(call);
    if (agentId === undefined) return;
    const node = nodes.get(key);
    if (node && publishedConversation.get(key) !== childReference(key).conversationId) {
      publishLink(pub, key, node);
    }
    const temporary = provisional.get(agentId);
    if (temporary) attachNode(pub, temporary, key, agentId);
    if (call !== key) attachNode(pub, call, key, agentId);
  }

  function progress(pub: CursorPublication, key: string, kind: TranscriptKind, raw: unknown, final = false) {
    if (typeof raw !== 'string') return;
    const node = ensure(pub, key);
    if (!node || node.outcome) return;
    enter(pub, key);
    if (final) steps(key).boundary();
    if (!raw) return;
    lastUpdate.set(key, ++sequence);
    steps(key).text(pub, kind, raw, background.has(key));
    publishProgress(pub, key, node);
  }

  return {
    task, callKey, childOwner, childReference, settle, bind, attach, open: ensure,
    agentOwner: (agentId: string) => agentIds.get(agentId),
    toolStep(key: string, id: string) { if (nodes.has(key)) steps(key).tool(id); },
    step(key: string, id: unknown, started: boolean) { if (nodes.has(key)) steps(key).step(id, started); },
    artifact(key: string, id: AgentArtifactId) {
      const ids = artifacts.get(key) ?? [];
      if (ids.length < AGENT_COLLABORATION_RESULT_REFERENCES_MAX_LENGTH) {
        ids.push(id);
        artifacts.set(key, ids);
      }
    },
    fromStream(pub: CursorPublication, agentId: string, status: unknown, text: unknown, diagnose: () => void) {
      let key = agentIds.get(agentId) ?? provisional.get(agentId);
      if (!key) {
        key = display.localId('unbound-task', agentId);
        provisional.set(agentId, key);
        nativeIds.set(key, agentId);
        diagnose();
      }
      const node = ensure(pub, key);
      if (!node || node.outcome) return;
      enter(pub, key);
      progress(pub, key, 'assistant_text', text);
      const outcome = cursorTaskStreamOutcome(status);
      if (outcome) recordFinal(pub, key, outcome);
    },
    progress,
    retry(pub: CursorPublication) {
      for (const key of enteredChildren.get(pub) ?? []) {
        positions.get(key)?.retry(pub);
        const node = nodes.get(key);
        if (node && !node.outcome) publishProgress(pub, key, node);
      }
    },
    publishWarningsThrough(pub: CursorPublication, diagnose: () => void) {
      warningOutput = { pub, diagnose };
      flushWarnings();
      return () => { if (warningOutput?.pub === pub) warningOutput = undefined; };
    },
    turnEnded(pub: CursorPublication, outcome: SegmentOutcome, closing: boolean, diagnose: () => void) {
      const children = closing ? positions.keys() : enteredChildren.get(pub) ?? [];
      for (const key of children) {
        const node = nodes.get(key);
        if (!node || node.outcome || attached.has(key)) continue;
        const continuing = !closing && background.has(key);
        const transcript = steps(key);
        if (transcript.finish(pub, outcome === 'completed' && !background.has(key) ? 'failed' : outcome, continuing)) {
          publishProgress(pub, key, node, transcript);
        }
        if (outcome !== 'completed') {
          diagnose();
          pub.event('runtime.warning', {
            code: 'cursor_subagent_outcome_unknown', message: 'The Cursor run ended without reporting this foreground subagent’s outcome.',
          }, childReference(key));
        }
      }
      for (const key of background) {
        const node = nodes.get(key);
        if (!node || node.outcome || unconfirmed.has(key)) continue;
        unconfirmed.add(key);
        publish(pub, key, { ...node, status: 'waiting', updatedAt: observedAt(node) });
        pub.event('runtime.warning', {
          code: 'cursor_subagent_outcome_unknown', message: 'The Cursor run ended without reporting this background subagent’s outcome.',
        }, childReference(key));
      }
    },
    close() {
      unwatch();
      warnings.clear();
      // An idle session has no reader. Resolve any remaining owned
      // writers through the guard before releasing the session state.
      for (const publication of new Set([...finals.values()].map((entry) => entry.publication))) settle(publication, (action) => action());
      for (const transcript of positions.values()) transcript.finish(undefined, 'canceled');
      positions.clear();
    },
    inspect(id: string) {
      return [...nodes.values()].find((node) => node.collaborationId === id);
    },
  };
}

export type CursorCollaboration = ReturnType<typeof createCursorCollaboration>;
