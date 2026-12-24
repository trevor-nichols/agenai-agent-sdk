// ------------------------------------------------------------------------------------------------
//                journal.ts - Private per-generation checkpoints and Linux process exclusion
// ------------------------------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod/v4';
import { parseSandboxRecoveryRecord } from '@agen-ai/sandbox';
import { digest } from '../../recovery/identity.js';
import { DockerAccountError } from './contracts.js';

const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const uuid = z.uuidv4();
const check = z.strictObject({
  operation: uuid, mode: z.enum(['initialize', 'empty', 'ready']),
  container: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});
const schema = z.strictObject({
  version: z.literal(1), binding: hash,
  state: z.enum(['pending', 'creating', 'active', 'ready', 'needs_verification', 'signed_out', 'removing', 'removed']),
  fingerprint: hash.optional(), identity: hash.optional(),
  check: check.optional(), leaseId: uuid.optional(),
  purpose: z.enum(['login', 'verify', 'work', 'logout']).optional(),
  recovery: z.unknown().transform((value) => parseSandboxRecoveryRecord(value)).optional(),
  // Private, positive evidence from the closed original owner. A v3 create intent alone remains uncertain.
  undispatched: z.array(z.string()).min(1).optional(),
}).refine((record) => {
  const { state, purpose, fingerprint, identity, recovery } = record;
  if (record.undispatched) {
    const intents = new Set(recovery?.resources.filter(({ identity }) => identity.kind === 'creating').map(({ name }) => name));
    if (!record.undispatched.every((name) => intents.delete(name))) return false;
  }
  if (state === 'active') return Boolean(record.leaseId && fingerprint && purpose && (purpose === 'login' ? !identity : identity)
    && !(record.check && recovery));
  if (purpose || record.leaseId || record.check || recovery) return false;
  if (state === 'pending' || state === 'creating' || state === 'removed') return !fingerprint && !identity;
  return Boolean(fingerprint && (identity || state === 'signed_out' || state === 'removing'));
});

export type Entry = z.output<typeof schema>;

const unavailable = () => new DockerAccountError('unavailable');
const maximumBytes = 64 * 1024;

async function openDirectory(path: string) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw unavailable();
  const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat({ bigint: true });
    if (Number(stat.uid) !== process.geteuid?.() || Number(stat.mode & 0o7777n) !== 0o700) throw unavailable();
    return { file, identity: [String(stat.dev), String(stat.ino)] };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function read(path: string, binding: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximumBytes
      || stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== 0o600) throw unavailable();
    const record = schema.parse(JSON.parse(await file.readFile('utf8')));
    if (record.binding !== binding) throw unavailable();
    return record;
  } finally {
    await file.close();
  }
}

export class Journal {
  private open = true;
  private writing?: Promise<void>;

  constructor(private readonly directory: FileHandle, private readonly path: string, private entry: Entry) {}

  get current(): Readonly<Entry> { return this.entry; }

  /** Evidence belongs only to the recorded create intents and must be retired with them. */
  saveRecovery(recovery: Entry['recovery'], undispatched?: string[]): Promise<void> {
    return this.save({ ...this.entry, recovery, undispatched });
  }

  /** A reserved name that was never dispatched must still be checked for conflicts before cleanup. */
  get cleanupRecord(): Entry['recovery'] {
    const { recovery, undispatched } = this.entry;
    if (!recovery || !undispatched) return recovery;
    return parseSandboxRecoveryRecord({ ...recovery, resources: recovery.resources.map((resource) =>
      undispatched.includes(resource.name) ? { ...resource, identity: { kind: 'planned' } } : resource) });
  }

  async close(): Promise<void> {
    this.open = false;
    await this.writing;
  }

  async save(next: Omit<Entry, 'binding' | 'version'>): Promise<void> {
    if (!this.open || this.writing) throw unavailable();
    this.writing = this.persist(next);
    try { await this.writing; }
    finally { this.writing = undefined; }
  }

  private async persist(next: Omit<Entry, 'binding' | 'version'>) {
    const updated = schema.parse({ ...next, binding: this.entry.binding, version: 1 });
    const bytes = Buffer.from(JSON.stringify(updated));
    if (bytes.length > maximumBytes) throw unavailable();
    const temporary = this.path + '.' + randomUUID();
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.path);
      await this.directory.sync();
      this.entry = updated;
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }
}

/** Linux flock applies to the shared open file description. The controller keeps that descriptor
 * through settlement. The kernel closes it even on SIGKILL. Never unlink the directory to steal a lock. */
function lock(directory: FileHandle): void {
  const result = spawnSync('/usr/bin/flock', ['--nonblock', '--conflict-exit-code', '80', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', directory.fd], env: {}, timeout: 5000,
  });
  if (result.status === 80) throw new DockerAccountError('busy');
  if (result.status !== 0) throw unavailable();
}

export async function withJournal<T>(root: string, authority: string, reference: string, create: boolean,
  operation: (journal: Journal) => Promise<T>): Promise<T> {
  if (process.platform !== 'linux' || !uuid.safeParse(reference).success) throw unavailable();
  const installation = await openDirectory(root);
  try {
    const key = digest([installation.identity, authority, reference]).slice(7);
    const path = join(root, key);
    if (create) {
      await mkdir(path, { mode: 0o700 });
      await installation.file.sync();
    }
    const generation = await openDirectory(path);
    try {
      lock(generation.file);
      const binding = digest([key, generation.identity]);
      const target = join(path, 'account.json');
      const entry: Entry = create ? { binding, version: 1, state: 'pending' } : await read(target, binding);
      const journal = new Journal(generation.file, target, entry);
      try {
        if (create) await journal.save({ state: 'pending' });
        return await operation(journal);
      } finally {
        await journal.close();
      }
    } finally {
      await generation.file.close();
    }
  } finally {
    await installation.file.close();
  }
}
