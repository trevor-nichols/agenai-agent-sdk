// ------------------------------------------------------------------------------------------------
//                expansionSites.ts - What Claude Code expands beyond MCP servers: hooks and plugin LSP servers (checklist 6)
// ------------------------------------------------------------------------------------------------
// The census (tests/support/releases/2.1.328/expansion-sites.json) names every site; this file evaluates
// the hook and LSP ones as Claude does (expansion.ts) and learns what they put where a hook endpoint or
// an LSP server receives it. A site whose value the provider cannot know is untraced: a plugin option
// in a hook command (Claude hands its command hooks every option, sensitive ones included, as
// CLAUDE_PLUGIN_OPTION_<KEY>, and fills `${user_config.KEY}` in their arguments), one in an LSP server,
// and a hook that a skill or agent declares in its frontmatter, which the provider does not parse
// (frontmatter.ts).

import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { claudeCodeReadJson, claudeCodeReadJsonValue, type ClaudeCodeConfigurationPlace } from './configurationFiles.js';
import { claudeCodeReadText } from './configurationReads.js';
import { credentialFieldSpelling, type CredentialSpelling } from './credentialSpellings.js';
import { claudeCodeUrlSecrets } from './credentialUrls.js';
import { claudeCodeCredentialEntry, claudeCodeCredentialSubstitution, type ClaudeCodeLearnedValue } from './credentialVariables.js';
import { claudeCodeDecided, claudeCodeExpand, claudeCodeHookHeader, claudeCodePluginEnvironment } from './expansion.js';
import { claudeCodePluginManifest } from './pluginEntries.js';
import { isNativeRecord, nativeArray, nativeRecord, type NativeRecord } from './sdk/contracts.js';

type Environment = Readonly<Record<string, string | undefined>>;
const strings = (value: unknown) => nativeArray(value).filter((entry): entry is string => typeof entry === 'string');
const OPTION = /\$\{user_config\.([A-Za-z_][A-Za-z0-9_]*)\}/gu;

/** Every hook in a settings-format `hooks` object (event, matcher groups, hooks). */
function hooksIn(hooks: unknown): NativeRecord[] {
  return Object.values(nativeRecord(hooks)).flatMap((groups) => nativeArray(groups).flatMap((group) => nativeArray(nativeRecord(group).hooks)))
    .filter(isNativeRecord);
}

/** Match a file's hook only within the event and matcher where the report showed the same hook. */
export function claudeCodeReportedHookDefinitions(report: unknown, files: readonly unknown[]): readonly NativeRecord[] {
  const hooks = nativeRecord(report);
  return files.flatMap((file) => Object.entries(nativeRecord(file)).flatMap(([event, definitions]) => {
    const reported = nativeArray(hooks[event]).map(nativeRecord);
    return nativeArray(definitions).map(nativeRecord).flatMap((definition) => nativeArray(definition.hooks).filter(isNativeRecord)
      .filter((hook) => reported.some((group) => group.matcher === definition.matcher
        && nativeArray(group.hooks).some((candidate) => isDeepStrictEqual(candidate, hook)))));
  }));
}

/**
 * The secrets an HTTP hook carries: its headers, filled as Claude fills them (`policy` is the `httpHookAllowedEnvVars` Claude applies,
 * which narrows each hook's `allowedEnvVars` and exempts its names from the remote-target blanking; before Claude's report, every
 * file's list, unnarrowed), and its URL, which Claude requests, sends the userinfo of as a Basic token and prints on a failure, never
 * expanded: judged as an MCP server's URL is (credentialUrls.ts). `onUntraced` hears of a plugin option a header names.
 */
