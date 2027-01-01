// ------------------------------------------------------------------------------------------------
//                configuredCredentials.ts - Credentials in the configuration Claude Code reports it loaded
// ------------------------------------------------------------------------------------------------
// Claude Code reports its own configuration (checklist 6): `getSettings()` names the settings sources
// it loaded and the `env` it applied, and `mcpServerStatus()` names every MCP server it loaded, with
// its scope, its source and its configuration resolved (references expanded). Credentials come from
// those reports. What they leave out is a stdio server's `env` and which variable a resolved value came
// from, so the server's definition is read from the file its scope names and used only when its own text
// matches exactly what Claude reported at every position. The provider launches Claude and knows what it
// resolves against, so it evaluates every `${VAR}` itself, as Claude Code does (expansion.ts, blank lists
// included), against that environment; only a plugin option (`${user_config.KEY}`), whose value it cannot
// know, is read off Claude's report, where its position maps to one reading, and is untraced otherwise
// (configurationFiles.ts). Each value is judged by its variable's name and its position, a map entry also
// by its key (credentialVariables.ts). HTTP hooks and plugin LSP servers are evaluated the same way
// (expansionSites.ts); a `headersHelper`'s output, like `apiKeyHelper`'s, is invisible and untraced. When
// Claude Code reports nothing, every file it may read is used instead. Files are only ever read.

import { resolve } from 'node:path';

import {
  CLAUDE_CODE_ROTATING_HEADERS_SITE, claudeCodeAmbientCredentials, claudeCodeHostManagesProvider, claudeCodeNeedsHeaderFiles, claudeCodeRotatingHeaders,
} from './ambient.js';
import { claudeCodeAddOAuthClient } from './ambientClaudeTokens.js';
import { CLAUDE_CODE_URL_VARIABLES } from './credentialSources.js';
import { claudeCodeUrlSecrets } from './credentialUrls.js';
import {
  claudeCodeCredentialEntry, claudeCodeHeaderVariableSecrets, claudeCodeJsonCredentialForms, type ClaudeCodeLearnedValue,
} from './credentialVariables.js';
import {
  claudeCodeConfiguredServers, claudeCodeGlobalConfig, claudeCodePluginServersUntraced, claudeCodeSensitiveOptions, claudeCodeSettingsFiles,
  claudeCodeObservedSettings, claudeCodeSettingsHooks, claudeCodeSettingsRead, claudeCodeStringFields,
  type ClaudeCodeConfigurationPlace, type ClaudeCodeSettingsFile, type ClaudeCodeSettingsObservation,
} from './configurationFiles.js';
import { claudeCodeStartingPlace } from './configurationReads.js';
import type { ClaudeCodeConfigurationReport } from './configurationReport.js';
import { copyCredentialFieldSpelling, credentialFieldSpelling } from './credentialSpellings.js';
import { claudeCodeConfiguredEnvironment, claudeCodeUnsettledEnvironment } from './expansion.js';
import { claudeCodeFilesMissing, claudeCodeFilesReplaying } from './fileAccess.js';
import {
  claudeCodeHookSecrets, claudeCodeLspSecrets, claudeCodeMonitorSecrets, claudeCodePluginHooks, claudeCodePluginHooksModule, claudeCodePluginHooksUntraced, claudeCodeReportedHookDefinitions,
} from './expansionSites.js';
import { claudeCodeFrontmatterUntraced } from './frontmatter.js';
import { claudeCodePluginCandidates } from './pluginEntries.js';
import { claudeCodeServersReported } from './reportedServers.js';
import { nativeRecord, nativeString, type NativeRecord } from './sdk/contracts.js';

