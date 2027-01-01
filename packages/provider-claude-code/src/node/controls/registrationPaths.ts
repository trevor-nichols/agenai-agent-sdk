// ------------------------------------------------------------------------------------------------
//                registrationPaths.ts - Physical identity and content of approved Claude inputs
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  accessSync, closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type BigIntStats,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { registerClaudeCodeFileSettings, registerClaudeCodePluginText } from './registrationContent.js';
import type { ClaudeCodeApprovedSources } from './registrationTypes.js';

export interface ClaudeCodeSourcePaths {
  readonly workingDirectory: string;
  readonly configDir: string;
  readonly home: string;
}

// The lease is rechecked synchronously before dispatch. Limit the total plugin work as well as individual reads.
const MAX_FILES = 256;
const MAX_PLUGIN_DEPTH = 8;
const MAX_PLUGIN_BYTES = 1024 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;

function requireSource(value: boolean): asserts value {
  if (!value) throw new TypeError();
}

function owned(stat: BigIntStats) {
  const uid = process.geteuid?.();
  return uid !== undefined && stat.uid === BigInt(uid) && (stat.mode & 0o022n) === 0n;
}

function directory(path: string, privateRoot = false) {
  const stat = lstatSync(path, { bigint: true });
  requireSource(stat.isDirectory() && owned(stat) && realpathSync.native(path) === path);
  if (privateRoot) requireSource((stat.mode & 0o7777n) === 0o700n);
  // The CLI is allowed to add session, memory and plan state without replacing the directory.
  return { dev: stat.dev, ino: stat.ino };
}

function fileIdentity(stat: BigIntStats) {
  requireSource(stat.isFile());
  return { dev: stat.dev, ino: stat.ino, size: stat.size, changed: stat.ctimeNs, mode: stat.mode };
}

function commandIdentity(path: string) {
  const target = realpathSync.native(path);
  // Some hosts expose the system bin directory at /bin as well as /usr/bin.
  requireSource(target === path || (path.startsWith('/bin/') && target === '/usr' + path));
  const stat = lstatSync(target, { bigint: true });
  requireSource((owned(stat) || stat.uid === 0n) && !(stat.mode & 0o022n));
  accessSync(path, constants.X_OK);
  return { target, ...fileIdentity(stat) };
}

function readText(path: string) {
  const stat = lstatSync(path, { bigint: true });
  const identity = fileIdentity(stat);
  requireSource(owned(stat) && stat.nlink === 1n && stat.size <= MAX_TEXT_BYTES
    && realpathSync.native(path) === path && !!constants.O_NOFOLLOW);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireSource(isDeepStrictEqual(fileIdentity(fstatSync(fd, { bigint: true })), identity));
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    const count = readSync(fd, bytes);
    requireSource(count === Number(stat.size)
      && isDeepStrictEqual(fileIdentity(fstatSync(fd, { bigint: true })), identity)
      && isDeepStrictEqual(fileIdentity(lstatSync(path, { bigint: true })), identity));
    const data = bytes.subarray(0, count);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    requireSource(!text.includes('\0'));
    return { text, evidence: { ...identity, digest: createHash('sha256').update(data).digest('hex') } };
  } finally { closeSync(fd); }
}

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

function privateDirectories(sources: ClaudeCodeApprovedSources, paths: ClaudeCodeSourcePaths) {
  if (!sources.plugins && !sources.autoMemoryDirectory && !sources.plansDirectory) return [];
  const { workingDirectory, configDir, home } = paths;
  const reserved = [workingDirectory, configDir, home, homedir(), userInfo().homedir];
  const roots = [...(sources.plugins ?? []), sources.autoMemoryDirectory]
    .filter((value): value is string => value !== undefined);
  const identities = roots.map((root, index) => {
    requireSource(!reserved.some(path => contains(root, path)) && !contains(workingDirectory, root));
    requireSource(!roots.slice(0, index).some(other => contains(root, other) || contains(other, root)));
    return directory(root, true);
  });
  const plans = sources.plansDirectory;
  if (plans !== undefined) {
    // Claude silently falls back to personal plans for an external path or a POSIX path containing a backslash.
    const local = relative(workingDirectory, plans);
    requireSource(local !== '' && contains(workingDirectory, plans) && (sep !== '/' || !plans.includes('\\')));
    requireSource(!local.split(sep).some(part => /^\.(?:claude|git)$/iu.test(part)) && !contains(configDir, plans));
    requireSource(!reserved.some(path => contains(plans, path)
      || (path !== workingDirectory && contains(workingDirectory, path) && contains(path, plans))));
    identities.push(directory(plans, true));
  }
  return identities;
}

