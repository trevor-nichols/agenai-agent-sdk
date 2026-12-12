// ------------------------------------------------------------------------------------------------
//                httpSources.ts - Drives that together receive every kind of HTTP answer OpenCode gives the provider - Node test support
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import type { AgentProviderAuthenticationStartInput, AgentProviderOutput } from '@agen-ai/agent-runtime';

import { openCodeRecordingPath, readOpenCodeRecording, type OpenCodeRecording, type OpenCodeScriptedScenario } from '../../src/testing/index.js';
import { DRIVES, facts, type DriveRecord } from './drives.js';
import type { EventSource } from './eventSources.js';
import { openCodeSelectedConfiguration, type OpenCodeHarness } from './harness.js';
import type { ParityScenario } from './parity.js';
import { readOpenCodeOpenApi } from './schema.js';

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const records = (value: unknown): Json[] => (Array.isArray(value) ? value as unknown[] : []).map(record).filter((entry): entry is Json => entry !== undefined);

class Unfinished extends Error {}

/** Fails instead of waiting out a flow that never ends. */
async function within<T>(milliseconds: number, label: string, work: Promise<T>): Promise<T> {
  const limit = new AbortController();
  try {
    return await Promise.race([work, delay(milliseconds, undefined, { signal: limit.signal }).then(() => {
      throw new Unfinished(`${label} did not finish within ${milliseconds} ms`);
    })]);
  } finally {
    limit.abort();
  }
}

/**
 * Each recording's turns (or a copy's, driven as its recording is), then (with `inspect`) the session's configuration
 * catalog and environment, as the application reads them. A drive that stops early, on a setting OpenCode did not apply
 * for example, ends with `drive failed`.
 */
export function turnSource(source: OpenCodeRecording | EventSource, inspect = true): ParityScenario {
  const [name, recording] = typeof source === 'string' ? [source, source] : [source.name, source.recording];
  const events = typeof source === 'string' || !source.derived ? [recording] : [source.events];
  return { name: `turns of ${name}${inspect ? '' : ', not inspected'}`, scenario: { events }, async drive(harness) {
    const seen: DriveRecord = { outputs: [], results: [] };
    const open = (selections: Parameters<typeof openCodeSelectedConfiguration>[0] = []) => harness.createSession(openCodeSelectedConfiguration(selections));
    let session;
    try {
      session = await within(20_000, name, DRIVES[recording](open, seen));
    } catch (error) {
      if (error instanceof Unfinished) throw error;
      return { values: seen.outputs, outcomes: [...facts(seen).outcomes, 'drive failed'] };
    }
    const catalog = inspect && session.configuration.kind === 'selectable' ? await session.configuration.listConfiguration() : undefined;
    const environment = inspect && session.environment.kind === 'read' ? await session.environment.readEnvironment({ signal: AbortSignal.timeout(10_000),
      environmentId: parseAgentEnvironmentId('parity-environment') }) : undefined;
    return { values: [...seen.outputs, ...(inspect ? [catalog, environment] : [])], outcomes: facts(seen).outcomes };
  } };
}

// ------------------------------------------------------------------------------------------------
//                Prompt Admission
// ------------------------------------------------------------------------------------------------

type Admission = { readonly entry: string; delivered: boolean };

/** Each prompt the recording gates, by the inbox entry it enqueues, and whether OpenCode delivers that entry before the next gate. */
function recordedAdmissions(recording: OpenCodeRecording): readonly Admission[] {
  const admissions: Admission[] = [];
  let open: Admission | undefined;
  for (const { gate, event } of readOpenCodeRecording(recording)) {
    if (gate) open = undefined;
    if (gate === 'prompt' && event.type === 'session.inbox.enqueued' && record(event.data.item)?.type === 'user') {
      admissions.push(open = { entry: String(event.data.inboxID), delivered: false });
    } else if (open && event.type === 'session.inbox.delivered' && event.data.inboxID === open.entry) open.delivered = true;
  }
  return admissions;
}

