// ------------------------------------------------------------------------------------------------
//                opening.ts - Verify the resolved Codex thread before making it available for input
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';

import type { CodexControlTier } from '../../controlTypes.js';
import type { CodexDisplay } from '../displayText.js';
import { codexRecord, type CodexJsonObject, type CodexJsonValue } from '../protocol.js';
import { codexSelectionPrivacy } from '../turn/selectionPublication.js';
import type { CodexControlRuntime, CodexOpeningApproval } from './runtime.js';

/** Fold partial settings per candidate thread. Only the correlated reply can establish defaults. */
export function observeOpeningApproval(
  controls: CodexControlRuntime, early: Partial<CodexOpeningApproval>, data: CodexJsonObject, source: 'settings' | 'reply',
): boolean {
  const approvalPolicy = controls.menu.approvalPolicies.find(value => value === data.approvalPolicy);
  const approvalsReviewer = controls.menu.approvalsReviewers.find(value => value === data.approvalsReviewer);
  if (early.approvalPolicy && approvalPolicy && early.approvalPolicy !== approvalPolicy) return false;
  if (early.approvalsReviewer && approvalsReviewer && early.approvalsReviewer !== approvalsReviewer) return false;
  if (source === 'settings') {
    if (approvalPolicy) early.approvalPolicy = approvalPolicy;
    if (approvalsReviewer) early.approvalsReviewer = approvalsReviewer;
  } else if (approvalPolicy && approvalsReviewer) {
    if (controls.openingApproval) return false;
    controls.openingApproval = Object.freeze({ approvalPolicy, approvalsReviewer });
  }
  return true;
}

/** A partial notification may omit either field. An opening must resolve both, even when inherited. */
export function matchesControlApproval(
  controls: CodexControlRuntime, approvalPolicy: unknown, approvalsReviewer: unknown, partial = false,
): boolean {
  const { menu, selection } = controls;
  const policy = selection.approvalPolicy ?? controls.inheritedApprovalPolicy ?? controls.openingApproval?.approvalPolicy;
  const reviewer = selection.approvalsReviewer ?? controls.inheritedApprovalsReviewer ?? controls.openingApproval?.approvalsReviewer;
  return ((partial && approvalPolicy === undefined)
    || (policy ? approvalPolicy === policy : menu.approvalPolicies.some(value => value === approvalPolicy)))
    && ((partial && approvalsReviewer === undefined)
      || (reviewer ? approvalsReviewer === reviewer : menu.approvalsReviewers.some(value => value === approvalsReviewer)));
}

/** Compare private boundaries in place. Never copy a writable root or a profile definition into the receipt. */
export function matchesControlAccess(
  controls: CodexControlRuntime, sandbox: unknown, activePermissionProfile: unknown, partial = false,
): boolean {
  const access = controls.selection.access ?? controls.inheritedAccess;
  if (!access) return false;
  const parent = access.kind === 'profile' ? access.extends : undefined;
  const expected = access.kind === 'profile' ? access.id : access.mode === 'read-only' ? ':read-only' : ':workspace';
  const boundary = parent ?? expected;
  if (boundary !== ':read-only' && boundary !== ':workspace') return false;
  if (activePermissionProfile != null) {
    const profile = codexRecord(activePermissionProfile);
    if (profile.id !== expected || (profile.extends ?? undefined) !== parent) return false;
  } else if (access.kind === 'profile' && !(partial && activePermissionProfile === undefined)) return false;
  if (partial && sandbox === undefined) return true;
  const policy = codexRecord(sandbox);
  if (policy.networkAccess !== false) return false;
  if (boundary === ':read-only') return policy.type === 'readOnly' && policy.writableRoots === undefined;
  // Native workspace-write includes temporary directories by default. Extra configured roots are ineligible.
  return policy.type === 'workspaceWrite' && Array.isArray(policy.writableRoots)
    && policy.writableRoots.every(root => root === controls.workingDirectory)
    && (policy.excludeSlashTmp === undefined || policy.excludeSlashTmp === false)
    && (policy.excludeTmpdirEnvVar === undefined || policy.excludeTmpdirEnvVar === false);
}

// Runtime workspace roots materialize :workspace_roots independently of sandbox.writableRoots.
function matchesWorkspaceRoots(controls: CodexControlRuntime, roots: unknown): boolean {
  return roots === undefined || (Array.isArray(roots) && roots.length === 1 && roots[0] === controls.workingDirectory);
}

const LOCAL_EXECUTOR = 'local';

/** A missing executor ID makes no claim. A malformed explicit ID cannot name the approved executor. */
export function reportsNonLocalExecutor(id: unknown): boolean {
  return id != null && id !== LOCAL_EXECUTOR;
}

/** Codex may hide the selection (null) or select no environments ([]). Each exposed entry has its own roots. */
function matchesControlEnvironments(controls: CodexControlRuntime, environments: unknown): boolean {
  if (environments == null) return true;
  // A path on a different executor is not the approved local workspace.
  return Array.isArray(environments) && environments.length <= 1 && environments.every((entry) => {
    const { environmentId, cwd, runtimeWorkspaceRoots } = codexRecord(entry);
    return environmentId === LOCAL_EXECUTOR && cwd === controls.workingDirectory
      && runtimeWorkspaceRoots !== undefined && matchesWorkspaceRoots(controls, runtimeWorkspaceRoots);
  });
}

