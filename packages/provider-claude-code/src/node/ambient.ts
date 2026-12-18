// ------------------------------------------------------------------------------------------------
//                ambient.ts - The ambient credential stores Claude Code reads on the route it selects (checklist 6)
// ------------------------------------------------------------------------------------------------
// Besides its environment and configuration, Claude Code finds credentials on its own: its bundled AWS
// SDK, google-auth-library and Azure identity library read their clouds' credential stores, Claude reads
// its own credential files and sign-in stores, the Anthropic profile store and its mTLS client key (its
// telemetry exporters theirs), and its settings may name credential helpers it runs or (from 2.1.332)
// an organization sign-in whose helper mints a token (tests/support/releases/<version>/ambient-stores.json is the census, taken
// by a sweep of every variable and path the binary reads). Every store is read on every route, each as
// its library reads it and only ever read, and every entry it holds is learned by its credential fields
// at the 8-character floor, never only the one Claude would select (D59), re-read whenever the learning
// reads run. The route only
// says what is untraced: Claude's (the first of Bedrock, Foundry, Anthropic on AWS, Anthropic on Google
// Cloud, Mantle and Vertex whose flag is set, else the first-party API; a skip flag, a bearer token or a
// key leaves a chain unused), and on it a credential Claude gets from a program (a helper, a credential
// process) or that a service mints (STS, an SSO sign-in, Google's or Entra ID's token service, a
// federation exchange, a metadata endpoint) is untraced.

import { join, resolve, sep } from 'node:path';

import { claudeCodeAwsCredentials } from './ambientAws.js';
import { claudeCodeAzureCredentials } from './ambientAzure.js';
import { claudeCodeOwnCredentials } from './ambientClaude.js';
import { claudeCodeTokenRequestSpellings, type ClaudeCodeOAuthClients } from './ambientClaudeTokens.js';
import { claudeCodeKeychainUntraced, claudeCodeLoginCredentials } from './ambientClaudeLogin.js';
import { claudeCodeGoogleCredentials } from './ambientGoogle.js';
import { claudeCodeMtlsCredentials, claudeCodeOtelKeyCredentials } from './ambientMtls.js';
import { ambientFlag, ambientRecord, ambientText, type ClaudeCodeAmbientReader } from './ambientReader.js';
import {
  claudeCodeConfigurationRoot, claudeCodeListDirectory, claudeCodeManagedDirectory, claudeCodeReadJson, claudeCodeReadText,
  type ClaudeCodeSettingsFile, type ClaudeCodeConfigurationPlace,
} from './configurationFiles.js';
import type { ClaudeCodeSettingsReport } from './configurationReport.js';
import type { ClaudeCodeLearnedValue } from './credentialVariables.js';
import { claudeCodeFileMissing, claudeCodeFilesReplaying } from './fileAccess.js';
import { nativeRecord, type NativeRecord } from './sdk/contracts.js';


export type ClaudeCodeRoute = 'bedrock' | 'foundry' | 'anthropicAws' | 'anthropicGoogleCloud' | 'mantle' | 'vertex' | 'firstParty';

