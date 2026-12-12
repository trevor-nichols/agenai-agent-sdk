// ------------------------------------------------------------------------------------------------
//                writeScene.ts - Review 33 A's scenes for a write its caller stopped waiting on: an attached session and its selection
// ------------------------------------------------------------------------------------------------

import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../../src/index.js';
import type { OpenCodeProviderOptions } from '../../src/node/index.js';
import { createOpenCodeAttachHarness } from './attachHarness.js';
import { OPENCODE_TEST_INSTANCE, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration } from './harness.js';
import { RECORDED, SESSION_PATH } from './lifecycleScene.js';
import { openCodeTestDriver } from './openCodeDriver.js';

export const nativeFetch = globalThis.fetch;

/** A call's outcome as its application sees it: its result's status, `resolved`, or its error's reason code (else message). */
export const outcomeOf = (work: unknown): Promise<string> => Promise.resolve(work).then(
  (value) => (value as { status?: string } | undefined)?.status ?? 'resolved',
  (error: unknown) => (error as { reasonCode?: string }).reasonCode ?? ((error as Error).message || (error as Error).name));

export const routeOf = (url: Parameters<typeof fetch>[0], init?: RequestInit) => `${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`;

/** The selection's own write: `agent` set to `triage`. */
export const triageWrite = (url: Parameters<typeof fetch>[0], init?: RequestInit) => routeOf(url, init) === `POST ${SESSION_PATH}/agent`
  && (JSON.parse(String(init?.body)) as { agent?: string }).agent === 'triage';

export function selectTriage(session: AgentProviderSession, signal?: AbortSignal): Promise<unknown> {
  return (session as unknown as { configuration: { applyConfigurationSelection(input: unknown): Promise<unknown> } }).configuration
    .applyConfigurationSelection({ ...(signal ? { signal } : {}),
      selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'triage' } } });
}

/** An instance attached to a scripted OpenCode the application runs, with short deadlines: `options` over them. */
export async function attachedScene(options: OpenCodeProviderOptions) {
  const peer = await createOpenCodeAttachHarness(RECORDED);
  const instance = await openCodeTestDriver({
    limits: { serverStartTimeoutMs: 1500, requestTimeoutMs: 1200, closeTimeoutMs: 450, disposeTimeoutMs: 700 },
    ...options,
  }).materialize({ providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE,
    driverConfiguration: { server: { kind: 'attach', url: peer.server().url } } });
  const context = { sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: peer.workspace, configuration: openCodeSelectedConfiguration() };
  const resumption = instance.adapter.resumption as unknown as { resumeSession(input: unknown): Promise<AgentProviderSession> };
  return {
    peer,
    instance,
    resume: () => resumption.resumeSession({ ...context, binding: { conversationId: OPENCODE_TEST_SESSION } }),
    create: (input: Readonly<{ signal?: AbortSignal }> = {}) => instance.adapter.createSession({ ...context, ...input, onBindingCreated() {} }),
  };
}
