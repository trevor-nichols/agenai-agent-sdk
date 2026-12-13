// ------------------------------------------------------------------------------------------------
//                fixesPublicationFuzz.ts - Credential-shaped Codex recordings and what a member sees of them - Dependencies: fixesProbedInstance, provider-kit testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  parseAgentApprovalOptionId,
  parseAgentCollaborationId,
  parseAgentGeneratedResourceId,
  parseAgentTurnId,
  type AgentEvent,
  type AgentRequestId,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';
import { assertNoPublishedSecret, type PublicationFuzzSecret } from '@agen-ai/provider-kit/testing';

import type { CodexAppServerInboundMessage, CodexAppServerRequest, CodexJsonValue } from '../../src/node/protocol.js';
import {
  createCodexScriptResponder,
  createScriptedCodexProcess,
  type CodexRecordedTurn,
  type CodexRecordedTurnName,
} from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import { createProbedCodexInstance } from './fixesProbedInstance.js';
import { readProviderOutputs } from './providerExecutionReader.js';

// ------------------------------------------------------------------------------------------------
//                Display Text
// ------------------------------------------------------------------------------------------------

/** Codex's correlation values and vocabulary: rewriting them changes which mapper runs, not what it shows. */
const IDENTITY_KEYS: ReadonlySet<string> = new Set([
  'id', 'threadId', 'turnId', 'itemId', 'requestId', 'rootTurnId', 'senderThreadId', 'receiverThreadIds', 'agentThreadId',
  'hookRunId', 'generationId', 'clientId', 'type', 'status', 'kind', 'phase', 'model', 'reasoningEffort',
  'defaultReasoningEffort', 'cliVersion', 'eventName', 'executionMode', 'handlerType', 'scope', 'itemsView', 'activeFlags',
  'approvalPolicy', 'multiAgentMode', 'revision', 'availableDecisions',
  // The image Codex saved, which the provider reads from disk.
  'savedPath',
]);
/** A path gets the secret as a segment, so it stays inside the workspace where the mappers show it. */
const PATH_KEYS: ReadonlySet<string> = new Set(['cwd', 'path', 'sourcePath']);

export type Role = 'display' | 'collaboration tool' | 'file-change path';
export interface Injection { readonly key: string; readonly value: string; readonly holder: unknown }

export const DISPLAY: ReadonlySet<Role> = new Set(['display']);
export const WITH_COLLABORATION_TOOLS: ReadonlySet<Role> = new Set(['display', 'collaboration tool']);
export const WITH_FILE_CHANGE_PATHS: ReadonlySet<Role> = new Set(['display', 'file-change path']);
export const FILE_CHANGE_PATHS: ReadonlySet<Role> = new Set(['file-change path']);

/** A string's role, from its key and the object holding it; `undefined` for an identity. */
function role(key: string, holder: Readonly<Record<string, unknown>>): Role | undefined {
  if (IDENTITY_KEYS.has(key)) return undefined;
  // Which collaboration action the mapper builds (a spawn reads its prompt) follows from this name.
  if (key === 'tool' && holder.type === 'collabAgentToolCall') return 'collaboration tool';
  if (holder.type === 'mcpToolCall' && (key === 'server' || key === 'tool')) return undefined;
  if (holder.type === 'dynamicToolCall' && (key === 'namespace' || key === 'tool')) return undefined;
  if (key === 'path' && Object.hasOwn(holder, 'diff')) return 'file-change path';
  return 'display';
}