function pluginEvidence(plugins: readonly string[], initial: boolean) {
  const names = new Set<string>();
  const entries = new Map<string, ReturnType<typeof directory> | ReturnType<typeof readText>['evidence']>();
  let bytes = 0;
  function inspect(root: string, prefix: string, depth: number) {
    requireSource(depth <= MAX_PLUGIN_DEPTH);
    const path = join(root, prefix);
    const dir = opendirSync(path);
    try {
      for (let child = dir.readSync(); child; child = dir.readSync()) {
        requireSource(entries.size < MAX_FILES && !child.name.includes('\uFFFD'));
        const file = join(path, child.name);
        const name = prefix ? prefix + '/' + child.name : child.name;
        if (child.isDirectory()) {
          requireSource(name === '.claude-plugin' || /^(?:commands|agents|skills)(?:\/[\w.-]+)*$/u.test(name));
          entries.set(file, directory(file));
          inspect(root, name, depth + 1);
          continue;
        }
        requireSource(child.isFile());
        const { text, evidence } = readText(file);
        bytes += Number(evidence.size);
        requireSource(bytes <= MAX_PLUGIN_BYTES && !(evidence.mode & 0o111n));
        const plugin = initial ? registerClaudeCodePluginText(name, text) : undefined;
        if (plugin !== undefined) {
          requireSource(!names.has(plugin));
          names.add(plugin);
        }
        entries.set(file, evidence);
      }
    } finally { dir.closeSync(); }
  }
  for (const plugin of plugins) inspect(plugin, '', 0);
  if (initial) requireSource(names.size === plugins.length);
  return entries;
}

/** Parse only the original content. Later checks compare raw byte digests and filesystem identities. */
export function captureClaudeCodeSources(sources: ClaudeCodeApprovedSources, paths: ClaudeCodeSourcePaths, initial: boolean) {
  const { workingDirectory, configDir, home } = paths;
  const roots = [directory(workingDirectory), directory(configDir), directory(home), ...privateDirectories(sources, paths)];
  const project = join(workingDirectory, '.claude');
  const files = sources.settingFiles;
  if (files?.project || files?.local) roots.push(directory(project));
  const layers = { user: join(configDir, 'settings.json'), project: join(project, 'settings.json'), local: join(project, 'settings.local.json') };
  const writers = new Set(Object.keys(sources.settings ?? {}));
  const approvedLayers = new Map<string, ReturnType<typeof registerClaudeCodeFileSettings>>();
  const settings = [];
  for (const layer of ['user', 'project', 'local'] as const) {
    const digest = files?.[layer];
    if (digest === undefined) continue;
    const { text, evidence } = readText(layers[layer]);
    requireSource(evidence.digest === digest);
    if (initial) approvedLayers.set(layer + 'Settings', registerClaudeCodeFileSettings(text, writers));
    settings.push(evidence);
  }
  const commands = new Set(Object.values(sources.mcpServers ?? {}).map(server => server.command));
  for (const groups of Object.values(sources.settings?.hooks ?? {})) {
    for (const group of groups) for (const hook of group.hooks) commands.add(hook.command);
  }
  return {
    approvedLayers,
    evidence: { roots, settings, plugins: pluginEvidence(sources.plugins ?? [], initial), commands: [...commands].map(commandIdentity) },
  };
}
