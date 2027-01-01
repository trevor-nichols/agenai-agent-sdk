// ------------------------------------------------------------------------------------------------
//                discoveryReads.ts - Bounded native facts for one verified Codex connection
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH } from '@agen-ai/agent-protocol';
import { ControlError, containsHostSensitiveMaterial } from '@agen-ai/provider-kit';
import { serializeBoundedCanonicalJson } from '@agen-ai/provider-kit/node';

import { isCodexControlIdentifier, isCodexProfileAlias } from '../../controlReceipt.js';
import type { CodexControlMenu } from '../../controlTypes.js';
import type { CodexAppServerClient } from '../client.js';
import { codexMethodUnoffered } from '../client/unoffered.js';
import { codexOptionId } from '../effectiveSettings.js';
import { codexRecord, type CodexJsonObject, type CodexJsonValue } from '../protocol.js';

export function incomplete(): never {
  throw new ControlError('incomplete', 'discover');
}

export function object(value: CodexJsonValue | undefined): CodexJsonObject {
  if (typeof value !== 'object' || !value || Array.isArray(value)) incomplete();
  return value as CodexJsonObject;
}

export function identifier(value: unknown): string {
  if (!isCodexControlIdentifier(value) || containsHostSensitiveMaterial(value)) incomplete();
  return value;
}

/** Include disabled layers and their order. Object key order has no authority. Keep raw values private. */
export function fingerprint(value: unknown): string {
  // A private layer may have long filesystem paths as keys. Only the public menu uses protocol keys.
  try {
    const text = serializeBoundedCanonicalJson(value, { maximumBytes: 8 * 1024 * 1024, maximumDepth: 32 });
    return createHash('sha256').update(text).digest('hex');
  } catch {
    return incomplete();
  }
}

function trusts(config: CodexJsonObject, cwd: string): boolean {
  return codexRecord(codexRecord(config.projects)[cwd]).trust_level === 'trusted';
}

type CodexWorkspaceSources = 'trusted' | 'no_project_layers' | 'unverified';

// The native catalog reports names and eligibility, never permission boundaries. Inspect the
// effective declaration and every writer separately. Codex records origins for individual leaves.
function profileAliases(config: CodexJsonObject, layers: readonly CodexJsonValue[], origins: CodexJsonObject) {
  const aliases: NonNullable<CodexControlMenu['permissionProfileAliases']>[number][] = [];
  const writers = new Map<string, CodexJsonObject | null>();
  for (const layer of layers.map(codexRecord)) {
    for (const id of Object.keys(codexRecord(codexRecord(layer.config).permissions))) {
      writers.set(id, writers.has(id) ? null : layer);
    }
  }
  for (const [id, raw] of Object.entries(codexRecord(config.permissions))) {
    if (!isCodexProfileAlias(id)) continue;
    // The typed effective view serializes unset options as null. The TOML layer omits them.
    const optional = ['description', 'workspace_roots', 'filesystem', 'network', 'credentials'];
    const definition = Object.fromEntries(Object.entries(codexRecord(raw))
      .filter(([key, value]) => value !== null || !optional.includes(key)));
    const parent = definition.extends;
    if ((parent !== ':read-only' && parent !== ':workspace')
      || (definition.description !== undefined && typeof definition.description !== 'string')
      || Object.keys(definition).some(key => key !== 'extends' && key !== 'description')) continue;
    const writer = writers.get(id);
    if (!writer) continue;
    const { name, version, config: values, disabledReason } = writer;
    const source = codexRecord(name);
    if (disabledReason != null || source.profile != null || !codexOptionId(source.file)
      || (source.type !== 'user' && source.type !== 'system')
      || !isDeepStrictEqual(codexRecord(codexRecord(values).permissions)[id], definition)) continue;
    if (!Object.keys(definition).every(key => isDeepStrictEqual(origins[`permissions.${id}.${key}`], { name, version }))) continue;
    aliases.push({ id, extends: parent });
  }
  return aliases;
}

export function sourceFacts(value: CodexJsonValue, cwd: string) {
  const { config, layers, origins } = object(value);
  if (!Array.isArray(layers) || !layers.length || layers.length > 1_000) incomplete();
  const digest = fingerprint(value);
  const enabled = new Set<string>();
  let trustedLayer = false;
  let disabledProject = false;
  let onlyBaseLayers = true;
  for (const entry of layers) {
    const { name, version, disabledReason, config: settings } = object(entry);
    const type = codexOptionId(object(name).type);
    if (!type || !codexOptionId(version)
      || (disabledReason != null && typeof disabledReason !== 'string')) incomplete();
    // A fresh workspace must have no project layer, even a disabled one.
    // A future source kind needs its own qualification before it is eligible.
    const baseLayer = type === 'user' || type === 'system' || type === 'sessionFlags';
    onlyBaseLayers &&= baseLayer;
    if (disabledReason == null) {
      enabled.add(fingerprint({ name, version }));
      const layer = object(settings);
      // An enabled project cannot provide its own trust decision.
      trustedLayer ||= baseLayer && trusts(layer, cwd);
    } else if (type === 'project') disabledProject = true;
  }
  for (const origin of Object.values(object(origins))) {
    const { name, version } = object(origin);
    if (!enabled.has(fingerprint({ name, version }))) incomplete();
  }
  const effective = object(config);
  let workspace: CodexWorkspaceSources = 'unverified';
  if (trusts(effective, cwd)) {
    if (trustedLayer && !disabledProject) workspace = 'trusted';
  } else if (onlyBaseLayers) {
    workspace = 'no_project_layers';
  }
  const aliases = onlyBaseLayers ? profileAliases(effective, layers, object(origins)) : [];
  return { config: effective, digest, workspace, aliases };
}