/** The same workspace may be reported in an opening, a live update or a thread snapshot. */
export function matchesControlWorkspace(controls: CodexControlRuntime, data: CodexJsonObject): boolean {
  return (data.cwd === undefined || data.cwd === controls.workingDirectory)
    && matchesWorkspaceRoots(controls, data.runtimeWorkspaceRoots)
    && matchesControlEnvironments(controls, data.environments);
}

/** A root owns its session and accepts direct input. Codex can report a spawned
 * agent's role or nickname separately from its lineage. threadSource is an analytics label. */
function isControlRoot(thread: CodexJsonObject): boolean {
  return codexRecord(thread.status).type !== 'notLoaded'
    && (thread.sessionId === undefined || thread.sessionId === thread.id)
    && (thread.canAcceptDirectInput == null || thread.canAcceptDirectInput === true)
    && codexRecord(thread.source).subAgent == null && thread.agentNickname == null && thread.agentRole == null
    && thread.attachedToThreadId == null && thread.parentThreadId == null && thread.forkedFromId == null;
}

function isFreshControlThread(thread: CodexJsonObject): boolean {
  // Start replies and notifications can omit turns even when a preview reveals prior input.
  return isControlRoot(thread) && (thread.preview === undefined || thread.preview === '')
    && (thread.turns === undefined || (Array.isArray(thread.turns) && thread.turns.length === 0));
}

/** Lineage must stay consistent after input. Only the opening must also be empty and match the approved model. */
export function matchesControlThread(controls: CodexControlRuntime, thread: CodexJsonObject): boolean {
  if (controls.observer.receipt().send !== 'prepared') return isControlRoot(thread);
  return isFreshControlThread(thread) && (thread.model == null || thread.model === controls.selection.model);
}

function checkTier(controls: CodexControlRuntime, value: CodexJsonValue | undefined): void {
  const { selection, observer, menu } = controls;
  const tier = selection.serviceTier;
  const offered = menu.models.find(row => row.model === selection.model)?.serviceTiers;
  const canonical = tier?.kind === 'listed' && tier.id === 'fast' && value === 'priority';
  if (typeof value === 'string' && (offered?.includes(value) || canonical)) {
    const reported: CodexControlTier = value === 'default' ? { kind: 'standard' } : { kind: 'listed', id: value };
    observer.reported('serviceTier', 'thread/start', reported);
  }
  if (tier && !canonical && value !== (tier.kind === 'standard' ? 'default' : tier.id)) {
    throw new ControlError(value == null ? 'incomplete' : 'mismatch', 'open', 'serviceTier');
  }
}

/** Route, parent, fork and cwd were checked by the verified opener. Only publish identifiers safe for this session. */
export function verifyControlOpening(
  controls: CodexControlRuntime, result: CodexJsonValue, protects: (value: unknown) => boolean, display: CodexDisplay,
): void {
  const response = codexRecord(result);
  const thread = codexRecord(response.thread);
  const { selection, observer, menu } = controls;
  const { id } = thread;
  if (typeof id !== 'string' || !isFreshControlThread(thread)) throw new ControlError('mismatch', 'open');
  const { model, reasoningEffort, approvalPolicy, approvalsReviewer, sandbox, activePermissionProfile, serviceTier } = response;
  const fields: [string, string][] = [['threadId', id]];
  if (typeof model === 'string') fields.push(['model', model]);
  if (typeof reasoningEffort === 'string') fields.push(['effort', reasoningEffort]);
  if (typeof serviceTier === 'string') fields.push(['serviceTier', serviceTier]);
  const privacy = codexSelectionPrivacy(fields, display, protects);
  if (!privacy.displayed() || !privacy.safe()) throw new ControlError('unavailable', 'open');
  observer.bind({ sessionId: id });
  const row = menu.models.find(entry => entry.model === model);
  if (row) observer.reported('model', 'thread/start', row.model);
  if (!row || model !== selection.model || (thread.model != null && thread.model !== model)) {
    throw new ControlError('mismatch', 'open', 'model');
  }
  if (typeof reasoningEffort === 'string' && row.supportedReasoningEfforts.includes(reasoningEffort)) {
    observer.reported('openingReasoningEffort', 'thread/start', reasoningEffort);
  }
  const knownPolicy = approvalPolicy === 'on-request' || approvalPolicy === 'never';
  const knownReviewer = approvalsReviewer === 'user' || approvalsReviewer === 'auto_review';
  if (knownPolicy) observer.reported('approvalPolicy', 'thread/start', approvalPolicy);
  if (knownReviewer) observer.reported('approvalsReviewer', 'thread/start', approvalsReviewer);
  if (!controls.openingApproval || !matchesControlApproval(controls, approvalPolicy, approvalsReviewer)) {
    const policyMatches = knownPolicy && matchesControlApproval(controls, approvalPolicy, undefined, true);
    throw new ControlError('mismatch', 'open', policyMatches ? 'approvalsReviewer' : 'approvalPolicy');
  }
  const access = selection.access ?? controls.inheritedAccess;
  if (!access || !matchesControlWorkspace(controls, response) || !matchesControlWorkspace(controls, thread)
    || !matchesControlAccess(controls, sandbox, activePermissionProfile)) {
    throw new ControlError('mismatch', 'open', 'access');
  }
  observer.reported('access', 'thread/start', access);
  checkTier(controls, serviceTier);
}
