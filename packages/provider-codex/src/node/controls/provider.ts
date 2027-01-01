// ------------------------------------------------------------------------------------------------
//                provider.ts - Bind one prepared control launch to Codex's verified account and menu
// ------------------------------------------------------------------------------------------------

import type { AgentInstanceId } from '@agen-ai/agent-protocol';
import { ControlError, type ControlledProvider, type ControlOptions } from '@agen-ai/provider-kit';
import { createControlledProvider } from '@agen-ai/provider-kit/node';

import { CODEX_PROVIDER_KEY } from '../../index.js';
import { codexControlSchema } from '../../controlReceipt.js';
import type { CodexControlField, CodexControlMenu, CodexControlSelection } from '../../controlTypes.js';
import { readCodexCallback } from '../applicationCallbacks.js';
import { buildCodexProviderDriver } from '../driver.js';
import type { CodexProviderOptions } from '../options.js';
import { registerCodexVerification } from '../verification/discovery.js';
import type { CodexAccountBinding } from '../verification/types.js';
import type { CodexControlSnapshot } from './discovery.js';
import { prepareCodexControls } from './prepare.js';
import type { CodexControlRuntime } from './runtime.js';

export type CodexControlledProviderOptions = CodexProviderOptions & ControlOptions<'codex'> & {
  /** Optional private stdout from the same approved runtime's `codex debug models`.
   * Bind its origin and revision to readAuthority. This synchronous reader must
   * return a current snapshot, without network access or credential changes.
   */
  readonly readModelCatalog?: (scope: Readonly<{
    instanceId: AgentInstanceId;
    workingDirectory: string;
    route: 'chatgpt' | 'api_key';
    version: string;
  }>) => string;
};
export type CodexControlledProvider = ControlledProvider<'codex', CodexControlMenu, CodexControlSelection, CodexControlField>;

/** Discover on the materialized instance, then approve one immutable proposal through the host's consent store. */
export function createCodexControlledProvider(options: CodexControlledProviderOptions): CodexControlledProvider {
  const { version, readAuthority, readApproval } = options;
  const catalog = Object.getOwnPropertyDescriptor(options, 'readModelCatalog');
  if ('readModelCatalog' in options && (!catalog?.enumerable || typeof catalog.value !== 'function')) {
    throw new TypeError('Invalid Codex model catalog reader.');
  }
  const readModelCatalog = options.readModelCatalog;
  return createControlledProvider({ version, readAuthority, readApproval }, {
    providerKey: CODEX_PROVIDER_KEY, schema: codexControlSchema,
    async materialize(definition, current) {
      let observed: CodexControlSnapshot | undefined;
      let checkGeneration: (() => void) | undefined;
      let checkConnection: (() => void) | undefined;
      let binding: CodexAccountBinding | undefined;
      let menu: CodexControlMenu | undefined;
      let workingDirectory: string;

      function runtime(): CodexControlRuntime {
        if (!observed || !menu || !binding) throw new ControlError('unavailable', 'open');
        const { inheritedAccess, inheritedApprovalPolicy, inheritedApprovalsReviewer } = observed;
        return {
          ...current(), menu, workingDirectory,
          ...(inheritedAccess && { inheritedAccess }),
          ...(inheritedApprovalPolicy && { inheritedApprovalPolicy }),
          ...(inheritedApprovalsReviewer && { inheritedApprovalsReviewer }),
        };
      }

      // The verified reader keeps the account binding private. Only the kit can claim
      // consent, and the verified session consumes that binding on its very first open.
      const registration = registerCodexVerification(definition.instanceId, readAuthority, (scope) => {
        const { sessionId, selection, expiresAtMs } = current();
        if (!binding || sessionId !== scope.sessionId || scope.workingDirectory !== workingDirectory) return null;
        return { binding, model: selection.model, reasoningEffort: selection.reasoningEffort, expiresAtMs };
      }, () => { binding = undefined; }, {
        current: runtime,
        ...(readModelCatalog && { readModelCatalog: scope => readCodexCallback(
          () => readModelCatalog(Object.freeze({ ...scope, instanceId: definition.instanceId })),
          (value): value is string => typeof value === 'string',
        ) }),
        guard(check) { checkConnection = check; },
        observed(snapshot, check) { observed = snapshot; checkGeneration = check; },
      });
      const driver = buildCodexProviderDriver(options, () => registration);
      const instance = await driver.materialize(definition);
      return {
        instance,
        async discover(input) {
          workingDirectory = input.workingDirectory;
          input.check();
          const result = await registration.discover(workingDirectory, input.signal);
          input.check();
          if (result.kind !== 'verified' || !observed) {
            const code = result.kind === 'verified' ? 'incomplete' : result.reason;
            throw new ControlError(code === 'account_changed' ? 'stale' : code === 'catalog_incomplete' ? 'incomplete'
              : code === 'route_unverified' ? 'denied' : code === 'canceled' ? 'canceled' : 'unavailable', 'discover');
          }
          binding = result.binding;
          return { menu: observed.menu, runtime: { version: observed.version, route: result.route, platform: process.platform } };
        },
        prepare(input) {
          menu = input.menu;
          return prepareCodexControls(input);
        },
        check() {
          if (!checkGeneration || !binding) throw new ControlError('stale', 'open');
          checkGeneration();
          checkConnection?.();
        },
      };
    },
  });
}
