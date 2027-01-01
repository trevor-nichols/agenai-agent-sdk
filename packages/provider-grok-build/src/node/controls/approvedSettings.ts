// ------------------------------------------------------------------------------------------------
//                approvedSettings.ts - Host-approved Grok TOML and exclusive session projection
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ControlError } from '@agen-ai/provider-kit';
import { snapshotControlData } from '@agen-ai/provider-kit/node';
import { parse } from 'smol-toml';

import { isGrokBuildAutoCompactThreshold } from '../../controlTypes.js';
import { captureSources, sourceProfile, validSources, type GrokBuildSources } from './nativeSources.js';
import { validInstructions, type GrokBuildInstructions } from './instructions.js';

/** One host-owned set of native web preferences. Domain lists stay out of receipts. */
interface WebSettings {
  /** User profile disable_web_search. Independent of the combined CLI switch. */
  readonly disableWebSearch?: boolean;
  readonly webFetch?: boolean;
  readonly searchAllowedDomains?: readonly string[];
  readonly searchExcludedDomains?: readonly string[];
  readonly fetchAllowedDomains?: readonly string[];
}

export interface GrokBuildApprovedSettings {
  readonly profile?: {
    readonly disabledPlugins?: readonly [];
    readonly autoCompactThresholdPercent?: number;
    readonly webSettings?: WebSettings;
    /** Pin one private Markdown source. Discovery and the Trial must each confirm it. */
    readonly instructionFiles?: GrokBuildInstructions;
    /** Private native sources, including explicit authorization for discovery. */
    readonly nativeSources?: GrokBuildSources;
  };
  readonly project?: { readonly disabledPlugins: readonly [] };
}

function onlyKeys(value: unknown, allowed: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every(key => allowed.includes(key));
}

function emptyList(value: unknown) {
  return Array.isArray(value) && value.length === 0;
}

// Grok accepts up to five search allowlist entries. Keep the same small, literal
// domain format for all three inputs. An empty list can remove a restriction.
function domainList(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 5 || new Set(value).size !== value.length) return false;
  return value.every(domain => {
    if (typeof domain !== 'string' || domain.length > 253) return false;
    const labels = domain.split('.');
    return labels.length > 1 && /^[a-z]{2,63}$/u.test(labels.at(-1)!)
      && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label));
  });
}

function validWebSettings(web: WebSettings) {
  if (!onlyKeys(web, ['disableWebSearch', 'webFetch', 'searchAllowedDomains', 'searchExcludedDomains', 'fetchAllowedDomains'])) return false;
  const { disableWebSearch, webFetch, searchAllowedDomains, searchExcludedDomains, fetchAllowedDomains } = web;
  return (disableWebSearch === undefined || typeof disableWebSearch === 'boolean')
    && (webFetch === undefined || typeof webFetch === 'boolean')
    && !(disableWebSearch && (searchAllowedDomains || searchExcludedDomains))
    && !(searchAllowedDomains && searchExcludedDomains)
    && !(fetchAllowedDomains && webFetch === false)
    && [searchAllowedDomains, searchExcludedDomains, fetchAllowedDomains].every(list => list === undefined || domainList(list));
}

/** Compare parsed TOML to this exact shape. No general configuration passthrough. */
function webProfile(web: WebSettings) {
  const { disableWebSearch, webFetch, searchAllowedDomains, searchExcludedDomains, fetchAllowedDomains } = web;
  const toolset = {
    ...(searchAllowedDomains && { web_search: { allowed_domains: searchAllowedDomains } }),
    ...(searchExcludedDomains && { web_search: { excluded_domains: searchExcludedDomains } }),
    ...(fetchAllowedDomains && { web_fetch: { allowed_domains: fetchAllowedDomains } }),
  };
  return {
    ...(disableWebSearch !== undefined && { disable_web_search: disableWebSearch }),
    ...(webFetch !== undefined && { features: { web_fetch: webFetch } }),
    ...(Object.keys(toolset).length && { toolset }),
  };
}

/** Capture the application grant once. It cannot be widened by the instance definition or selection. */
export function snapshotGrokBuildSettings(input: { readonly approvedSettings?: GrokBuildApprovedSettings }) {
  if (!('approvedSettings' in input)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(input, 'approvedSettings');
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Expected owned Grok settings.');
  const data: GrokBuildApprovedSettings = snapshotControlData(descriptor.value);
  const profile = data?.profile;
  const project = data?.project;
  if (!onlyKeys(data, ['profile', 'project'])
    || (profile !== undefined && (!onlyKeys(profile, ['disabledPlugins', 'autoCompactThresholdPercent', 'webSettings', 'instructionFiles', 'nativeSources'])
      || (profile.webSettings !== undefined && !validWebSettings(profile.webSettings))
      || (profile.nativeSources !== undefined && !validSources(profile.nativeSources))
      || (profile.instructionFiles !== undefined && !validInstructions(profile.instructionFiles))
      || (profile.disabledPlugins !== undefined && !emptyList(profile.disabledPlugins))
      || (profile.autoCompactThresholdPercent !== undefined && !isGrokBuildAutoCompactThreshold(profile.autoCompactThresholdPercent))))
    || (project !== undefined && (!onlyKeys(project, ['disabledPlugins']) || !emptyList(project.disabledPlugins)))) {
    throw new TypeError('Invalid approved Grok settings.');
  }
  return data;
}

export function grokBuildSettingsPaths(cwd: string, home: string, grokHome: string) {
  const profile = join(grokHome, 'config.toml');
  const policy = new Set<string>();
  for (const dir of [grokHome, join(home, '.grok'), '/etc/grok']) {
    policy.add(join(dir, 'managed_config.toml'));
    policy.add(join(dir, 'requirements.toml'));
  }
  const projects: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    projects.push(join(dir, '.grok', 'config.toml'));
    if (dirname(dir) === dir) break;
  }
  return { profile, policy, projects };
}

