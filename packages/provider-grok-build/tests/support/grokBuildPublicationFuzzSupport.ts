// ------------------------------------------------------------------------------------------------
//                grokBuildPublicationFuzzSupport.ts - Credential shapes and the member's view for Grok fuzz tests
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

import { parseAgentTurnId, type AgentRequest, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

import { grokBuildTurnCommand } from './grokBuildAdapterTestHarness.js';
import type { GrokBuildJson } from '@agen-ai/provider-grok-build/testing';

export type Rec = Record<string, GrokBuildJson>;
export type Holder = readonly [Rec, string];

export interface Secret {
  readonly kind: string;
  /** A fragment that must never appear in what Hostd publishes. */
  readonly marker: string;
  readonly value: (n: number) => string;
  /** For ids, which Grok never sends with control characters. */
  readonly id?: (n: number) => string;
}

export const SECRETS: readonly Secret[] = [
  { kind: 'user-info URL', marker: 'hunter2-pass', value: (n) => `https://deploy:hunter2-pass@mirror${n}.example.com/f` },
  { kind: 'user-info URL with a control character', marker: 'hunter2', value: (n) => `https://deploy:hunter2\u0007pass@mirror${n}.example.com/f`,
    id: (n) => `https://deploy:hunter2pass@mirror${n}.example.com/f` },
  { kind: 'signed URL', marker: '5f1c0a9e7d3b', value: (n) => `https://bucket.s3.amazonaws.com/f${n}?X-Amz-Expires=300&X-Amz-Signature=5f1c0a9e7d3b` },
  { kind: 'scheme-less signed URL', marker: '9a8b7c6d5e', value: (n) => `cdn.example.com/f${n}?sv=2024&sig=9a8b7c6d5e` },
  { kind: 'xai- key', marker: 'Q1w2E3r4T5y6U7i8', value: (n) => `xai-Q1w2E3r4T5y6U7i8n${n}` },
  { kind: 'JWT', marker: 'c2lnbmF0dXJlLXZhbHVl', value: (n) => `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJncm9rIn0.c2lnbmF0dXJlLXZhbHVl${n}` },
];

/** Numbered injections, so every injected option, id and key stays distinct. */
export function injector(secret: Secret) {
  let counter = 0;
  return { text: () => secret.value(counter++), id: () => (secret.id ?? secret.value)(counter++) };
}

export const rec = (value: unknown): Rec | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Rec : undefined;
export const list = (value: unknown): Rec[] => Array.isArray(value) ? value.map(rec).filter((entry) => entry !== undefined) : [];
export const strings = (holder: Rec | undefined, keys: readonly string[]): Holder[] =>
  holder ? keys.filter((key) => typeof holder[key] === 'string').map((key) => [holder, key] as const) : [];

/** Answers every approval with its once-only allow option (else its first) and every question with its first choice. */
function memberAnswer(request: AgentRequest): AgentRequestResolution {
  if (request.requestKind === 'elicitation') {
    return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
      answers: request.fields.map((field) => ({ fieldId: field.fieldId, kind: 'single_select' as const, value: 'option-1' })) };
  }
  assert.equal(request.requestKind, 'approval');
  const options = request.requestKind === 'approval' ? request.options : [];
  const option = options.find((candidate) => candidate.decision === 'approved' && candidate.consequence.kind === 'scoped') ?? options[0]!;
  return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
}

export const PUBLICATION_CHECKPOINT = 'Inspect the published collaboration now.';

export async function runAnsweredTurn(
  session: AgentProviderSession, turnId: string, outputs: AgentProviderOutput[], inspect?: () => Promise<void>,
) {
  const execution = session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId(turnId) });
  for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
    outputs.push(output);
    if (output.kind === 'event' && output.event.type === 'request.opened') void execution.resolveRequest({ resolution: memberAnswer(output.event.payload.request) });
    if (output.kind === 'event' && output.event.type === 'content.delta' && output.event.payload.delta === PUBLICATION_CHECKPOINT) await inspect?.();
  }
  assert.equal(outputs.flatMap((output) => output.kind === 'event' ? [output.event.type] : []).at(-1), 'turn.completed');
}

export async function inspectPublishedCatalogs(session: AgentProviderSession, outputs: readonly AgentProviderOutput[]) {
  const nodes = outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'collaboration.updated' ? [output.event.payload.node] : []);
  const inspected = await Promise.all(nodes.map(({ collaborationId }) => session.collaboration.kind === 'supported'
    && session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId } })));
  const catalog = session.configuration.kind === 'selectable' ? await session.configuration.listConfiguration() : null;
  return [catalog, inspected];
}

/** Fails with where a secret appeared in the turn or independently readable catalogs. */
export function assertNotPublished(catalogs: unknown, outputs: readonly AgentProviderOutput[], secret: Secret, source: string) {
  const text = JSON.stringify([catalogs, ...outputs.map((output) => output.kind === 'event' ? output.event : output.kind !== 'artifact' ? null
    : [output.candidate.descriptor, output.candidate.source.kind === 'bytes' ? Buffer.from(output.candidate.source.bytes).toString('utf8') : null])]);
  const at = text.indexOf(secret.marker);
  assert.equal(at, -1, `${secret.kind} reached a member from ${source}: …${text.slice(Math.max(0, at - 240), at + 40)}`);
}
