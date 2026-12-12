// ------------------------------------------------------------------------------------------------
//                readiness.ts - Installed Claude Code, versions and sign-in as readiness (B2, D20, D32)
// ------------------------------------------------------------------------------------------------
// A newer Claude Code or SDK than recorded is accepted with an advisory, never refused (D20).

import type { AgentProviderReadinessCheckInput } from '@agen-ai/agent-runtime';
import { createProviderReadiness, harnessCompatibilityAdvisory } from '@agen-ai/provider-kit';

import { CLAUDE_AGENT_SDK_RECORDED_RELEASE, CLAUDE_CODE_RECORDED_RELEASE } from '../recordedReleases.js';
import type { ClaudeCodeAuthStatus } from './authentication/index.js';
import { claudeCodePublication, claudeCodePublished, type ClaudeCodeDraft } from './credentials.js';
import { claudeCodeError } from './errors.js';
import type { ClaudeCodeExecutable, ClaudeCodeProbeResult } from './executable.js';
import { waitForClaudeCodeCaller } from './session/callerWait.js';
import { claudeCodeProviderFitted } from './fit.js';

type ReadinessInput = Parameters<typeof createProviderReadiness>[0];
/** Readiness built from its draft (fitted text, the kit's advisories as provider text) and marked as published output. */
const readiness = (draft: ClaudeCodeDraft<ReadinessInput>) => claudeCodePublished(() => createProviderReadiness(claudeCodePublication<ReadinessInput>(draft)));
const advised = (advisory: ReturnType<typeof harnessCompatibilityAdvisory>) =>
  advisory && { code: advisory.code, message: claudeCodeProviderFitted(advisory.message) };

export function createClaudeCodeReadinessCheck(input: {
  readonly executable: () => ClaudeCodeExecutable;
  readonly probe: (signal?: AbortSignal) => Promise<ClaudeCodeProbeResult>;
  readonly readStatus: (signal?: AbortSignal) => Promise<ClaudeCodeAuthStatus>;
  readonly sdkVersion: () => Promise<string | undefined>;
  readonly route: 'api_key' | 'harness_login';
  readonly now: () => Date;
  /** Why output protection is incomplete for the instance, in the order it happened; none while it is complete. */
  readonly incomplete: () => readonly string[];
}) {
  return async ({ signal }: AgentProviderReadinessCheckInput = {}) => {
    signal?.throwIfAborted();
    const checkedAt = input.now().toISOString();
    const executable = input.executable();
    const [probe, status, sdkVersion] = await waitForClaudeCodeCaller(
      Promise.all([input.probe(signal), input.readStatus(signal), input.sdkVersion()]), signal,
    );
    signal?.throwIfAborted();
    const advisory = advised(harnessCompatibilityAdvisory(probe.version, CLAUDE_CODE_RECORDED_RELEASE));
    const sdkAdvisory = advised(harnessCompatibilityAdvisory(sdkVersion, CLAUDE_AGENT_SDK_RECORDED_RELEASE));
    const incomplete = [...input.incomplete()];
    const diagnostics = {
      executable: { source: executable.source, ...(probe.version ? { claudeCodeVersion: probe.version } : {}) },
      ...(sdkVersion ? { sdkVersion } : {}),
      ...(advisory ? { compatibilityAdvisory: advisory } : {}),
      ...(sdkAdvisory ? { sdkCompatibilityAdvisory: sdkAdvisory } : {}),
      ...(incomplete.length ? { outputProtection: { status: 'incomplete', reasonCode: incomplete[0]!, reasonCodes: incomplete } } : {}),
      authentication: {
        route: input.route, state: status.state, ...(status.method ? { method: status.method } : {}),
        ...(status.reasonCode === 'claude_code_auth_method_unrecognized' && status.authMethod ? { claudeAuthMethod: status.authMethod } : {}),
        ...(status.planLabel ? { planLabel: status.planLabel } : {}), ...(status.apiKeySource ? { apiKeySource: status.apiKeySource } : {}),
      },
    };
    const version = probe.version;
    if (sdkVersion === undefined) {
      return readiness({ status: 'missing_executable', checkedAt, diagnostics,
        reason: claudeCodeError('claude_code_sdk_not_installed', 'Install @anthropic-ai/claude-agent-sdk to run Claude Code.', 'provider') });
    }
    if (executable.source !== 'bundled' && !version) {
      return readiness({ status: 'missing_executable', checkedAt, diagnostics,
        reason: claudeCodeError('claude_code_executable_unusable', 'The selected Claude Code executable did not report a version.', 'provider') });
    }
    // Claude reports a sign-in by a method the provider cannot name (`oauth_token`: ANTHROPIC_AUTH_TOKEN,
    // CLAUDE_CODE_OAUTH_TOKEN and others): Claude is signed in, so the instance is ready.
    const signedIn = status.state === 'authenticated' || status.reasonCode === 'claude_code_auth_method_unrecognized';
    if (input.route === 'api_key' || signedIn) {
      return readiness({ status: 'ready', checkedAt, ...(version ? { version } : {}), diagnostics });
    }
    return readiness({
      status: 'missing_credentials', checkedAt, ...(version ? { version } : {}), diagnostics,
      reason: claudeCodeError(status.reasonCode ?? 'claude_code_login_required',
        status.state === 'unknown' ? 'Claude Code did not report its sign-in status.' : 'Sign in to Claude Code, or provide an API key.',
        'authentication', { kind: 'user_action', action: 'authenticate' }),
    });
  };
}
