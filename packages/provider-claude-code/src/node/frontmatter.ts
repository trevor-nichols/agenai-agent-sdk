// ------------------------------------------------------------------------------------------------
//                frontmatter.ts - What skills, agents and commands declare in their frontmatter (checklist 6)
// ------------------------------------------------------------------------------------------------
// Claude Code reads a skill's, an agent's or a command's frontmatter as YAML: a hook it declares is
// registered when the skill or agent runs, and an agent's own MCP server connects when the agent does,
// its headers expanded then. Claude parses it with Bun's own YAML parser (`Bun.YAML.parse`, retried
// after its own quoting repair), which Node lacks; the package carries no YAML parser, so it finds each
// file where Claude does, cuts the frontmatter as Claude does, and reports one that declares an HTTP
// hook or an MCP server of its own untraced. Claude reads them from the managed, user and project
// `.claude` directories (the working directory's and each above it, up to its repository's root, short
// of the home directory), from each plugin (its own directories, the paths its manifest names, and a
// skill at its root when it names none), and from the skills of each `.claude` directory below the
// working directory, which it discovers as it changes files there (short of gitignored ones; the
// provider skips only what the root `.gitignore` names plainly, and a walk past its bound is untraced).

import { dirname, join, resolve } from 'node:path';

import {
  claudeCodeConfigurationRoot, claudeCodeManagedDirectory, claudeCodeReadJson, claudeCodeReadText, type ClaudeCodeConfigurationPlace,
} from './configurationFiles.js';
import { claudeCodeDirectoryEntries, claudeCodeEntryKind, claudeCodePathKind } from './configurationReads.js';
import { isNativeRecord, nativeRecord } from './sdk/contracts.js';

/** Claude's (`qc`): a leading byte-order mark dropped, and from an opening `---` line to the next `---` anywhere. */
const FRONTMATTER = /^---\s*\n([\s\S]*?)---\s*\n?/u;
const MARKDOWN = /\.md$/iu;
/** A key as YAML may write it: at a line's start or in a flow mapping, plain or quoted. */
const key = (name: string) => new RegExp(`(?:^|[\\s{,?])["']?${name}["']?\\s*:`, 'mu');
const [HOOKS, SERVERS, SERVER_FIELDS] = [key('hooks'), key('mcpServers'), key('(?:command|url|headers|headersHelper|env)')];
const [DEPTH, DIRECTORIES] = [32, 4096];

const exists = async (path: string) => (await claudeCodePathKind(path)) !== undefined;
const paths = (root: string, declared: unknown) =>
  [declared ?? []].flat().filter((entry): entry is string => typeof entry === 'string').map((entry) => join(root, entry));

/** Each Markdown file at a path Claude walks for agents and commands: a file is itself, and a link is followed to what it names. */
async function markdown(path: string, budget = { directories: DIRECTORIES }, depth = 0): Promise<string[]> {
  if (depth >= DEPTH || --budget.directories < 0) return [];
  const listed = await claudeCodeDirectoryEntries(path);
  if (listed === 'ENOTDIR') return MARKDOWN.test(path) ? [path] : [];
  const entries = typeof listed === 'string' ? [] : listed;
  const found = await Promise.all(entries.map(async (entry) => {
    const kind = await claudeCodeEntryKind(path, entry);
    if (kind === 'directory') return markdown(join(path, entry.name), budget, depth + 1);
    return kind === 'file' && MARKDOWN.test(entry.name) ? [join(path, entry.name)] : [];
  }));
  return found.flat();
}

/** Each `<name>/SKILL.md` of a skills directory. */
const skillsBelow = async (path: string) => {
  const listed = await claudeCodeDirectoryEntries(path);
  return (typeof listed === 'string' ? [] : listed).map((entry) => join(path, entry.name, 'SKILL.md'));
};

/** A plugin's skills directory: its own `SKILL.md`, else each directory's in it. */
async function skills(path: string): Promise<string[]> {
  return await exists(join(path, 'SKILL.md')) ? [join(path, 'SKILL.md')] : skillsBelow(path);
}

/** A `.claude` directory's (or a plugin's own) agents, commands and skills: a `.claude` skill is always one directory below. */
async function definitions(root: string, plugin: boolean): Promise<string[]> {
  const own = plugin ? skills : skillsBelow;
  return [...await markdown(join(root, 'agents')), ...await markdown(join(root, 'commands')), ...await own(join(root, 'skills'))];
}

