// ------------------------------------------------------------------------------------------------
//                settingsModel.ts - A fake Codex thread and the fixtures of the item 7 settings enumeration - Dependencies: none
// ------------------------------------------------------------------------------------------------

import type { CodexEffectiveSettings } from '../../src/node/effectiveSettings.js';

/** How Codex answered a request; `unsent`: a stop or the close came before the request was written. */
export type Answer = 'accepted' | 'refused' | 'lost-applied' | 'lost-dropped' | 'unsent';
export type Key = 'approval_policy' | 'model' | 'reasoning_effort' | 'sandbox_mode';
export const DEFAULT = 'codex-default';
export const KEYS: readonly Key[] = ['approval_policy', 'model', 'reasoning_effort', 'sandbox_mode'];

const effort = (value: string) => ({ effort: value, label: value, defaultLabel: value });
/** gpt-a lists `max`, the thread's own effort; gpt-b does not, and defaults to `high`. */
export const EFFECTIVE: CodexEffectiveSettings = {
  models: [
    { model: 'gpt-a', label: 'A', defaultLabel: 'A', isDefault: true, defaultReasoningEffort: effort('low'), reasoningEffortsComplete: true, reasoningEfforts: ['low', 'high', 'max'].map(effort) },
    { model: 'gpt-b', label: 'B', defaultLabel: 'B', isDefault: false, defaultReasoningEffort: effort('high'), reasoningEffortsComplete: true, reasoningEfforts: ['low', 'high'].map(effort) },
  ],
  configured: {}, configuredLabels: {},
};
export const PRESETS = { data: [{ mode: 'plan', model: null, reasoning_effort: null }, { mode: 'default', model: null, reasoning_effort: null }] };

// ------------------------------------------------------------------------------------------------
//                Fake Codex
// ------------------------------------------------------------------------------------------------

/** What Codex holds on the thread: a written effort survives a model change, a sandbox mode replaces the profile. */
export interface Thread { approval: string; model: string; effort: string; sandbox: string; profile: string | null; mode: string }
export const FOUND: Thread = { approval: 'on-request', model: 'gpt-a', effort: 'max', sandbox: 'read-only', profile: ':read-only', mode: 'default' };
const SANDBOX_TYPES: Readonly<Record<string, string>> = { 'read-only': 'readOnly', 'danger-full-access': 'dangerFullAccess', 'workspace-write': 'workspaceWrite' };

export function applyToThread(thread: Thread, params: Readonly<Record<string, unknown>>): void {
  if (typeof params.approvalPolicy === 'string') thread.approval = params.approvalPolicy;
  if (typeof params.model === 'string') thread.model = params.model;
  if (typeof params.effort === 'string') thread.effort = params.effort;
  if (typeof params.sandbox === 'string') { thread.sandbox = params.sandbox; thread.profile = null; }
  if (typeof params.permissions === 'string') { thread.profile = params.permissions; thread.sandbox = params.permissions === ':read-only' ? 'read-only' : 'workspace-write'; }
  const mode = (params.collaborationMode as { mode?: string } | undefined)?.mode;
  if (mode) thread.mode = mode;
}

/** What `thread/start` or `thread/resume` reports for the thread. */
export const reportOf = (thread: Thread) => ({
  thread: { id: 'thread-model' }, approvalPolicy: thread.approval, model: thread.model, reasoningEffort: thread.effort,
  sandbox: { type: SANDBOX_TYPES[thread.sandbox] }, activePermissionProfile: thread.profile === null ? null : { id: thread.profile, extends: null },
  approvalsReviewer: 'user', collaborationMode: { mode: thread.mode, settings: { developer_instructions: null } },
});