/** Each cloud route's flag, in the order Claude Code tests them. */
export const CLAUDE_CODE_ROUTES = Object.freeze([['CLAUDE_CODE_USE_BEDROCK', 'bedrock'], ['CLAUDE_CODE_USE_FOUNDRY', 'foundry'],
  ['CLAUDE_CODE_USE_ANTHROPIC_AWS', 'anthropicAws'], ['CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'anthropicGoogleCloud'],
  ['CLAUDE_CODE_USE_MANTLE', 'mantle'], ['CLAUDE_CODE_USE_VERTEX', 'vertex']] as const);

/** The API route Claude Code selects. */
export const claudeCodeRoute = (env: ClaudeCodeAmbientReader['env']): ClaudeCodeRoute =>
  CLAUDE_CODE_ROUTES.find(([flag]) => ambientFlag(env[flag]))?.[1] ?? 'firstParty';

/** The credential helpers Claude Code's settings may name, each run only where its route asks for it. */
const ROUTED_HELPERS = Object.freeze(['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh',
  'otelHeadersHelper', 'proxyAuthHelper'] as const);
type Helper = typeof ROUTED_HELPERS[number];
const ROTATING_HEADERS = 'customHeadersHelper';
export const CLAUDE_CODE_ROTATING_HEADERS_SITE = `helper:${ROTATING_HEADERS}`;
export const CLAUDE_CODE_CREDENTIAL_HELPERS = Object.freeze([...ROUTED_HELPERS, ROTATING_HEADERS] as const);

// Only the embedding host can establish managed routing. Settings can echo the flag without
// changing the route, or report a different value while the host still controls it.
export function claudeCodeHostManagesProvider(launch: ClaudeCodeConfigurationPlace['env']): boolean {
  return ambientFlag(launch.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST);
}

/** Files stand in for a missing source list. With a list, only a machine gateway overriding
 * remote policy can change the decision. Older replies can omit a managed source's origin. */
export function claudeCodeNeedsHeaderFiles(report: ClaudeCodeSettingsReport): boolean {
  return report.settingsSources === undefined || report.settingsSources.some(({ source, policyOrigin, settings }) =>
    (source === 'managed' || source === 'policySettings') &&
    (policyOrigin === 'remote' || (policyOrigin === undefined && Object.keys(nativeRecord(settings)).length > 0)));
}

/**
 * Managed commands may run on gateway requests independently. A user command waits for native policy, which
 * can supply static headers even without a file. A matching project or local command explains an ignored echo
 * only if that source actually supplied it. With no source list, use the settings files from this same pass.
 */
export function claudeCodeRotatingHeaders(files: readonly ClaudeCodeSettingsFile[], report: ClaudeCodeSettingsReport,
  launch: ClaudeCodeConfigurationPlace['env'], beforeStart = false): boolean {
  if (claudeCodeHostManagesProvider(launch)) return false;
  function command(document: NativeRecord | undefined): string | undefined {
    const value = document?.[ROTATING_HEADERS];
    return typeof value === 'string' && value.trim() ? value : undefined;
  }
  if (beforeStart) return false;
  const remotePolicy = report.settingsSources !== undefined && claudeCodeNeedsHeaderFiles(report);
  if (remotePolicy && files.some(({ origin, document }) => origin === 'machine' && command(document)
    && typeof document?.forceLoginGatewayUrl === 'string' && document.forceLoginGatewayUrl.trim())) return true;
  const effective = command(report.effective);
  const sources = report.settingsSources?.map(({ source, settings }) => ({ source, document: nativeRecord(settings) })) ?? files;
  let user = false;
  let managedHeaders = false;
  let unexplained = !!effective;
  for (const { source, document } of sources) {
    const helper = command(document);
    if (source === 'managed' || source === 'policySettings') {
      if (helper) return true;
      // A candidate file can reveal a possible helper, but only Claude's source list confirms policy precedence.
      if (report.settingsSources && typeof nativeRecord(document?.env).ANTHROPIC_CUSTOM_HEADERS === 'string') managedHeaders = true;
    }
    if (!helper) continue;
    if (source === 'userSettings') user = true;
    if (helper !== effective) continue;
    if (source !== 'userSettings' && source !== 'projectSettings' && source !== 'localSettings') return true;
    unexplained = false;
  }
  return unexplained || (user && !managedHeaders);
}

/**
 * Which cloud chains and helpers Claude Code uses on its route. Every route runs `apiKeyHelper` (a skip flag sends its output as the
 * request's authorization) unless the host manages the provider or Claude runs bare.
 */
function uses(env: ClaudeCodeAmbientReader['env']) {
  const route = claudeCodeRoute(env);
  const host = ambientFlag(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST);
  const bearer = !!env.AWS_BEARER_TOKEN_BEDROCK?.trim();
  const mantle = !bearer && !ambientFlag(env.CLAUDE_CODE_SKIP_MANTLE_AUTH);
  const aws = route === 'bedrock' ? (!bearer && !ambientFlag(env.CLAUDE_CODE_SKIP_BEDROCK_AUTH)) || (ambientFlag(env.CLAUDE_CODE_USE_MANTLE) && mantle)
    : route === 'mantle' ? mantle
      : route === 'anthropicAws' && !env.ANTHROPIC_AWS_API_KEY && !ambientFlag(env.CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH);
  const google = (route === 'vertex' && !ambientFlag(env.CLAUDE_CODE_SKIP_VERTEX_AUTH))
    || (route === 'anthropicGoogleCloud' && !ambientFlag(env.CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH));
  const azure = route === 'foundry' && !host && !ambientText(env.ANTHROPIC_FOUNDRY_AUTH_TOKEN) && !env.ANTHROPIC_FOUNDRY_API_KEY
    && !ambientFlag(env.CLAUDE_CODE_SKIP_FOUNDRY_AUTH);
  const helpers: Readonly<Record<Helper, boolean>> = {
    apiKeyHelper: !host && !ambientFlag(env.CLAUDE_CODE_SIMPLE),
    awsAuthRefresh: aws && !host,
    awsCredentialExport: aws && !host,
    gcpAuthRefresh: google && !host,
    otelHeadersHelper: ambientFlag(env.CLAUDE_CODE_ENABLE_TELEMETRY),
    proxyAuthHelper: ambientFlag(env.CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER),
  };
  return { route, aws, host, google, azure, helpers };
}

/**
 * Every settings file Claude Code may read, and its report of the settings it merged (`effective`), which also holds the policy it took
 * from a source the provider does not read (the macOS profile, the Windows registry).
 */
async function settingsDocuments(place: ClaudeCodeConfigurationPlace, effective: NativeRecord | undefined): Promise<readonly (NativeRecord | undefined)[]> {
  const root = claudeCodeConfigurationRoot(place);
  const paths = [place.env.CLAUDE_CODE_REMOTE_SETTINGS_PATH?.trim(), `${claudeCodeManagedDirectory(place)}/managed-settings.json`, root && `${root}/settings.json`,
    place.cwd && `${place.cwd}/.claude/settings.json`,
    place.cwd && `${place.cwd}/.claude/settings.local.json`].filter((path): path is string => !!path);
  return [...await Promise.all(paths.map((path) => claudeCodeReadJson(path, place))), effective];
}

/** Every credential helper the settings name (a helper's output is never visible). */
const configuredHelpers = (documents: readonly (NativeRecord | undefined)[]): ReadonlySet<Helper> =>
  new Set(ROUTED_HELPERS.filter((helper) => documents.some((file) => typeof file?.[helper] === 'string' && file[helper].trim() !== '')));

/**
 * Whether the settings turn on Claude's organization sign-in (`enforceAnthropicSignIn`, set to anything but `false`): from 2.1.332 the
 * organization it signs in to may name a helper whose minted token Claude sends on the route instead of its own credential.
 */
const organizationSignIn = (documents: readonly (NativeRecord | undefined)[]) =>
  documents.some((file) => file?.enforceAnthropicSignIn !== undefined && file.enforceAnthropicSignIn !== false);

/**
 * Whether Claude may connect to a running IDE's MCP server, a process the provider never started whose environment it cannot know: outside
 * bare mode, unless `CLAUDE_CODE_AUTO_CONNECT_IDE` is off, while an IDE's lock file is in Claude's `ide` folder.
 */
async function ideReachable(place: ClaudeCodeConfigurationPlace): Promise<boolean> {
  const off = ['0', 'false', 'no', 'off'].includes(place.env.CLAUDE_CODE_AUTO_CONNECT_IDE?.trim().toLowerCase() ?? '');
  const root = claudeCodeConfigurationRoot(place);
  if (off || ambientFlag(place.env.CLAUDE_CODE_SIMPLE) || !root) return false;
  return (await claudeCodeListDirectory(join(root, 'ide'), place)).some((name) => name.endsWith('.lock'));
}

/** The variables that stand in for Claude's own sign-in on the first-party route. */
const SIGN_IN_STAND_INS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

/**
 * The identity provider each settings document's cross-app access connection (`xaaIdp`) names, with its client ID: a string the
 * settings schema lets be empty, which the IdP login sends as it is.
 */
const identityProviders = (documents: readonly (NativeRecord | undefined)[]) => documents.flatMap((file) => {
  const { issuer, clientId } = nativeRecord(file?.xaaIdp);
  return typeof issuer === 'string' && typeof clientId === 'string' ? [{ issuer, clientId }] : [];
});

/**
 * Every credential in the ambient stores Claude Code reads, against the environment it runs with (its settings `env` applied). A store
 * that cannot be read, a configured helper the route runs and a step on the route that mints what Claude sends are untraced; so is
 * Claude's keychain where the session may use it: for its sign-in, or (`keychain`) for a configured server's or plugin's secret.
 * `servers` names each configured MCP server's OAuth client IDs, which Claude sends with that server's stored secret. In a replay of
 * the files read so far (fileAccess.ts), Claude's secure storage as the instance last read it pairs too, and a store a settled settings
 * value names (`waits.selected`) that the record does not hold is a read still to come: what it holds waits.
 */
export async function claudeCodeAmbientCredentials(place: ClaudeCodeConfigurationPlace, onUntraced: (site: string) => void, keychain = false,
  effective?: NativeRecord, servers: ClaudeCodeOAuthClients['servers'] = new Map(), waits?: Readonly<{ selected: readonly string[]; onWaiting: () => void }>,
  global?: NativeRecord): Promise<readonly ClaudeCodeLearnedValue[]> {
  const replaying = claudeCodeFilesReplaying();
  const use = uses(place.env);
  const documents = await settingsDocuments(place, effective);
  const helpers = configuredHelpers(documents);
  for (const helper of helpers) if (use.helpers[helper]) onUntraced(`helper:${helper}`);
  if (organizationSignIn(documents)) onUntraced('claude:organization_helper');
  const signIn = use.route === 'firstParty' && !use.host && !SIGN_IN_STAND_INS.some((name) => place.env[name]?.trim())
    && !(helpers.has('apiKeyHelper') && use.helpers.apiKeyHelper);
  const unreadable = { ...place, onUnreadable: () => onUntraced('ambient:unreadable') };
  const cwd = place.cwd ?? process.cwd();
  // The path as opened and the settings value compared as the file system resolves them (`./azure/token` names `azure/token`).
  const named = (path: string) => waits?.selected.some((value) => value !== '' && (resolve(cwd, path) === resolve(cwd, value)
    || resolve(cwd, path).startsWith(`${resolve(cwd, value)}${sep}`)));
  const awaited = (path: string) => { if (claudeCodeFileMissing(path) && named(path)) waits?.onWaiting(); };
  const reader: ClaudeCodeAmbientReader = {
    env: place.env,
    cwd,
    read: async (path) => { const text = await claudeCodeReadText(path, unreadable); if (text === undefined) awaited(path); return text; },
    list: async (directory) => { const names = await claudeCodeListDirectory(directory, unreadable); if (!names.length) awaited(directory); return names; },
    onUntraced,
    ...(place.locked ? { locked: place.locked } : {}),
    ...(place.stores && !replaying ? { stores: place.stores } : {}),
    ...(place.accountHome !== undefined ? { accountHome: place.accountHome } : {}),
  };
  claudeCodeKeychainUntraced(reader, signIn || keychain);
  if (await ideReachable(place)) onUntraced('claude:ide_connection');
  const clients = { servers, identityProviders: identityProviders(documents) };
  return [
    ...await claudeCodeMtlsCredentials(reader),
    ...await claudeCodeOtelKeyCredentials(reader),
    ...await claudeCodeOwnCredentials(reader, use.route === 'firstParty' && !use.host),
    ...await claudeCodeLoginCredentials(reader, clients, global),
    ...replaying ? [...place.stores?.values() ?? []].flatMap((storage) => claudeCodeTokenRequestSpellings(ambientRecord(storage) ?? {}, clients)) : [],
    ...await claudeCodeAwsCredentials(reader, use.aws, use.host),
    ...await claudeCodeGoogleCredentials(reader, use.google),
    ...await claudeCodeAzureCredentials(reader, use.azure),
  ];
}
