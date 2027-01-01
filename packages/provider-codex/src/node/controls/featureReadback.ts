// ------------------------------------------------------------------------------------------------
//                featureReadback.ts - Check effective Codex flags for the approved root thread
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';
import { codexConfigPreferences, type CodexControlSelection } from '../../controlTypes.js';
import type { CodexAppServerClient } from '../client.js';
import { featureList } from './discoveryReads.js';
import type { CodexControlRuntime } from './runtime.js';

const flags = ['shellTool', 'viewImage', 'imageGeneration'] as const;
const source = 'experimentalFeature/list';

function needsDefaultQuestions(selection: CodexControlSelection): boolean {
  return selection.requestUserInput === true && selection.collaboration !== 'plan';
}

export function needsThreadFeatures(selection: CodexControlSelection): boolean {
  return flags.some(field => selection[field] !== undefined) || needsDefaultQuestions(selection);
}

/** Codex reloads the thread's session flags and project layers. A flag confirms
 * configuration only. Neither the tool inventory nor actual use follows from it. */
export async function verifyThreadFeatures(
  controls: CodexControlRuntime, client: CodexAppServerClient, signal: AbortSignal,
  check: () => void, phase: 'open' | 'send',
): Promise<void> {
  const { observer, selection } = controls;
  const threadId = observer.receipt().ids.sessionId;
  if (!threadId) throw new ControlError('incomplete', phase);
  const guard = () => {
    check();
    signal.throwIfAborted();
    client.assertControlCatalogCurrent();
  };
  try {
    const features = await featureList(client, signal, guard, threadId);
    guard();
    for (const field of flags) {
      const selected = selection[field];
      if (selected === undefined) continue;
      const name = codexConfigPreferences[field].slice('features.'.length);
      const row = features?.[name];
      if (!row) throw new ControlError('incomplete', phase, field);
      if (row.stage !== 'stable' && row.stage !== 'beta') throw new ControlError('unsupported', phase, field);
      if (phase === 'open') observer.reported(field, source, row.enabled);
      if (row.enabled !== selected) {
        if (phase === 'send') observer.conflict(field, source);
        throw new ControlError('mismatch', phase, field);
      }
    }
    // This flag only permits questions in Default mode. It cannot establish
    // that tools.experimental_request_user_input.enabled was applied.
    if (needsDefaultQuestions(selection)) {
      const row = features?.default_mode_request_user_input;
      if (!row) throw new ControlError('incomplete', phase, 'requestUserInput');
      if (!['stable', 'beta', 'underDevelopment'].includes(row.stage)) {
        throw new ControlError('unsupported', phase, 'requestUserInput');
      }
      if (!row.enabled) throw new ControlError('mismatch', phase, 'requestUserInput');
    }
  } catch (cause) {
    signal.throwIfAborted();
    const reason = cause instanceof ControlError ? cause.reason : undefined;
    const failure = new ControlError(reason?.code ?? 'unavailable', phase, reason?.field);
    // Admission fences the session with a generic exception. Keep the bounded
    // reason while the launch can still accept its one input refusal.
    const state = observer.receipt();
    if (state.send === 'prepared' && state.cleanup === 'pending') observer.refuse(failure.reason);
    throw failure;
  }
}
