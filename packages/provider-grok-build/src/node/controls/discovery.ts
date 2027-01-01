// ------------------------------------------------------------------------------------------------
//                discovery.ts - Own one empty discovery and one fresh controlled Grok Build session
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseAgentCapabilities } from '@agen-ai/agent-protocol';
import { agentCleanupOwed, type AgentProviderInstanceDefinition, type MaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';
import { ControlError, createAbortScope, createProviderReadiness } from '@agen-ai/provider-kit';
import type { ControlSource } from '@agen-ai/provider-kit/node';

import { createGrokBuildCapabilities } from '../../capabilities.js';
import type { GrokBuildControlField, GrokBuildControlMenu, GrokBuildControlSelection } from '../../controlTypes.js';
import { createGrokBuildManagedAdapter } from '../adapter.js';
import { withGrokBuildCredentials } from '../credentials.js';
import { createGrokBuildInstanceRuntime } from '../driver.js';
import { withGrokBuildWarningHandoff } from '../instanceBoundary.js';
import { parseGrokBuildInstanceConfiguration } from '../instanceOptions.js';
import { createGrokBuildSessionMaterializer, type GrokBuildMaterializedSession } from '../sessionMaterializer.js';
import type { GrokBuildApprovedSettings } from './approvedSettings.js';
import { createGrokBuildAssignment } from './assignment.js';
import { readGrokBuildControlLaunch, type DiscoveredGrokBuildLaunch } from './launch.js';
import type { GrokBuildSandboxGrant } from './sandbox.js';
import { prepareGrokBuildControls } from './prepare.js';
import { reserveGrokBuild, type GrokBuildExecution } from './runtime.js';

type Source = ControlSource<GrokBuildControlMenu, GrokBuildControlSelection, GrokBuildControlField>;

export function createGrokBuildControlSource(
  options: Parameters<typeof createGrokBuildInstanceRuntime>[1], definition: AgentProviderInstanceDefinition,
  current: () => GrokBuildExecution, reservations: Set<string>, sessionIdentity: 'reserved' | 'provider-assigned',
  approvedSettings?: GrokBuildApprovedSettings, noAutoUpdate?: true, sandbox?: GrokBuildSandboxGrant,
): Source {
  if (Object.keys(parseGrokBuildInstanceConfiguration(definition.driverConfiguration)).length) {
    throw new ControlError('unsupported', 'discover');
  }
  const { instanceId, providerKey } = definition;
  const { native, source, credentials, displayPolicy, startup, probeEnv } = createGrokBuildInstanceRuntime(instanceId, options);
  const materialize = createGrokBuildSessionMaterializer({ ...native, environment: source });
  const route = options.credentials === 'harness-login' ? 'harness-login' : 'api-key';
  const unsupported = { kind: 'unsupported' } as const;
  let principal: Readonly<Record<string, string>> | undefined;
  function account(observed: Readonly<Record<string, string>>) {
    if (!principal && !active?.control.execution) principal = Object.freeze({ ...observed });
    if (!isDeepStrictEqual(principal, observed)) throw new ControlError('stale', active?.control.execution ? 'open' : 'discover');
  }
  let launch: DiscoveredGrokBuildLaunch | undefined;
  let menu: GrokBuildControlMenu | undefined;
  let active: ReturnType<typeof reserveGrokBuild> | undefined;
  let owner: GrokBuildMaterializedSession | undefined;
  let closing: Promise<void> | undefined;

  // The adapter and instance can be disposed concurrently. Join their local cleanup and never replay a native close.
  function release(): Promise<void> {
    if (!owner) return Promise.resolve();
    const session = owner;
    return closing ??= session.dispose().then(() => { owner = undefined; }).finally(() => { closing = undefined; });
  }

  function claim(id: string, phase: 'open' | 'discover') {
    if (reservations.has(id)) throw new ControlError('reused', phase, sessionIdentity === 'reserved' ? 'reservationId' : 'sessionIdentity');
    reservations.add(id);
  }

  function identity(cwd: string, phase: 'discover' | 'open', requested?: string) {
    if (sessionIdentity === 'provider-assigned') {
      if (requested !== undefined) throw new ControlError('invalid', phase, 'sessionIdentity');
      return { assignment: createGrokBuildAssignment(cwd, phase, id => claim(id, phase)) };
    }
    const reservationId = phase === 'discover' ? randomUUID() : requested;
    if (!reservationId) throw new ControlError('invalid', phase, 'reservationId');
    claim(reservationId, phase);
    return { reservationId };
  }

  async function discover({ workingDirectory: cwd, signal, check }: Parameters<Source['discover']>[0]) {
    launch = await readGrokBuildControlLaunch({
      native, probeEnv, cwd, signal, check, ...(sandbox && { sandbox }), ...(approvedSettings && { approvedSettings }), ...(noAutoUpdate && { noAutoUpdate }),
    });
    if (launch.noAutoUpdate !== noAutoUpdate) throw new ControlError('mismatch', 'discover', 'noAutoUpdate');
    active = reserveGrokBuild({ route, account, workingDirectory: cwd, ...identity(cwd, 'discover'), launch, check }, credentials);
    const { control } = active;
    owner = await materialize({ workingDirectory: cwd, sessionId: randomUUID(), providerThreadId: null, control, signal });
    try {
      control.check();
    } finally {
      await release();
    }
    control.check();
    if (active.owed()) throw new ControlError('uncertain', 'discover');
    // Include contrary session headers received while closing the probe.
    menu = Object.freeze({
      ...control.pairs.menu(), sessionIdentity, ...(noAutoUpdate && { noAutoUpdate }),
      ...(launch.nativeSources && { nativeSources: launch.nativeSources }),
      ...(launch.sandbox && { sandboxProfile: launch.sandbox.profile }),
      ...(launch.webSettings && { webSettings: launch.webSettings }),
      ...(launch.beginInstructions && { instructionFiles: 'registered' as const }),
    });
    const result = { menu, runtime: { version: launch.version, executableVersion: launch.version, platform: launch.platform, route } };
    return credentials?.verify(result) ?? result;
  }

  const adapter = createGrokBuildManagedAdapter({
    identity: { instanceId, providerKey }, authentication: unsupported, displayPolicy,
    cancelGraceMs: options.limits?.cancelGraceMs,
    materialize: input => startup.run(async () => {
      const execution = current();
      if (!principal || !launch || !menu || !active || active.control.execution || active.owed() || owner || input.providerThreadId !== null
        || input.branchSource || execution.sessionId !== input.sessionId || active.control.workingDirectory !== input.workingDirectory) {
        throw new ControlError('denied', 'open');
      }
      execution.check();
      if (execution.selection.noAutoUpdate !== launch.noAutoUpdate) throw new ControlError('stale', 'open', 'noAutoUpdate');
      if (execution.selection.nativeSources !== launch.nativeSources) throw new ControlError('stale', 'open', 'nativeSources');
      if (execution.selection.sandboxProfile !== launch.sandbox?.profile) throw new ControlError('stale', 'open', 'sandboxProfile');
      if (execution.selection.webSettings !== launch.webSettings) throw new ControlError('stale', 'open', 'webSettings');
      if (!!execution.selection.instructionFiles !== !!launch.beginInstructions) throw new ControlError('stale', 'open', 'instructionFiles');
      const binding = identity(input.workingDirectory, 'open', execution.selection.reservationId);
      if (execution.selection.autoCompactThresholdPercent !== undefined) {
        input.signal?.throwIfAborted();
        launch.activateThreshold(execution.selection.autoCompactThresholdPercent);
        execution.check();
      }
      active = reserveGrokBuild({
        route, account, workingDirectory: input.workingDirectory, ...binding, launch, execution, menu, check: execution.check,
      }, credentials);
      owner = await materialize({ ...input, control: active.control });
      return Object.freeze({ ...owner, dispose: release });
    }),
  });
  const capabilities = createGrokBuildCapabilities(options);
  const ports: MaterializedAgentProviderInstance = {
    instanceId, adapter, accountQuota: unsupported, environment: unsupported,
    capabilities: parseAgentCapabilities({
      ...capabilities, authentication: unsupported, environment: { session: unsupported, instance: unsupported },
      turns: { ...capabilities.turns, interactionModes: ['default'] },
    }),
    checkReadiness(input) {
      input?.signal?.throwIfAborted();
      return createProviderReadiness({
        status: 'unavailable', checkedAt: new Date().toISOString(), reasonCode: 'grok_build_control_discovery_required',
        message: 'Call discover() with the authorized Grok Build workspace.',
      });
    },
    async dispose() {
      try {
        await startup.dispose();
        await release();
      } finally { source.dispose(); }
      return active?.owed() ? agentCleanupOwed(['Grok Build reservation']) : undefined;
    },
  };
  const instance = credentials?.protectPorts(ports) ?? ports;
  return {
    instance: { ...instance, adapter: withGrokBuildWarningHandoff(instance.adapter) },
    check() { active?.checkSource(); },
    async discover(input) {
      const scope = createAbortScope({ callerSignal: input.signal, deadline: new Date(Date.now() + 60_000) });
      try {
        return await startup.run(() => withGrokBuildCredentials(credentials, () => discover({ ...input, signal: scope.signal })));
      } finally { scope.dispose(); }
    },
    prepare(input) {
      const prepared = prepareGrokBuildControls(input);
      if (input.selection.reservationId && reservations.has(input.selection.reservationId)) throw new ControlError('reused', 'prepare', 'reservationId');
      credentials?.verify(prepared);
      return prepared;
    },
  };
}