async function optional(method: string, read: () => Promise<CodexJsonValue>): Promise<CodexJsonObject | undefined> {
  try {
    return object(await read());
  } catch (error) {
    if (codexMethodUnoffered(error, method)) return undefined;
    throw error;
  }
}

type Preset = CodexControlMenu['collaborationModes'][number];

function collaborationModes(result?: CodexJsonObject): readonly Preset[] | undefined {
  if (!result) return undefined;
  if (!Array.isArray(result.data) || result.data.length > AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) incomplete();
  const presets: Preset[] = [];
  for (const entry of result.data) {
    const { mode, model, reasoning_effort: effort } = object(entry);
    if (mode !== 'default' && mode !== 'plan') continue;
    if (model === undefined || effort === undefined) incomplete();
    if (presets.some((row) => row.mode === mode)) throw new ControlError('ambiguous', 'discover', 'collaboration');
    presets.push({ mode, ...(model != null && { model: identifier(model) }),
      ...(effort != null && { reasoningEffort: identifier(effort) }) });
  }
  return presets;
}

const names = ['fast_mode', 'ultrafast_mode', 'shell_tool', 'view_image', 'image_generation', 'default_mode_request_user_input'];
type Feature = { stage: string; enabled: boolean; defaultEnabled: boolean };

export async function featureList(client: CodexAppServerClient, signal: AbortSignal, check: () => void, threadId?: string) {
  const features = new Map<string, Feature>();
  const cursors = new Set<string>();
  const limit = AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH;
  let count = 0;
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    check();
    const result = await optional('experimentalFeature/list', () =>
      client.listControlFeatures({ names, limit, ...(threadId && { threadId }), ...(cursor && { cursor }) }, signal));
    if (!result) return page === 0 ? undefined : incomplete();
    const { data, nextCursor } = result;
    if (result.threadId != null && result.threadId !== threadId) incomplete();
    if (result.states != null || !Array.isArray(data) || data.length > limit) incomplete();
    count += data.length;
    if (count > 1_000) incomplete();
    for (const row of data) {
      const { name, stage, enabled, defaultEnabled } = object(row);
      if (typeof name !== 'string' || typeof stage !== 'string'
        || typeof enabled !== 'boolean' || typeof defaultEnabled !== 'boolean') incomplete();
      if (!names.includes(name)) continue;
      const feature = { stage, enabled, defaultEnabled };
      if (features.has(name) && !isDeepStrictEqual(features.get(name), feature)) throw new ControlError('ambiguous', 'discover');
      features.set(name, feature);
    }
    if (nextCursor === null) return Object.fromEntries(features);
    if (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 4_096 || !nextCursor.isWellFormed()
      || nextCursor.trim() !== nextCursor || /\p{Cc}/u.test(nextCursor) || cursors.has(nextCursor)) incomplete();
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return incomplete();
}

export async function readControlFacts(client: CodexAppServerClient, signal: AbortSignal, check: () => void) {
  const policy = await optional('configRequirements/read', () => client.readControlRequirements(signal));
  if (!policy) throw new ControlError('unsupported', 'discover');
  const { supportsIndependentSpeedModes } = policy;
  if (supportsIndependentSpeedModes != null && typeof supportsIndependentSpeedModes !== 'boolean') incomplete();
  const requirements = policy.requirements === null ? {} : object(policy.requirements);
  check();
  const modes = await optional('collaborationMode/list', () => client.listCollaborationModes(signal));
  check();
  const provider = await optional('modelProvider/capabilities/read', () => client.readModelProviderCapabilities(signal));
  const features = await featureList(client, signal, check);
  check();
  const digest = fingerprint({ policy, modes: modes ?? null, provider: provider ?? null, features: features ?? null });
  return {
    requirements, supportsIndependentSpeedModes: supportsIndependentSpeedModes === true,
    collaborationModes: collaborationModes(modes), provider, features, digest,
  };
}

export type CodexControlFacts = Awaited<ReturnType<typeof readControlFacts>>;
