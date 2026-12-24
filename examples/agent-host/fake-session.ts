import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAgentInstanceId, type AgentEvent } from '@agen-ai/agent-protocol';
import { createFakeAgentProvider } from '@agen-ai/agent-runtime/testing';
import {
  createAgentHost,
  createInMemoryAgentSessionStore,
  type AgentHost,
  type AgentHostAuthenticationState,
} from '@agen-ai/agent-host';

// Deterministic walkthrough over the runtime's fake provider: no harness, credential or network.
const API_KEY = 'fake:api-key';
const HARNESS_LOGIN = 'fake:harness-login';
const SESSION_ID = 'example:session';

async function watch(host: AgentHost, instanceId: string) {
  const controller = new AbortController();
  const iterator = host.watchAuthentication(instanceId, controller.signal)[Symbol.asyncIterator]();
  const states: AgentHostAuthenticationState[] = [];
  const until = async (phase: AgentHostAuthenticationState['phase']) => {
    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error(`The sign-in never reached ${phase}.`);
      states.push(next.value);
      if (next.value.phase === phase) return next.value;
    }
  };
  await until((await host.getAuthentication(instanceId)).phase);
  return { states, until, stop: async () => { controller.abort(); await iterator.return?.(); } };
}

const eventTypes = (events: readonly AgentEvent[]) => events.map((event) =>
  event.type === 'turn.state_changed' ? `${event.type}:${event.payload.state}` : event.type);

const cwd = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-agent-host-')));
const fake = createFakeAgentProvider({ authentication: { flows: ['device_code'], requireCredentials: true }, tokenUsage: true });
const instances = [
  { ...fake.definition, instanceId: parseAgentInstanceId(API_KEY), driverConfiguration: { apiKey: `placeholder-${randomUUID()}` } },
  { ...fake.definition, instanceId: parseAgentInstanceId(HARNESS_LOGIN) },
];
const store = createInMemoryAgentSessionStore();
// This fake lists two integrations for one flow. Real providers own discovery and validation.
const driver = {
  ...fake.driver,
  async materialize(definition: typeof fake.definition) {
    const instance = await fake.driver.materialize(definition);
    const auth = instance.adapter.authentication;
    if (auth.kind !== 'supported') return instance;
    return { ...instance, adapter: { ...instance.adapter, authentication: {
      ...auth,
      listMethods: () => [
        { methodId: 'personal', label: 'Personal', flow: 'device_code' as const },
        { methodId: 'work', label: 'Work', flow: 'device_code' as const },
      ],
    } } };
  },
};
const host = await createAgentHost({ drivers: [driver], instances, store });

const keyed = await host.getAuthentication(API_KEY);
const keyedSession = await host.openSession({ instanceId: API_KEY, cwd });
const keyedTurn = await keyedSession.run('Run with the API key.');
await keyedSession.close();

const signedOut = await host.getAuthentication(HARNESS_LOGIN);
const refused = await host.openSession({ instanceId: HARNESS_LOGIN, cwd }).then(() => 'opened', () => 'refused');
const login = await watch(host, HARNESS_LOGIN);
// In an app the user picks a label. Pass its exact flow and identifier back to this instance.
const methods = await host.listAuthenticationMethods(HARNESS_LOGIN);
const work = methods?.find((method) => method.methodId === 'work');
if (!work) throw new Error('The selected method is unavailable.');
await host.startAuthentication(HARNESS_LOGIN, { flow: work.flow, methodId: work.methodId });
const waiting = await login.until('waiting');
if (waiting.interaction?.kind !== 'device_code') throw new Error('Expected a device-code interaction.');
// The fake provider stands in for the user approving the code in their own browser.
fake.authentication.approve(waiting.interaction.userCode);
const succeeded = await login.until('succeeded');
await login.stop();
const loginSession = await host.openSession({ instanceId: HARNESS_LOGIN, cwd });
const loginTurn = await loginSession.run('Run with the harness login.');
await loginSession.close();

const second = await watch(host, HARNESS_LOGIN);
const secondFlow = await host.startAuthentication(HARNESS_LOGIN, { flow: work.flow, methodId: work.methodId });
await second.until('waiting');
const canceled = await host.cancelAuthentication(HARNESS_LOGIN, secondFlow.flowId!);
await second.stop();
const afterCancel = await host.getAuthentication(HARNESS_LOGIN);

const session = await host.openSession({ instanceId: API_KEY, cwd, sessionId: SESSION_ID });
const events: AgentEvent[] = [];
let offered: readonly string[] = [];
const first = await session.run('Show a once-only approval.', {
  onEvent: (event) => { events.push(event); },
  onRequest: async (request) => {
    if (request.requestKind !== 'approval') return null;
    offered = request.options.map((option) => option.optionId);
    const allow = request.options.find((option) => option.optionId === 'approval:allow-once');
    return allow === undefined ? null
      : { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: allow.optionId };
  },
});
const answered = fake.snapshot().resolutions.at(-1);
const unanswered = await session.run('Leave this request unanswered.');
const canceledRequest = fake.snapshot().resolutions.at(-1);
const usage = session.usage();
await host.dispose();

const resumedHost = await createAgentHost({ drivers: [fake.driver], instances, store, limits: { idleTtlMs: 100 } });
const resumed = await resumedHost.resumeSession(SESSION_ID);
const resumedTurn = await resumed.run('Continue from the stored record.');
const closesBeforeIdle = fake.snapshot().closeCounts[SESSION_ID] ?? 0;
await delay(300);
const parked = (fake.snapshot().closeCounts[SESSION_ID] ?? 0) > closesBeforeIdle;
const idleTurn = await resumed.run('Continue after the idle limit.');
const resumptions = fake.snapshot().resumedSessionIds.filter((id) => id === SESSION_ID).length;
await resumedHost.dispose();
await rm(cwd, { recursive: true, force: true });

console.log(JSON.stringify({
  example: 'agent-host-fake',
  authentication: {
    apiKey: { status: keyed.account.status, method: keyed.account.method ?? null, turn: keyedTurn.outcome },
    harnessLogin: {
      before: { status: signedOut.account.status, openSession: refused },
      phases: login.states.map((state) => state.phase),
      interaction: waiting.interaction,
      after: { status: succeeded.account.status, method: succeeded.account.method ?? null,
        accountLabel: succeeded.account.accountLabel ?? null },
      turn: loginTurn.outcome,
    },
    canceledFlow: { phase: canceled.phase, accountUnchanged: afterCancel.account.status === succeeded.account.status
      && afterCancel.account.method === succeeded.account.method },
  },
  turn: { events: eventTypes(events), outcome: first.outcome },
  request: { options: offered, answer: answered?.disposition === 'selected' && answered.requestKind === 'approval' ? answered.optionId : null },
  unansweredRequest: { disposition: canceledRequest?.disposition ?? null, outcome: unanswered.outcome },
  resume: { fromStore: resumptions >= 1, outcome: resumedTurn.outcome },
  idleResume: { parked, resumed: resumptions === 2, outcome: idleTurn.outcome },
  usage: usage === null ? null : {
    viewId: usage.viewId, inputTokens: usage.total.counters.inputTokens, outputTokens: usage.total.counters.outputTokens,
  },
}));
