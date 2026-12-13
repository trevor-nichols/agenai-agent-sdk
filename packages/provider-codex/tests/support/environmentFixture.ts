// ------------------------------------------------------------------------------------------------
//                environmentFixture.ts - Scripted Codex environment inventories for client, instance and session tests - Dependencies: client, transport, testing, codexHarness
// ------------------------------------------------------------------------------------------------

import type { TestContext } from 'node:test';

import {
  parseAgentEnvironmentId,
  parseAgentTurnId,
  type AgentContentReferenceInputPart,
  type AgentEnvironmentId,
  type AgentEnvironmentInvalidation,
  type AgentEnvironmentSnapshot,
  type AgentTurnInputPart,
} from '@agen-ai/agent-protocol';
import type { AgentEnvironmentDiscoveryInput, AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CodexAppServerClient } from '../../src/node/client.js';
import type { CodexAppServerRequest, CodexJsonObject, CodexJsonValue } from '../../src/node/protocol.js';
import { createScriptedCodexAppServerTransport } from '../../src/node/transport.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance, type CodexTestInstanceInput } from './codexHarness.js';
import { readProviderOutputs } from './providerExecutionReader.js';
import { codexTestConfiguration } from './testConfiguration.js';

type Answer = (request: CodexAppServerRequest, workingDirectory: string) => CodexJsonValue | undefined;

export function reviewSkill(workingDirectory: string, overrides: Readonly<Record<string, CodexJsonValue>> = {}): CodexJsonObject {
  return {
    name: 'review', description: 'Review.', path: `${workingDirectory}/.agents/skills/review/SKILL.md`,
    scope: 'repo', enabled: true, ...overrides,
  };
}

export function skillsList(workingDirectory: string, skills: readonly CodexJsonObject[], errors: readonly CodexJsonObject[] = []): CodexJsonObject {
  return { data: [{ cwd: workingDirectory, skills: [...skills], errors: [...errors] }] };
}

function inventory(method: string, workingDirectory: string): CodexJsonValue | undefined {
  switch (method) {
    case 'skills/list': return skillsList(workingDirectory, [reviewSkill(workingDirectory)]);
    case 'plugin/installed': return { marketplaces: [], marketplaceLoadErrors: [] };
    case 'app/installed': return { apps: [] };
    case 'mcpServerStatus/list': return { data: [], nextCursor: null };
    default: return undefined;
  }
}

// ------------------------------------------------------------------------------------------------
//                A client over a scripted transport, for module tests
// ------------------------------------------------------------------------------------------------

export function createCodexEnvironmentFixture(
  override?: (request: CodexAppServerRequest) => CodexJsonValue | undefined,
  options: Readonly<{ holdSkills?: boolean; failInitialize?: boolean; closeFailures?: number }> = {},
) {
  const transport = createScriptedCodexAppServerTransport();
  let held: CodexAppServerRequest | null = null;
  let closeFailures = options.closeFailures ?? 0;
  let closes = 0;
  const client = new CodexAppServerClient({ transport: {
    ...transport,
    async send(message) {
      await transport.send(message);
      if (!('id' in message) || !('method' in message)) return;
      if (options.holdSkills && message.method === 'skills/list' && held === null) {
        held = message;
        return;
      }
      if (options.failInitialize && message.method === 'initialize') {
        transport.push({ id: message.id, error: { code: -32000, message: 'fixture_initialize_failed' } });
        return;
      }
      transport.push({ id: message.id, result: override?.(message) ?? inventory(message.method, '/workspace/a') ?? {} });
    },
  } });
  return {
    client,
    transport,
    closeCount: () => closes,
    /** The close an opener hands the instance environment; fails `closeFailures` times first. */
    async close() {
      closes += 1;
      if (closeFailures > 0) {
        closeFailures -= 1;
        throw new Error('fixture_client_close_failed');
      }
      await client.close();
    },
    releaseSkills() {
      if (!held) throw new Error('No skills/list request is held.');
      transport.push({ id: held.id, result: inventory('skills/list', '/workspace/a')! });
    },
  };
}

// ------------------------------------------------------------------------------------------------
//                A scripted Codex process, for instance and session tests
// ------------------------------------------------------------------------------------------------

export interface CodexEnvironmentServer {
  readonly process: ScriptedCodexProcess;
  readonly requests: () => readonly CodexAppServerRequest[];
  readonly methods: () => readonly string[];
  readonly request: (method: string) => CodexAppServerRequest | undefined;
  readonly turnStarts: () => number;
  /** Holds the `nth` next request for `method` until released; the release answers it as usual. */
  readonly hold: (method: string, nth?: number) => Readonly<{ reached: Promise<CodexAppServerRequest>; release: () => void }>;
}