// ------------------------------------------------------------------------------------------------
//                Owned source evidence
// ------------------------------------------------------------------------------------------------

const MAX_CONFIG_BYTES = 64 * 1024;

function requireSource(condition: boolean): asserts condition {
  if (!condition) throw new ControlError('denied', 'discover');
}

function entry(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function privateMode(stat: BigIntStats, mode: bigint) {
  const uid = process.geteuid?.();
  return uid !== undefined && stat.uid === BigInt(uid) && (stat.mode & 0o7777n) === mode;
}

function ownedDirectory(path: string) {
  const stat = entry(path);
  requireSource(!!stat && stat.isDirectory() && realpathSync.native(path) === path && privateMode(stat, 0o700n));
  return { dev: stat.dev, ino: stat.ino };
}

function fileIdentity(stat: BigIntStats) {
  requireSource(stat.isFile() && stat.nlink === 1n);
  return { dev: stat.dev, ino: stat.ino, size: stat.size, changed: stat.ctimeNs };
}

function ownedFile(stat: BigIntStats) {
  requireSource(privateMode(stat, 0o600n) && stat.size <= MAX_CONFIG_BYTES);
  return fileIdentity(stat);
}

function digest(data: Uint8Array) {
  return createHash('sha256').update(data).digest('hex');
}

/** A missing file can authorize creation of the threshold alone. Never synthesize plugin settings. */
function readLayer(path: string, home: string, layer: GrokBuildApprovedSettings['profile'], validate: boolean) {
  if (!layer) return emptySource(path);
  const stat = entry(path);
  const threshold = layer.autoCompactThresholdPercent;
  if (!stat) {
    requireSource(Object.keys(layer).length === 1 && threshold !== undefined);
    return undefined;
  }
  const identity = ownedFile(stat);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireSource(isDeepStrictEqual(identity, ownedFile(fstatSync(fd, { bigint: true }))));
    const data = Buffer.alloc(Number(stat.size) + 1);
    const size = readSync(fd, data);
    requireSource(size === Number(stat.size)
      && isDeepStrictEqual(identity, ownedFile(fstatSync(fd, { bigint: true })))
      && isDeepStrictEqual(identity, ownedFile(lstatSync(path, { bigint: true }))));
    const bytes = data.subarray(0, size);
    // Parse once. Every later read must match the exact approved or newly written bytes.
    if (validate) {
      const toml = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes), { integersAsBigInt: true, maxDepth: layer.nativeSources ? 8 : 4 });
      requireSource(isDeepStrictEqual(toml, {
        ...(layer.webSettings && webProfile(layer.webSettings)),
        ...(layer.instructionFiles && { paths: { extra_rule_dirs: [dirname(layer.instructionFiles.file)] } }),
        ...sourceProfile(home, layer.nativeSources, layer.disabledPlugins),
        ...(threshold !== undefined && { session: { auto_compact_threshold_percent: BigInt(threshold) } }),
      }));
    }
    return { ...identity, digest: digest(bytes) };
  } finally { closeSync(fd); }
}

function emptySource(path: string) {
  const dir = entry(dirname(path));
  requireSource(!dir || dir.isDirectory());
  const stat = entry(path);
  requireSource(!stat || stat.size === 0n);
  return stat && fileIdentity(stat);
}

/** A personal profile may not exist yet. Bind the nearest existing directory,
 * following aliases without opening any files in the profile. */
function globalDirectory(path: string) {
  requireSource(isAbsolute(path) && !path.split(sep).includes('..'));
  let anchor = resolve(path);
  while (!entry(anchor)) {
    requireSource(dirname(anchor) !== anchor);
    anchor = dirname(anchor);
  }
  const real = realpathSync.native(anchor);
  const stat = entry(real);
  requireSource(!!stat && stat.isDirectory());
  return { path, anchor, target: join(real, relative(anchor, path)), dev: stat.dev, ino: stat.ino };
}

