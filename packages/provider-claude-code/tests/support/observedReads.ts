// ------------------------------------------------------------------------------------------------
//                observedReads.ts - What configuration reads observe, in order, held to what the base observes
// ------------------------------------------------------------------------------------------------
// From `observeReads` to the end of the test, every `fs.promises` call (and every call on a file handle one of them opened) waits its
// turn: one runs at a time, the next once the work the last one's result started has run (a turn of the event loop). Calls on paths
// under `root` run in the order they were made and are traced with what they found (the bytes' digest, a stat's kind and size, an
// error's code, a directory's entries, sorted by name); any other call (an ancestor's `.mcp.json`, a Linux `statfs`, whose number
// depends on where the temporary directory is) runs before them and is not traced, so the traced order is the same on every run and
// platform. Beside the calls the test notes what it sees as it happens (a pass, a classification, a learn; not what an untraced
// call's result starts) and each output released, step by step: a step is the work between two of the test's own actions, each
// taken once that work is quiet. `expectBase` holds a
// scenario's trace to the one recorded at the base (observations/<scenario>.json), parse calls aside, which no trace sees; with
// CLAUDE_CODE_OBSERVATIONS_RECORD set to a directory it writes the trace there instead.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { type Dirent } from 'node:fs';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve, sep } from 'node:path';
import type { TestContext } from 'node:test';

export type ObservedCall = Readonly<{ call: string; path: string }>;
export type ObservedStep = { action: string; observed: string[]; outputs: string[] };
type Fn = (...args: unknown[]) => Promise<unknown>;
type Outcome = { value: unknown } | { error: unknown };
type Job = ObservedCall & { traced: boolean; run: () => Promise<unknown>; settle: (outcome: Outcome) => void };

const PATH_CALLS = ['open', 'stat', 'lstat', 'readdir', 'realpath', 'readFile', 'statfs'] as const;
const HANDLE_CALLS = ['stat', 'read', 'readFile'] as const;
const OBSERVATIONS = new URL('./observations/', import.meta.url);

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex').slice(0, 12);
const named = (entry: Dirent | string) => (typeof entry === 'string' ? entry : entry.name);
const byName = (left: Dirent | string, right: Dirent | string) => (named(left) < named(right) ? -1 : named(left) > named(right) ? 1 : 0);

/**
 * What a settled call found, as the trace shows it. Bytes are shown with the root's path in them written `<root>`, as a fixture that
 * names its own files (an install path) holds it, so their length and digest are the same wherever the temporary directory is; a
 * file's size is that length too, read from the file as it is when the stat settles.
 */
function found(job: ObservedCall, value: unknown, shown: (path: string) => string): string {
  const bytes = (data: Uint8Array) => {
    const text = shown(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('latin1'));
    return `${text.length}b ${digest(Buffer.from(text, 'latin1'))}`;
  };
  if (Buffer.isBuffer(value)) return bytes(value);
  if (Array.isArray(value)) return `[${value.map((entry: Dirent | string) => named(entry) + (typeof entry !== 'string' && entry.isDirectory() ? '/' : '')).join(',')}]`;
  if (typeof value === 'string') return shown(value);
  if (value && typeof value === 'object' && 'isFile' in value) {
    const facts = value as fs.Stats;
    return facts.isFile() ? `file ${bytes(fs.readFileSync(job.path)).split(' ')[0]}` : facts.isDirectory() ? 'directory' : 'other';
  }
  if (value && typeof value === 'object' && 'bytesRead' in value) {
    const { bytesRead, buffer } = value as { bytesRead: number; buffer: Uint8Array };
    return bytes(buffer.subarray(0, bytesRead));
  }
  return job.call === 'open' ? 'opened' : 'done';
}

