// ------------------------------------------------------------------------------------------------
//                eligibility.ts - Intersect the native menu with managed policy and verified access
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';

import {
  codexControlFields, unverifiedCodexPreferences, type CodexControlAccess, type CodexControlField, type CodexControlMenu,
} from '../../controlTypes.js';
import type { CodexEffectiveSettings } from '../effectiveSettings.js';
import type { CodexAuthMode } from '../homeLayout.js';
import type { CodexJsonObject, CodexJsonValue } from '../protocol.js';
import { incomplete, object, type CodexControlFacts, type CodexWorkspaceSources } from './discoveryReads.js';

type Exclusion = CodexControlMenu['exclusions'][number];
type Sandbox = CodexControlMenu['sandboxModes'][number];

/** Missing constraints permit the ordinary choices. An explicit empty list permits none. */
function eligible<T extends string>(options: readonly T[], constraint: CodexJsonValue | undefined): T[] {
  if (constraint == null) return [...options];
  if (!Array.isArray(constraint)) incomplete();
  return options.filter((value) => constraint.includes(value));
}

function flags(value: CodexJsonValue | undefined): CodexJsonObject | undefined {
  if (value == null) return undefined;
  const map = object(value);
  if (Object.values(map).some((bit) => typeof bit !== 'boolean')) incomplete();
  return map;
}

function assertLocal(policy: CodexJsonObject, route: CodexAuthMode) {
  const login = route === 'api_key' ? 'api' : 'chatgpt';
  if ((policy.allowLocal != null && policy.allowLocal !== true)
    || (policy.modelProvider != null && policy.modelProvider !== 'openai')
    || (policy.modelProviders != null && Object.keys(object(policy.modelProviders)).length > 0)
    || (policy.chatgptBaseUrl != null && policy.chatgptBaseUrl !== 'https://chatgpt.com/backend-api/')
    || (route === 'api_key' && policy.cliAuthCredentialsStore != null && policy.cliAuthCredentialsStore !== 'ephemeral')
    || !eligible(['openai'], policy.allowedModelProviders).length
    || !eligible([login], policy.allowedLoginMethods).length) throw new ControlError('denied', 'discover');
}

// Native workspace-write includes temporary directories. Do not widen that boundary.
function nativeWorkspaceBoundary(config: CodexJsonObject): boolean {
  if (config.sandbox_workspace_write == null) return true;
  const { writable_roots: roots, network_access: network, exclude_tmpdir_env_var: env, exclude_slash_tmp: tmp }
    = object(config.sandbox_workspace_write);
  return (roots === undefined || (Array.isArray(roots) && roots.length === 0))
    && [network, env, tmp].every((value) => value === undefined || value === false);
}

const profile: Record<Sandbox, string> = { 'read-only': ':read-only', 'workspace-write': ':workspace' };

function accessMenu(config: CodexJsonObject, workspace: CodexWorkspaceSources, policy: CodexJsonObject, settings: CodexEffectiveSettings) {
  const allowed = flags(policy.allowedPermissionProfiles);
  const listed = settings.permissionProfiles;
  const modes = eligible(['read-only', 'workspace-write'] as const, policy.allowedSandboxModes);
  const sandboxModes = modes.filter((mode) => {
    if (mode === 'workspace-write' && (workspace === 'unverified' || !nativeWorkspaceBoundary(config))) return false;
    if (allowed && allowed[profile[mode]] !== true) return false;
    // A server that enforces named profiles must affirm the requested built-in on this directory.
    return !allowed || (Array.isArray(listed) && listed.some((row) => row.id === profile[mode]));
  });
  // In a fresh directory only an explicit sandbox selection may request writes.
  // A saved profile or inherited preference cannot stand in for that consent.
  const inheritable = sandboxModes.filter(mode => mode !== 'workspace-write' || workspace === 'trusted');
  const permissionProfiles = inheritable.map((mode) => profile[mode])
    .filter((id) => Array.isArray(listed) && listed.some((row) => row.id === id));
  const inheritedMode = inheritable.find((mode) => config.sandbox_mode === mode);
  const inheritedProfile = permissionProfiles.find((id) => config.default_permissions === id);
  let inheritedAccess: CodexControlAccess | undefined;
  if (inheritedMode) inheritedAccess = { kind: 'sandbox', mode: inheritedMode };
  else if (config.sandbox_mode == null && inheritedProfile) inheritedAccess = { kind: 'profile', id: inheritedProfile };
  return { sandboxModes, permissionProfiles, inheritedAccess };
}