export function claudeCodeHookSecrets(hooks: unknown, env: Environment, policy: readonly string[] | undefined, narrowed: boolean,
  onUntraced: () => void = () => undefined, definitions: readonly NativeRecord[] = []): ClaudeCodeLearnedValue[] {
  return [...hooksIn(hooks), ...definitions].filter((hook) => hook.type === 'http').flatMap((hook) => {
    const own = strings(hook.allowedEnvVars);
    const allowed = new Set(narrowed && policy ? own.filter((name) => policy.includes(name)) : own);
    const url = typeof hook.url === 'string' ? claudeCodeUrlSecrets(hook.url, [], undefined, 'hook.url', { written: credentialFieldSpelling(hook, 'url') }) : [];
    const headers = nativeRecord(hook.headers);
    return [...url, ...Object.entries(headers).flatMap(([key, value]) => {
      if (typeof value !== 'string') return [];
      const filled = claudeCodeDecided(env, () => claudeCodeHookHeader(value, allowed, new Set(policy ?? []), env, credentialFieldSpelling(headers, key)), undefined);
      if (!filled) return [];
      if (filled.substituted.some((entry) => entry.name.startsWith('CLAUDE_PLUGIN_OPTION_'))) onUntraced();
      return claudeCodeCredentialEntry('hook.header', key.trim(), filled.text, { substitutions: filled.substituted, syntax: filled.syntax, origins: filled.origins });
    })];
  });
}

/**
 * A plugin's hooks, as Claude loads them: `hooks/hooks.json`, what its manifest declares (inline, or files beside it), and what its
 * marketplace entries declare (pluginEntries.ts).
 */
export async function claudeCodePluginHooks(path: string, place: ClaudeCodeConfigurationPlace, name: string): Promise<readonly unknown[]> {
  const { manifests, hooks } = await claudeCodePluginManifest(path, name, place);
  const declared = [...manifests.flatMap((manifest) => [manifest.hooks ?? []].flat()), ...hooks];
  const files = await Promise.all([join(path, 'hooks', 'hooks.json'), ...declared.filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => join(path, entry))].map((file) => claudeCodeReadJson(file, place)));
  return [...files.map((file) => file?.hooks), ...declared.filter((entry) => typeof entry !== 'string')];
}

/** Where a plugin's hooks module is, in its folder: the file Claude Code loads it from (tests/hooksModuleCensus.test.ts). */
export const CLAUDE_CODE_HOOKS_MODULE = 'hooks/register.ts';

/**
 * Whether a plugin has a hooks module Claude Code can run: one may set Claude's environment (`$.env.set`), which its expander then
 * reads, and nothing in a file says what it sets. The release's own built-in modules set nothing (the census holds them).
 */
export async function claudeCodePluginHooksModule(path: string, place: ClaudeCodeConfigurationPlace): Promise<boolean> {
  return (await claudeCodeReadText(join(path, ...CLAUDE_CODE_HOOKS_MODULE.split('/')), place)) !== undefined;
}

/** Whether a plugin's hooks receive an option the provider cannot know: each command hook gets every option, sensitive ones included. */
export function claudeCodePluginHooksUntraced(hooks: readonly unknown[], sensitive: ReadonlySet<string>): boolean {
  return sensitive.size > 0 && hooks.some((group) => hooksIn(group).some((hook) => hook.type === 'command'));
}

/**
 * A plugin's LSP servers, for each manifest Claude may load it with: the manifest's `lspServers` (a file beside it, inline, or a list
 * of either), else its `.lsp.json`.
 */
async function lspServers(path: string, place: ClaudeCodeConfigurationPlace, name: string): Promise<readonly NativeRecord[]> {
  const { manifests } = await claudeCodePluginManifest(path, name, place);
  return Promise.all((manifests.length > 0 ? manifests : [undefined]).map(async (manifest) => {
    const declared = manifest?.lspServers;
    if (declared === undefined) return nativeRecord(await claudeCodeReadJson(join(path, '.lsp.json'), place));
    const parts = await Promise.all([declared].flat().map(async (entry) => (typeof entry === 'string'
      ? nativeRecord(await claudeCodeReadJson(join(path, entry), place)) : nativeRecord(entry))));
    return Object.assign({}, ...parts) as NativeRecord;
  }));
}

