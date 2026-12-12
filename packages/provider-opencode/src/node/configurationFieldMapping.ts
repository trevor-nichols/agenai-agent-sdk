import { OPENCODE_REFERENCE as REFERENCE, type OpenCodeConfigurationDocument, type OpenCodeConfigurationJson as Json } from './configurationDocuments.js';
import { openCodeConfigurationStrings } from './configurationJsonStrings.js';
import type { OpenCodeEvaluatedReference } from './configurationEvaluation.js';
import type { OpenCodeCredentialDocument } from './configurationLearning.js';
import type { OpenCodeConfiguredEnvironment } from './credentialVariables.js';
import { openCodeReportAlignment, type OpenCodeValueAlignment } from './credentialValue.js';

export type OpenCodeConfigurationPath = readonly (string | number)[];
export type OpenCodeFieldPosition = (path: OpenCodeConfigurationPath) => string | undefined;

const record = (value: unknown): Json | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
export const openCodeConfigurationPathKey = (path: OpenCodeConfigurationPath) => JSON.stringify(path);

// OpenCode 2.4.3 migrates direct v1 MCP entries, with camelCase taking precedence over its v2 alias.
const legacyOAuthFields = { client_id: 'clientId', client_secret: 'clientSecret', callback_port: 'callbackPort', redirect_uri: 'redirectUri' } as const;
const canonicalOAuthFields = new Map(Object.entries(legacyOAuthFields).map(([canonical, legacy]) => [legacy as string, canonical]));
export const OPENCODE_MCP_SECRET_FIELDS = ['client_secret', legacyOAuthFields.client_secret] as const;

const directServer = (value: unknown) => record(value)?.type === 'remote' || record(value)?.type === 'local';
const nativeServers = (mcp: Json | undefined) => directServer(mcp?.servers) ? undefined : record(mcp?.servers);

const retiredProviders: Readonly<Record<string, string>> = { 'azure-cognitive-services': 'azure', 'google-vertex-anthropic': 'google-vertex' };
const legacyProviderID = (name: string) => Object.hasOwn(retiredProviders, name) ? retiredProviders[name]! : name;

/** Native entries take precedence over migrated entries, and a current legacy ID wins over its retired alias. */
export function openCodeProviderEntries(document: Json | undefined) {
  const native = Object.entries(record(document?.providers) ?? {}).filter(([, value]) => record(value));
  const legacy = Object.entries(record(document?.provider) ?? {}).filter(([, value]) => record(value));
  const nativeIDs = new Set(native.map(([name]) => name));
  const legacyIDs = new Set(legacy.map(([name]) => name));
  return [...native.map(([name, value]) => ({ section: 'providers', name, id: name, value })),
    ...legacy.flatMap(([name, value]) => {
      const id = legacyProviderID(name);
      return nativeIDs.has(id) || (name !== id && legacyIDs.has(id)) ? [] : [{ section: 'provider', name, id, value }];
    })];
}

/** The legacy provider prefers options.baseURL; its model prefers provider.api. */
function migratedEndpoint(path: OpenCodeConfigurationPath, layer: number, config: Json | undefined, unevaluated: boolean) {
  if (layer === 6 || !config) return undefined;
  const tail = path.slice(layer);
  const api = layer === 2 ? config.api : record(config.provider)?.api;
  const options = record(config.options)?.baseURL;
  const fromApi = layer === 2 ? tail.length === 1 && tail[0] === 'api'
    : tail.length === 2 && tail[0] === 'provider' && tail[1] === 'api';
  const fromOptions = tail.length === 2 && tail[0] === 'options' && tail[1] === 'baseURL';
  if (!fromApi && !fromOptions) return undefined;
  const primary = layer === 2 ? options : api;
  const uncertain = unevaluated && typeof primary === 'string' && primary.match(REFERENCE);
  const apiWins = layer === 2 ? !primary : Boolean(primary);
  return uncertain || fromApi === apiWins ? 'selected' : 'discarded';
}

