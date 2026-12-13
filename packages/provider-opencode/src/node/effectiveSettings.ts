// ------------------------------------------------------------------------------------------------
//                effectiveSettings.ts - The installed OpenCode's own agents, models, variants and defaults
// ------------------------------------------------------------------------------------------------

import { AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH, AGENT_CONFIGURATION_LABEL_MAX_LENGTH } from '@agen-ai/agent-protocol';

import type { OpenCodeFittedText } from './fittedText.js';
import type { OpenCodeDisplay } from './displayText.js';
import { nativeRecord, nativeText } from './events/types.js';
import { readOpenCodeModelPreferences } from './modelPreferences.js';
import { openCodeBudgetSignal, type OpenCodeReadBudget } from './readBudget.js';
import { joinOpenCodeRaw, type OpenCodeNative, openCodeProviderText, type OpenCodeRawText } from './raw.js';
import { openCodeSettingId } from './settingOwnership.js';
import { OPENCODE_AGENT_MODE, OPENCODE_MODEL_INPUT } from './tolerance.js';
import { openCodeUnreachable, OpenCodeTransportError, type OpenCodeHttpClient } from './transport/client.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface OpenCodeListedModel {
  /** OpenCode's own `provider/model` notation, the option id members choose. */
  readonly ref: OpenCodeRawText;
  readonly providerID: OpenCodeRawText;
  readonly id: OpenCodeRawText;
  readonly label: string | OpenCodeFittedText;
  /** OpenCode's own name as it wrote it, for labels composed around it. */
  readonly name?: OpenCodeRawText;
  readonly description?: string | OpenCodeFittedText;
  readonly variants: readonly OpenCodeRawText[];
  readonly variantsComplete: boolean;
  readonly imageInput: boolean;
}

export interface OpenCodeListedAgent {
  readonly id: OpenCodeRawText;
  readonly label: string | OpenCodeFittedText;
  readonly name?: OpenCodeRawText;
  readonly description?: string | OpenCodeFittedText;
}

/** A catalog the settings read asks OpenCode for, one request (or `model.json`) each. */
export type OpenCodeCatalogRead = 'agents' | 'models' | 'defaultModel' | 'configuration' | 'preferences';

export interface OpenCodeEffectiveSettings {
  readonly agents: readonly OpenCodeListedAgent[];
  readonly models: readonly OpenCodeListedModel[];
  /** OpenCode's own default model (`GET /api/model/default`). */
  readonly defaultModel?: OpenCodeListedModel;
  /** OpenCode's own default agent, resolved as OpenCode documents it from its configuration and agents. */
  readonly defaultAgent?: OpenCodeRawText;
  /** `provider/model` references the member marked favorite, then used recently, in OpenCode's own picker. */
  readonly preferredModels?: readonly OpenCodeRawText[];
  readonly version?: string;
  /**
   * The catalogs this read did not get (late, failed or refused): what they would tell is unknown, never empty, and a
   * value derived from them (the default agent) is unknown too.
   */
  readonly unread?: readonly OpenCodeCatalogRead[];
  /** A catalog was unread because OpenCode could not be reached: a server that failed meanwhile reports that itself. */
  readonly unreachable?: true;
  /** OpenCode answered the model list read with no list (no content, or no `data` array): no model's menu is known from it. */
  readonly modelsUnlisted?: true;
}

const LIST_LIMIT = 1_000;

// ------------------------------------------------------------------------------------------------
//                Parsing
// ------------------------------------------------------------------------------------------------

function data(value: OpenCodeNative | undefined): readonly OpenCodeNative[] {
  const list = nativeRecord(value)?.data;
  return Array.isArray(list) ? list.slice(0, LIST_LIMIT) : [];
}

/** An agent, provider, model or variant id, by the one rule a session's read-back uses too. */
const identifier = (value: OpenCodeNative | undefined): OpenCodeRawText | undefined => openCodeSettingId(value) as OpenCodeRawText | undefined;

const RAW_NAME_MAX_BYTES = 4_096;

/** A model OpenCode lists, by its `provider/model` reference, which needs a provider id without `/` and a model id. */
export function parseOpenCodeModel(value: OpenCodeNative | undefined, display: OpenCodeDisplay): OpenCodeListedModel | undefined {
  const model = nativeRecord(value);
  const providerID = identifier(model?.providerID);
  const id = identifier(model?.id);
  if (!model || !providerID || !id || providerID.includes('/')) return undefined;
  const ref = joinOpenCodeRaw([providerID, id], '/');
  const variants = Array.isArray(model.variants) ? model.variants.map((variant) => identifier(nativeRecord(variant)?.id)) : undefined;
  const input = nativeRecord(model.capabilities)?.input;
  const description = display.text(model.description, AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH, 'model.description');
  const name = nativeText(model.name, RAW_NAME_MAX_BYTES);
  return Object.freeze({
    ref, providerID, id,
    label: display.text(model.name, AGENT_CONFIGURATION_LABEL_MAX_LENGTH, 'model.label')
      ?? display.text(ref, AGENT_CONFIGURATION_LABEL_MAX_LENGTH, 'model.label') ?? 'OpenCode model',
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    variants: [...new Set(variants?.filter((variant): variant is OpenCodeRawText => variant !== undefined && variant !== 'default'))],
    variantsComplete: variants !== undefined && variants.every((variant) => variant !== undefined),
    imageInput: Array.isArray(input) && input.some((value) => OPENCODE_MODEL_INPUT.read(value) === 'image'),
  });
}