/** Answers initialize, the four environment inventories, thread/start and turn/start as Codex would. */
export function createCodexEnvironmentServer(workingDirectory: string, answer?: Answer): CodexEnvironmentServer {
  const holds: { method: string; remaining: number; reached: PromiseWithResolvers<CodexAppServerRequest> }[] = [];
  let turns = 0;
  const reply = (process: ScriptedCodexProcess, request: CodexAppServerRequest) => {
    if (request.method === 'turn/start') {
      const id = `native-turn-${++turns}`;
      process.push({ id: request.id, result: { turn: { id, items: [], status: 'inProgress' } } });
      process.push({ method: 'turn/started', params: { threadId: 'thread-environment', turn: { id, items: [], status: 'inProgress' } } });
      process.push({ method: 'turn/completed', params: { threadId: 'thread-environment', turn: { id, items: [], status: 'completed' } } });
      return;
    }
    const defaults: Record<string, CodexJsonValue> = {
      initialize: { userAgent: 'codex_cli_rs/0.167.2 (Ubuntu 24.4.0; x86_64) unknown' },
      'thread/start': { thread: { id: 'thread-environment' } },
      'account/logout': {},
    };
    const result = answer?.(request, workingDirectory) ?? inventory(request.method, workingDirectory) ?? defaults[request.method];
    process.push(result === undefined
      ? { id: request.id, error: { code: -32601, message: `Unscripted ${request.method}.` } }
      : { id: request.id, result });
  };
  const process = createScriptedCodexProcess([], (message, scripted) => {
    if (!('id' in message) || !('method' in message)) return;
    const hold = holds.find((candidate) => candidate.method === message.method);
    if (hold && --hold.remaining === 0) {
      holds.splice(holds.indexOf(hold), 1);
      hold.reached.resolve(message);
      return;
    }
    reply(scripted, message);
  });
  const requests = () => process.sentMessages.filter((message): message is CodexAppServerRequest => 'id' in message && 'method' in message);
  return Object.freeze({
    process,
    requests,
    methods: () => process.sentMessages.flatMap((message) => 'method' in message ? [message.method] : []),
    request: (method: string) => requests().find((message) => message.method === method),
    turnStarts: () => turns,
    hold(method: string, nth = 1) {
      const reached = Promise.withResolvers<CodexAppServerRequest>();
      holds.push({ method, remaining: nth, reached });
      return Object.freeze({ reached: reached.promise, release: () => void reached.promise.then((request) => reply(process, request)) });
    },
  });
}

// ------------------------------------------------------------------------------------------------
//                One session over a scripted Codex process
// ------------------------------------------------------------------------------------------------

export async function createEnvironmentSession(t: TestContext, input: Readonly<{
  answer?: Answer;
  options?: CodexTestInstanceInput['options'];
}> = {}) {
  const servers: CodexEnvironmentServer[] = [];
  const harness = await createCodexTestInstance({
    ...(input.options === undefined ? {} : { options: input.options }),
    processes: (options) => {
      const server = createCodexEnvironmentServer(options.cwd, input.answer);
      servers.push(server);
      return server.process;
    },
  });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness, { sessionId: 'codex-environment-session' }));
  const environmentId = parseAgentEnvironmentId('codex-environment-a');
  const port = () => {
    if (session.environment.kind !== 'read_and_watch') throw new Error('Codex sessions read and watch their environment.');
    return session.environment;
  };
  let turnCount = 0;
  return {
    harness, session, environmentId, servers, server: servers[0]!,
    read: (id: AgentEnvironmentId = environmentId) => port().readEnvironment({ environmentId: id, signal: new AbortController().signal }),
    /** A reference to the first skill of a fresh read. */
    async select(): Promise<AgentContentReferenceInputPart> {
      return referenceTo(await port().readEnvironment({ environmentId, signal: new AbortController().signal }));
    },
    watch(signal: AbortSignal): AsyncIterator<AgentEnvironmentInvalidation> {
      return port().watchEnvironment({ environmentId, signal })[Symbol.asyncIterator]();
    },
    async turn(parts: readonly AgentTurnInputPart[]): Promise<AgentProviderOutput[]> {
      const execution = session.startTurn({ turnId: parseAgentTurnId(`codex-environment-turn-${++turnCount}`), interactionMode: 'default', parts: [...parts] });
      return Array.fromAsync(readProviderOutputs(execution.outputs));
    },
  };
}

/** A content reference to the snapshot's first skill. */
export function referenceTo(snapshot: AgentEnvironmentSnapshot): AgentContentReferenceInputPart {
  if (snapshot.content.kind !== 'available') throw new Error('Codex content is unavailable.');
  const content = snapshot.content.catalog.content[0]!;
  return { type: 'content_reference', environmentId: snapshot.environmentId, environmentRevision: snapshot.revision,
    contentCatalogRevision: snapshot.content.catalog.revision, contentId: content.contentId, contentRevision: content.revision };
}

export function turnCompleted(outputs: readonly AgentProviderOutput[]): boolean {
  return outputs.some((output) => output.kind === 'event' && output.event.type === 'turn.completed');
}

// ------------------------------------------------------------------------------------------------
//                Instance discovery, one Codex process per read
// ------------------------------------------------------------------------------------------------

/** `holdNextSkills()` pauses the next environment read at skills/list and returns its hold. */
export async function createInstanceEnvironment(t: TestContext, options: CodexTestInstanceInput['options'] = {}) {
  const servers: CodexEnvironmentServer[] = [];
  let holdNextSkills = false;
  let held: ReturnType<CodexEnvironmentServer['hold']> | undefined;
  const harness = await createCodexTestInstance({
    options,
    processes: (spawn) => {
      const server = createCodexEnvironmentServer(spawn.cwd);
      if (spawn.purpose !== 'environment') return server.process;
      if (holdNextSkills) {
        held = server.hold('skills/list');
        holdNextSkills = false;
      }
      servers.push(server);
      return server.process;
    },
  });
  t.after(() => harness.dispose());
  const port = harness.instance.environment;
  return {
    harness, servers, port,
    holdNextSkills() { holdNextSkills = true; return () => held!; },
    read(environmentId: AgentEnvironmentId, input: Partial<AgentEnvironmentDiscoveryInput> = {}) {
      if (port.kind === 'unsupported') throw new Error('Codex instances read their environment.');
      return port.readEnvironment({
        signal: new AbortController().signal, environmentId, workingDirectory: harness.workingDirectory,
        configuration: codexTestConfiguration(), ...input,
      });
    },
  };
}

export async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the condition.');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  for (let tick = 0; tick < 8; tick += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}