/** Appends a secret to every string leaf whose role is in `roles`, recording each one. */
export function inject<T>(value: T, roles: ReadonlySet<Role>, next: () => string, injections: Injection[] = []): T {
  const walk = (entry: unknown, key: string, holder: Readonly<Record<string, unknown>>): unknown => {
    if (typeof entry === 'string') {
      const found = role(key, holder);
      if (found === undefined || !roles.has(found)) return entry;
      const secret = next();
      injections.push({ key, value: secret, holder: holder.type });
      return PATH_KEYS.has(key) ? `${entry}/${secret}` : `${entry} ${secret}`;
    }
    if (Array.isArray(entry)) return entry.map((item) => walk(item, key, holder));
    if (entry === null || typeof entry !== 'object') return entry;
    const record = entry as Readonly<Record<string, unknown>>;
    return Object.fromEntries(Object.entries(record).map(([childKey, child]) => [childKey, walk(child, childKey, record)]));
  };
  return walk(value, '', {}) as T;
}

/** Only message params are Codex text; the envelope (method, id) is protocol. */
export function injectTurn(turn: CodexRecordedTurn, roles: ReadonlySet<Role>, next: () => string, injections: Injection[] = []): CodexRecordedTurn {
  const params = (message: CodexAppServerInboundMessage) => ('params' in message
    ? { ...message, params: inject(message.params, roles, next, injections) } : message) as CodexAppServerInboundMessage;
  return {
    ...turn,
    beforeApproval: turn.beforeApproval.map(params),
    ...(turn.approval ? { approval: params(turn.approval) as CodexAppServerRequest } : {}),
    afterApproval: turn.afterApproval.map(params),
  };
}

// ------------------------------------------------------------------------------------------------
//                Identities
// ------------------------------------------------------------------------------------------------

const CORRELATION_KEYS: ReadonlySet<string> = new Set([
  'id', 'itemId', 'turnId', 'requestId', 'threadId', 'senderThreadId', 'receiverThreadIds', 'agentThreadId', 'hookRunId', 'generationId',
]);

function strings(value: unknown, keys: ReadonlySet<string>, into: Set<string>, key = ''): Set<string> {
  if (typeof value === 'string' && keys.has(key)) into.add(value);
  else if (Array.isArray(value)) for (const entry of value) strings(entry, keys, into, key);
  else if (value !== null && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) strings(child, keys, into, childKey);
  }
  return into;
}

function renamed<T>(value: T, ids: ReadonlySet<string>, next: () => string): T {
  let text = JSON.stringify(value);
  for (const id of ids) text = text.replaceAll(JSON.stringify(id), JSON.stringify(next()));
  return JSON.parse(text) as T;
}

/**
 * Every Codex thread, turn, item, request, hook and generation id (the approval's JSON-RPC id with it)
 * becomes a credential-shaped identity wherever it occurs; the session's own thread id is the responder's.
 */
export function injectIdentities(turn: CodexRecordedTurn, next: () => string): CodexRecordedTurn {
  const ids = strings([...turn.beforeApproval, ...(turn.approval ? [turn.approval] : []), ...turn.afterApproval], CORRELATION_KEYS, new Set());
  ids.delete(turn.threadId);
  // The root turn id also serves as a persisted branch anchor, whose refusal has a separate differential.
  ids.delete(turn.turnId);
  return renamed(turn, ids, next);
}

// ------------------------------------------------------------------------------------------------
//                Driving A Recorded Turn
// ------------------------------------------------------------------------------------------------

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
/** The option chosen for each recorded approval: the amendment carries Codex's own command tokens back to Codex. */
export const CHOSEN: Readonly<Record<CodexRecordedTurnName, string>> = {
  'native-subagent-turn': 'acceptWithExecpolicyAmendment',
  'file-change-turn': 'accept',
};

/** The decision Codex offered for the chosen option, exactly as Codex wrote it. */
export function offered(turn: CodexRecordedTurn, chosen: string): CodexJsonValue {
  const decisions = (turn.approval?.params as { availableDecisions?: readonly CodexJsonValue[] } | undefined)?.availableDecisions;
  return decisions?.find((decision) => typeof decision === 'object' && decision !== null && Object.hasOwn(decision, chosen)) ?? chosen;
}

