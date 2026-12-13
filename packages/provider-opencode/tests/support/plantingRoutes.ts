// ------------------------------------------------------------------------------------------------
//                plantingRoutes.ts - Each route by which a credential reaches OpenCode, one per run - Node test support
// ------------------------------------------------------------------------------------------------

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentSessionConfiguration } from '@agen-ai/agent-protocol';
import type { AgentProviderReadiness, AgentProviderSession, ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../../src/index.js';
import type { OpenCodeProviderOptions } from '../../src/node/index.js';
import { readOpenCodeRecording, startScriptedOpenCodeServer, type OpenCodeRecordedEvent, type OpenCodeRecording,
  type OpenCodeScriptedScenario } from '../../src/testing/index.js';
import { createAttachedOpenCodeInstance } from './attachHarness.js';
import { createOpenCodeHarness, OPENCODE_TEST_INSTANCE, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration } from './harness.js';
import { openCodeTestDriver } from './openCodeDriver.js';

/**
 * Every route the instance's credential set is built from that a planted value can take: an API key (`providerEnv`); a
 * variable OpenCode's integration catalog designates, inherited on OpenCode's own sign-in; a variable OpenCode documents
 * outside its catalog (Bedrock's container token); a credential field of the configuration OpenCode receives; a literal
 * MCP environment value the application declares (`extraSecretValues`); a variable only an integration OpenCode
 * registers after it listens names (`integration.updated` starts every replay of that route); and an attached server's
 * password.
 */
export const ROUTES = ['provider_env', 'inherited', 'documented', 'configuration', 'declared', 'late_catalog', 'attach'] as const;
/**
 * Outside `ROUTES`: the late catalog's variable named in the middle of the turn, after OpenCode delivered the prompt and
 * before its first content (a value learned mid-turn), which the differentials of short values learned mid-turn replay;
 * and a declared literal the provider cannot classify itself (an MCP environment value under a name saying nothing,
 * `DEPLOY_PEM`), so only the declaration protects it, which the key file's replays take.
 */
export type PlantingRoute = (typeof ROUTES)[number] | 'late_midturn' | 'declared_literal';

/** Routes whose baseline differs from OpenCode's own sign-in in a fresh home: each has its own. */
export const baselineOf = (route: PlantingRoute): string => (route === 'attach' || route === 'late_catalog' || route === 'late_midturn' ? route : 'spawn');

const LATE = Object.freeze({ id: 'corp-late', name: 'Corp', methods: [{ type: 'env', names: ['CORP_LATE_KEY'] }], connections: [] });
const LATE_NOTICE: OpenCodeRecordedEvent = { event: { type: 'integration.updated', data: { integrationID: LATE.id } } };

export interface RouteHarness {
  readonly instance: ValidatedMaterializedAgentProviderInstance;
  readonly workspace: string;
  readonly createSession: (configuration?: AgentSessionConfiguration) => Promise<AgentProviderSession>;
  readonly checkReadiness: () => Promise<AgentProviderReadiness> | AgentProviderReadiness;
  readonly requests: () => readonly Readonly<Record<string, any>>[];
  /** Temporary directories the run used, which differ between runs. */
  readonly roots: readonly string[];
  readonly dispose: () => Promise<void>;
}

/** The variables a spawned route adds to the environment OpenCode receives. */
function variables(route: PlantingRoute, key: string): Readonly<Record<string, string>> {
  switch (route) {
    case 'inherited': return { OPENAI_API_KEY: key };
    case 'documented': return { AWS_SECRET_ACCESS_KEY: key };
    case 'configuration': return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { openai: { settings: { apiKey: key } } } }) };
    case 'declared': return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { github: { type: 'local', command: ['github-mcp-server', 'stdio'],
      environment: { GITHUB_PERSONAL_ACCESS_TOKEN: key } } } }) };
    case 'declared_literal': return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { deploy: { type: 'local', command: ['deploy-mcp-server'],
      environment: { DEPLOY_PEM: key } } } }) };
    case 'late_catalog':
    case 'late_midturn': return { CORP_LATE_KEY: key };
    default: return {};
  }
}

