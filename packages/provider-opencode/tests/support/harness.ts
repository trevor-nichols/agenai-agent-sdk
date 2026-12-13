// ------------------------------------------------------------------------------------------------
//                harness.ts - The public OpenCode driver over a scripted `opencode serve` - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parseAgentConfigurationRevisionId,
  parseAgentInstanceId,
  parseAgentProviderConversationId,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentEvent,
  type AgentRequest,
  type AgentRequestResolution,
  type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import {
  createAgentProviderRegistry,
  type AgentProviderOutput,
  type AgentProviderSession,
  type AgentProviderStartTurnInput,
  type ValidatedMaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../../src/index.js';
import type { OpenCodeProviderOptions } from '../../src/node/index.js';
import type { OpenCodeIngressLimits } from '../../src/node/ingressQueue.js';
import {
  OPENCODE_RECORDED_SESSION_ID,
  writeScriptedOpenCodeExecutable,
  type OpenCodeRecordedEvent,
  type OpenCodeScriptedScenario,
} from '../../src/testing/index.js';
import { openCodeTestDriver } from './openCodeDriver.js';

export const OPENCODE_TEST_SESSION = OPENCODE_RECORDED_SESSION_ID;
export const OPENCODE_TEST_INSTANCE = parseAgentInstanceId('opencode-primary');
export const OPENCODE_TEST_SESSION_ID = parseAgentSessionId('opencode-session-1');
export const OPENCODE_TEST_KEY = 'sk-test-opencode-provider-key-0001';

export interface OpenCodeHarnessOptions {
  readonly options?: OpenCodeProviderOptions;
  /** Merged over `{ binaryPath, env, credentials: { providerEnv: { OPENAI_API_KEY } } }`. */
  readonly driverConfiguration?: Readonly<Record<string, unknown>>;
  /**
   * The driver's own instance, without the runtime's registry: its outputs after an application's abort or close,
   * which the runtime by contract no longer admits, stay observable.
   */
  readonly native?: boolean;
  /** Each server password the instance gives its scripted OpenCode is kept, in the test's own directory, for `serverPasswords`. */
  readonly recordServerPasswords?: boolean;
  /** The ingress queue's bounds in place of the defaults. */
  readonly ingressLimits?: OpenCodeIngressLimits;
}

export interface OpenCodeHarness {
  readonly root: string;
  readonly workspace: string;
  readonly home: string;
  readonly instance: ValidatedMaterializedAgentProviderInstance;
  readonly createSession: (configuration?: AgentSessionConfiguration, workingDirectory?: string) => Promise<AgentProviderSession>;
  readonly resumeSession: (configuration?: AgentSessionConfiguration) => Promise<AgentProviderSession>;
  readonly requests: () => readonly Readonly<Record<string, any>>[];
  /** The scenario's next `modelChanges` entry takes effect at OpenCode's next model list read. */
  readonly armModelChange: () => void;
  /** The passwords the instance gave its scripted OpenCode, when `recordServerPasswords` asked for them. */
  readonly serverPasswords: () => readonly string[];
  readonly checkReadiness: () => ReturnType<ValidatedMaterializedAgentProviderInstance['checkReadiness']>;
  readonly dispose: () => Promise<void>;
}

export function openCodeSelectedConfiguration(selections: readonly Readonly<{ key: string; optionId: string }>[] = []): AgentSessionConfiguration {
  return {
    kind: 'selected', revision: parseAgentConfigurationRevisionId('opencode-configuration-1'), catalogRevision: 1,
    selections: selections.map((selection) => ({ key: selection.key, fieldRevision: 1, value: { fieldKind: 'single_select', optionId: selection.optionId } })),
  };
}

export function openCodeTurn(text: string, turn = '1', interactionMode: 'default' | 'plan' = 'default'): AgentProviderStartTurnInput {
  return { turnId: parseAgentTurnId(turn), interactionMode, summary: text, parts: [{ type: 'text', text }] };
}

/** A temporary workspace and HOME, an explicit child environment, and the scripted `opencode` the instance spawns. */
export async function createOpenCodeHarness(scenario: OpenCodeScriptedScenario, input: OpenCodeHarnessOptions = {}): Promise<OpenCodeHarness> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-')));
  const [bin, workspace, home] = ['bin', 'workspace', 'home'].map((name) => join(root, name)) as [string, string, string];
  for (const directory of [bin, workspace, home]) mkdirSync(directory, { mode: 0o700 });
  const scripted = writeScriptedOpenCodeExecutable({ directory: bin,
    scenario: { credentialVariable: 'OPENAI_API_KEY', credentialValue: OPENCODE_TEST_KEY, ...scenario } });
  const passwords = join(root, 'server-passwords');
  if (input.recordServerPasswords) {
    // The line uses `require`: a manifest of its own keeps the script CommonJS wherever TMPDIR lies, a `"type": "module"`
    // above it (this repository's, with TMPDIR in a checkout) making an extensionless file an ES module.
    writeFileSync(join(bin, 'package.json'), '{ "type": "commonjs" }\n');
    const [shebang, ...body] = readFileSync(scripted.binaryPath, 'utf8').split('\n');
    writeFileSync(scripted.binaryPath, [shebang, `if (process.env.OPENCODE_PASSWORD) require('node:fs').appendFileSync(${JSON.stringify(passwords)}, `
      + `process.env.OPENCODE_PASSWORD + '\\n', { mode: 0o600 });`, ...body].join('\n'), { mode: 0o755 });
  }
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), APPLICATION_ONLY_VALUE: 'from-env' };
  const driver = openCodeTestDriver({ limits: { serverStartTimeoutMs: 10_000 }, ...input.options }, input.ingressLimits);
  // OpenCode always runs in the harness's throwaway home: an environment a test gives without `HOME` gets it.
  const given = input.driverConfiguration?.env as Readonly<Record<string, string>> | undefined;
  const definition = { providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE,
    driverConfiguration: { binaryPath: scripted.binaryPath, env, credentials: { providerEnv: { OPENAI_API_KEY: OPENCODE_TEST_KEY } },
      ...input.driverConfiguration, ...(given && given.HOME === undefined ? { env: { HOME: home, ...given } } : {}) } };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  const native = input.native ? await driver.materialize(definition) : undefined;
  const instance = native as unknown as ValidatedMaterializedAgentProviderInstance | undefined ?? registry.requireInstance(OPENCODE_TEST_INSTANCE);
  const opened: AgentProviderSession[] = [];
  const context = (configuration: AgentSessionConfiguration, workingDirectory = workspace) =>
    ({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory, configuration });
  return {
    root, workspace, home, instance,
    async createSession(configuration = openCodeSelectedConfiguration(), workingDirectory) {
      const session = await instance.adapter.createSession({ ...context(configuration, workingDirectory), onBindingCreated: () => undefined });
      opened.push(session);
      return session;
    },
    async resumeSession(configuration = openCodeSelectedConfiguration()) {
      assert.equal(instance.adapter.resumption.kind, 'supported');
      if (instance.adapter.resumption.kind !== 'supported') throw new Error('resumption unsupported');
      const session = await instance.adapter.resumption.resumeSession({ ...context(configuration),
        binding: { conversationId: parseAgentProviderConversationId(OPENCODE_TEST_SESSION) } });
      opened.push(session);
      return session;
    },
    checkReadiness: () => instance.checkReadiness(),
    requests: scripted.requests,
    armModelChange: scripted.armModelChange,
    serverPasswords: () => (existsSync(passwords) ? readFileSync(passwords, 'utf8').split('\n').filter(Boolean) : []),
    async dispose() {
      for (const session of opened) await Promise.resolve(session.close({ reason: 'shutdown' })).catch(() => undefined);
      await untilOpenCodeDisposed(native ?? instance);
      await native?.dispose();
      await registry.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Disposes `instance` again while its disposal returns at its deadline with its cleanup still going on, so a test ends
 * only once that cleanup did; any other failure is left to the disposal that follows to report. Whether it returned with
 * writes still owed to OpenCode (`owed`), which only OpenCode's answer settles.
 */
export async function untilOpenCodeDisposed(instance: { dispose(): unknown }): Promise<boolean> {
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      await instance.dispose();
      return false;
    } catch (error) {
      if ((error as Error | undefined)?.message !== 'opencode_instance_dispose_deadline_exceeded') return false;
      // Writes owed to an attached OpenCode that never answers settle only by its answer: disposing again waits for nothing new.
      if (((error as { owed?: readonly string[] }).owed ?? []).length > 0) return true;
    }
  }
  return false;
}

