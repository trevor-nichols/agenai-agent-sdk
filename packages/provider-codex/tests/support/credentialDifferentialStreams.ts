import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { codexRecord } from '../../src/node/protocol.js';

/**
 * Provider-local ids hash the native value they stand for, which holds the planted value (items, quota pools);
 * token usage names its materialization by a random nonce, and each quota snapshot its read by a random UUID.
 */
export const DIGEST = /(?<![0-9a-f])(?:[0-9a-f]{64}|[0-9a-f]{24})(?![0-9a-f])|(?<=codex-(?:usage|thread):)[0-9a-f]{16}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gu;

export const CLOCK_READING = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu;

/** Compare artifact bytes as text below and verify that each descriptor measures its own bytes. */
export function artifactSizeProblems(published: readonly unknown[]): string[] {
  const sizes = new Map<string, number>();
  const problems: string[] = [];
  for (const output of published as readonly AgentProviderOutput[]) {
    if (output?.kind === 'artifact' && output.candidate.source.kind === 'bytes') {
      const { descriptor, source } = output.candidate;
      sizes.set(descriptor.artifactId, source.bytes.byteLength);
      if (descriptor.byteSize !== source.bytes.byteLength) problems.push('artifact candidate size does not match its bytes');
    }
    if (output?.kind === 'event' && output.event.type === 'artifact.referenced') {
      const artifact = output.event.payload.artifact;
      const size = sizes.get(artifact.artifactId);
      if (size !== undefined && artifact.byteSize !== size) problems.push('artifact reference size does not match its bytes');
    }
  }
  return problems;
}

export function snapshotProjectionProblems(published: readonly unknown[]): string[] {
  const streams = new Map<string, string>();
  for (const output of published) if (isDelta(output)) {
    const { delta, itemId, streamKind } = output.event.payload;
    const id = JSON.stringify([itemId, streamKind]);
    streams.set(id, (streams.get(id) ?? '') + delta);
  }
  const errors: string[] = [];
  for (const output of published as readonly AgentProviderOutput[]) {
    if (output?.kind !== 'event' || output.event.type !== 'item.started' && output.event.type !== 'item.updated' && output.event.type !== 'item.completed') continue;
    const item = codexRecord(codexRecord(output.evidence?.data).item);
    const { itemId, itemKind } = output.event.payload;
    const mirrors = itemKind === 'reasoning' ? [['summary', 'reasoning_summary'], ['content', 'reasoning_text']]
      : itemKind === 'command_execution' ? [['aggregatedOutput', 'command_output']]
      : itemKind === 'plan' ? [['text', 'plan_text']] : itemKind === 'assistant_message' ? [['text', 'assistant_text']] : [];
    for (const [field, stream] of mirrors) {
      const value = item[field!];
      const projection = Array.isArray(value) ? value.join('') : value;
      if (typeof projection !== 'string') continue;
      const text = streams.get(JSON.stringify([itemId, stream])) ?? '';
      if (!text.startsWith(projection)) errors.push(`${itemKind} evidence ${field} does not project its published stream: ${JSON.stringify(projection.slice(0, 80))} in ${JSON.stringify(text.slice(0, 80))}`);
    }
  }
  return errors;
}

type Delta = Readonly<{ kind: 'event'; event: { type: 'content.delta'; payload: { itemId: string; streamKind: string; delta: string } } }>;

const isDelta = (value: unknown): value is Delta => (value as Partial<Delta> | null)?.event?.type === 'content.delta';
export const isPolicyContext = (value: unknown) => value !== null && typeof value === 'object' && 'kind' in value && 'field' in value && 'providerKey' in value;

/**
 * Where a stream was cut is the provider's (text that could begin a credential waits for the stream's next
 * piece, and is published on its own when its item ends), so each delta's text, and each text the display
 * policy saw, counts as its stream's or role's assembled text, appended after the values in order, and
 * consecutive deltas of one stream stand as one.
 */
export function assembled(published: readonly unknown[], callbacks: readonly unknown[]): [unknown[], unknown[]] {
  const streams = new Map<string, { text: string; frames: Map<string, unknown> }>();
  const outputs: unknown[] = [];
  for (const output of published) {
    if (!isDelta(output)) {
      outputs.push(output);
      continue;
    }
    const { payload } = output.event;
    const key = JSON.stringify([payload.itemId, payload.streamKind]);
    const stream = streams.get(key) ?? { text: '', frames: new Map() };
    stream.text += payload.delta;
    // The source of a released slice can be a later copy than its source in the ordinary trace.
    // The channel's references and all its event fields stay fixed while its text is assembled.
    const frame = { ...output.event, payload: { ...payload, delta: '<stream>' } };
    const frameKey = JSON.stringify(frame).replace(CLOCK_READING, '<clock>');
    if (!stream.frames.has(frameKey)) stream.frames.set(frameKey, frame);
    streams.set(key, stream);
  }
  const roles = new Map<string, string>();
  const repeated = new Map<string, readonly [string, unknown]>();
  const streamRole = /^(?:assistant_text|plan_text|reasoning_summary|reasoning_text|command_output|file_change_output)$/u;
  const inputs: unknown[] = [];
  for (let index = 0; index < callbacks.length; index += 1) {
    const value = callbacks[index];
    const context = callbacks[index + 1];
    if (typeof value !== 'string' || !isPolicyContext(context)) {
      inputs.push(value);
      continue;
    }
    index += 1;
    const { field, kind } = context as { field: string; kind: string };
    if (streamRole.test(field)) {
      roles.set(field, `${roles.get(field) ?? ''}${value}`);
      continue;
    }
    // Transport splits repeat the same diagnostic data and identity-policy checks across delta slices.
    if (field === 'diagnostic' || kind === 'identity') {
      repeated.set(JSON.stringify([kind, field, value.replace(CLOCK_READING, '<clock>')]), [value, context]);
      continue;
    }
    inputs.push(value, context);
  }
  const metadata = [...repeated].sort(([left], [right]) =>
    left.replace(DIGEST, '<digest>').localeCompare(right.replace(DIGEST, '<digest>'))).flatMap(([, entry]) => entry);
  return [
    [...outputs, [...streams].sort(([left], [right]) => left.localeCompare(right)).map(([, { text, frames }]) => [text, [...frames.values()]])],
    [...inputs, ...metadata, [...roles].sort(([left], [right]) => left.localeCompare(right))],
  ];
}
