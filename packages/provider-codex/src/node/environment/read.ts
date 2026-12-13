import { callCodexApplication } from '../applicationCallbacks.js';
import { ZodError } from 'zod/v4';
import { serializeBoundedCanonicalJson } from '@agen-ai/provider-kit/node';
import type { AgentEnvironmentReason } from '@agen-ai/agent-protocol';
import { CodexAppServerRequestError, type CodexAppServerClient } from '../client.js';
import {
  CodexAppsMetadataSchema,
  CodexInstalledAppsSchema,
  CodexInstalledPluginsSchema,
  CodexMcpPageSchema,
  CodexPluginDetailSchema,
  CodexSkillsResponseSchema,
  parseCodexEnvironmentResponse,
  type CodexNativeMcpServer,
  type CodexNativePlugin,
} from './native.js';

export type CodexEnvironmentReadResult<Value> =
  | Readonly<{ kind: 'available'; value: Value; reasons: readonly AgentEnvironmentReason[] }>
  | Readonly<{ kind: 'unavailable' | 'unsupported'; reasons: readonly AgentEnvironmentReason[] }>;

class NativeObservationError extends Error {
  constructor(readonly reason: 'native_ambiguity' | 'capacity_exceeded') { super(reason); }
}

function createReadBudget() {
  let retainedBytes = 0;
  return (value: unknown): void => {
    let bytes: number;
    try { bytes = Buffer.byteLength(serializeBoundedCanonicalJson(value, { maximumBytes: 2 * 1024 * 1024, maximumDepth: 32 })); }
    catch (error) { if (error instanceof RangeError) throw new NativeObservationError('capacity_exceeded'); throw error; }
    retainedBytes += bytes;
    if (retainedBytes > 2 * 1024 * 1024) throw new NativeObservationError('capacity_exceeded');
  };
}

async function observe<Value>(signal: AbortSignal, read: () => Promise<Value>, canRecover: () => boolean = () => true): Promise<CodexEnvironmentReadResult<Value>> {
  try {
    signal.throwIfAborted();
    const value = await read();
    signal.throwIfAborted();
    return { kind: 'available', value, reasons: [] };
  } catch (error) {
    signal.throwIfAborted();
    if (!canRecover()) throw error;
    if (error instanceof CodexAppServerRequestError && error.code === -32601) return { kind: 'unsupported', reasons: [] };
    return { kind: 'unavailable', reasons: [error instanceof NativeObservationError ? error.reason
      : error instanceof ZodError ? 'native_ambiguity' : 'transient_failure'] };
  }
}

function assertUnique(values: readonly string[]): void {
  if (new Set(values).size !== values.length) throw new NativeObservationError('native_ambiguity');
}