function* stringFields(owner: object, fields: readonly [string, unknown][], nested = true): Generator<readonly [string, CredentialSpelling | undefined]> {
  for (const [key, value] of fields) {
    if (typeof value === 'string') yield [value, credentialFieldSpelling(owner, key)];
    else if (nested && (isNativeRecord(value) || Array.isArray(value))) yield* stringFields(value, Object.entries(value));
  }
}
const INJECTED = new Set(['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR']);

/**
 * The secrets a plugin's LSP servers receive (`Fkr`): its root filled in, then each `${VAR}` expanded as Claude does toward a local
 * process, in `command`, `args`, `env`, `workspaceFolder` and every string of `initializationOptions` and `settings`. A sensitive option
 * there is untraced, since Claude reports no LSP configuration.
 */
export async function claudeCodeLspSecrets(path: string, name: string, place: ClaudeCodeConfigurationPlace, env: Environment,
  sensitive: ReadonlySet<string>, onUntraced: () => void): Promise<ClaudeCodeLearnedValue[]> {
  const found: ClaudeCodeLearnedValue[] = [];
  const scoped = claudeCodePluginEnvironment(env, path);
  for (const server of (await lspServers(path, place, name)).flatMap((servers) => Object.values(servers)).filter(isNativeRecord)) {
    // A value naming a variable not yet final waits for it.
    const expand = (text: string, written: CredentialSpelling | undefined) => {
      if ([...text.matchAll(OPTION)].some((match) => sensitive.has(match[1]!))) onUntraced();
      return claudeCodeDecided(scoped, () => claudeCodeExpand(text, scoped, { written }), undefined);
    };
    const fields = nativeRecord(server.env);
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value !== 'string' || INJECTED.has(key)) continue;
      const filled = expand(value, credentialFieldSpelling(fields, key));
      if (filled) found.push(...claudeCodeCredentialEntry('lsp.env', key, filled.text, { substitutions: filled.substituted, syntax: filled.syntax, origins: filled.origins }));
    }
    const args = nativeArray(server.args);
    const others = [
      ...stringFields(server, [['command', server.command]], false),
      ...stringFields(args, Object.entries(args), false),
      ...stringFields(server, [['workspaceFolder', server.workspaceFolder]], false),
      ...stringFields(server, [['initializationOptions', server.initializationOptions], ['settings', server.settings]]),
    ];
    for (const [text, written] of others) {
      const filled = expand(text, written);
      if (!filled) continue;
      for (const entry of filled.substituted) {
        found.push(...claudeCodeCredentialSubstitution('lsp.string', entry, filled));
      }
    }
  }
  return found;
}

/**
 * The secrets a plugin's monitors receive (`HYt`): each one's `command`, a shell command whose output lines reach the model, with its
 * root filled in and each `${VAR}` expanded as Claude does toward a local process. Monitors come from the manifest's `monitors` (a
 * file beside it, or a list), else `monitors/monitors.json`.
 */
export async function claudeCodeMonitorSecrets(path: string, place: ClaudeCodeConfigurationPlace, env: Environment): Promise<ClaudeCodeLearnedValue[]> {
  const manifest = await claudeCodeReadJson(join(path, '.claude-plugin', 'plugin.json'), place);
  const declared = manifest?.monitors;
  const monitors = Array.isArray(declared) ? declared
    : nativeArray(await claudeCodeReadJsonValue(join(path, typeof declared === 'string' ? declared : join('monitors', 'monitors.json')), place));
  const scoped = claudeCodePluginEnvironment(env, path);
  return monitors.map(nativeRecord).flatMap((monitor) => {
    if (typeof monitor.command !== 'string') return [];
    const filled = claudeCodeDecided(scoped, () => claudeCodeExpand(monitor.command as string, scoped, { written: credentialFieldSpelling(monitor, 'command') }), undefined);
    return filled ? filled.substituted.flatMap((entry) => claudeCodeCredentialSubstitution('monitor.command', entry, filled)) : [];
  });
}