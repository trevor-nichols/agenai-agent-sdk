// ------------------------------------------------------------------------------------------------
//                parityAssertions.ts - Compare public Grok data across wire classifications
// ------------------------------------------------------------------------------------------------

import { corpusFixtures, object, shapeEntries } from './nativeCorpus.js';
import { recordedResponses } from './replayWire.js';
import type { replayPublicGrokRecording } from './publicRecording.js';

export const next = 'fixture_future_wire_tag';
export const captures = corpusFixtures().filter(({ fixture }) => fixture.turn || recordedResponses(fixture).length > 0);
export type Replay = Awaited<ReturnType<typeof replayPublicGrokRecording>>;

export function approvals(result: Replay) {
  return result.output.flatMap((entry) => entry.kind === 'event' && entry.event.type === 'request.opened'
    && entry.event.payload.request.requestKind === 'approval'
    ? [entry.event.payload.request.options.map(({ optionId, label, description }) => [optionId, label, description])] : []);
}

export function publicLeaves(result: Replay, nativeTag: unknown, stopReasonChanged = false) {
  const leaves = new Map<string | number, number>();
  const count = (value: string | number) => leaves.set(value, (leaves.get(value) ?? 0) + 1);
  const optionEffectChanged = ['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(String(nativeTag));
  const add = (value: unknown, usage = false) => {
    for (const [path, leaf] of shapeEntries(value)) {
      const key = path.at(-1);
      if (['status', 'kind', 'itemKind', 'streamKind', 'decision', 'reason', 'completion', 'duration', 'applicability', 'phase',
        'updatedAt', 'createdAt', 'terminalAt', 'truncated', 'epoch', 'historyAnchor', 'turnId', 'sourceId'].includes(String(key))) continue;
      if (optionEffectChanged && path.includes('consequence')) continue;
      if (stopReasonChanged && (usage && path.at(-2) === 'reasons' || key === 'outcome')) continue;
      if (leaf === nativeTag) continue;
      if (typeof leaf === 'number') count(leaf);
      if (typeof leaf === 'string') count(
        ['artifactId', 'requestId', 'scopeId', 'seriesId', 'checkpointId', 'contentId'].includes(String(key)) || leaf.startsWith('grok-usage:')
          ? `{{${String(key)}}}` : leaf.replaceAll(result.cwd, '{{WORKSPACE}}').replaceAll(encodeURIComponent(result.cwd), '{{WORKSPACE_KEY}}'),
      );
    }
  };
  for (const entry of result.output) {
    if (entry.kind === 'artifact') {
      if (entry.candidate.source.kind === 'bytes') add(Buffer.from(entry.candidate.source.bytes).toString());
      continue;
    }
    if (entry.kind !== 'event') continue;
    const { payload } = entry.event;
    // Local identities are opaque and may depend on which prior malformed frame is missing.
    const { itemId: _itemId, progressId: _progressId, requestId: _requestId, ...data } = object(payload);
    add(data, entry.event.type === 'usage.observed');
    add(entry.event.providerRefs);
    // The schema fixes the item classification when first published. Details can migrate to evidence.
    if (entry.event.type === 'item.completed') add(object(entry.evidence?.data).details);
  }
  for (const read of result.publicReads) add(read);
  return leaves;
}


export function publicEventSequences(result: Replay) {
  const bySubject = new Map<string, string[]>();
  const requestOrder = new Map<unknown, number>();
  const requestSubject = (requestId: unknown) => {
    if (requestId === undefined) return undefined;
    if (!requestOrder.has(requestId)) requestOrder.set(requestId, requestOrder.size);
    return `request:${requestOrder.get(requestId)}`;
  };
  for (const entry of result.output) {
    if (entry.kind !== 'event') continue;
    const { type, payload, providerRefs, turnId } = entry.event;
    const data = object(payload);
    const subject = JSON.stringify([
      turnId, data.itemId ?? requestSubject(data.requestId ?? object(data.request).requestId) ?? data.progressId ?? object(data.node).collaborationId ?? providerRefs?.conversationId ?? null,
    ]);
    const sequence = bySubject.get(subject) ?? [];
    sequence.push(type);
    bySubject.set(subject, sequence);
  }
  return bySubject;
}