/** One root turn in OpenCode's recorded framing: the prompt's inbox entry, execution start, `body`, success. */
export function openCodeSyntheticTurn(body: readonly OpenCodeRecordedEvent[], inboxId = 'msg_synthetic0001'): readonly OpenCodeRecordedEvent[] {
  const sessionID = OPENCODE_TEST_SESSION;
  return [
    { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: inboxId, sessionID, item: { type: 'user', payload: { text: 'go' } } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: inboxId } } },
    ...body,
    { event: { type: 'session.execution.succeeded', data: { sessionID } } },
  ];
}

/** The recorded OpenCode session already exists on the server, as it does when a session resumes. */
export function openCodeResumableSession(metadata?: unknown): Readonly<Record<string, unknown>> {
  return { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, ...(metadata === undefined ? {} : { metadata }) } };
}

export type OpenCodeAnswer = (request: AgentRequest) => AgentRequestResolution | 'skip';

/** Runs one turn to its end, answering each request it opens; returns every canonical event. */
export async function runOpenCodeTurn(session: AgentProviderSession, turn: AgentProviderStartTurnInput, answer?: OpenCodeAnswer): Promise<readonly AgentEvent[]> {
  return (await collectOpenCodeTurn(session, turn, answer)).events;
}

export async function collectOpenCodeTurn(session: AgentProviderSession, turn: AgentProviderStartTurnInput, answer?: OpenCodeAnswer): Promise<Readonly<{
  events: readonly AgentEvent[];
  outputs: readonly AgentProviderOutput[];
}>> {
  const execution = session.startTurn(turn);
  const events: AgentEvent[] = [];
  const outputs: AgentProviderOutput[] = [];
  for await (const output of execution.outputs) {
    outputs.push(output);
    if (output.kind !== 'event') continue;
    events.push(output.event);
    if (output.event.type === 'request.opened' && answer) {
      const resolution = answer(output.event.payload.request);
      if (resolution !== 'skip') {
        const result = await execution.resolveRequest({ resolution });
        assert.equal(result.status, 'delivered');
      }
    }
  }
  return { events, outputs };
}

export function select(request: AgentRequest, optionId: string): AgentRequestResolution {
  assert.equal(request.requestKind, 'approval');
  return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: optionId as never };
}

export function ofType<T extends AgentEvent['type']>(events: readonly AgentEvent[], type: T): readonly Extract<AgentEvent, { type: T }>[] {
  return events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);
}

export async function until(condition: () => boolean, label: string, attempts = 400): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${label}.`);
}