/** An `env` layer Claude applies as written: each entry judged by its name (a documented credential among them), and a header map. */
const readEnvironment = (source: 'global.env' | 'settings.env' | 'settings.report.env', layer: Readonly<Record<string, string>>) => [
  ...claudeCodeHeaderVariableSecrets(layer),
  ...CLAUDE_CODE_URL_VARIABLES.flatMap((variable) => (layer[variable]
    ? claudeCodeUrlSecrets(layer[variable], [], undefined, `${source}.url`, { variable, written: credentialFieldSpelling(layer, variable) }) : [])),
  ...Object.entries(layer).flatMap(([key, value]) => CLAUDE_CODE_URL_VARIABLES.some((name) => name === key)
    ? [] : claudeCodeCredentialEntry(source, key, value, { written: credentialFieldSpelling(layer, key) })),
];

export interface ClaudeCodeConfigurationContext extends ClaudeCodeConfigurationPlace {
  /** The environment Claude Code runs with. */
  readonly env: Readonly<Record<string, string>>;
  /** A reported server whose definition did not match Claude's report (its definition is not used). */
  readonly onDiverged?: (server: string) => void;
  /**
   * A value the provider cannot trace (it is not learned): a plugin option in a stdio `env`, which Claude never reports, in a position
   * its report cannot place in one reading, in an LSP server or a plugin's command hooks; a `headersHelper`'s output; a frontmatter hook
   * or an agent's inline MCP server; an MCP bundle at a URL or one the provider cannot read.
   */
  readonly onUntraced?: (site: string) => void;
  /** Only real file passes contribute to the current header policy. Credential replay remains historical. */
  readonly onSettingsFile?: (file: ClaudeCodeSettingsObservation) => void;
  /** Report passes share the latest observation of each source within that read. */
  readonly currentSettingsFiles?: () => readonly ClaudeCodeSettingsFile[];
  readonly onRotatingHeaders?: (site: string) => void;
  /** Report whether the separate header scan completed so the caller can account for relevant scans. */
  readonly trackPolicy?: (policy: Promise<boolean>) => void;
  /** Read before Claude Code starts: an option at a position Claude reports is left to the session's own read of that report. */
  readonly beforeStart?: boolean;
  /** A reported server whose configuration Claude leaves out or projects, which no definition supplies (protection is incomplete). */
  readonly onFieldsHidden?: (server: string) => void;
  /**
   * A run over the record (fileAccess.ts) as an input arrives: a value an input not yet arrived decides (`value`), or a server field
   * the report leaves out or projects, which no definition read so far supplies (`fields`). It is decided once that input arrives.
   */
  readonly onWaiting?: (kind: 'value' | 'fields') => void;
  /** The settings reply is still to come: no name is final, and no settings file's layer stands in for it. */
  readonly settingsPending?: true;
}

/** A report omits JSON syntax. Relate a source to the known settings file it names. */
function reportedSettingsSources(report: ClaudeCodeConfigurationReport, files: Awaited<ReturnType<typeof claudeCodeSettingsFiles>>) {
  // With no reported documents, continue matching file spellings and hook definitions against all candidates.
  if (!report.settingsSources?.length) return undefined;
  return report.settingsSources.map((source) => {
    const path = nativeString(source.path);
    const file = files.find((file) => path
      ? resolve(file.path) === resolve(path)
      : file.source !== 'managed' && source.source === file.source);
    return { reported: nativeRecord(source.settings), document: file?.document };
  });
}

/**
 * Copy syntax only from the field Claude selected, or from an unambiguous match on an older report: one file, whichever of its paths
 * found it (from the home directory, the project's settings file is the user's).
 */
function reportedEnvironment(reported: Readonly<Record<string, string>>, documents: Awaited<ReturnType<typeof claudeCodeSettingsFiles>>,
  sources: ReturnType<typeof reportedSettingsSources>): Record<string, string> {
  const fields = { ...reported };
  const files = [...new Map(documents.map((file) => [file.identity, claudeCodeStringFields(file.document.env)] as const)).values()];
  for (const [key, value] of Object.entries(fields)) {
    const candidates = files.filter((file) => Object.hasOwn(file, key) && file[key] === value);
    const winner = sources?.findLast(({ reported }) => Object.hasOwn(nativeRecord(reported.env), key));
    const source = sources ? nativeRecord(winner?.document?.env) : candidates.length === 1 ? candidates[0] : undefined;
    if (source?.[key] === value) copyCredentialFieldSpelling(source, fields, key);
  }
  return fields;
}