/**
 * An upstream fetch for one replay that sends each of the recording's prompts' readback before the provider gets the
 * receipt. Otherwise OpenCode's timing decides whether the provider reads anything: a receipt it gets first ends the
 * reads. Each receipt is held until OpenCode has answered the prompt's inbox lookup, its entry's message read where the
 * recording delivers the entry before the next gate, and every message read sent before them. A delivered prompt's
 * lookup is sent once that message read is answered, so it finds the inbox settled. Which answer admits the prompt
 * stays the provider's: an edited answer that identifies nothing leaves the receipt to admit it.
 */
export function recordedAdmissionFetch(recording: OpenCodeRecording): typeof fetch {
  const prompts = recordedAdmissions(recording).map((admission) => ({ ...admission,
    read: Promise.withResolvers<void>(), lookedUp: Promise.withResolvers<void>() }));
  const reads = new Set<Promise<Response>>();
  let sent = 0;
  return async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const route = /^\/api\/session\/[^/]+\/(?:(prompt)|(inbox)|message\/([^/]+))$/u.exec(pathname);
    const submitted = method === 'POST' && route?.[1] !== undefined;
    if (submitted) sent += 1;
    const prompt = prompts[sent - 1];
    if (!prompt || (!submitted && method !== 'GET')) return fetch(input, init);
    if (submitted) {
      const receipt = await fetch(input, init);
      await Promise.all([prompt.lookedUp.promise, prompt.delivered ? prompt.read.promise : undefined]);
      await Promise.allSettled(reads);
      return receipt;
    }
    if (route?.[2]) {
      if (prompt.delivered) await prompt.read.promise;
      const answer = await fetch(input, init);
      prompt.lookedUp.resolve();
      return answer;
    }
    if (!route?.[3]) return fetch(input, init);
    const read = fetch(input, init);
    reads.add(read);
    try {
      const answer = await read;
      if (decodeURIComponent(route[3]) === prompt.entry) prompt.read.resolve();
      return answer;
    } finally {
      reads.delete(read);
    }
  };
}

// ------------------------------------------------------------------------------------------------
//                Accounts And Logins
// ------------------------------------------------------------------------------------------------

const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')) as Json;
const providers = { data: [...records(record(catalogs.providers)?.data), { id: 'anthropic', integrationID: 'anthropic', name: 'Anthropic' }] };

/** OpenCode's recorded integrations with an OpenAI and an Anthropic account and an OpenRouter variable OpenCode found. */
export function signedInIntegrations(): Json {
  const connections: Record<string, unknown[]> = {
    openai: [{ type: 'credential', id: 'cred_openai_key', label: 'OpenAI', method: 'key' }],
    anthropic: [{ type: 'credential', id: 'cred_anthropic', label: 'Anthropic', method: 'key' }],
    openrouter: [{ type: 'env', name: 'OPENROUTER_API_KEY' }],
  };
  const list = records(record(catalogs.integrations)?.data).map((entry) => ({ ...entry, connections: connections[String(entry.id)] ?? [] }));
  return { ...record(catalogs.integrations), data: [...list, { id: 'openrouter', name: 'OpenRouter', methods: [], connections: connections.openrouter }] };
}

function signedIn(name: string, scenario: Partial<OpenCodeScriptedScenario> = {}): Pick<ParityScenario, 'name' | 'scenario' | 'harness'> {
  return { name, scenario: { events: ['native-turn'], integrations: signedInIntegrations(), providers, ...scenario },
    harness: { driverConfiguration: { credentials: 'harness-login' }, options: { limits: { loginPollIntervalMs: 20 } } } };
}

function port(harness: OpenCodeHarness) {
  const authentication = harness.instance.adapter.authentication;
  if (authentication.kind !== 'supported') throw new Error('login unsupported');
  return authentication;
}

const progressOf = (outputs: readonly unknown[]) => outputs.flatMap((output) => {
  const progress = record(record(output)?.progress);
  return progress ? [`login ${String(progress.status)}`] : [];
});

/** Authentication state, OpenCode's logins and readiness, as an application reads them for an instance signed in through OpenCode. */
export const ACCOUNTS: ParityScenario = { ...signedIn('accounts'), async drive(harness) {
  const state = await harness.instance.authenticationState!.read();
  const methods = await port(harness).listMethods?.();
  const readiness = await harness.checkReadiness();
  return { values: [state, methods, readiness], outcomes: [`authentication ${state.status}`, `readiness ${readiness.status}`] };
} };

