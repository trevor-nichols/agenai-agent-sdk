// ------------------------------------------------------------------------------------------------
//                nativeSources.ts - Private native Grok source identities and exact profile shape
// ------------------------------------------------------------------------------------------------

import { lstatSync, opendirSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ControlError } from '@agen-ai/provider-kit';
import { directory, readFile } from './instructions.js';

interface NamedSource {
  readonly name: string;
  readonly sha256: string;
}

export interface GrokBuildSources {
  /** Native discovery may itself start the approved executable. */
  readonly allowDiscoveryAndTrial: true;
  readonly plugin?: {
    readonly name: string;
    readonly skills: readonly NamedSource[];
    readonly agents: readonly NamedSource[];
  };
  readonly postToolUse?: NamedSource;
  readonly stdio?: NamedSource;
}

function validName(name: unknown) {
  return typeof name === 'string' && /^[a-z][a-z0-9-]{0,47}$/u.test(name)
    && !['constructor', 'prototype'].includes(name);
}

function named(source: NamedSource) {
  return !!source && Object.keys(source).length === 2 && validName(source.name)
    && typeof source.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(source.sha256);
}

function components(entries: readonly NamedSource[]) {
  return Array.isArray(entries) && entries.length <= 8 && entries.every(named)
    && new Set(entries.map(entry => entry.name)).size === entries.length;
}

/** Called only on an immutable snapshot of plain host data. */
export function validSources(input: GrokBuildSources) {
  if (!input || input.allowDiscoveryAndTrial !== true
    || !Object.keys(input).every(key => ['allowDiscoveryAndTrial', 'plugin', 'postToolUse', 'stdio'].includes(key))) return false;
  const { plugin, postToolUse, stdio } = input;
  if (plugin !== undefined && (!plugin || Object.keys(plugin).length !== 3 || !validName(plugin.name)
    || !components(plugin.skills) || !components(plugin.agents) || !(plugin.skills.length + plugin.agents.length))) return false;
  if ((postToolUse !== undefined && !named(postToolUse)) || (stdio !== undefined && !named(stdio))) return false;
  const names = [plugin?.name, postToolUse?.name, stdio?.name].filter(Boolean);
  return names.length > 0 && names.length === new Set(names).size;
}

export function sourceRoot(home: string) {
  return join(home, 'approved-sources');
}

/** Only the exact shape is accepted. The SDK never installs a plugin or writes executable configuration. */
export function sourceProfile(home: string, sources?: GrokBuildSources, disabled?: readonly []) {
  const { plugin, postToolUse, stdio } = sources ?? {};
  const root = sourceRoot(home);
  return {
    ...((disabled || plugin) && { plugins: {
      ...(disabled && { disabled: [] }), ...(plugin && { paths: [join(root, plugin.name)] }),
    } }),
    ...(postToolUse && { hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: join(root, postToolUse.name) }] }] } }),
    ...(stdio && { mcp_servers: { [stdio.name]: { command: join(root, stdio.name) } } }),
  };
}

function requireSource(ok: unknown): asserts ok {
  if (!ok) throw new ControlError('denied', 'discover', 'nativeSources');
}

function folder(path: string, names: string[]) {
  const identity = directory(path, true);
  const changed = lstatSync(path, { bigint: true }).ctimeNs;
  const remaining = new Set(names);
  const dir = opendirSync(path);
  try {
    for (let next = dir.readSync(); next; next = dir.readSync()) {
      requireSource(!next.isSymbolicLink() && remaining.delete(next.name));
    }
  } finally { dir.closeSync(); }
  requireSource(!remaining.size && changed === lstatSync(path, { bigint: true }).ctimeNs
    && isDeepStrictEqual(identity, directory(path, true)));
  return { identity, changed };
}

function file(path: string, approved: NamedSource, executable = false) {
  const { stamp, text } = readFile(path, executable ? 1024 * 1024 : 64 * 1024, true, executable);
  requireSource(stamp.sha256 === approved.sha256);
  // Admit only a plain name and description. Settings and inline launch directives do not belong in this grant.
  if (!executable) {
    const header = /^---\nname: ([a-z][a-z0-9-]*)\ndescription: [A-Za-z0-9][A-Za-z0-9 .,()-]{0,255}\n---\n\S/u.exec(text);
    requireSource(header?.[1] === approved.name && !text.includes('\0') && !/!(?:`|\s*\n?```)/u.test(text));
  }
  return stamp;
}

/** Reject ambient discovery roots before any probe, including native compatibility sources. */
function checkAmbient(home: string, cwd: string, grokHome: string) {
  const absent = (path: string) => requireSource(!lstatSync(path, { throwIfNoEntry: false }));
  const roots = new Set([home, cwd]);
  for (let dir = dirname(cwd); ; dir = dirname(dir)) {
    roots.add(dir);
    if (dirname(dir) === dir) break;
  }
  const profiles = new Set([grokHome]);
  for (const root of roots) {
    for (const name of ['.agents', '.claude', '.codex', '.cursor', '.mcp.json', '.claude.json']) absent(join(root, name));
    profiles.add(join(root, '.grok'));
  }
  for (const profile of profiles) {
    const stat = lstatSync(profile, { throwIfNoEntry: false });
    if (!stat) continue;
    requireSource(stat.isDirectory());
    for (const name of ['hooks', 'hooks-paths', 'plugins', 'installed-plugins', 'agents', 'skills', 'server-skills',
      'disabled-hooks', 'commands', '.mcp.json', 'mcp.json', 'marketplaces']) absent(join(profile, name));
  }
}

export function captureSources(sources: GrokBuildSources, home: string, cwd: string, grokHome: string) {
  const { plugin, postToolUse, stdio } = sources;
  const root = sourceRoot(home);
  requireSource(![cwd, grokHome].some(path => path === root || path.startsWith(root + sep) || root.startsWith(path + sep)));
  if (postToolUse || stdio) requireSource(/^\/[A-Za-z0-9/._-]+$/u.test(root));
  checkAmbient(home, cwd, grokHome);
  const files = [postToolUse, stdio].filter((entry): entry is NamedSource => !!entry);
  const names = files.map(entry => entry.name);
  if (plugin) names.push(plugin.name);
  const stamps: unknown[] = [folder(root, names)];
  for (const entry of files) stamps.push(file(join(root, entry.name), entry, true));
  if (plugin) {
    const path = join(root, plugin.name);
    const folders = [...(plugin.skills.length ? ['skills'] : []), ...(plugin.agents.length ? ['agents'] : [])];
    stamps.push(folder(path, folders));
    if (plugin.skills.length) {
      const skills = join(path, 'skills');
      stamps.push(folder(skills, plugin.skills.map(skill => skill.name)));
      for (const skill of plugin.skills) {
        const dir = join(skills, skill.name);
        stamps.push(folder(dir, ['SKILL.md']), file(join(dir, 'SKILL.md'), skill));
      }
    }
    if (plugin.agents.length) {
      const agents = join(path, 'agents');
      stamps.push(folder(agents, plugin.agents.map(agent => agent.name + '.md')));
      for (const agent of plugin.agents) stamps.push(file(join(agents, agent.name + '.md'), agent));
    }
  }
  return stamps;
}