export async function observeReads(t: TestContext, root: string, options: Readonly<{
  /** The test's own files under `root` (a peer's traffic log), whose calls run as they are made, untraced. */
  ignore?: (path: string) => boolean;
  /** Runs once a traced call has settled, before its caller sees the result. */
  settled?: (call: ObservedCall) => void;
}> = {}) {
  const steps: ObservedStep[] = [{ action: 'start', observed: [], outputs: [] }];
  const at = () => steps.at(-1)!;
  const shown = (text: string) => text.split(root).join('<root>');
  const owned = (path: string) => path === root || path.startsWith(root + sep);
  const [outside, inside]: [Job[], Job[]] = [[], []];
  let [pumping, busy, made] = [false, false, 0];
  /** The call whose result's work is running (until the next turn of the event loop). */
  let settling: Job | undefined;
  let holding: ((call: ObservedCall) => boolean) | undefined;
  const waiters = new Set<() => void>();
  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const blocked = () => holding !== undefined && inside.length > 0 && holding(inside[0]!);
  const idle = () => !busy && outside.length === 0 && (inside.length === 0 || blocked());
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    for (let job = outside.shift() ?? (blocked() ? undefined : inside.shift()); job; job = outside.shift() ?? (blocked() ? undefined : inside.shift())) {
      busy = true;
      let outcome: Outcome;
      try {
        outcome = { value: await job.run() };
      } catch (error) {
        outcome = { error };
      }
      if (job.traced) {
        at().observed.push(`${job.call} ${shown(job.path)} ${'value' in outcome ? found(job, outcome.value, shown)
          : (outcome.error as NodeJS.ErrnoException).code ?? 'error'}`);
        options.settled?.(job);
      }
      settling = job;
      job.settle(outcome);
      await turn();
      settling = undefined;
      busy = false;
      wake();
    }
    pumping = false;
    wake();
  };
  const scheduled = (call: string, path: string, run: () => Promise<unknown>) => new Promise((resolve, reject) => {
    const traced = owned(path);
    (traced ? inside : outside).push({ call, path, traced, run, settle: (outcome) => ('value' in outcome ? resolve(outcome.value) : reject(outcome.error)) });
    if (traced) made += 1;
    wake();
    void pump();
  });

  const handles = new WeakMap<object, string>();
  const promises = fs.promises as unknown as Record<string, Fn>;
  const originals = PATH_CALLS.map((name) => [name, promises[name]!] as const);
  for (const [name, original] of originals) {
    promises[name] = function (this: unknown, ...args: unknown[]) {
      const path = typeof args[0] === 'string' ? resolve(args[0]) : '';
      if (!path || options.ignore?.(path)) return Reflect.apply(original, this, args);
      return scheduled(name, path, async () => {
        const result = await Reflect.apply(original, this, args);
        if (name === 'readdir' && Array.isArray(result)) result.sort(byName);
        if (name === 'open' && result && typeof result === 'object') {
          const handle = result as { close: Fn };
          handles.set(handle, path);
          const close = handle.close;
          handle.close = function (this: unknown, ...closeArgs: unknown[]) {
            return scheduled('handle.close', path, () => Reflect.apply(close, this, closeArgs));
          };
        }
        return result;
      });
    };
  }
  const probe = await open(new URL(import.meta.url));
  const prototype = Object.getPrototypeOf(probe) as Record<string, Fn>;
  await probe.close();
  const handleOriginals = HANDLE_CALLS.map((name) => [name, prototype[name]!] as const);
  for (const [name, original] of handleOriginals) {
    prototype[name] = function (this: object, ...args: unknown[]) {
      const path = handles.get(this);
      return path === undefined ? Reflect.apply(original, this, args) : scheduled(`handle.${name}`, path, () => Reflect.apply(original, this, args));
    };
  }
  syncBuiltinESMExports();
  t.after(() => {
    holding = undefined;
    void pump();
    for (const [name, original] of originals) promises[name] = original;
    for (const [name, original] of handleOriginals) prototype[name] = original;
    syncBuiltinESMExports();
  });

  /** Resolves once `ready` holds, rechecked as calls are made and settle. */
  const when = (ready: () => boolean, what: string, limit = 15_000) => new Promise<void>((resolve, reject) => {
    const check = () => {
      if (!ready()) return;
      clearTimeout(timer);
      waiters.delete(check);
      resolve();
    };
    const timer = setTimeout(() => {
      waiters.delete(check);
      reject(new Error(`never ${what} in step ${JSON.stringify(at().action)}: ${inside.length} waiting, ${at().observed.slice(-3).join(' | ')}`));
    }, limit);
    waiters.add(check);
    check();
  });
  return {
    steps: steps as readonly ObservedStep[],
    /** The test's next action: what follows is traced in a step of its own. */
    step: (action: string) => { steps.push({ action, observed: [], outputs: [] }); },
    /**
     * Something the test saw happen (a pass, a classification, a learn), in order with the calls; not traced while the result of a
     * call that is not traced is at work (an ancestor's absent `.mcp.json` is kept, and starts a classification, on every platform
     * as many times as it has ancestors).
     */
    note: (event: string) => { if (settling?.traced !== false) at().observed.push(shown(event)); },
    /** An output released, in the step it was released in. */
    output: (event: string) => { at().outputs.push(shown(event)); },
    /** Calls under `root` that `matches` names wait, from the first of them on, until `release()`; the calls behind it wait too. */
    hold: (matches: (call: ObservedCall) => boolean) => { holding = matches; },
    release: () => {
      holding = undefined;
      void pump();
    },
    /** Resolves once a call the hold names waits on it, nothing else running. */
    held: () => when(() => blocked() && idle(), 'held'),
    /** Resolves once a call under `root` has been made after this one: what the test's last action started has begun reading. */
    called: () => {
      const before = made;
      return when(() => made > before, 'called');
    },
    /** Resolves once no call runs and none waits but on the hold, across a whole turn of the event loop. */
    quiet: async () => {
      do await when(idle, 'quiet'); while (!await turn().then(idle));
    },
  };
}

const baseline = async (scenario: string) =>
  JSON.parse(await readFile(new URL(`${scenario}.json`, OBSERVATIONS), 'utf8')) as ObservedStep[];

/** Holds the scenario's trace to the base's. A settings-first close also requires the base's full post-settings pass. */
export async function expectBase(scenario: string, steps: readonly ObservedStep[], extraPass?: {
  action: string; slots: readonly number[];
}): Promise<void> {
  const record = process.env.CLAUDE_CODE_OBSERVATIONS_RECORD;
  if (record) {
    await mkdir(record, { recursive: true });
    await writeFile(join(record, `${scenario}.json`), `${JSON.stringify(steps, undefined, 1)}\n`);
    return;
  }
  const base = await baseline(scenario);
  if (extraPass) {
    const step = base.find(({ action }) => action === extraPass.action);
    // A rejected settings request still needs drop-ins. Use the complete shutdown pass,
    // since a successful reply with an empty source list skips the directory read.
    const pass = (await baseline('reload-closing')).find(({ action }) => action === 'Claude writes its frame');
    assert.ok(step && pass);
    assert.equal(extraPass.slots.length, pass.observed.length);
    extraPass.slots.forEach((slot, index) => step.observed.splice(slot, 0, pass.observed[index]!));
  }
  assert.deepEqual(steps, base, `${scenario}: the reads observed what the base observed`);
}