const doc = readOpenCodeOpenApi();
/**
 * Each union branch of one component's property: the status it allows and the other members it requires. A branch is a
 * `$ref` to an object whose `status` tells it apart (`Mcp.Status.Failed`), or the enum itself.
 */
function documentedStatuses(component: string, property: string): readonly Readonly<{ status: string; required: readonly string[] }>[] {
  const branches = record(record(doc.components.schemas[component]?.properties)?.[property])?.anyOf;
  return (Array.isArray(branches) ? branches : []).flatMap((branch) => {
    const ref = record(branch)?.$ref;
    const object = typeof ref === 'string' ? doc.components.schemas[ref.replace('#/components/schemas/', '')] : undefined;
    const values = (object ? record(record(object.properties)?.status) : record(branch))?.enum;
    const required = Array.isArray(object?.required) ? (object.required as string[]).filter((key) => key !== 'status') : [];
    return Array.isArray(values) ? values.map((status) => ({ status: String(status), required })) : [];
  });
}

/** The same instance, with every connection carrying a status `Connection.Status` documents: OpenCode reports one only when it must sign in again. */
export const SIGN_IN_NEEDED: ParityScenario = { ...signedIn('accounts that must sign in again', { integrations: (() => {
  const integrations = signedInIntegrations();
  const statuses = documentedStatuses('Connection.Status', 'status');
  records(integrations.data).flatMap((entry) => records(entry.connections)).forEach((connection, index) => {
    connection.status = { status: statuses[index % statuses.length]!.status, message: 'Parity: sign in to OpenCode again.' };
  });
  return integrations;
})() }), drive: ACCOUNTS.drive };

const BROWSER: AgentProviderAuthenticationStartInput = { attemptId: 'login:parity', flow: 'browser', methodId: 'openai:chatgpt-browser' };

/** OpenCode's answers to a login attempt's status (`GET …/connect/oauth/{attempt}`) so far. */
const statusPolls = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'GET' && /\/connect\/oauth\/[^/]+$/u.test(String(entry.path))).length;

/**
 * A browser login OpenCode completes; only OpenCode's own status can complete it, so another may leave it unfinished, never
 * finished. OpenCode reports the outcome on its second status answer: a login still polling after it is unfinished and is
 * canceled then, however slow the machine, rather than at a deadline that a slow start could reach first.
 */
export const LOGIN: ParityScenario = { ...signedIn('login', { oauth: { 'openai:chatgpt-browser': { polls: 1, outcome: 'complete' } } }),
  outcomes: 'conservative', async drive(harness) {
    const outputs: AgentProviderOutput[] = [];
    let ended = false;
    const login = within(20_000, 'the login', (async () => {
      for await (const output of port(harness).start(BROWSER)) outputs.push(output as never);
    })()).finally(() => { ended = true; });
    while (!ended && statusPolls(harness) <= 2) await delay(5);
    if (!ended) await port(harness).cancel({ attemptId: BROWSER.attemptId });
    await login;
    return { values: outputs, outcomes: progressOf(outputs) };
  } };

/** A browser login the application cancels while OpenCode still waits; OpenCode then no longer knows the attempt (404). */
export const CANCELED_LOGIN: ParityScenario = { ...signedIn('canceled login', { oauth: { 'openai:chatgpt-browser': { polls: 10_000 } } }),
  async drive(harness) {
    const iterator = port(harness).start(BROWSER)[Symbol.asyncIterator]();
    const outputs: unknown[] = [(await iterator.next()).value];
    const canceled = await port(harness).cancel({ attemptId: BROWSER.attemptId });
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) outputs.push(next.value);
    return { values: [...outputs, canceled], outcomes: [...progressOf(outputs), `cancel ${canceled.status}`] };
  } };

