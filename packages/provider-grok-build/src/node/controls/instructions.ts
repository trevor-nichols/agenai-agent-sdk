// ------------------------------------------------------------------------------------------------
//                instructions.ts - Bind one private Grok rule to its freshly saved primary context
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync, type BigIntStats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ControlError } from '@agen-ai/provider-kit';
import { snapshotControlData } from '@agen-ai/provider-kit/node';

import { isGrokBuildReservationId } from '../../controlTypes.js';
import { recordGrokBuildValue } from '../nativeShape.js';

export interface GrokBuildInstructions {
  readonly file: string;
  readonly sha256: string;
}

const MAX_RULE_BYTES = 64 * 1024;
const MAX_CONTEXT_BYTES = 1024 * 1024;
const MAX_SESSIONS = 1024;

class MissingContext extends Error {}

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error();
}

function grant(value: unknown): GrokBuildInstructions {
  const approved = recordGrokBuildValue(snapshotControlData(value));
  const { file, sha256 } = approved;
  requireMatch(Object.keys(approved).length === 2 && Object.hasOwn(approved, 'file') && Object.hasOwn(approved, 'sha256')
    && typeof file === 'string' && isAbsolute(file) && resolve(file) === file && !/[\\\p{Cc}]/u.test(file)
    && /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/u.test(basename(file)) && !basename(file).includes('..')
    && typeof sha256 === 'string' && /^[a-f0-9]{64}$/u.test(sha256));
  return { file, sha256 };
}

export function validInstructions(value: unknown): value is GrokBuildInstructions {
  try { grant(value); return true; }
  catch { return false; }
}

function identity(stat: BigIntStats) {
  const uid = process.geteuid?.();
  requireMatch(uid !== undefined && stat.uid === BigInt(uid) && !(stat.mode & 0o7022n));
  return { dev: stat.dev, ino: stat.ino, created: stat.birthtimeNs };
}

export function directory(path: string, exclusive = false) {
  const stat = lstatSync(path, { bigint: true });
  requireMatch(stat.isDirectory() && realpathSync.native(path) === path
    && (!exclusive || (stat.mode & 0o777n) === 0o700n));
  return identity(stat);
}

export function readFile(path: string, limit: number, exclusive = false, executable = false) {
  function pin(stat: BigIntStats) {
    requireMatch(stat.isFile() && stat.nlink === 1n && stat.size > 0n && stat.size <= BigInt(limit)
      && (!exclusive || (stat.mode & 0o777n) === (executable ? 0o700n : 0o600n)));
    return { ...identity(stat), changed: stat.ctimeNs, size: stat.size };
  }
  const original = pin(lstatSync(path, { bigint: true }));
  requireMatch(constants.O_NOFOLLOW && realpathSync.native(path) === path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireMatch(isDeepStrictEqual(original, pin(fstatSync(fd, { bigint: true }))));
    const buffer = Buffer.alloc(Number(original.size) + 1);
    const count = readSync(fd, buffer);
    requireMatch(count === Number(original.size)
      && isDeepStrictEqual(original, pin(fstatSync(fd, { bigint: true })))
      && isDeepStrictEqual(original, pin(lstatSync(path, { bigint: true }))));
    const bytes = buffer.subarray(0, count);
    return {
      stamp: { ...original, sha256: createHash('sha256').update(bytes).digest('hex') },
      text: executable ? '' : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    };
  } finally { closeSync(fd); }
}

function captureRule(approved: GrokBuildInstructions, cwd: string, home: string, grokHome: string) {
  const root = dirname(approved.file);
  for (const path of [cwd, grokHome, join(home, '.grok'), join(home, '.agents'), join(home, '.claude')]) {
    requireMatch(root !== path && !root.startsWith(path + sep) && !path.startsWith(root + sep));
    requireMatch(!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink());
  }
  const scope = () => ({
    root: directory(root, true), home: directory(home, true), cwd: directory(cwd, true), profile: directory(grokHome, true),
    changed: lstatSync(root, { bigint: true }).ctimeNs,
  });
  const initial = scope();
  const entries = opendirSync(root);
  try {
    requireMatch(entries.readSync()?.name === basename(approved.file) && !entries.readSync());
  } finally { entries.closeSync(); }
  const rule = readFile(approved.file, MAX_RULE_BYTES, true);
  // Native rule extraction strips leading whitespace and YAML frontmatter. Require exact bytes.
  requireMatch(rule.stamp.sha256 === approved.sha256 && !/^(?:\s|---)/u.test(rule.text) && !rule.text.includes('\0')
    && isDeepStrictEqual(initial, scope()));
  return { ...rule, scope: initial };
}

// ------------------------------------------------------------------------------------------------
//                Native session storage - Only the exact percent-encoded work directory is eligible
// ------------------------------------------------------------------------------------------------