/** A plugin's definitions beyond its own directories: the paths its manifest names, a command written inline, a skill at its root. */
async function pluginDefinitions(root: string, place: ClaudeCodeConfigurationPlace): Promise<Readonly<{ files: string[]; inline: string[] }>> {
  const manifest = await claudeCodeReadJson(join(root, '.claude-plugin', 'plugin.json'), place) ?? {};
  const commands = isNativeRecord(manifest.commands) ? Object.values(manifest.commands).map(nativeRecord) : [];
  const files = await Promise.all([
    ...[...paths(root, manifest.agents), ...paths(root, manifest.commands), ...commands.flatMap((command) => paths(root, command.source))]
      .map((path) => markdown(path)),
    ...paths(root, manifest.skills).map(skills),
    !manifest.skills && !await exists(join(root, 'skills')) ? Promise.resolve([join(root, 'SKILL.md')]) : Promise.resolve([]),
  ]);
  return { files: files.flat(), inline: commands.flatMap((command) => (typeof command.content === 'string' ? [command.content] : [])) };
}

/** Whether a definition's frontmatter declares an HTTP hook, or an MCP server of its own (rather than one named by its name). */
function untraced(text: string): boolean {
  const own = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const frontmatter = own.indexOf('---', 3) < 0 ? '' : FRONTMATTER.exec(own)?.[1] ?? '';
  return (HOOKS.test(frontmatter) && /\bhttp\b/u.test(frontmatter)) || (SERVERS.test(frontmatter) && SERVER_FIELDS.test(frontmatter));
}

/** The `.claude` directories of the working directory and each one above it, to its repository's root, short of the home directory. */
async function projectRoots(cwd: string, home: string | undefined): Promise<string[]> {
  const found: string[] = [];
  for (let at = resolve(cwd); at !== home; at = dirname(at)) {
    found.push(join(at, '.claude'));
    if (dirname(at) === at || await exists(join(at, '.git'))) break;
  }
  return found;
}

/** The directory names the root `.gitignore` writes plainly (none when it negates any pattern, which a plain reading cannot follow). */
async function ignored(cwd: string, place: ClaudeCodeConfigurationPlace): Promise<ReadonlySet<string>> {
  const lines = (await claudeCodeReadText(join(cwd, '.gitignore'), place) ?? '').split(/\r?\n/u).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  if (lines.some((line) => line.startsWith('!'))) return new Set();
  return new Set(lines.map((line) => line.replace(/^\/|\/$/gu, '')).filter((name) => /^[^/*?[\]\\]+$/u.test(name)));
}

/** Every `.claude` directory below `path` (not `path`'s own); undefined past the walk's bound. */
async function nestedRoots(path: string, skip: ReadonlySet<string>, budget = { directories: DIRECTORIES }, depth = 0): Promise<string[] | undefined> {
  if (depth >= DEPTH || --budget.directories < 0) return undefined;
  const listed = await claudeCodeDirectoryEntries(path);
  const entries = typeof listed === 'string' ? [] : listed;
  const directories = (await Promise.all(entries.map(async (entry) => ((await claudeCodeEntryKind(path, entry)) === 'directory' ? [entry] : [])))).flat();
  const below = await Promise.all(directories.filter((entry) => entry.name !== '.git' && !(depth === 0 && skip.has(entry.name)))
    .map((entry) => (entry.name === '.claude' ? (depth > 0 ? [join(path, entry.name)] : []) : nestedRoots(join(path, entry.name), skip, budget, depth + 1))));
  return below.some((found) => found === undefined) ? undefined : below.flat() as string[];
}

/** Whether a skill, agent or command Claude Code may load declares, in its frontmatter, what the provider cannot trace. */
export async function claudeCodeFrontmatterUntraced(place: ClaudeCodeConfigurationPlace): Promise<boolean> {
  const root = claudeCodeConfigurationRoot(place);
  const cwd = place.cwd && resolve(place.cwd);
  const nested = cwd ? await nestedRoots(cwd, await ignored(cwd, place)) : [];
  if (nested === undefined) return true;
  const roots = [join(claudeCodeManagedDirectory(place), '.claude'), ...root ? [root] : [],
    ...cwd ? await projectRoots(cwd, place.env.HOME && resolve(place.env.HOME)) : []];
  const pluginRoots = [...place.plugins ?? []].map(([, root]) => root);
  const plugins = await Promise.all(pluginRoots.map((path) => pluginDefinitions(path, place)));
  if (plugins.some(({ inline }) => inline.some(untraced))) return true;
  const own = await Promise.all([...roots.map((path) => definitions(path, false)), ...pluginRoots.map((path) => definitions(path, true)),
    ...nested.map((path) => skillsBelow(join(path, 'skills')))]);
  for (const file of [...own.flat(), ...plugins.flatMap(({ files }) => files)]) {
    if (untraced(await claudeCodeReadText(file, place) ?? '')) return true;
  }
  return false;
}