/** OpenCode's recorded MCP server and one more in each other status `Mcp.Server` documents, as a session's catalog and environment read them. */
export const ENVIRONMENT: ParityScenario = {
  name: 'environment of every documented MCP status',
  scenario: { events: ['native-turn'], catalogs: { ...catalogs, mcp: { ...record(catalogs.mcp), data: [...records(record(catalogs.mcp)?.data),
    ...documentedStatuses('Mcp.Server', 'status').filter(({ status }) => status !== 'connected').map(({ status, required }) => ({
      name: `parity-${status}`, status: { status, ...Object.fromEntries(required.map((key) => [key, `Parity: ${status}.`])) } }))] } } },
  async drive(harness) {
    const session = await harness.createSession();
    const catalog = session.configuration.kind === 'selectable' ? await session.configuration.listConfiguration() : undefined;
    const environment = session.environment.kind === 'read' ? await session.environment.readEnvironment({ signal: AbortSignal.timeout(10_000),
      environmentId: parseAgentEnvironmentId('parity-environment') }) : undefined;
    return { values: [catalog, environment], outcomes: [] };
  },
};

// ------------------------------------------------------------------------------------------------
//                OpenCode Go Usage
// ------------------------------------------------------------------------------------------------

const USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
const usage = (JSON.parse(readFileSync(new URL('../../fixtures/account-quota/opencode.json', import.meta.url), 'utf8')) as { examples: { usage: Json } })
  .examples.usage;

/** OpenCode Go's recorded usage answer, read through the instance's quota port. */
export const QUOTA: ParityScenario = {
  name: 'OpenCode Go usage', scenario: { events: [] },
  createFetch: () => async (input, init) => (String(input) === USAGE_URL
    ? new Response(JSON.stringify(usage), { status: 200, headers: { 'content-type': 'application/json' } }) : fetch(input, init)),
  harness: { options: { now: () => new Date('2026-09-07T12:00:00.000Z') },
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, credentials: { providerEnv: { OPENCODE_API_KEY: 'go-provider-key-0001' } } } },
  async drive(harness) {
    const quota = harness.instance.accountQuota;
    if (quota.kind !== 'query' && quota.kind !== 'query_and_observe') throw new Error('quota unsupported');
    const snapshot = await quota.query({ signal: AbortSignal.timeout(10_000) });
    return { values: [snapshot], outcomes: [`quota ${snapshot.state}`] };
  },
};

// ------------------------------------------------------------------------------------------------
//                OpenCode Console Usage Limits
// ------------------------------------------------------------------------------------------------

const RESETS = Date.parse('2026-10-24T17:00:00.000Z');
/**
 * `GET /api/experimental/usage/limits` as OpenCode 2.2.5 answers it (`packages/core/test/usage-limits.test.ts`), with one
 * more budget so its scope, per and coverage each hold both values `UsageLimits.Budget` documents.
 */
const CONSOLE_LIMITS = {
  workspace: { id: 'wrk_anomaly', name: 'Anomaly', usageURL: 'https://dev.opencode.ai/console/wrk_anomaly/activity/overview' },
  go: { rolling: { percent: 42, limited: false, resetsAt: RESETS }, weekly: { percent: 18, limited: false, resetsAt: RESETS },
    monthly: { percent: 100, limited: true, resetsAt: RESETS } },
  budgets: [
    { id: 'rule_astra', limit: 20, spent: 15, scope: 'each', per: 'model', coverage: 'models',
      models: [{ providerID: 'opencode', modelID: 'gpt-6-astra', name: 'GPT-6 Astra', spent: 15 }], vendors: ['OpenAI'], inputPriceAtLeast: 3,
      picked: false, shared: false, resetsAt: Date.parse('2026-11-01T00:00:00.000Z') },
    { id: 'rule_workspace', limit: 500, spent: 120.5, scope: 'combined', per: 'set', coverage: 'all', models: [], vendors: [],
      picked: false, shared: true, resetsAt: Date.parse('2026-11-01T00:00:00.000Z') },
  ],
};

/** The Console workspace's limits, read through the quota port of an instance signed in through OpenCode itself. */
export const CONSOLE_QUOTA: ParityScenario = {
  name: 'OpenCode Console usage limits', scenario: { events: [], usageLimits: CONSOLE_LIMITS },
  harness: { options: { now: () => new Date('2026-10-24T12:00:00.000Z') },
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, credentials: 'harness-login' } },
  drive: QUOTA.drive,
};
