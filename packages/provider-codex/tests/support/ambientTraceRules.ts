// ------------------------------------------------------------------------------------------------
//                ambientTraceRules.ts - Each file the traced Codex touches and program it starts, normalized and classified - Dependencies: ambientSweepRules
// ------------------------------------------------------------------------------------------------

import type { SweepClass, SweepEntry } from './ambientSweepRules.js';
import { LAUNCH_BIN } from './linuxLaunchView.js';

type Rule = readonly [RegExp, SweepClass, string, string?];

/** Where a trace ran: its throwaway roots, the Codex package it ran and the Node that served its MCP server. */
export interface TraceRoots {
  readonly base: string; readonly home: string; readonly codexHome: string; readonly work: string;
  readonly codexPackage: string; readonly node: string;
}

const RANDOM: readonly (readonly [RegExp, string])[] = [
  // A temporary name's six random characters first, before a number rule takes their digits.
  [/(codex-arg0|git-|plugins-clone-|marketplace-[a-z0-9]+-|\.launch-tmp-|\.tmp)[A-Za-z0-9]{6}(?=\/|$)/gu, '$1<random>'],
  [/\d{4}\/\d{2}\/\d{2}/gu, '<date>'], [/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/gu, '<time>'],
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<uuid>'], [/\.\d{6,}(?=\.|$)/gu, '.<n>'], [/tmp-\d+/gu, 'tmp-<n>'],
  [/^\/proc\/\d+/gu, '/proc/<pid>'], [/\/task\/\d+/gu, '/task/<tid>'],
];

/** What Codex looks for in the working directory and each directory above it. */
const WALK_MARKERS = ['.git', '.codex', '.codex-plugin/plugin.json', '.claude-plugin/plugin.json', '.cursor-plugin/plugin.json', '.agents/skills', 'AGENTS.md', 'AGENTS.override.md'];

/** `path` with the trace's own roots, the ancestors it walks and its random names replaced, so two traces compare. */
export function normalizeTracePath(path: string, roots: TraceRoots): string {
  const named: [string, string][] = [[roots.codexHome, '$CODEX_HOME'], [roots.work, '$WORK'], [roots.home, '$HOME'], [roots.base, '$BASE'],
    [roots.codexPackage, '$CODEX_PACKAGE'], [roots.node, '$NODE']];
  for (const [root, name] of named) if (path === root || path.startsWith(`${root}/`)) return replaceRandom(name + path.slice(root.length));
  const ancestor = (directory: string) => [roots.base, roots.codexPackage].some((root) => directory === '/' || root.startsWith(`${directory}/`));
  if (ancestor(path)) return '<ancestor>';
  const marker = WALK_MARKERS.find((name) => path.endsWith(`/${name}`) && ancestor(path.slice(0, -name.length - 1) || '/'));
  return marker ? `<ancestor>/${marker}` : replaceRandom(path);
}
const replaceRandom = (path: string) => RANDOM.reduce((current, [pattern, name]) => current.replace(pattern, name), path);

