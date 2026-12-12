// ------------------------------------------------------------------------------------------------
//                lifecycleScene.ts - Review 25 A's scene: a resumed session on both servers, through the driver's SPI as well - Node test support
// ------------------------------------------------------------------------------------------------

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../../src/index.js';
import type { OpenCodeProviderOptions } from '../../src/node/index.js';
import type { OpenCodeScriptedScenario } from '../../src/testing/index.js';
import { createOpenCodeAttachHarness } from './attachHarness.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_INSTANCE, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID,
  openCodeSelectedConfiguration, openCodeSyntheticTurn } from './harness.js';
import { openCodeTestDriver } from './openCodeDriver.js';

export const SESSION_PATH = `/api/session/${OPENCODE_TEST_SESSION}`;
export const CHILD = 'ses_closing_subagent01';
export const RECORDED = {
  sessions: { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build', model: { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'default' } } },
  events: [openCodeSyntheticTurn([], 'msg_review25_turn')],
  extraAgents: [{ id: 'triage', name: 'Triage', mode: 'primary' }],
  persistReplay: true,
};
export const LIMITS = { serverStartTimeoutMs: 3500, requestTimeoutMs: 2400 };
export const SERVERS = [['attached', createOpenCodeAttachHarness], ['spawned', createOpenCodeHarness]] as const;

type Requests = readonly Readonly<Record<string, any>>[];
export interface SceneHarness {
  readonly requests: () => Requests;
  readonly resumeSession: (configuration?: ReturnType<typeof openCodeSelectedConfiguration>) => Promise<AgentProviderSession>;
  readonly disposeInstance?: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}
export type Turn = Awaited<ReturnType<typeof collectOpenCodeTurn>>;

/** The writes (any method but GET) to paths `expression` matches. */
export const writes = (harness: Pick<SceneHarness, 'requests'>, expression: RegExp) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method !== 'GET' && expression.test(String(entry.path)));
export const launches = (harness: Pick<SceneHarness, 'requests'>) => harness.requests().filter((entry) => entry.kind === 'launch').length;
export const outcome = (turn: Turn) => (turn.events.findLast((event) => event.type === 'turn.completed')?.payload as { outcome?: string } | undefined)?.outcome;

/** The member's selection through the session's configuration port, as an application asks it. */
export const selection = (session: AgentProviderSession, key: string, optionId: string) => (session as unknown as {
  configuration: { applyConfigurationSelection(input: unknown): Promise<Readonly<{ status: string; error?: { code: string } }>> } })
  .configuration.applyConfigurationSelection({ selection: { key, expectedCatalogRevision: 1, expectedFieldRevision: 1,
    value: { fieldKind: 'single_select', optionId } } });

export function invoke(session: AgentProviderSession, operationId: string, onProviderExecutionStarted?: () => void, signal?: AbortSignal) {
  if (session.operations.kind !== 'supported') throw new Error('OpenCode offers operations');
  return Promise.resolve(session.operations.invokeOperation({ observationTurnId: parseAgentTurnId(`observe-${operationId}`),
    invocation: { invocationId: parseAgentOperationInvocationId(`invoke-${operationId}`), operationId: parseAgentOperationId(operationId),
      expectedRevision: 1, values: [] },
    ...(onProviderExecutionStarted ? { onProviderExecutionStarted } : {}), ...(signal ? { signal } : {}) }));
}

/** The harness on `kind`'s server through the driver's own SPI, whose callbacks the provider calls itself (review 25 A). */
export async function direct(kind: 'attached' | 'spawned', scenario: OpenCodeScriptedScenario, options: OpenCodeProviderOptions): Promise<SceneHarness> {
  if (kind === 'spawned') return createOpenCodeHarness(scenario, { native: true, options });
  const peer = await createOpenCodeAttachHarness(scenario, { options });
  const provider = await openCodeTestDriver(options).materialize({ providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE,
    driverConfiguration: { server: { kind: 'attach', url: peer.server().url } } });
  const resumption = provider.adapter.resumption as unknown as { resumeSession(input: unknown): Promise<AgentProviderSession> };
  return {
    requests: peer.requests,
    resumeSession: (configuration = openCodeSelectedConfiguration()) => resumption.resumeSession({
      sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: peer.workspace, configuration, binding: { conversationId: OPENCODE_TEST_SESSION } }),
    async disposeInstance() { await provider.dispose(); },
    async dispose() {
      try { await provider.dispose(); } finally { await peer.dispose(); }
    },
  };
}

/** A `fetch` that holds the first armed request `matches` until released, after OpenCode answered it with `answerFirst`. */
export function fetchGate(matches: (pathname: string, method: string) => boolean, { answerFirst = false } = {}) {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let armed = false;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (!armed || !matches(new URL(String(url)).pathname, init?.method ?? 'GET')) return globalThis.fetch(url, init);
    armed = false;
    const answer = answerFirst ? await globalThis.fetch(url, init) : undefined;
    entered.resolve();
    await released.promise;
    return answer ?? globalThis.fetch(url, init);
  };
  return { fetch, entered: entered.promise, arm: () => { armed = true; }, release: () => released.resolve() };
}

export async function releaseScriptedInterrupt(interrupt: URL): Promise<void> {
  const release = new URL(interrupt);
  release.pathname += '/release';
  const response = await fetch(release, { method: 'POST' });
  if (response.status !== 204) throw new Error(`The scripted interrupt gate answered ${response.status}.`);
}
