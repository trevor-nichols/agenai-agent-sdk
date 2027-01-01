// ------------------------------------------------------------------------------------------------
//                wire.ts - Exact requests and admission at a controlled Codex write
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { ControlError } from '@agen-ai/provider-kit';

import type { CodexControlField, CodexControlSelection } from '../../controlTypes.js';
import type { CodexAppServerRequest, CodexJsonObject } from '../protocol.js';
import { codexPreferenceConfig, observeCodexPreferences } from './preferences.js';
import type { CodexControlRuntime } from './runtime.js';

/** The ordinary settings controller still owns the permission pair, policy and reviewer. */
export function controlOpeningSettings(controls: CodexControlRuntime): CodexJsonObject {
  const { selection, workingDirectory } = controls;
  const { access, model, serviceTier } = selection;
  const config = codexPreferenceConfig(selection);
  // The verified local process already starts in workingDirectory. Supplying a
  // directory override as well can cause Codex to persist trust and reload sources.
  const processDirectory = access?.kind === 'sandbox' && access.mode === 'workspace-write';
  return {
    model, ...(!processDirectory && { cwd: workingDirectory }),
    ...(serviceTier && { serviceTier: serviceTier.kind === 'standard' ? 'default' : serviceTier.id }),
    ...(config && { config }),
  };
}

function collaboration({ collaboration: mode, model, reasoningEffort }: CodexControlSelection): CodexJsonObject {
  return mode === undefined ? {} : {
    collaborationMode: { mode, settings: { model, reasoning_effort: reasoningEffort, developer_instructions: null } },
  };
}

/** Preserve the ordinary Plan proposal and restoration. Its preset must agree exactly with the approved pair. */
export function controlTurnSettings(selection: CodexControlSelection, draft: CodexJsonObject): CodexJsonObject {
  const { summary } = selection;
  if (Object.hasOwn(draft, 'summary')) throw new ControlError('mismatch', 'send', 'summary');
  const turn = summary === undefined ? draft : { ...draft, summary };
  if (selection.collaboration !== 'default') return turn;
  if (draft.collaborationMode !== undefined) throw new ControlError('mismatch', 'send', 'collaboration');
  return { ...turn, ...collaboration(selection) };
}

/** Freeze the actual JSON values, including nested controls, after the application start callback. */
export function immutableControlFrame(request: CodexAppServerRequest): CodexAppServerRequest {
  const frame: CodexAppServerRequest = JSON.parse(JSON.stringify(request), (_key, value: unknown) =>
    typeof value === 'object' && value !== null ? Object.freeze(value) : value);
  if (frame.id !== request.id || frame.method !== request.method) throw new ControlError('mismatch', 'send');
  return frame;
}

/** Compare a closed set of parameters. In particular a null reset is different from an omitted setting. */
export function assertControlFrame(controls: CodexControlRuntime, method: string, params?: CodexJsonObject): void {
  if (method === 'thread/read') return;
  const opening = method === 'thread/start';
  const phase = opening ? 'open' : 'send';
  if (!opening && method !== 'turn/start') throw new ControlError('unsupported', phase);
  if (!params) throw new ControlError('mismatch', phase);
  const { selection, observer } = controls;
  const { approvalPolicy, approvalsReviewer, access, model, reasoningEffort, summary } = selection;
  const common = {
    ...(approvalPolicy && { approvalPolicy }),
    ...(approvalsReviewer && { approvalsReviewer }),
    ...(access?.kind === 'profile' && { permissions: access.id }),
  };
  if (opening) {
    const { serviceName, historyMode, ...settings } = params;
    if (typeof serviceName !== 'string' || (historyMode !== undefined && historyMode !== 'legacy')
      || !isDeepStrictEqual(settings, {
        ...common, ...controlOpeningSettings(controls),
        ...(access?.kind === 'sandbox' && { sandbox: access.mode }),
      })) throw new ControlError('mismatch', phase);
    return;
  }
  const { input, ...settings } = params;
  const threadId = observer.receipt().ids.sessionId;
  if (!threadId || !Array.isArray(input) || !isDeepStrictEqual(settings, {
    ...common, cwd: controls.workingDirectory, threadId, model, effort: reasoningEffort,
    ...(summary !== undefined && { summary }), ...collaboration(selection),
  })) throw new ControlError('mismatch', phase);
}

/** Commit turn facts with the reservation. A last-moment refusal must leave no Task sends in the receipt. */
export function admitControlWrite(controls: CodexControlRuntime, method: 'thread/start' | 'turn/start'): void {
  const { selection, observer } = controls;
  const { model, approvalPolicy, approvalsReviewer, access, serviceTier, reasoningEffort, summary, collaboration } = selection;
  const facts: { field: CodexControlField; destination: string; value: unknown }[] = [];
  const sent = (field: CodexControlField, name: string, value: unknown) => {
    facts.push({ field, destination: method + '.' + name, value });
  };
  sent('model', 'model', model);
  if (approvalPolicy) sent('approvalPolicy', 'approvalPolicy', approvalPolicy);
  if (approvalsReviewer) sent('approvalsReviewer', 'approvalsReviewer', approvalsReviewer);
  if (access?.kind === 'profile') sent('access', 'permissions', access);
  if (method === 'thread/start') {
    if (access?.kind === 'sandbox') sent('access', 'sandbox', access);
    if (serviceTier) sent('serviceTier', 'serviceTier', serviceTier);
    for (const { field, destination, value } of facts) observer.sent(field, destination, value);
    observeCodexPreferences(selection, observer);
    return;
  }
  sent('reasoningEffort', 'effort', reasoningEffort);
  if (summary !== undefined) sent('summary', 'summary', summary);
  if (collaboration) sent('collaboration', 'collaborationMode', collaboration);
  controls.reserveSend(facts);
}