/** Agents a session may run as its primary agent: every visible one but a `subagent`; OpenCode judges a mode it added since. */
export function parseOpenCodeAgents(value: OpenCodeNative | undefined, display: OpenCodeDisplay): readonly OpenCodeListedAgent[] {
  return data(value).flatMap((entry) => {
    const agent = nativeRecord(entry);
    const id = identifier(agent?.id);
    if (!agent || !id || agent.hidden === true || OPENCODE_AGENT_MODE.read(agent.mode) === 'subagent') return [];
    const description = display.text(agent.description, AGENT_CONFIGURATION_DESCRIPTION_MAX_LENGTH, 'agent.description');
    const name = nativeText(agent.name, RAW_NAME_MAX_BYTES);
    return [{ id, label: display.text(agent.name, AGENT_CONFIGURATION_LABEL_MAX_LENGTH, 'agent.label')
      ?? display.text(id, AGENT_CONFIGURATION_LABEL_MAX_LENGTH, 'agent.label') ?? 'OpenCode agent',
      ...(name ? { name } : {}), ...(description ? { description } : {}) }];
  });
}

/**
 * OpenCode's documented default agent: the last `default_agent` its configuration sets, when that agent
 * exists and can run as a primary agent; otherwise `build`, then the first visible primary-capable agent.
 */
export function resolveOpenCodeDefaultAgent(configDocuments: OpenCodeNative | undefined, agents: readonly OpenCodeListedAgent[]): OpenCodeRawText | undefined {
  let configured: OpenCodeRawText | undefined;
  for (const document of Array.isArray(configDocuments) ? configDocuments : []) {
    const value = nativeRecord(nativeRecord(document)?.info)?.default_agent;
    if (typeof value === 'string') configured = value;
  }
  const listed = (id: OpenCodeRawText | undefined) => (id !== undefined && agents.some((agent) => agent.id === id) ? id : undefined);
  return listed(configured) ?? listed(openCodeProviderText('build')) ?? agents[0]?.id;
}

// ------------------------------------------------------------------------------------------------
//                Reading
// ------------------------------------------------------------------------------------------------

/**
 * One read of the running OpenCode's catalogs, all at once within `budget` (`client` bounded by it too). A catalog OpenCode
 * did not answer in time, failed or refused is listed in `unread`, never invented; an empty answer is an empty list.
 */
export async function readOpenCodeEffectiveSettings(input: {
  readonly client: Pick<OpenCodeHttpClient, 'request'>;
  readonly display: OpenCodeDisplay;
  readonly budget: OpenCodeReadBudget;
  readonly signal?: AbortSignal;
  readonly version?: string;
  /** OpenCode's state directory, where its picker keeps favorite and recent models. */
  readonly stateDirectory?: string;
}): Promise<OpenCodeEffectiveSettings> {
  const unread: OpenCodeCatalogRead[] = [];
  let canceled: unknown;
  let unreachable = false;
  const request = (operation: string, path: string, read: OpenCodeCatalogRead) => input.client.request({
    operation, method: 'GET', path, located: true, ...(input.signal ? { signal: input.signal } : {}),
  }).catch((error: unknown) => {
    if (error instanceof OpenCodeTransportError && error.category === 'canceled') canceled = error;
    else unread.push(read);
    unreachable ||= openCodeUnreachable(error);
    return undefined;
  });
  const file = openCodeBudgetSignal(input.budget, input.signal);
  const [agentList, modelList, defaultModel, config, preferredModels] = await Promise.all([
    request('agent.list', '/api/agent', 'agents'), request('model.list', '/api/model', 'models'),
    request('model.default', '/api/model/default', 'defaultModel'), request('config.get', '/api/config', 'configuration'),
    input.stateDirectory ? readOpenCodeModelPreferences(input.stateDirectory, file.signal).then((read) => {
      if (read === undefined) unread.push('preferences');
      return read ?? [];
    }) : Promise.resolve([]),
  ]).finally(file.dispose);
  input.signal?.throwIfAborted();
  // A read its connection's teardown canceled tells nothing; it is no late catalog.
  if (canceled !== undefined) throw canceled;
  const agents = parseOpenCodeAgents(agentList, input.display);
  const models = new Map<string, OpenCodeListedModel>();
  for (const entry of data(modelList)) {
    const model = parseOpenCodeModel(entry, input.display);
    if (model && !models.has(model.ref)) models.set(model.ref, model);
  }
  const fallback = parseOpenCodeModel(nativeRecord(defaultModel)?.data, input.display);
  const own = fallback ? models.get(fallback.ref) ?? fallback : undefined;
  const defaultAgent = unread.includes('agents') || unread.includes('configuration') ? undefined : resolveOpenCodeDefaultAgent(config, agents);
  const unlisted = !unread.includes('models') && !Array.isArray(nativeRecord(modelList)?.data);
  return Object.freeze({
    agents,
    models: [...models.values()],
    ...(own === undefined ? {} : { defaultModel: own }),
    ...(defaultAgent === undefined ? {} : { defaultAgent }),
    ...(preferredModels.length ? { preferredModels } : {}),
    ...(input.version === undefined ? {} : { version: input.version }),
    ...(unread.length === 0 ? {} : { unread: Object.freeze(unread) }),
    ...(unreachable ? { unreachable: true as const } : {}),
    ...(unlisted ? { modelsUnlisted: true as const } : {}),
  });
}

/** The model OpenCode lists under a `provider/model` reference, or the default when it is that model. */
export function openCodeListedModel(effective: OpenCodeEffectiveSettings | undefined, ref: string | undefined): OpenCodeListedModel | undefined {
  if (ref === undefined) return undefined;
  return effective?.models.find((model) => model.ref === ref) ?? (effective?.defaultModel?.ref === ref ? effective.defaultModel : undefined);
}