async function readUntilRequest(outputs: AsyncIterable<AgentProviderOutput>, into: AgentProviderOutput[]): Promise<AgentRequestId | undefined> {
  let opened: AgentRequestId | undefined;
  for await (const output of readProviderOutputs(outputs)) {
    into.push(output);
    if (output.kind === 'event' && output.event.type === 'request.opened') opened = output.event.payload.request.requestId;
  }
  return opened;
}

/**
 * Runs one turn, answering each approval with `chosen`, and returns what a member can see: every event
 * with its provider refs, every other output, every generated resource, the instance and session
 * catalogs and every inspected collaboration node; plus the answers Codex got. An event's evidence and
 * request context are the provider's own diagnostic and round-trip data (the context carries Codex's
 * values back so the provider can answer Codex with them), which no member sees.
 */
export async function publishTurn(turn: CodexRecordedTurn, chosen: string, modelList: CodexJsonValue, policy: boolean, extraSecretValues: readonly string[] = []) {
  const harness = await createProbedCodexInstance({
    probeAnswers: { 'model/list': modelList },
    session: (workingDirectory) => {
      const respond = createCodexScriptResponder({ turns: [turn], imagePath: join(workingDirectory, 'generated.png') });
      return createScriptedCodexProcess([], (message, codex) => {
        for (const answer of respond(message)) codex.push(answer);
      });
    },
    options: { extraSecretValues, ...(policy ? { displayPolicy: createRedactingDisplayPolicy() } : {}) },
  });
  try {
    await writeFile(join(harness.workingDirectory, 'generated.png'), ONE_PIXEL_PNG);
    const session = await harness.adapter.createSession(codexSessionInput(harness));
    const execution = session.startTurn({
      turnId: parseAgentTurnId('codex-fuzz-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
    });
    const outputs: AgentProviderOutput[] = [];
    let failure: unknown;
    try {
      for (let requestId = await readUntilRequest(execution.outputs, outputs); requestId; requestId = await readUntilRequest(execution.outputs, outputs)) {
        assert.deepEqual(await execution.resolveRequest({ resolution: {
          requestKind: 'approval', requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId(chosen),
        } }), { status: 'delivered' });
      }
    } catch (error) {
      failure = error;
    }
    const events = outputs.flatMap((output): AgentEvent[] => output.kind === 'event' ? [output.event] : []);
    const surfaces: Record<string, unknown> = {
      outputs: outputs.map((output) => output.kind === 'event' ? output.event : output),
      'instance catalog': await harness.instance.configuration!.listConfiguration(),
    };
    // The runtime retires a session whose turn failed; nothing more is read from it.
    if (failure === undefined) {
      assert.ok(session.configuration.kind === 'selectable' && session.collaboration.kind === 'supported'
        && session.generatedResources.kind === 'supported');
      const { collaboration, generatedResources } = session;
      surfaces['session catalog'] = await session.configuration.listConfiguration();
      surfaces['inspected nodes'] = await Promise.all([...new Set(events.flatMap((event) =>
        event.type === 'collaboration.updated' ? [event.payload.node.collaborationId] : []))].map((collaborationId) =>
        collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: parseAgentCollaborationId(collaborationId) } })));
      surfaces['generated resources'] = await Promise.all([...new Set(events.flatMap((event) =>
        event.type === 'resource.updated' ? [event.payload.resource.resourceId] : []))].map((resourceId) =>
        generatedResources.getGeneratedResource({ resourceId: parseAgentGeneratedResourceId(resourceId) })));
    }
    const answers = harness.sessions[0]!.sentMessages.filter((message) => !('method' in message));
    return { events, surfaces, answers, failure };
  } finally {
    await harness.dispose();
  }
}

export function assertUnpublished(surfaces: Readonly<Record<string, unknown>>, secret: PublicationFuzzSecret, where: string): void {
  for (const [surface, value] of Object.entries(surfaces)) {
    assert.doesNotThrow(() => assertNoPublishedSecret(value, secret), `${secret.kind} reached the ${surface} of ${where}`);
  }
}