/** Identify the same occurrence across known structural aliases, following endpoint selection in the supplying document. */
export function openCodeOccurrenceKeys(document: Json | undefined, unevaluated = false) {
  const providers = new Map(openCodeProviderEntries(document).map((entry) => [openCodeConfigurationPathKey([entry.section, entry.name]), entry]));
  const mcp = openCodeMcpFieldPosition(document);
  return (position: string): string => {
    const path = JSON.parse(position) as OpenCodeConfigurationPath;
    if (path[0] === 'mcp') return mcp(path) ?? position;
    const provider = providers.get(openCodeConfigurationPathKey(path.slice(0, 2)));
    if (!provider) return position;
    const key = ['providers', provider.id, ...path.slice(2)];
    let layer = 2;
    const providerConfig = record(provider.value);
    let config = providerConfig;
    if (key[2] === 'models' && typeof key[3] === 'string') {
      layer = 4;
      config = record(record(providerConfig?.models)?.[key[3]]);
      if (key[4] === 'variants') {
        const variant = key[5];
        const variants = config?.variants;
        if (Array.isArray(variants) && typeof variant === 'number') {
          const id = record(variants[variant])?.id;
          if (typeof id === 'string' && variants.filter((item) => record(item)?.id === id).length === 1) key[5] = id;
        }
        if (provider.section === 'provider' && typeof variant === 'string' && key[6] !== 'options' && key[6] !== 'settings') {
          key.splice(6, 0, 'settings');
        }
        layer = 6;
      }
    }
    const endpoint = provider.section === 'provider' ? migratedEndpoint(path, layer, config, unevaluated) : undefined;
    if (endpoint === 'discarded') return position;
    if (endpoint === 'selected') return openCodeConfigurationPathKey([...key.slice(0, layer), 'settings', 'baseURL']);
    if (key[layer] === 'options') {
      if (layer === 2 && key[layer + 1] === 'headers') key.splice(layer, 1);
      else key[layer] = 'settings';
    }
    return openCodeConfigurationPathKey(key);
  };
}

/** MCP OAuth needs the same effective server and field name for both members of its client pair. */
export function openCodeMcpFieldPosition(document: Json | undefined): OpenCodeFieldPosition {
  const mcp = record(document?.mcp);
  const nested = nativeServers(mcp);
  return (path) => {
    const keys = [...path];
    if (keys[0] !== 'mcp') return undefined;
    const native = keys[1] === 'servers' && nested !== undefined && keys.length >= 3;
    if (native) keys.splice(1, 1);
    else if (typeof keys[1] === 'string' && directServer(nested?.[keys[1]])) return undefined;
    if (keys.length === 4 && keys[2] === 'oauth' && typeof keys[3] === 'string') {
      const key = keys[3];
      if (native && canonicalOAuthFields.has(key)) return undefined;
      const legacy = legacyOAuthFields[key as keyof typeof legacyOAuthFields];
      const fields = typeof keys[1] === 'string' ? record(record(mcp?.[keys[1]])?.oauth) : undefined;
      if (!native && legacy && fields && Object.hasOwn(fields, legacy)) return undefined;
      keys[3] = canonicalOAuthFields.get(key) ?? key;
    }
    return openCodeConfigurationPathKey(keys);
  };
}

export function openCodeMcpOAuthEntries(document: Json | undefined, position: OpenCodeFieldPosition) {
  const mcp = record(document?.mcp);
  return ([[mcp, ['mcp']], [nativeServers(mcp), ['mcp', 'servers']]] as const).flatMap(([servers, prefix]) =>
    Object.entries(servers ?? {}).flatMap(([name, input]) => {
      const server = record(input);
      const oauth = server?.type === 'remote' ? record(server.oauth) : undefined;
      if (!oauth) return [];
      const entries = new Map<string, unknown>();
      for (const [key, value] of Object.entries(oauth)) {
        const matched = position([...prefix, name, 'oauth', key]);
        if (matched !== undefined) entries.set(matched, value);
      }
      const idPosition = openCodeConfigurationPathKey(['mcp', name, 'oauth', 'client_id']);
      const secretPosition = openCodeConfigurationPathKey(['mcp', name, 'oauth', 'client_secret']);
      return [{ id: entries.get(idPosition), secret: entries.get(secretPosition), idPosition, secretPosition }];
    }));
}