function priorSessions(bucket: string, reservationId?: string) {
  const prior = new Set<string>();
  const priorInodes = new Set<bigint>();
  const sessions = dirname(bucket);
  const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  const parent = exists(sessions) ? directory(sessions) : undefined;
  const before = parent && exists(bucket) ? directory(bucket) : undefined;
  if (before) {
    const changed = lstatSync(bucket, { bigint: true }).ctimeNs;
    const entries = opendirSync(bucket);
    try {
      for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
        const name = entry.name.toLowerCase();
        requireMatch(prior.size < MAX_SESSIONS && !prior.has(name) && !entry.isSymbolicLink());
        prior.add(name);
        if (entry.isDirectory()) priorInodes.add(lstatSync(join(bucket, entry.name), { bigint: true }).ino);
      }
    } finally { entries.closeSync(); }
    requireMatch(changed === lstatSync(bucket, { bigint: true }).ctimeNs && isDeepStrictEqual(before, directory(bucket)));
  }
  // A caller reservation must be vacant before Grok can start or claim cleanup ownership.
  if (reservationId !== undefined) {
    requireMatch(isGrokBuildReservationId(reservationId) && !prior.has(reservationId)
      && !exists(join(bucket, reservationId)));
  }
  return (sessionId: string) => {
    requireMatch(isGrokBuildReservationId(sessionId) && !prior.has(sessionId)
      && (reservationId === undefined || reservationId === sessionId));
    const current = directory(sessions);
    requireMatch(!parent || isDeepStrictEqual(parent, current));
    const workspace = directory(bucket);
    requireMatch(!before || isDeepStrictEqual(before, workspace));
    const session = directory(join(bucket, sessionId));
    requireMatch(!priorInodes.has(session.ino));
    return { current, workspace, session };
  };
}

/** Count property tokens before accepting parsed JSON. Duplicate keys can hide conflicting evidence. */
function readContext(text: string, sessionId: string, cwd: string, file: string, content: string) {
  let keys = 0;
  const context = recordGrokBuildValue(JSON.parse(text, (_, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) keys += Object.keys(value).length;
    return value;
  }));
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/gu)) if (token[1]) keys--;
  requireMatch(keys === 0);
  const entries = context.agents_md_files;
  if (context.version === undefined || context.audience === undefined || context.working_directory === undefined
    || entries === undefined) throw new MissingContext();
  requireMatch(context.version === 1 && context.audience === 'primary' && context.working_directory === cwd
    && (context.session_id === undefined || context.session_id === sessionId)
    && (context.sessionId === undefined || context.sessionId === sessionId)
    && Array.isArray(entries) && entries.length === 1);
  const rule = recordGrokBuildValue(entries[0]);
  if (rule.file_path === undefined || rule.content === undefined || rule.source === undefined) throw new MissingContext();
  requireMatch(rule.file_path === file && rule.content === content && rule.source === 'configured'
    && (rule.file_name === undefined || rule.file_name === basename(file)));
}

export function bindInstructions(input: GrokBuildInstructions, cwd: string, home: string, grokHome: string) {
  let approved: GrokBuildInstructions;
  let baseline: ReturnType<typeof captureRule>;
  let encoded: string;
  try {
    approved = grant(input);
    baseline = captureRule(approved, cwd, home, grokHome);
    encoded = encodeURIComponent(cwd).replace(/[!'()*]/gu, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  } catch { throw new ControlError('unavailable', 'discover', 'instructionFiles'); }
  // Longer names are hashed and need a separate .cwd sidecar. Never guess the bucket.
  if (encoded.length > 255) throw new ControlError('unsupported', 'discover', 'instructionFiles');
  const bucket = join(grokHome, 'sessions', encoded);

  function check() {
    try { requireMatch(isDeepStrictEqual(baseline, captureRule(approved, cwd, home, grokHome))); }
    catch { throw new ControlError('stale', 'open', 'instructionFiles'); }
  }

  function begin(reservationId?: string) {
    check();
    let scope: ReturnType<typeof priorSessions>;
    try { scope = priorSessions(bucket, reservationId); }
    catch { throw new ControlError('stale', 'open', 'instructionFiles'); }
    let consumed = false;
    return (sessionId: string) => {
      if (consumed) throw new ControlError('reused', 'open', 'instructionFiles');
      consumed = true;
      function capture(phase: 'open' | 'send') {
        check();
        try {
          const roots = scope(sessionId);
          const context = readFile(join(bucket, sessionId, 'prompt_context.json'), MAX_CONTEXT_BYTES);
          requireMatch(isDeepStrictEqual(roots, scope(sessionId)));
          // Later checks compare the identity and digest of these exact validated bytes.
          if (phase === 'open') readContext(context.text, sessionId, cwd, approved.file, baseline.text);
          return { roots, stamp: context.stamp };
        } catch (error) {
          const absent = error instanceof MissingContext || (error instanceof Error && 'code' in error && error.code === 'ENOENT');
          throw new ControlError(absent ? 'incomplete' : 'mismatch', phase, 'instructionFiles');
        }
      }
      const opened = capture('open');
      return () => {
        if (!isDeepStrictEqual(opened, capture('send'))) throw new ControlError('mismatch', 'send', 'instructionFiles');
      };
    };
  }
  return { check, begin };
}