/**
 * Every credential in the configuration Claude Code reported (or, unreported, in every file it may read). Run over a record of what
 * the files held (fileAccess.ts), as each input arrives, it classifies everything available and decides only what has arrived: a
 * file not yet read (missing from the record) decides nothing, and while the settings reply is still to come (`settingsPending`) or
 * the global configuration is unread, an expansion consults only the names the settings reply set, Claude's top layer.
 */
export async function claudeCodeReportedCredentials(report: ClaudeCodeConfigurationReport, given: ClaudeCodeConfigurationContext,
  learn?: (values: readonly ClaudeCodeLearnedValue[]) => void): Promise<readonly ClaudeCodeLearnedValue[]> {
  // With all settings sources and MCP definitions explicitly empty, neither startup nor
  // an incomplete report authorizes a fallback scan of local settings, plugins or stores.
  if (given.stores?.reportOnly) {
    const settings = report.settingsEnv ?? {};
    const env = claudeCodeConfiguredEnvironment(given.env, settings);
    const values = readEnvironment('settings.report.env', settings);
    if (report.hooks) {
      for (const hooks of [report.hooks.hooks].flat()) {
        values.push(...claudeCodeHookSecrets(hooks, env, report.hooks.allowed, true, () => given.onUntraced?.('hooks')));
      }
    }
    values.push(...claudeCodeServersReported(report, given, [], env, new Map(), { lookupPending: false, spellingsPending: false }).values);
    const forms = claudeCodeJsonCredentialForms(values);
    learn?.(forms);
    return forms;
  }
  const context = await claudeCodeStartingPlace(given);
  const observed: ClaudeCodeSettingsObservation[] = [];
  const documentsMissing = claudeCodeFilesMissing();
  // Prelaunch probes without a subsequent report have no consumer for provisional header policy.
  const observe = !claudeCodeFilesReplaying() && !claudeCodeHostManagesProvider(context.env)
    && (!context.beforeStart || context.onSettingsFile !== undefined);
  const settings = claudeCodeSettingsRead(context, !observe ? undefined : (file) => {
    observed.push(file);
    context.onSettingsFile?.(file);
  }, claudeCodeNeedsHeaderFiles(report));
  const layers = settings.documents.then(async (documents) => {
    const spellingsPending = claudeCodeFilesMissing() > documentsMissing;
    const globalMissing = claudeCodeFilesMissing();
    const globalDocument = await claudeCodeGlobalConfig(context);
    const settled = !context.settingsPending && claudeCodeFilesMissing() === globalMissing;
    return { documents, spellingsPending, globalDocument, settled };
  });
  // A report can contain several passes. Teach the guard as soon as each finishes its stores.
  const credentials = layers.then(async (configuration) => {
    const values = await configuredValues(report, context, configuration);
    learn?.(values);
    return values;
  });
  if (!observe) return credentials;
  const policy = Promise.all([layers, settings.headers]).then(([{ settled }, complete = true]) => {
    if (!settled) return complete;
    // A newer pass may have observed a deletion while this pass waited for global configuration or drop-ins.
    const current = context.currentSettingsFiles?.() ?? claudeCodeObservedSettings(observed, false);
    if (claudeCodeRotatingHeaders(current, report, context.env, context.beforeStart)) {
      (context.onRotatingHeaders ?? context.onUntraced)?.(CLAUDE_CODE_ROTATING_HEADERS_SITE);
    }
    return complete;
  });
  if (context.trackPolicy) {
    context.trackPolicy(policy);
    return credentials;
  }
  // Standalone readers own both results themselves.
  const [values, complete] = await Promise.all([credentials, policy]);
  if (!complete) context.onUnreadable?.();
  return values;
}