export const openCodeEffectiveConfiguration = ({ reported, written, evaluated }: OpenCodeConfigurationDocument) =>
  reported ?? (evaluated ? evaluated.resolved : written);

export function openCodeMcpFieldMapping(document: OpenCodeCredentialDocument, configured?: OpenCodeConfiguredEnvironment) {
  const effective = openCodeEffectiveConfiguration(document);
  const evaluated = document.evaluated?.resolved;
  const authoredPosition = openCodeMcpFieldPosition(evaluated ?? document.written);
  const evaluatedMembers = new Map(openCodeMcpOAuthEntries(evaluated, authoredPosition).flatMap(({ id, secret, idPosition, secretPosition }) =>
    [[idPosition, id], [secretPosition, secret]] as const));
  let literalMembers: ReadonlyMap<string, string> | undefined;
  const completedMember = (key: string, value: string) => {
    if (evaluatedMembers.get(key) === value) return true;
    if (document.evaluated || !document.reported || !document.written || document.sourceText === undefined) return false;
    literalMembers ??= new Map(openCodeConfigurationStrings(document.sourceText).strings.flatMap(({ raw, position }) => {
      const member = position.site ? undefined : authoredPosition(position.path);
      return member === undefined || raw.match(REFERENCE) ? [] : [[member, JSON.parse(`"${raw}"`) as string] as const];
    }));
    return literalMembers.get(key) === value;
  };
  return { effective, effectivePosition: openCodeMcpFieldPosition(effective), authoredPosition,
    completedMember, alignmentAt: openCodeConfigurationOrigins(document, authoredPosition, configured).alignmentAt };
}

export type OpenCodeMcpFieldMapping = ReturnType<typeof openCodeMcpFieldMapping>;

export type OpenCodeConfigurationAlignment = OpenCodeValueAlignment & Readonly<{ raw?: true }>;

export function openCodeConfigurationOrigins(document: OpenCodeConfigurationDocument, position: OpenCodeFieldPosition,
  configured?: OpenCodeConfiguredEnvironment) {
  const references = evaluatedValues(document.evaluated?.references ?? [], position);
  const evaluated = new Map(document.evaluated?.strings.flatMap((entry) => {
    const key = position(entry.position.path);
    return key === undefined ? [] : [[key, entry] as const];
  }));
  const alignmentAt = (key: string, template: string, value: string): OpenCodeConfigurationAlignment | undefined => {
    if (!document.evaluated) {
      const alignment = template === value ? undefined : openCodeReportAlignment(template, value);
      if (!alignment) return undefined;
      const raw = alignment.substitutions.some(({ references }) => references.some(({ kind, name }) => {
        const entry = kind === 'env' ? configured?.get(name) : undefined;
        return entry === undefined || entry.value.includes('{file:');
      }));
      return { ...alignment, raw: raw ? true : undefined };
    }
    const entry = evaluated.get(key);
    if (!entry || entry.value !== value) return undefined;
    const origin = entry.inputs.filter(({ binding }) => binding.kind === 'file' || !configured?.has(binding.name)).map(({ span }) => span);
    return { origin, ranges: entry.ranges, raw: origin.length > 0 ? true : undefined };
  };
  return { references, alignmentAt };
}

type ResolvedReferences = ReadonlyMap<string, ReadonlySet<string>>;
type ReferencesAt = ReadonlyMap<string, ResolvedReferences>;

function evaluatedValues(evaluated: readonly OpenCodeEvaluatedReference[], positionOf: OpenCodeFieldPosition): ReferencesAt {
  const positions = new Map<string, Map<string, Set<string>>>();
  for (const { position, substitution } of evaluated) {
    const path = positionOf(position.path);
    if (path === undefined || position.site) continue;
    const references = positions.get(path) ?? new Map<string, Set<string>>();
    const reference = `{${substitution.kind}:${substitution.name}}`;
    const values = references.get(reference) ?? new Set<string>();
    values.add(substitution.value);
    references.set(reference, values);
    positions.set(path, references);
  }
  return positions;
}