export async function readCodexNativeEnvironment(input: {
  readonly client: CodexAppServerClient;
  readonly workingDirectory: string;
  readonly threadId?: string;
  readonly pluginDiscoveryRoots?: readonly string[];
  readonly signal: AbortSignal;
  readonly onProviderExecutionStarted?: () => void;
  /** Each request waits no longer, on the instance's own environment process. */
  readonly requestTimeoutMs?: number;
}) {
  const { client, workingDirectory, threadId } = input;
  const within = <T>(request: (signal: AbortSignal) => Promise<T>) => input.requestTimeoutMs === undefined
    ? request(input.signal) : client.withinRequestTimeout(input.requestTimeoutMs, input.signal, request);
  const signal = input.signal;
  let delegated = false;
  // This first request owns the read's single provider-start receipt. The
  // remaining inventories are separate observations with independent failures.
  const skills = await observe(signal, async () => {
    const result = parseCodexEnvironmentResponse(CodexSkillsResponseSchema, await within((bounded) => client.listSkills({
      cwds: [workingDirectory], forceReload: true, signal: bounded,
      onProviderExecutionStarted: () => {
        callCodexApplication(() => input.onProviderExecutionStarted?.());
        delegated = true;
      },
    })));
    if (result.data.length !== 1 || result.data[0]!.cwd !== workingDirectory) throw new NativeObservationError('native_ambiguity');
    const row = result.data[0]!;
    assertUnique(row.skills.map((skill) => JSON.stringify([skill.name, skill.path, skill.pluginId])));
    return row;
  }, () => delegated);
  const [plugins, apps, mcp] = await Promise.all([
    observe(signal, async () => {
      const retain = createReadBudget();
      const installed = parseCodexEnvironmentResponse(CodexInstalledPluginsSchema, await within((bounded) => client.listInstalledPlugins({
        cwds: [workingDirectory, ...(input.pluginDiscoveryRoots ?? [])], signal: bounded,
      })));
      retain(installed);
      const entries = installed.marketplaces.flatMap((marketplace) => marketplace.plugins.map((plugin) => ({ marketplace, plugin })));
      if (entries.length > 256) throw new NativeObservationError('capacity_exceeded');
      assertUnique(entries.map((entry) => entry.plugin.id));
      const details: CodexNativePlugin[] = [];
      let incomplete = installed.marketplaceLoadErrors.length > 0;
      for (const { marketplace, plugin } of entries) {
        // The installed RPC can optionally expose suggestions. This owner never
        // requests them and never includes an uninstalled row in effective state.
        if (!plugin.installed) continue;
        const result = await observe(signal, async () => parseCodexEnvironmentResponse(CodexPluginDetailSchema, await within((bounded) => client.readPlugin({
          pluginName: plugin.name,
          ...(marketplace.path ? { marketplacePath: marketplace.path } : { remoteMarketplaceName: marketplace.name }),
          signal: bounded,
        }))).plugin);
        if (result.kind !== 'available') {
          incomplete = true;
          details.push({ summary: plugin, skills: [], hooks: [], apps: [], appTemplates: [], mcpServers: [] });
          continue;
        }
        if (result.value.summary.id !== plugin.id || !result.value.summary.installed
          || result.value.summary.enabled !== plugin.enabled
          || result.value.summary.version !== plugin.version || result.value.summary.localVersion !== plugin.localVersion) {
          throw new NativeObservationError('native_ambiguity');
        }
        retain(result.value);
        details.push(result.value);
      }
      if (skills.kind === 'available' && skills.value.skills.some((skill) =>
        skill.pluginId && !details.some((detail) => detail.summary.id === skill.pluginId))) incomplete = true;
      return { details, incomplete };
    }),
    observe(signal, async () => {
      const installed = parseCodexEnvironmentResponse(CodexInstalledAppsSchema, await within((bounded) => client.listInstalledApps({ forceRefresh: false, threadId, signal: bounded })));
      assertUnique(installed.apps.map((app) => app.id));
      const requested = new Set(installed.apps.map((app) => app.id));
      if (!requested.size) return { installed: installed.apps, details: [], incomplete: false };
      const details = await observe(signal, async () => parseCodexEnvironmentResponse(CodexAppsMetadataSchema, await within((bounded) => client.readApps({
        appIds: [...requested], includeTools: false, threadId, signal: bounded,
      }))));
      if (details.kind !== 'available') return { installed: installed.apps, details: [], incomplete: true };
      assertUnique([...details.value.apps.map((app) => app.id), ...details.value.missingAppIds]);
      if (details.value.apps.some((app) => !requested.has(app.id)) || details.value.missingAppIds.some((id) => !requested.has(id))) {
        throw new NativeObservationError('native_ambiguity');
      }
      return { installed: installed.apps, details: details.value.apps,
        incomplete: details.value.apps.length !== requested.size };
    }),
    observe(signal, async () => {
      const retain = createReadBudget();
      const servers: CodexNativeMcpServer[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 4; page++) {
        const result = parseCodexEnvironmentResponse(CodexMcpPageSchema, await within((bounded) => client.listMcpServerStatus({
          cursor, limit: 32, detail: 'full', threadId, signal: bounded,
        })));
        retain(result);
        for (const server of result.data) {
          if (Object.keys(server.tools).length > 100) throw new NativeObservationError('capacity_exceeded');
          servers.push(server);
        }
        assertUnique(servers.map((server) => server.name));
        if (!result.nextCursor) return servers;
        if (cursors.has(result.nextCursor)) throw new NativeObservationError('native_ambiguity');
        cursors.add(result.nextCursor);
        cursor = result.nextCursor;
      }
      throw new NativeObservationError('capacity_exceeded');
    }),
  ]);
  signal.throwIfAborted();
  return { skills, plugins, apps, mcp };
}

export type CodexNativeEnvironment = Awaited<ReturnType<typeof readCodexNativeEnvironment>>;
