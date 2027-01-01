// ------------------------------------------------------------------------------------------------
//                controls.ts - Prepare one Local Cursor agent and its first send
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { createAgentProviderReadiness } from '@agen-ai/agent-runtime';
import { compareHarnessVersions, ControlError, createAbortScope, type ControlledProvider, type ControlOptions } from '@agen-ai/provider-kit';
import { createControlledProvider, snapshotControlData, type ControlExecution } from '@agen-ai/provider-kit/node';

import { cursorControlSchema } from '../controlReceipt.js';
import type { CursorControlField, CursorControlMenu, CursorControlSelection } from '../controlTypes.js';
import { CURSOR_PROVIDER_KEY } from '../harness.js';
import type { CursorAuthentication } from './authentication.js';
import { loadCursorModels } from './configuration.js';
import { cursorControlAuthority } from './controlAuthority.js';
import { prepareCursorControls } from './controlPreparation.js';
import { createCursorControlRequests, type CursorControlHandlers } from './controlRequests.js';
import type { CursorDisplay } from './display.js';
import { buildCursorProviderDriver } from './driver.js';
import { cursorError, type CursorNative } from './native.js';
import type { CursorCredentialRoute, CursorProviderOptions, CursorSdkModule } from './options.js';
import { readCursorControlCatalog, resolveCursorVariant } from './variants.js';

export type CursorControlledProviderOptions = Omit<CursorProviderOptions, 'settingSources' | 'credentialDiscovery'>
  & ControlOptions<'cursor_sdk'> & CursorControlHandlers & {
    readonly credentialDiscovery?: 'declared-only';
    /** Private team used for both the model list and Agent.create. */
    readonly cursorTeamId?: number;
    /** Host has provisioned a trusted native shell sandbox helper and policy for this process. */
    readonly sandboxReady?: boolean;
  };
export type CursorControlledProvider =
  ControlledProvider<'cursor_sdk', CursorControlMenu, CursorControlSelection, CursorControlField>;

export interface CursorControlSource {
  readonly sdk?: CursorSdkModule | undefined;
  readonly version?: string | undefined;
  readonly display: CursorDisplay;
  readonly auth: CursorAuthentication;
  readonly native: CursorNative;
  readonly route: CursorCredentialRoute;
  readonly refresh: (cwd: string, signal: AbortSignal) => Promise<void>;
}

export interface CursorControlRuntime extends ControlExecution<CursorControlSelection, CursorControlField, 'cursor_sdk'> {
  readonly variant: ReturnType<typeof resolveCursorVariant>;
  readonly cursorTeamId?: number;
  readonly localRequests: ReturnType<typeof createCursorControlRequests>['local'];
  readonly bindRequests: (signal: AbortSignal, deadline?: string) => void;
  readonly mcpApprovalGuard: () => (() => boolean) | undefined;
  readonly runChecked: () => void;
  readonly closeMcpApprovals: () => void;
  readonly workingDirectory: string;
  readonly guard: (check: () => void) => void;
  readonly verify: (signal?: AbortSignal) => Promise<void>;
}

export interface CursorControlBinding {
  readonly supportsStructuredTurn: () => boolean;
  readonly bind: (source: CursorControlSource) => void;
  readonly current: () => CursorControlRuntime;
}

function nativeOptions(input: CursorControlledProviderOptions): CursorProviderOptions {
  if ('settingSources' in input || (input.credentialDiscovery !== undefined && input.credentialDiscovery !== 'declared-only')) {
    throw new TypeError('Cursor controlled sessions select sources during preparation and require declared-only credentials.');
  }
  const { credentials = 'harness-login', mcpServers, extraSecretValues, limits } = input;
  const apiKey = credentials === 'harness-login' ? undefined : credentials?.apiKey;
  if (credentials !== 'harness-login' && (typeof apiKey !== 'string' || !apiKey || apiKey.trim() !== apiKey)) {
    throw new TypeError('Expected an explicit Cursor key or harness-login.');
  }
  // Capture code-level hooks and private store identity once. The host owns their revision.
  const { sdk, agentStore, loginKeyName, onMcpAuthRequest, displayPolicy, onDiagnostic } = input;
  return Object.freeze({
    credentialDiscovery: 'declared-only', credentials: apiKey ? Object.freeze({ apiKey }) : 'harness-login',
    ...(sdk && { sdk }), ...(agentStore && { agentStore }), ...(loginKeyName && { loginKeyName }),
    ...(mcpServers && { mcpServers: snapshotControlData(mcpServers, 1024 * 1024) }),
    ...(onMcpAuthRequest && { onMcpAuthRequest }), ...(displayPolicy && { displayPolicy }), ...(onDiagnostic && { onDiagnostic }),
    ...(extraSecretValues && { extraSecretValues: Object.freeze([...extraSecretValues]) }),
    ...(limits && { limits: Object.freeze({ ...limits }) }),
  });
}

