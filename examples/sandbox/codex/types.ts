// ------------------------------------------------------------------------------------------------
//                types.ts - Codex API key recipe contracts
// ------------------------------------------------------------------------------------------------

import type { SandboxProcessReservation } from '@agen-ai/sandbox';
import type { SandboxApiKeyCredential } from '../credentials/index.js';

export type SandboxCodexCredential = SandboxApiKeyCredential;

export interface SandboxCodexRequest {
  readonly guestExecutable: string;
  readonly credential: SandboxCodexCredential;
  /** Cancels before reservation. Native cancellation belongs to `runSandboxCli`. */
  readonly signal?: AbortSignal;
}

export interface SandboxCodexPreflight {
  readonly provider: 'codex';
  readonly transport: 'native_cli_exec';
  readonly credentialRoute: 'api_key';
  readonly sourceKind: 'explicit_api_key';
  readonly nativeDestination: 'CODEX_API_KEY';
  readonly model: 'gpt-6-luna';
  readonly reasoning: 'low';
  readonly httpsDestinations: readonly string[];
  readonly refresh: 'not_applicable';
  readonly endpointEvidence: 'observed_in_native_qualification';
  readonly nativeQualification: 'recorded_linux_x64_and_desktop_native_arm64';
  readonly preparation: 'caller_must_verify_image_binary_platform_and_empty_configuration';
}

export interface SandboxCodexLaunch {
  readonly reservation: SandboxProcessReservation;
  readonly preflight: SandboxCodexPreflight;
}
