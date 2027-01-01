// ------------------------------------------------------------------------------------------------
//                discovery.ts - Verified Codex factory, registration and fresh probe ownership
// ------------------------------------------------------------------------------------------------

import { parseAgentConfigurationCatalog, type AgentConfigurationCatalog, type AgentInstanceId } from '@agen-ai/agent-protocol';

import type { AgentProviderSessionContext } from '@agen-ai/agent-runtime';

import { ControlError } from '@agen-ai/provider-kit';

import { readControlSnapshot } from '../controls/discovery.js';
import { codexExecutableRevision } from '../controls/executable.js';
import type { CodexControlBinding } from '../controls/runtime.js';
import { claimCodexApproval, type CodexApprovalSnapshot, type CodexSessionVerification } from './admission.js';
import { readCodexCallback } from '../applicationCallbacks.js';
import { waitForCodexCaller } from '../client/joinedCall.js';
import { buildCodexProviderDriver } from '../driver.js';
import { resolveCodexWorkingDirectory } from '../permissionProfile.js';
import { withProbeClient, type CodexAppServerProcessReadinessOptions } from '../processProbe.js';
import { observeVerifiedCodex, type CodexVerificationSource } from './comparison.js';
import type {
  CodexAccountBinding, CodexDiscovery, CodexDiscoveryInput, CodexDiscoveryReason, VerifiedCodexProvider, VerifiedCodexProviderOptions,
} from './types.js';

interface Source extends CodexVerificationSource {
  readonly generation: () => string | null;
  readonly probe: () => CodexAppServerProcessReadinessOptions;
  readonly home: string;
  readonly now: () => Date;
  readonly timeoutMs: number;
}

const unavailable = (reason: CodexDiscoveryReason): CodexDiscovery => Object.freeze({ kind: 'unavailable', reason });
function failure(error: unknown): CodexDiscoveryReason {
  const message = error instanceof Error ? error.message : '';
  switch (message) {
    case 'authority_unavailable': case 'account_changed': case 'catalog_incomplete':
    case 'identity_unavailable': case 'route_unverified': return message;
    case 'codex_api_key_destination_unverified': return 'route_unverified';
    case 'codex_api_key_unconfirmed': return 'identity_unavailable';
    default: return 'instance_unavailable';
  }
}

export interface CodexVerificationRegistration {
  readonly verifyAuthority: () => void;
  readonly claim: (context: AgentProviderSessionContext, restoring: () => boolean) => CodexSessionVerification;
  readonly connect: (source: Source) => void;
  readonly list: (cwd: string, signal?: AbortSignal) => Promise<AgentConfigurationCatalog>;
  readonly retire: () => void;
  readonly release: () => void;
}