// Cursor has no per-field capability call. Select the Local option vocabulary from
// the installed peer's declarations, just as for credential and shell changes. This
// says nothing about server entitlement. Unknown revisions retain the baseline.
function localOptions(source: CursorControlSource, handlers: CursorControlHandlers) {
  const declared = (since: string) => {
    const order = source.version && compareHarnessVersions(source.version, since);
    return order === 0 || order === 1;
  };
  const limits = source.sdk?.RUN_LIMIT_REACHED_CODE === 'run_limit_reached' && declared('1.5.4');
  const structured = declared('1.5.6');
  return {
    structured,
    menu: (models: CursorControlMenu['models']) => ({
      maxSteps: limits, maxOutputTokens: limits,
      mcpElicitation: !!handlers.onMcpElicitation && declared('1.5.5'),
      toolApproval: !!handlers.onToolApproval && declared('1.6.0'),
      abortOnCancel: declared('1.6.1'),
      // Only a concrete catalog ID can identify a documented family. Display labels
      // and aliases may name a different model or a provider-managed router.
      structuredOutputModels: structured
        ? models.map(model => model.id).filter(id => /^(?:claude|gpt|grok)(?:[-_.:]|$)/iu.test(id)) : [],
    }),
  };
}

function captureHandlers(input: CursorControlHandlers): CursorControlHandlers {
  const result: CursorControlHandlers = {};
  for (const name of ['onMcpElicitation', 'onToolApproval'] as const) {
    if (!(name in input)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(input, name);
    if (!descriptor?.enumerable || typeof descriptor.value !== 'function') throw new TypeError('Invalid Cursor request handler.');
    Object.defineProperty(result, name, { value: descriptor.value, enumerable: true });
  }
  return Object.freeze(result);
}

export function createCursorControlledProvider(input: CursorControlledProviderOptions): CursorControlledProvider {
  if ('teamId' in input) throw new TypeError('Specify the Cursor team with cursorTeamId.');
  const { cursorTeamId, sandboxReady = false } = input;
  if (cursorTeamId !== undefined && (!Number.isSafeInteger(cursorTeamId) || cursorTeamId <= 0)) throw new TypeError('Invalid Cursor team.');
  if (typeof sandboxReady !== 'boolean') throw new TypeError('Invalid Cursor sandbox readiness.');
  const options = nativeOptions(input);
  const handlers = captureHandlers(input);
  const sandbox = sandboxReady && (process.platform === 'darwin' || process.platform === 'linux');
  return createControlledProvider(input, {
    providerKey: CURSOR_PROVIDER_KEY, schema: cursorControlSchema,
    async materialize(definition, current) {
      let source: CursorControlSource;
      let authority: ReturnType<typeof cursorControlAuthority>;
      let catalog: ReturnType<typeof readCursorControlCatalog> | undefined;
      let workingDirectory: string;
      let checkAgent: (() => void) | undefined;

      async function snapshot(check: () => void, callerSignal?: AbortSignal) {
        const phase = !catalog ? 'discover' : checkAgent ? 'send' : 'open';
        const scope = createAbortScope({ ...(callerSignal && { callerSignal }), deadline: new Date(Date.now() + 30_000) });
        const { signal } = scope;
        function verify() {
          check();
          authority.check(phase);
          signal.throwIfAborted();
        }
        try {
          verify();
          await source.refresh(workingDirectory, signal);
          verify();
          await authority.verify(phase, signal);
          verify();
          const rows = await loadCursorModels(source, signal, cursorTeamId, verify);
          verify();
          const next = readCursorControlCatalog(rows, source.display, sandbox, localOptions(source, handlers).menu);
          await authority.verify(phase, signal);
          verify();
          return next;
        } finally {
          scope.dispose();
        }
      }

      const driver = buildCursorProviderDriver(options, {
        supportsStructuredTurn: () => localOptions(source, handlers).structured,
        bind(value) {
          source = value;
          authority = cursorControlAuthority(value);
        },
        current() {
          const execution = current();
          if (!catalog) throw new ControlError('unavailable', 'open', 'model');
          const variant = resolveCursorVariant(catalog.menu, execution.selection.model);
          // A request may start inside agent.send. Cursor can await its answer before
          // returning a Run, so a positive decision cannot wait for handle validation.
          let approvals: 'waiting' | 'open' | 'closed' = 'waiting';
          const active = () => {
            const receipt = execution.observer.receipt();
            return approvals !== 'closed' && receipt.send === 'dispatched' && !receipt.invalidation && !receipt.canceled;
          };
          const approve = () => {
            if (approvals !== 'open' || !active()) return false;
            try { execution.check(); } catch { return false; }
            return active();
          };
          const requests = createCursorControlRequests(handlers, execution.selection, () => {
            if (!active()) throw new ControlError('denied', 'send');
            execution.check();
            if (!active()) throw new ControlError('denied', 'send');
          });
          let requestScope: ReturnType<typeof createAbortScope> | undefined;
          return {
            ...execution, variant, workingDirectory, ...(cursorTeamId !== undefined && { cursorTeamId }),
            localRequests: requests.local,
            bindRequests(signal, deadline) {
              if (!execution.selection.toolApproval && !execution.selection.mcpElicitation) return;
              const stop = Math.min(execution.expiresAtMs, deadline ? Date.parse(deadline) : Infinity);
              requestScope = createAbortScope({
                callerSignal: signal, ...(execution.approvalSignal && { ownerSignal: execution.approvalSignal }),
                deadline: new Date(Math.min(stop, 8_640_000_000_000_000)),
              });
              requests.bind(requestScope.signal);
            },
            mcpApprovalGuard: () => active() ? approve : undefined,
            runChecked() { if (approvals === 'waiting') approvals = 'open'; },
            closeMcpApprovals() {
              approvals = 'closed';
              requests.close();
              requestScope?.dispose();
            },
            guard(check) { checkAgent = check; },
            async verify(signal) {
              const fresh = await snapshot(execution.check, signal);
              if (!isDeepStrictEqual(catalog, fresh)) throw new ControlError('stale', checkAgent ? 'send' : 'open', 'model');
              execution.check();
            },
          };
        },
      });
      const instance = await driver.materialize(definition);
      // Ordinary readiness and sign-in reads have no approved workspace or team. Let the host
      // fall back to this local answer for sign-in. Explicit login remains on the adapter.
      const { authenticationState: _authenticationState, ...controlled } = instance;
      return {
        ...(instance.capabilities.turns.structuredOutput.kind === 'supported' && { structuredOutput: 'turn' as const }),
        instance: {
          ...controlled,
          checkReadiness(input) {
            input?.signal?.throwIfAborted();
            return createAgentProviderReadiness({
              checkedAt: new Date().toISOString(), status: 'unavailable',
              reason: cursorError('cursor_control_discovery_required', 'Use discover() to check Cursor for the authorized workspace and team.'),
            });
          },
        },
        async discover({ workingDirectory: cwd, signal, check }) {
          workingDirectory = cwd;
          catalog = await snapshot(check, signal);
          const route = source.route.kind === 'api_key_option' ? 'api_key' : 'harness_login';
          return { menu: catalog.menu, runtime: { route, version: source.version ?? 'unknown', platform: process.platform } };
        },
        prepare: prepareCursorControls,
        check() {
          authority.check(checkAgent ? 'send' : 'open');
          checkAgent?.();
        },
      };
    },
  });
}