/**
 * The late route's replays start with OpenCode registering the integration that names its variable. OpenCode answers
 * the catalog read at once: a crash before it answers leaves the provider no route to the variable (a README limitation),
 * and `lateCatalog.test.ts` covers a late answer holding the queue.
 */
function routeScenario(route: PlantingRoute, scenario: OpenCodeScriptedScenario): OpenCodeScriptedScenario {
  if (route !== 'late_catalog' && route !== 'late_midturn') return scenario;
  const [first, ...rest] = scenario.events as readonly (OpenCodeRecording | readonly OpenCodeRecordedEvent[])[];
  const events = typeof first === 'string' ? readOpenCodeRecording(first) : first!;
  const delivered = events.findIndex(({ event }) => event.type === 'session.inbox.delivered');
  const at = route === 'late_catalog' || delivered < 0 ? 0 : delivered + 1;
  return { ...scenario, events: [[...events.slice(0, at), LATE_NOTICE, ...events.slice(at)], ...rest], lateIntegrations: [LATE] } as OpenCodeScriptedScenario;
}

/** An attached server and one instance on it: the runtime's, or with `native` the driver's own. */
async function attached(key: string | undefined, scenario: OpenCodeScriptedScenario, options: OpenCodeProviderOptions,
  native: boolean): Promise<RouteHarness> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-attach-')));
  const [peer, workspace] = ['server', 'workspace'].map((name) => join(root, name)) as [string, string];
  for (const directory of [peer, workspace]) mkdirSync(directory, { mode: 0o700 });
  const server = await startScriptedOpenCodeServer({ directory: peer, cwd: workspace, scenario, ...(key === undefined ? {} : { password: key }) });
  const attachment = { kind: 'attach', url: server.url, ...(key === undefined ? {} : { password: key }) };
  const materialize = async () => {
    const materialized = await openCodeTestDriver(options).materialize({ providerKey: OPENCODE_PROVIDER_KEY, instanceId: OPENCODE_TEST_INSTANCE,
      driverConfiguration: { server: attachment } });
    return { instance: materialized as unknown as ValidatedMaterializedAgentProviderInstance, dispose: () => materialized.dispose() };
  };
  const instance = native ? await materialize() : await createAttachedOpenCodeInstance({ url: server.url, ...(key === undefined ? {} : { password: key }), options });
  const opened: AgentProviderSession[] = [];
  return {
    instance: instance.instance, workspace, roots: [root], requests: () => server.requests(),
    checkReadiness: () => instance.instance.checkReadiness(),
    async createSession(configuration = openCodeSelectedConfiguration()) {
      const session = await instance.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: workspace, configuration,
        onBindingCreated: () => undefined });
      opened.push(session);
      return session;
    },
    async dispose() {
      try {
        for (const session of opened) await Promise.resolve(session.close({ reason: 'shutdown' })).catch(() => undefined);
        await instance.dispose();
      } finally {
        await server.stop();
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

/**
 * One run of `route`: `key` reaches OpenCode by that route alone. Without a key, the route's baseline configures no
 * credential at all: OpenCode's own sign-in in a fresh home, or an attached server without a password. With `native`,
 * the driver's own instance, whose outputs after an application's close stay observable.
 */
export async function openRoute(route: PlantingRoute, key: string | undefined, scenario: OpenCodeScriptedScenario,
  options: OpenCodeProviderOptions = {}, native = false): Promise<RouteHarness> {
  const routed = routeScenario(route, scenario);
  const declared = (route === 'declared' || route === 'declared_literal') && key !== undefined ? { extraSecretValues: [key] } : {};
  if (route === 'attach') return attached(key, routed, { ...options, ...declared }, native);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-route-')));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
    ...(key === undefined ? {} : variables(route, key)) };
  const credentials = route === 'provider_env' && key !== undefined ? { providerEnv: { OPENAI_API_KEY: key } } : 'harness-login';
  try {
    const harness = await createOpenCodeHarness(routed, { driverConfiguration: { credentials, env }, options: { ...options, ...declared }, native });
    return { ...harness, roots: [harness.root, home], async dispose() {
      try { await harness.dispose(); } finally { rmSync(home, { recursive: true, force: true }); }
    } };
  } catch (error) {
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
}
