// ------------------------------------------------------------------------------------------------
//                eligibility.ts - Intersect the native menu with managed policy and verified access
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';

import {
  codexControlFields, type CodexControlAccess, type CodexControlField, type CodexControlMenu,
} from '../../controlTypes.js';
import type { CodexEffectiveSettings } from '../effectiveSettings.js';
import type { CodexAuthMode } from '../homeLayout.js';
import type { CodexJsonObject, CodexJsonValue } from '../protocol.js';
import { codexModelSupport, type readCodexModelCatalog } from './modelCatalog.js';
import { incomplete, object, type CodexControlFacts, type sourceFacts } from './discoveryReads.js';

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

function accessMenu(sources: ReturnType<typeof sourceFacts>, policy: CodexJsonObject, settings: CodexEffectiveSettings) {
  const { config, workspace, aliases } = sources;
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
  // An alias is always explicit. A default by that name cannot silently authorize a new profile.
  const permissionProfileAliases = aliases.filter(alias => {
    const mode = alias.extends === ':read-only' ? 'read-only' : 'workspace-write';
    return modes.includes(mode) && (mode === 'read-only' || (workspace === 'trusted' && nativeWorkspaceBoundary(config)))
      && (!allowed || allowed[alias.id] === true) && Array.isArray(listed) && listed.some(row => row.id === alias.id);
  });
  permissionProfiles.push(...permissionProfileAliases.map(alias => alias.id));
  return { sandboxModes, permissionProfiles, permissionProfileAliases, inheritedAccess };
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

interface ModelEvidence {
  catalog: ReturnType<typeof readCodexModelCatalog> | undefined;
  modalities: (slug: string) => readonly string[] | undefined;
  imageAccount: boolean;
}

function preferences(
  facts: CodexControlFacts, route: CodexAuthMode, models: CodexControlMenu['models'], evidence: ModelEvidence, exclusions: Exclusion[],
) {
  const { provider, requirements, features: registry } = facts;
  const webSearchModes = provider?.webSearch === true
    ? eligible(['disabled', 'cached', 'indexed', 'live'] as const, requirements.allowedWebSearchModes) : [];
  if (!webSearchModes.length) exclusions.push({ field: 'webSearch', reason: provider ? 'denied' : 'unsupported' });
  const required = flags(requirements.featureRequirements);
  const mapping = { shellTool: 'shell_tool', viewImage: 'view_image', imageGeneration: 'image_generation' } as const;
  function values(field: keyof typeof mapping, enabled: boolean) {
    const name = mapping[field];
    const feature = registry?.[name];
    if (!feature || (feature.stage !== 'stable' && feature.stage !== 'beta')
      || (field === 'imageGeneration' && provider?.imageGeneration !== true)) return [];
    const forced = required?.[name];
    return [false, true].filter(value => (!value || enabled) && (forced === undefined || forced === value));
  }
  const rows = models.map(model => {
    const modalities = evidence.modalities(model.model);
    const support = codexModelSupport(evidence.catalog, model, modalities, route);
    const images = modalities?.includes('image') === true;
    const preferences: NonNullable<typeof model.preferences> = {
      summary: support.summary ? ['auto', 'concise', 'detailed', 'none'] : ['none'],
      verbosity: support.verbosity ? ['low', 'medium', 'high'] : [],
      shellTool: values('shellTool', support.shell),
      viewImage: values('viewImage', images),
      imageGeneration: values('imageGeneration', images && evidence.imageAccount && route === 'chatgpt'),
    };
    return { ...model, preferences };
  });
  const features: Partial<Record<keyof typeof mapping, boolean[]>> = {};
  for (const field of ['shellTool', 'viewImage', 'imageGeneration'] as const) {
    const choices = [false, true].filter(value => rows.some(row => row.preferences[field].includes(value)));
    if (choices.length) features[field] = choices;
    else exclusions.push({ field, reason: required?.[mapping[field]] !== undefined ? 'denied' : 'unsupported' });
  }
  if (!rows.some(row => row.preferences.verbosity.length)) exclusions.push({ field: 'verbosity', reason: 'unknown' });
  // The checklist handler refuses Plan. Question registration in Default depends on a
  // separate feature. Never enable that feature as a side effect of selecting the tool.
  const mode = registry?.default_mode_request_user_input;
  const questions = mode?.enabled && ['stable', 'beta', 'underDevelopment'].includes(mode.stage)
    && required?.default_mode_request_user_input !== false;
  const tools = {
    default: { updatePlan: [false, true], requestUserInput: questions ? [false, true] : [false] },
    plan: { updatePlan: [false], requestUserInput: [false, true] },
  };
  return { models: rows, webSearchModes, features, tools };
}

export function eligibleControls(
  route: CodexAuthMode, sources: ReturnType<typeof sourceFacts>, facts: CodexControlFacts,
  settings: CodexEffectiveSettings, models: CodexControlMenu['models'], evidence: ModelEvidence,
) {
  const { config } = sources;
  const { requirements: policy } = facts;
  assertLocal(policy, route);
  const approvalPolicies = eligible(['on-request', 'never'] as const, policy.allowedApprovalPolicies);
  const approvalsReviewers = eligible(['user', 'auto_review'] as const, policy.allowedApprovalsReviewers);
  const inheritedApprovalPolicy = approvalPolicies.find((value) => value === config.approval_policy);
  const inheritedApprovalsReviewer = approvalsReviewers.find((value) => value === config.approvals_reviewer);
  const { sandboxModes, permissionProfiles, permissionProfileAliases, inheritedAccess } = accessMenu(sources, policy, settings);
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
    version: 1, fields: codexControlFields, inherit, approvalPolicies, approvalsReviewers,
    ...(permissionProfileAliases.length && { permissionProfileAliases }),
    sandboxModes, permissionProfiles, collaborationModes, ...preferences(facts, route, models, evidence, exclusions), exclusions,
  };
  return { menu, inheritedAccess, inheritedApprovalPolicy, inheritedApprovalsReviewer };
}