/** A private home may contain sibling work and state directories. Neither state tree can contain the workspace. */
function checkIsolation(cwd: string, home: string, grokHome: string) {
  const inside = (path: string, root: string) => root === sep || path === root || path.startsWith(root + sep);
  const roots = [cwd, home, grokHome];
  const generic = new Set(['/', '/etc/grok', '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', realpathSync.native(tmpdir())]);
  requireSource(!roots.some(path => generic.has(path)));
  requireSource(!inside(home, cwd) && !inside(home, grokHome));
  for (const state of [grokHome, join(home, '.grok')]) {
    requireSource(!inside(cwd, state) && !inside(state, cwd));
  }
  // Private subdirectories of a personal home are valid, but global profile
  // trees must be disjoint in both directions, even through a symlink.
  const personal = [...new Set([userInfo().homedir, homedir()])].map(globalDirectory);
  const profiles = personal.map(dir => globalDirectory(join(dir.path, '.grok')));
  if (process.env.GROK_HOME !== undefined) profiles.push(globalDirectory(process.env.GROK_HOME));
  for (const root of roots) {
    requireSource(!personal.some(dir => dir.target === root));
    for (const dir of profiles) {
      requireSource(!inside(root, dir.target) && !inside(dir.target, root) && !inside(resolve(dir.path), root));
    }
  }
  return { personal, profiles };
}

export function bindApprovedGrokBuildSettings(
  cwd: string, home: string, grokHome: string, grant: GrokBuildApprovedSettings, isolatedLaunch = false,
) {
  // Only the read-only empty plugin list can use the ordinary source checks.
  // A threshold grant can create a profile, even at zero and with updates enabled.
  const isolated = isolatedLaunch || Object.keys(grant.profile ?? {}).some(key => key !== 'disabledPlugins');
  const { profile, policy, projects } = grokBuildSettingsPaths(cwd, home, grokHome);
  const project = projects[0]!;
  const fallback = join(home, '.grok', 'config.toml');
  // With HOME/work and HOME/.grok the empty profile is also an ancestor source.
  // Never allow a grant or a later threshold write to populate this shared path.
  const emptyAncestor = isolated && !grant.profile && profile === fallback && projects.slice(1).includes(profile);
  requireSource(!!constants.O_NOFOLLOW && grokHome !== cwd && (!projects.includes(profile) || emptyAncestor) && grokHome !== '/etc/grok');
  for (const personal of new Set([userInfo().homedir, homedir()])) {
    requireSource(grokHome !== personal && grokHome !== join(personal, '.grok') && !(grant.project && cwd === personal));
  }
  if (fallback !== profile && fallback !== project) policy.add(fallback);
  for (const dir of new Set([grokHome, join(home, '.grok')])) {
    policy.add(join(dir, 'managed_config.sig.json'));
    policy.add(join(dir, 'staged', 'managed_config_refresh.json'));
  }
  const other = [...policy, ...projects.slice(1)];
  function capture(validate: boolean) {
    return {
      isolation: isolated && checkIsolation(cwd, home, grokHome),
      home: isolated && ownedDirectory(home),
      workspace: isolated && ownedDirectory(cwd),
      fallback: isolated && fallback !== profile && entry(dirname(fallback)) && ownedDirectory(dirname(fallback)),
      profileDirectory: ownedDirectory(grokHome),
      projectDirectory: grant.project && ownedDirectory(dirname(project)),
      sources: grant.profile?.nativeSources && captureSources(grant.profile.nativeSources, home, cwd, grokHome),
      profile: readLayer(profile, home, grant.profile, validate),
      project: readLayer(project, home, grant.project, validate),
      other: other.map(emptySource),
    };
  }
  let baseline = capture(true);
  function check() {
    requireSource(isDeepStrictEqual(capture(false), baseline));
  }

  // Unified Grok can create HOME/.grok at startup even when GROK_HOME is separate.
  // Only in the verified private HOME, reserve that empty directory ourselves so a
  // new directory cannot silently become a trusted source after discovery starts.
  if (isolated && fallback !== profile && !baseline.fallback) {
    check();
    mkdirSync(dirname(fallback), { mode: 0o700 });
    baseline = { ...baseline, fallback: ownedDirectory(dirname(fallback)) };
    check();
  }

  /** Keep the existing grant and every other identity fixed while binding this single owned file. */
  function activate(threshold: number) {
    requireSource(isGrokBuildAutoCompactThreshold(threshold) && threshold === grant.profile?.autoCompactThresholdPercent);
    check();
    if (baseline.profile) return;
    const bytes = Buffer.from(`[session]\nauto_compact_threshold_percent = ${threshold}\n`);
    const fd = openSync(profile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const created = ownedFile(fstatSync(fd, { bigint: true }));
      requireSource(created.size === 0n && isDeepStrictEqual(ownedDirectory(grokHome), baseline.profileDirectory)
        && isDeepStrictEqual(created, ownedFile(lstatSync(profile, { bigint: true }))));
      writeFileSync(fd, bytes);
      const written = ownedFile(fstatSync(fd, { bigint: true }));
      const expected = { ...baseline, profile: { ...written, digest: digest(bytes) } };
      requireSource(isDeepStrictEqual(capture(false), expected));
      baseline = expected;
    } finally { closeSync(fd); }
  }
  return { check, activate };
}