interface ConfigurationLayers {
  readonly documents: Awaited<ReturnType<typeof claudeCodeSettingsFiles>>;
  readonly spellingsPending: boolean;
  readonly globalDocument: NativeRecord | undefined;
  readonly settled: boolean;
}

async function configuredValues(report: ClaudeCodeConfigurationReport, context: ClaudeCodeConfigurationContext,
  { documents, spellingsPending, globalDocument, settled }: ConfigurationLayers) {
  // Which settings sources Claude applies is Claude's to say (enabled sources, managed policy): its report, else every file it may read,
  // each a layer of its own.
  const sources = reportedSettingsSources(report, documents);
  const files = documents.map(({ document }) => claudeCodeStringFields(document.env));
  const hookFiles = sources ? sources.flatMap(({ document }) => document ? [document] : []) : documents.map(({ document }) => document);
  const fileHooks = claudeCodeSettingsHooks(hookFiles);
  const settingsLayers = report.settingsEnv ? [reportedEnvironment(report.settingsEnv, documents, sources)] : files;
  const globalEnv = claudeCodeStringFields(globalDocument?.env);
  // Every name is final once the settings reply has come (or will not) and the global configuration is read; before that, only the
  // names the settings reply sets.
  // What Claude expands a reference with: these layers are also where 2.1.332's expansion registry takes a launch variable's value from.
  const base = settled ? claudeCodeConfiguredEnvironment(context.env, globalEnv) : claudeCodeUnsettledEnvironment(() => context.onWaiting?.('value'));
  const env = context.settingsPending ? base : settingsLayers.reduce(claudeCodeConfiguredEnvironment, base);
  // Every layer's entries are learned, whichever one wins.
  const globalValues = readEnvironment('global.env', globalEnv);
  const layerValues = settingsLayers.flatMap((layer) => readEnvironment(report.settingsEnv ? 'settings.report.env' : 'settings.env', layer));
  // Which settings sources Claude applies is its settings reply's to say: until it comes, a settings file's values wait for it.
  if (context.settingsPending && layerValues.length) context.onWaiting?.('value');
  const settingsValues = context.settingsPending ? [] : layerValues;
  // Until the settings files are read, the spelling a file wrote a reported value in has not joined it: the value waits for that read.
  if (spellingsPending && report.settingsEnv && settingsValues.length) context.onWaiting?.('value');
  const values = [...globalValues, ...settingsValues];
  // The plugins Claude's init named win over the candidates found installed, of which a name may have several.
  const loaded = new Map(context.plugins ?? []);
  const plugins = [...(await claudeCodePluginCandidates(context)).filter(([name]) => !loaded.has(name)), ...loaded];
  const reported = new Set<string>();
  const onUntraced = (site: string) => { reported.add(site); context.onUntraced?.(site); };
  values.push(...await expandedCredentials(report, { ...context, onUntraced }, plugins, env, fileHooks, spellingsPending, globalDocument));
  // Unreported, a reference may expand with any layer's value: each layer is also tried as the one that wins. Claude expands with one,
  // so these readings report no divergence, and only a site no other reading reported.
  for (const layer of report.settingsEnv || !settled ? [] : [globalEnv, ...settingsLayers]) {
    const alternative = claudeCodeConfiguredEnvironment(env, layer);
    if (Object.keys(layer).every((key) => alternative[key] === env[key]
      && credentialFieldSpelling(alternative, key)?.text === credentialFieldSpelling(env, key)?.text)) continue;
    const onFirstUntraced = (site: string) => { if (!reported.has(site)) onUntraced(site); };
    values.push(...await expandedCredentials(report, { ...context, onDiverged: undefined, onUntraced: onFirstUntraced }, plugins, alternative, fileHooks,
      spellingsPending));
  }
  return claudeCodeJsonCredentialForms(values);
}

/**
 * What the configuration puts where Claude Code expands a reference, each `${VAR}` evaluated against `env`. A plugin read the record
 * lacks leaves its values to wait; so does a settings value's file spelling while the settings files are unread (`spellingsPending`).
 */