/** A revision belongs to the key and launch configuration at materialization. A rotation needs a new instance. */
export function registerCodexVerification(instanceId: AgentInstanceId, readAuthority: VerifiedCodexProviderOptions['readAuthority'],
  readApproval: VerifiedCodexProviderOptions['readApproval'], unregister: () => void, controls?: CodexControlBinding) {
  const stopped = new AbortController();
  const bindings = new WeakMap<CodexAccountBinding, CodexApprovalSnapshot>();
  const revision = () => readCodexCallback(() => readAuthority(instanceId),
    (value): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024 && value.trim() === value);
  const initial = revision();
  let source: Source | undefined;
  function verifyAuthority() {
    const current = revision();
    if (!initial || !current) throw new Error('authority_unavailable');
    if (current !== initial) throw new Error('account_changed');
  }

  async function discover(workingDirectory: string, caller?: AbortSignal): Promise<CodexDiscovery> {
    const active = source;
    if (!active || stopped.signal.aborted) return unavailable('instance_unavailable');
    const timeout = new AbortController();
    const expires = performance.now() + active.timeoutMs;
    const timer = setTimeout(() => timeout.abort(), active.timeoutMs);
    try {
      const signal = AbortSignal.any([stopped.signal, timeout.signal, ...(caller ? [caller] : [])]);
      const generation = active.generation();
      if (!generation) throw new Error('account_changed');
      const executable = controls && codexExecutableRevision(active.probe(), workingDirectory);
      const checkGeneration = () => {
        verifyAuthority();
        if (active.generation() !== generation || (controls && executable !== codexExecutableRevision(active.probe(), workingDirectory))) {
          throw new Error('account_changed');
        }
      };
      const verify = () => {
        signal.throwIfAborted();
        checkGeneration();
        if (performance.now() >= expires) timeout.abort();
        signal.throwIfAborted();
      };
      signal.throwIfAborted();
      verify();
      if (typeof workingDirectory !== 'string' || await resolveCodexWorkingDirectory(workingDirectory) !== workingDirectory) {
        return unavailable('instance_unavailable');
      }
      verify();
      const observation = await withProbeClient({ ...active.probe(), workingDirectory, signal, verifyAuthority: verify },
        (client, _work, cwd) => {
          if (cwd !== workingDirectory) throw new Error('instance_unavailable');
          if (!controls) return observeVerifiedCodex(active, client, cwd, signal, verify);
          return readControlSnapshot(active, client, cwd, signal, verify).then((snapshot) => {
            controls.observed(snapshot, checkGeneration);
            return snapshot;
          });
        });
      // The caller owns its catalog. Never retain its object as authority or attach the token to a public tree.
      const { identity, signature, catalog, effective, privacy } = observation;
      const snapshot = parseAgentConfigurationCatalog(catalog);
      observation.assertCurrent();
      const binding = Object.freeze({}) as CodexAccountBinding;
      bindings.set(binding, Object.freeze({ workingDirectory, generation, identity, signature, effective, privacy, catalog: snapshot }));
      return Object.freeze({ kind: 'verified', route: active.route, binding, catalog });
    } catch (error) {
      if (controls && error instanceof ControlError) throw error;
      if (stopped.signal.aborted) return unavailable('instance_unavailable');
      if (caller?.aborted) return unavailable('canceled');
      if (timeout.signal.aborted || performance.now() >= expires) return unavailable('timed_out');
      return unavailable(failure(error));
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    discover, verifyAuthority,
    connect(value: Source) {
      source = { ...value, authorityRevision: initial,
        ...(controls?.readModelCatalog && { readModelCatalog: controls.readModelCatalog }) };
    },
    claim({ workingDirectory, sessionId, configuration }: AgentProviderSessionContext, restoring: () => boolean) {
      const active = source;
      if (!active || stopped.signal.aborted) throw new Error('instance_unavailable');
      return claimCodexApproval({
        scope: Object.freeze({ instanceId, sessionId, workingDirectory }), readApproval, source: active, now: active.now, home: active.home,
        take(binding) {
          const snapshot = bindings.get(binding);
          bindings.delete(binding);
          return snapshot;
        },
        assertGeneration(generation) {
          verifyAuthority();
          // Retirement ends discovery and new work immediately. A registered close still
          // owns its routing-only reopen, subject to the same approval and generation.
          if ((stopped.signal.aborted && !restoring()) || generation !== active.generation()) throw new Error('account_changed');
        },
      }, configuration, controls);
    },
    async list(cwd: string, signal?: AbortSignal) {
      const result = await discover(cwd, signal);
      if (result.kind === 'unavailable') throw new Error(result.reason);
      return result.catalog;
    },
    retire: () => stopped.abort(),
    release: unregister,
  };
}

/** One factory can serve several instances. No discovery or approval is shared across materializations. */
export function createVerifiedCodexProvider(options: VerifiedCodexProviderOptions): VerifiedCodexProvider {
  const { readAuthority, readApproval } = options;
  if (typeof readAuthority !== 'function' || typeof readApproval !== 'function') throw new TypeError('Verified Codex requires synchronous host callbacks.');
  const instances = new Map<AgentInstanceId, ReturnType<typeof registerCodexVerification> | null>();
  const driver = buildCodexProviderDriver(options, (instanceId) => {
    if (instances.has(instanceId)) throw new Error('Duplicate verified Codex instance.');
    instances.set(instanceId, null);
    const release = () => instances.delete(instanceId);
    try {
      const instance = registerCodexVerification(instanceId, readAuthority, readApproval, release);
      instances.set(instanceId, instance);
      return instance;
    } catch (error) {
      release();
      throw error;
    }
  });
  return Object.freeze({
    driver,
    async discover(input: CodexDiscoveryInput) {
      try {
        const { instanceId, workingDirectory, signal } = input;
        const instance = instances.get(instanceId);
        if (!instance) return unavailable('instance_unavailable');
        return await waitForCodexCaller(instance.discover(workingDirectory, signal), signal, () => unavailable('canceled'));
      } catch {
        return unavailable('instance_unavailable');
      }
    },
  });
}
