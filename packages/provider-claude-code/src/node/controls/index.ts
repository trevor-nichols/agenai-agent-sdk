// ------------------------------------------------------------------------------------------------
//                index.ts - Claude Code opt-in for one fresh Local session and its primary prompt
// ------------------------------------------------------------------------------------------------

import { isAbsolute } from 'node:path';

import type { ControlledProvider, ControlOptions } from '@agen-ai/provider-kit';
import { createControlledProvider, snapshotControlData } from '@agen-ai/provider-kit/node';

import { claudeCodeControlSchema } from '../../controlReceipt.js';
import type {
  ClaudeCodeControlField, ClaudeCodeControlMenu, ClaudeCodeControlSelection, ClaudeCodeControlSourcePolicy,
} from '../../controlTypes.js';
import { CLAUDE_CODE_PROVIDER_KEY } from '../../identity.js';
import { validateClaudeCodeProviderOptions, type ClaudeCodeProviderOptions } from '../options.js';
import { isClaudeCodeSourcePolicy } from './sourcePolicy.js';
import { snapshotClaudeCodeSources } from './registrations.js';
import type { ClaudeCodeApprovedSources } from './registrationTypes.js';
import { createClaudeCodeControlSource } from './discovery.js';
import { prepareClaudeCodeControls } from './prepare.js';

export type ClaudeCodeControlledProvider = ControlledProvider<
  'claude_code', ClaudeCodeControlMenu, ClaudeCodeControlSelection, ClaudeCodeControlField
>;

/** Explicit process inputs for discovery and launch. The host owns the directories and revisions of their contents. */
export type ClaudeCodeControlledProviderOptions = ControlOptions<'claude_code'>
  & Omit<ClaudeCodeProviderOptions, 'mcpServers' | 'executionLimits' | 'stderr'>
  & Required<Pick<ClaudeCodeProviderOptions, 'credentials' | 'env' | 'configDir' | 'pathToClaudeCodeExecutable'>>
  & Readonly<{
    sourcePolicy: ClaudeCodeControlSourcePolicy;
    /** Resolve 'registered' only from these host inputs after approval. */
    approvedSources?: ClaudeCodeApprovedSources;
  }>;

const processVariables = new Set([
  'HOME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'LOGNAME', 'TERM', 'SystemRoot', 'PATHEXT',
]);

function capture(input: ClaudeCodeControlledProviderOptions): ClaudeCodeControlledProviderOptions {
  if ('mcpServers' in input || 'executionLimits' in input || 'stderr' in input) {
    throw new TypeError('Use the controlled selection for Claude Code settings. Raw stderr is unavailable.');
  }
  const { credentials, configDir, pathToClaudeCodeExecutable, version, readApproval, readAuthority } = input;
  const env = snapshotControlData(input.env);
  if (typeof env.HOME !== 'string' || !isAbsolute(env.HOME) || Object.keys(env).some(key => !processVariables.has(key))
    || Object.values(env).some(value => typeof value !== 'string' || value.includes('\0'))) {
    throw new TypeError('Claude Code controls require an explicit HOME and a minimal process environment.');
  }
  if (!credentials || !configDir || !pathToClaudeCodeExecutable
    || (credentials !== 'harness-login' && (typeof credentials.apiKey !== 'string' || credentials.apiKey !== credentials.apiKey.trim()))) {
    throw new TypeError('Specify the Claude Code credentials, configuration directory and executable.');
  }
  const sourcePolicy = snapshotControlData(input.sourcePolicy);
  const route = credentials === 'harness-login' ? 'harness-login' : 'api-key';
  if (!isClaudeCodeSourcePolicy(sourcePolicy) || (route === 'api-key' && sourcePolicy.settingSources.length > 0)) {
    throw new TypeError('Invalid Claude Code source policy for this funding route.');
  }
  const approvedSources = snapshotClaudeCodeSources(input, sourcePolicy, route);
  const { sdk, processHost, displayPolicy, onDiagnostic, now, limits, extraSecretValues, clientApp } = input;
  const options = Object.freeze({
    version, readApproval, readAuthority, sourcePolicy, env, configDir, pathToClaudeCodeExecutable,
    ...(approvedSources && { approvedSources }),
    credentials: credentials === 'harness-login' ? credentials : Object.freeze({ apiKey: credentials.apiKey }),
    ...(sdk && { sdk }), ...(processHost && { processHost }), ...(displayPolicy && { displayPolicy }),
    ...(onDiagnostic && { onDiagnostic }), ...(now && { now }), ...(clientApp && { clientApp }),
    ...(limits && { limits: snapshotControlData(limits) }), ...(extraSecretValues && { extraSecretValues: snapshotControlData(extraSecretValues) }),
  } as const);
  validateClaudeCodeProviderOptions(options);
  return options;
}

export function createClaudeCodeControlledProvider(input: ClaudeCodeControlledProviderOptions): ClaudeCodeControlledProvider {
  const options = capture(input);
  return createControlledProvider(options, {
    providerKey: CLAUDE_CODE_PROVIDER_KEY,
    schema: claudeCodeControlSchema,
    async materialize(definition, current) {
      const source = await createClaudeCodeControlSource(options, definition, current);
      return { ...source, structuredOutput: 'session', prepare: prepareClaudeCodeControls };
    },
  });
}