const PROBE = 'an installed-Codex probe: a working directory that is or lies in a plugin package gets none of its MCP servers started';
/** A confined launch's `PATH` links, matched literally. */
const LAUNCH_LINK = new RegExp(`^${LAUNCH_BIN.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}/`, 'u');
const STATE = 'Codex\'s own state (threads, logs, goals, memories, queue, sessions, snapshots, locks, scratch), which holds no credential it reads';
export const TRACE_RULES: readonly Rule[] = [
  [/^\$CODEX_HOME\/auth\.json$/u, 'credential store', 'Codex\'s login under the file store', 'site:auth.json (file store)'],
  [/^\$CODEX_HOME\/\.credentials\.json$/u, 'credential store', 'MCP OAuth tokens under the file store', 'site:.credentials.json (MCP OAuth file store)'],
  [/^\$CODEX_HOME\/\.env$/u, 'credential store', 'variables Codex sets in its own environment as it starts, refusing CODEX_* names (source line codex-rs/arg0/src/lib.rs:276)', 'site:CODEX_HOME/.env'],
  [/^\$CODEX_HOME\/environments\.toml$/u, 'credential store', 'the exec-server environments Codex reads: auth_bearer_token, env and url (source line codex-rs/exec-server/src/environment_toml.rs:41)', 'site:environments.toml'],
  [/^(?:\$CODEX_HOME|\/etc\/codex|\$WORK\/\.codex|<ancestor>\/\.codex)\/(?:config|managed_config|requirements)\.toml$/u, 'credential store', 'a configuration layer config/read reports', 'config/read'],
  [/^\$CODEX_HOME\/secrets(?:\/|$)/u, 'credential store', 'Codex\'s secrets: gateway tokens and encrypted secrets', 'site:secrets/gateway_oauth.json'],
  [/^\$CODEX_HOME\/plugins\/cache(?:\/|$)/u, 'credential store', 'the plugin cache: each cached plugin\'s manifests and MCP definitions, which the plugin reader reads under the plugin site rules', 'site:plugins.*.mcpServers.*.http_headers'],
  [/^\$HOME\/roles\/[^/]+\.toml$/u, 'credential store', 'a declared role\'s config_file (the scenario\'s), a configuration layer Codex gives that role\'s subagents', 'site:agents/*.toml'],
  [/^\$HOME\/\.aws(?:\/|$)/u, 'credential store', 'the AWS chain\'s profile files, token files and caches, which the AWS reader reads whole', 'site:model_providers.*.aws (static profile keys)'],
  [/^\$HOME\/bin\/gcloud$/u, 'credential store', 'the scenario\'s stand-in gcloud, which Codex runs for the gcp provider\'s token', 'site:model_providers.* (gcloud)'],
  [/^\$HOME\/bin$/u, 'not applicable', 'the scenario\'s directory first on PATH'],
  [/^\$HOME\/otel\.key$/u, 'credential store', 'the OTLP exporter\'s TLS client key, which Codex reads into its TLS identity', 'site:otel.*.*.tls.client-private-key'],
  [/^\$HOME\/otel\.pem$/u, 'ordinary', 'the OTLP exporter\'s TLS client certificate: public'],
  [/\.(?:codex|claude|cursor)-plugin\/plugin\.json$/u, 'not applicable', PROBE],
  [/(?:^|\/)hooks\.json$/u, 'ordinary', 'hook definitions: commands and MCP tool calls, with no credential field (source: codex-rs/config/src/hook_config.rs)'],
  [/^(?:\/etc\/codex|\$CODEX_HOME|\$WORK\/\.codex|<ancestor>\/\.codex)\/agents(?:\/|$)/u, 'credential store', 'agent role files: each *.toml under a layer\'s agents folder is a configuration layer Codex gives the subagents of its role, which config/read does not report (source: codex-rs/agent-roles/src/loader.rs:78)', 'site:agents/*.toml'],
  [/^(?:\/etc\/codex|\$CODEX_HOME)\/(?:rules|skills)(?:\/|$)|\/\.agents(?:\/skills)?$/u, 'ordinary', 'rules and skills: instructions, scripts and skill metadata, no credential store'],
  [/^(?:\$WORK|<ancestor>)\/\.codex$/u, 'ordinary', 'a project\'s configuration directory, whose config.toml is a layer config/read reports'],
  [/\/AGENTS(?:\.override)?\.md$/u, 'ordinary', 'project instructions'],
  [/(?:^|\/)\.git$/u, 'ordinary', 'a repository marker Codex looks for from the working directory up'],
  [/^\$CODEX_HOME\/(?:installation_id|models_cache\.json|\.sandbox_migration|version\.json)$/u, 'ordinary', 'an install id, model catalog cache or migration marker'],
  [/^\$CODEX_HOME\/(?:sessions|archived_sessions|shell_snapshots|thread-writer-locks|mcp-oauth-locks|tmp|\.tmp|memories)(?:\/|$)|^\$CODEX_HOME\/\.tmp<random>$/u, 'not applicable', STATE],
  [/^\$CODEX_HOME\/[a-z_]+?(?:_v\d+)?_\d+\.sqlite(?:-journal|-shm|-wal)?$/u, 'not applicable', STATE],
  [/^(?:\$CODEX_HOME|\$HOME|\$WORK|\$BASE|<ancestor>)$/u, 'not applicable', 'the trace\'s throwaway home and working directory, and the directories above them'],
  [/^\$HOME\/\.launch-tmp-<random>(?:\/|$)/u, 'not applicable', 'the launch\'s own temporary directory in its throwaway home'],
  [LAUNCH_LINK, 'not applicable', 'the launch\'s PATH links to the programs its bound install runs'],
  [/^\$CODEX_PACKAGE(?:\/|$)|^\$NODE$/u, 'not applicable', 'Codex\'s own install, and the Node that serves the trace\'s MCP server'],
  [/^\/(?:proc|sys|dev)\//u, 'not applicable', 'kernel and device state'],
  [/^\/etc\/(?:passwd|group|os-release|localtime|_rjem_malloc\.conf|hosts|resolv\.conf|nsswitch\.conf|host\.conf|gai\.conf)$|^\/etc$|^\/etc\/codex$/u, 'not applicable', 'system configuration: the user record, OS release, time zone, allocator and name resolution'],
  [/^(?:\/usr(?:\/local)?(?:\/lib|\/share|\/etc)?|\/var|\/etc)\/(?:ssl|openssl|pki|certs|ca-certificates)(?:\/(?!private(?:\/|$))[^/]+)*(?<!\.key)$|^\/usr\/local\/share\/(?:CARootCertificates|ca-bundle|ca-certificates|cacert|cert|certs|tls-ca-bundle)\.(?:pem|crt)$/u,
    'ordinary', 'a CA trust store Codex looks for in a system certificate location: public certificates'],
  [/^(?:\/usr(?:\/local)?)?\/s?bin(?:\/[A-Za-z0-9._+-]+)?$|^\/usr(?:\/local)?$|^\/usr\/(?:local\/)?share$/u, 'not applicable', 'a program Codex looks up on PATH, or a directory on it'],
  [/^\/(?:Applications|Library|nix|opt|run)(?:\/|$)/u, 'not applicable', 'a directory Codex probes for programs installed on other systems'],
];
export const PROGRAM_RULES: readonly Rule[] = [
  [/^\$CODEX_PACKAGE\//u, 'not applicable', 'Codex itself'],
  [new RegExp(`${LAUNCH_LINK.source}codex$`, 'u'), 'not applicable', 'Codex itself, run as the launch\'s PATH link to its binary'],
  [/\/(?:sh|bash|zsh)$/u, 'not applicable', 'the shell Codex snapshots, which evaluates the user\'s startup files, and the one the AWS chain runs a profile\'s credential_process in, whose output stays untraced'],
  [/\/bwrap$/u, 'not applicable', 'bubblewrap, which Codex runs once to check that the sandbox works'],
  [/\/getconf$/u, 'not applicable', 'getconf, which Codex runs for a system value'],
  [/\/git$/u, 'not applicable', 'git, which Codex runs to sync its public curated plugins and read the repository (its origin without userinfo, by probe)'],
  [/^\$NODE$/u, 'not applicable', 'the trace\'s stdio MCP server'],
  [/^\$HOME\/bin\/gcloud$/u, 'credential store', 'the scenario\'s stand-in gcloud, which Codex runs for the gcp provider\'s token', 'site:model_providers.* (gcloud)'],
];
const CREDENTIAL_SHAPED = /auth|token|secret|cred|key|passw|\.env|\.pem$|\.aws|gcloud|keyring|oauth/iu;

/** Each traced path and program, normalized and classified. */
export function classifyCodexTrace(files: readonly string[], programs: readonly string[], roots: TraceRoots) {
  const normalized = (list: readonly string[]) => [...new Set(list.map((path) => normalizeTracePath(path, roots)))].sort();
  return classifyCodexTracePaths(normalized(files), normalized(programs));
}

/** Each normalized path and program, classified; a credential-shaped one, or a program, no rule covers is unclassified. */
export function classifyCodexTracePaths(files: readonly string[], programs: readonly string[]) {
  const unclassified: string[] = [];
  const classify = (item: string, rules: readonly Rule[], strict: boolean): SweepEntry => {
    const rule = rules.find(([pattern]) => pattern.test(item));
    if (rule) return { class: rule[1], evidence: rule[2], ...(rule[3] ? { learnedBy: rule[3] } : {}) };
    if (strict || CREDENTIAL_SHAPED.test(item)) unclassified.push(item);
    return { class: 'not applicable', evidence: 'rule: a path whose name holds no credential term, outside every store' };
  };
  return {
    files: Object.fromEntries(files.map((path) => [path, classify(path, TRACE_RULES, false)])),
    programs: Object.fromEntries(programs.map((path) => [path, classify(path, PROGRAM_RULES, true)])),
    unclassified,
  };
}