/** Match Codex's effective thread/start tier, including older servers' shared Fast gate. */
export function serviceTierFilter(facts: CodexControlFacts) {
  const required = flags(facts.requirements.featureRequirements);
  function enabled(name: 'fast_mode' | 'ultrafast_mode') {
    const state = facts.features?.[name];
    return state?.enabled === true && (state.stage === 'stable' || state.stage === 'beta');
  }
  const fast = required?.fast_mode !== false && enabled('fast_mode');
  // Shared servers may have no separate registry entry. An explicit denial still applies.
  const ultra = required?.ultrafast_mode !== false && (facts.supportsIndependentSpeedModes
    ? enabled('ultrafast_mode') : fast && (!facts.features?.ultrafast_mode || enabled('ultrafast_mode')));
  // Codex drops even the explicit standard reset from the opening snapshot when Fast is disabled.
  return (id: string) => id === 'flex' || (id === 'ultrafast' ? ultra : fast);
}

function preferences(facts: CodexControlFacts, exclusions: Exclusion[]) {
  const { provider, requirements, features: registry } = facts;
  const webSearchModes = provider?.webSearch === true
    ? eligible(['disabled', 'cached', 'indexed', 'live'] as const, requirements.allowedWebSearchModes) : [];
  if (!webSearchModes.length) exclusions.push({ field: 'webSearch', reason: provider ? 'denied' : 'unsupported' });
  const required = flags(requirements.featureRequirements);
  const features: { imageGeneration?: boolean[] } = {};
  const image = registry?.image_generation;
  if (!image || (image.stage !== 'stable' && image.stage !== 'beta')) {
    exclusions.push({ field: 'imageGeneration', reason: registry ? 'unknown' : 'unsupported' });
  } else if (provider?.imageGeneration !== true) {
    exclusions.push({ field: 'imageGeneration', reason: provider ? 'denied' : 'unsupported' });
  } else {
    const forced = required?.image_generation;
    features.imageGeneration = [false, true].filter((value) => forced === undefined || forced === value);
  }
  // A registry entry cannot establish that a loaded model or mode offers a tool.
  for (const field of unverifiedCodexPreferences) exclusions.push({ field, reason: 'unknown' });
  return { webSearchModes, features };
}

export function eligibleControls(
  route: CodexAuthMode, workspace: CodexWorkspaceSources, config: CodexJsonObject, facts: CodexControlFacts,
  settings: CodexEffectiveSettings, models: CodexControlMenu['models'],
) {
  const { requirements: policy } = facts;
  assertLocal(policy, route);
  const approvalPolicies = eligible(['on-request', 'never'] as const, policy.allowedApprovalPolicies);
  const approvalsReviewers = eligible(['user', 'auto_review'] as const, policy.allowedApprovalsReviewers);
  const inheritedApprovalPolicy = approvalPolicies.find((value) => value === config.approval_policy);
  const inheritedApprovalsReviewer = approvalsReviewers.find((value) => value === config.approvals_reviewer);
  const { sandboxModes, permissionProfiles, inheritedAccess } = accessMenu(config, workspace, policy, settings);
  const exclusions: Exclusion[] = [];
  const inherit: CodexControlField[] = ['serviceTier', 'collaboration', 'webSearch', 'summary', 'verbosity',
    'shellTool', 'viewImage', 'imageGeneration', 'updatePlan', 'requestUserInput'];
  if (approvalPolicies.length && (config.approval_policy == null || inheritedApprovalPolicy)) inherit.push('approvalPolicy');
  else exclusions.push({ field: 'approvalPolicy', reason: 'denied' });
  if (approvalsReviewers.length && (config.approvals_reviewer == null || inheritedApprovalsReviewer)) inherit.push('approvalsReviewer');
  else exclusions.push({ field: 'approvalsReviewer', reason: 'denied' });
  if (inheritedAccess) inherit.push('access');
  if (!sandboxModes.length || !permissionProfiles.length || !inheritedAccess) {
    exclusions.push({ field: 'access', reason: settings.permissionProfiles === 'unoffered' ? 'unsupported' : 'denied' });
  }
  if (!models.some((model) => model.serviceTiers.length)) exclusions.push({ field: 'serviceTier', reason: 'unknown' });
  const collaborationModes = facts.collaborationModes ?? [];
  if (!collaborationModes.length) exclusions.push({ field: 'collaboration', reason: 'unsupported' });
  const menu: CodexControlMenu = {
    version: 1, fields: codexControlFields, inherit, models, approvalPolicies, approvalsReviewers,
    sandboxModes, permissionProfiles, collaborationModes, ...preferences(facts, exclusions), exclusions,
  };
  return { menu, inheritedAccess, inheritedApprovalPolicy, inheritedApprovalsReviewer };
}
