// ------------------------------------------------------------------------------------------------
//                diagnostics.ts - OpenCode failures as diagnostics, never its output (D34) - provider kit
// ------------------------------------------------------------------------------------------------

import { observeOpenCodeApplication } from './applicationCallbacks.js';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import { guardTextFields } from './credentialFields.js';
import type { OpenCodeCredentialGuard } from './credentials.js';

/** A session can reach the native service, whose evaluated configuration the provider cannot inspect. */
export const OPENCODE_BACKGROUND_SERVICE_PROTECTION = Object.freeze({ status: 'incomplete', reasonCode: 'opencode_background_service_untraced' } as const);

/** The kit's diagnostic plus the bytes OpenCode wrote to stdout, which is read only for its listening line. */
export interface OpenCodeDiagnostic extends ProviderDiagnostic {
  readonly stdoutBytes?: number;
  /** An event type the provider does not know, when it is a plain identifier; never the event's data. */
  readonly eventType?: string;
  /** Where an event or HTTP answer held an unknown value or member; never the native value or member name. */
  readonly valuePath?: string;
  /** A request's own name in the provider (`session.create`), for a write reported as it settled; never its content. */
  readonly operation?: string;
  /** How that write ended: OpenCode's answer, with its HTTP status, or none. */
  readonly outcome?: 'answered' | 'decided' | 'unanswered';
  readonly status?: number;
  /** A login's terminal status that no reader received (`opencode_login_outcome_unread`). */
  readonly authenticationStatus?: 'completed' | 'failed' | 'canceled' | 'expired';
  readonly outputProtection?: typeof OPENCODE_BACKGROUND_SERVICE_PROTECTION;
}

export type OpenCodeDiagnosticSink = (diagnostic: OpenCodeDiagnostic) => void;

/** One failure: its reason, and the facts OpenCode left, read when it is reported. */
export interface OpenCodeFailure {
  readonly reasonCode: string;
  readonly diagnostics: () => Promise<OpenCodeDiagnostic>;
}

export class OpenCodeServerError extends Error implements OpenCodeFailure {
  constructor(
    readonly reasonCode: string,
    /** Exit facts read after the failed server stopped; a failure without an OpenCode process has only the reason. */
    readonly diagnostics: () => Promise<OpenCodeDiagnostic> = async () => reasonDiagnostic(reasonCode),
  ) {
    super('OpenCode server failed.');
    this.name = 'OpenCodeServerError';
  }
}

/** A failure no OpenCode process left facts for: discovery, an attached server, a refused spawn, an unknown event. */
export function reasonDiagnostic(reasonCode: string): OpenCodeDiagnostic {
  return Object.freeze({ reasonCode, exitCode: null, signal: null, stderrBytes: 0,
    ...(reasonCode === OPENCODE_BACKGROUND_SERVICE_PROTECTION.reasonCode ? { outputProtection: OPENCODE_BACKGROUND_SERVICE_PROTECTION } : {}) });
}

/**
 * The only caller of the application's sink. Discovery, version probes, every server an instance starts or attaches
 * to (sessions, catalog probes, logins, sign-outs) and the unknown-event policy report through it, once per failure,
 * with the instance's credentials replaced in every string.
 */
export interface OpenCodeFailureReporter {
  readonly enabled: boolean;
  readonly report: (failure: OpenCodeFailure) => void;
}

export function createOpenCodeFailureReporter(sink: OpenCodeDiagnosticSink | undefined,
  credentials: OpenCodeCredentialGuard): OpenCodeFailureReporter {
  return Object.freeze({
    enabled: sink !== undefined,
    report(failure: OpenCodeFailure) {
      if (!sink) return;
      void failure.diagnostics().catch(() => reasonDiagnostic(failure.reasonCode)).then((diagnostic) => {
        const deliver = () => {
          // Its reason code, signal and value path are the provider's; OpenCode's event type is a native identifier, its logs text.
          const safe = { ...guardTextFields(credentials, diagnostic, ['eventType']),
            ...(diagnostic.harnessLogs === undefined ? {} : { harnessLogs: diagnostic.harnessLogs.map((line) => credentials.redact(line)) }) };
          void observeOpenCodeApplication(() => sink(safe));
        };
        const refresh = credentials.refreshed();
        return refresh ? refresh.then(deliver) : deliver();
      }).catch(() => undefined);
    },
  });
}