async function expandedCredentials(report: ClaudeCodeConfigurationReport, context: ClaudeCodeConfigurationContext, plugins: readonly (readonly [string, string])[],
  env: Readonly<Record<string, string>>, fileHooks: ReturnType<typeof claudeCodeSettingsHooks>, spellingsPending: boolean,
  globalDocument?: NativeRecord): Promise<readonly ClaudeCodeLearnedValue[]> {
  const place = { ...context, plugins };
  const values: ClaudeCodeLearnedValue[] = [];
  const untraced = (site: string) => () => context.onUntraced?.(site);
  // A plugin's sensitive options and a remote server's sign-in are kept in Claude's secure storage (its keychain on macOS).
  let keychain = false;
  // Hooks: what Claude reports it applies, else every settings file, with every policy list's names exempt and none narrowing.
  const settingsHooks: NonNullable<ClaudeCodeConfigurationReport['hooks']> = report.hooks ?? fileHooks;
  for (const hooks of [settingsHooks.hooks].flat()) {
    const definitions = report.hooks ? claudeCodeReportedHookDefinitions(hooks, fileHooks.hooks) : [];
    const found = claudeCodeHookSecrets(hooks, env, settingsHooks.allowed, report.hooks !== undefined, untraced('hooks'), definitions);
    // A settings file's spelling of what it learned joins once the files are read; before the settings reply, which files' hooks
    // Claude applies is not known, and they wait for it.
    if ((spellingsPending && report.hooks || context.settingsPending) && found.length) context.onWaiting?.('value');
    if (!context.settingsPending) values.push(...found);
  }
  const pluginsMissing = claudeCodeFilesMissing();
  for (const [plugin, path] of place.plugins) {
    const sensitive = await claudeCodeSensitiveOptions(path, place, plugin);
    if (sensitive.size > 0) keychain = true;
    const hooks = await claudeCodePluginHooks(path, place, plugin);
    for (const group of hooks) values.push(...claudeCodeHookSecrets(group, env, settingsHooks.allowed, report.hooks !== undefined, untraced(`plugin:${plugin}`)));
    if (claudeCodePluginHooksUntraced(hooks, sensitive) || await claudeCodePluginHooksModule(path, place)) context.onUntraced?.(`plugin:${plugin}`);
    values.push(...await claudeCodeLspSecrets(path, plugin, place, env, sensitive, untraced(`plugin:${plugin}`)));
    values.push(...await claudeCodeMonitorSecrets(path, place, env));
    if (await claudeCodePluginServersUntraced(path, place, plugin)) context.onUntraced?.(`plugin:${plugin}`);
  }
  if (claudeCodeFilesMissing() > pluginsMissing) context.onWaiting?.('value');
  if (await claudeCodeFrontmatterUntraced(place)) context.onUntraced?.('frontmatter');
  // Each configured OAuth client ID, by server name, from every loader and Claude's report: each pairs with that name's stored secrets.
  const clients = new Map<string, Set<string>>();
  const inventoryMissing = claudeCodeFilesMissing();
  const inventory = await claudeCodeConfiguredServers(place, report.effective);
  for (const { name, found } of inventory) claudeCodeAddOAuthClient(clients, name, found.definition);
  const servers = claudeCodeServersReported(report, context, inventory, env, clients,
    { lookupPending: claudeCodeFilesMissing() > inventoryMissing, spellingsPending });
  values.push(...servers.values);
  // Which stores Claude reads depends on the environment its settings set: a file pass before the settings reply reads none of them
  // (the read before Claude starts read them with the launch environment), and a replay reads only what a pass kept.
  if (context.settingsPending && !claudeCodeFilesReplaying()) return values;
  values.push(...await claudeCodeAmbientCredentials({ ...place, env }, (site) => context.onUntraced?.(site), keychain || servers.keychain, report.effective, clients,
    context.onWaiting && { selected: Object.values(report.settingsEnv ?? {}), onWaiting: () => context.onWaiting?.('value') }, globalDocument));
  return values;
}
