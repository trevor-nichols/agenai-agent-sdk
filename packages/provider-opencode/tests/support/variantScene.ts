// ------------------------------------------------------------------------------------------------
//                variantScene.ts - Model switches whose variant the new model lacks, over the scripted OpenCode - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import type { AgentConfigurationCatalog, AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

import { openCodeRecordingPath } from '../../src/testing/index.js';
import { OPENCODE_TEST_SESSION, openCodeSyntheticTurn, until } from './harness.js';

export const TERRA = 'openai/gpt-6.1-terra';
export const SOL = 'openai/gpt-6.1-sol';
export const NOT_SENT = 'opencode_variant_not_sent';
export const NOT_OFFERED = 'opencode_variant_not_offered';
export const pair = (ref: string, variant: string) => ({ providerID: ref.split('/')[0]!, id: ref.slice(ref.indexOf('/') + 1), variant });

/** `count` synthetic turns (injected: built in code in OpenCode's framing, `openCodeSyntheticTurn`), each its own prompt entry. */
export const turns = (count: number, label = 'variant') => Array.from({ length: count },
  (_, index) => openCodeSyntheticTurn([], `msg_${label}_turn${index}`)).flat();

/** The recorded catalogs' model rows with `variant` gone from `ref`'s row: OpenCode's list after a change (injected). */
export function withoutVariant(ref: string, variant: string): readonly unknown[] {
  const rows = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')).models.data as { providerID: string; id: string; variants?: { id: string }[] }[];
  return rows.map((row) => (`${row.providerID}/${row.id}` === ref ? { ...row, variants: row.variants?.filter(({ id }) => id !== variant) } : row));
}

type Requests = () => readonly Readonly<Record<string, any>>[];
/** Every model pair the provider wrote to the session, in order. */
export const modelWrites = (requests: Requests, session = OPENCODE_TEST_SESSION) => requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && entry.path === `/api/session/${session}/model`).map((entry) => entry.body.model);
/** Model list reads OpenCode answered, once any armed change was applied (`modelChanges`). */
export const modelReads = (requests: Requests) => requests().filter((entry) => entry.kind === 'models-read').length;
/** Waits for OpenCode to answer the model list read after `before`. */
export const nextModelRead = (requests: Requests, before: number) => until(() => modelReads(requests) > before, 'OpenCode\'s next model list read');

export type Selected = Readonly<{ status: string; error?: Readonly<{ code: string }>; outputs?: readonly AgentProviderOutput[] }>;
export function select(session: AgentProviderSession, key: string, optionId: string): Promise<Selected> {
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') throw new Error('configuration is not selectable');
  return Promise.resolve(session.configuration.applyConfigurationSelection({ selection: {
    key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId } } }));
}

export async function catalog(session: AgentProviderSession): Promise<AgentConfigurationCatalog> {
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') throw new Error('configuration is not selectable');
  return session.configuration.listConfiguration();
}

/** Each `runtime.warning` among events or outputs, as `[code, message]`. */
export function warnings(from: readonly (AgentEvent | AgentProviderOutput)[] | undefined): readonly (readonly [string, string])[] {
  return (from ?? []).flatMap((entry) => {
    const event = 'kind' in entry ? (entry.kind === 'event' ? entry.event : undefined) : entry;
    return event?.type === 'runtime.warning' ? [[event.payload.code, event.payload.message] as const] : [];
  });
}
export const codes = (from: Parameters<typeof warnings>[0]) => warnings(from).map(([code]) => code);

/** How a turn ended: its outcome, and OpenCode's error type when it failed. */
export function ended(events: readonly AgentEvent[]): string {
  const end = events.findLast((event) => event.type === 'turn.completed');
  if (end?.type !== 'turn.completed') return 'no terminal';
  return end.payload.outcome === 'failed' ? `failed ${end.payload.error?.code ?? ''} ${end.payload.reason ?? ''}`.trim() : end.payload.outcome;
}
