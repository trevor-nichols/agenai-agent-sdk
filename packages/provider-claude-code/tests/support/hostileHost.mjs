// ------------------------------------------------------------------------------------------------
//                hostileHost.mjs - One host condition, in a process of its own: the instance's parsed documents against the parser
// ------------------------------------------------------------------------------------------------
// Run by tests/configurationReadHosts.test.ts as `node tests/support/hostileHost.mjs <part> <condition> <corpus.json> <home> [<order>]`,
// each part in a process of its own (a host can break Node itself, which ends the process): plain JavaScript over the package's
// built modules (dist), which no transpiler's helpers touch once the host changes. The corpus and the home are ready before the
// condition changes the host. An order says when the host is changed: `steady` throughout; `to-clean` for a text's first read
// (or the warming runs) and clean after; `to-changed` clean first and changed after; the toggled conditions for a second read only.
// - `corpus`: for every text, the instance's three reads are held to the uncached parser's under the same host (errors, prototypes,
//   own keys in order, attributes, values, spellings and the host's accessor calls), with what the instance kept while changed.
// - `cached`, `uncached`: the cross-scope reader and guard, with the instance's documents or without, on the pass before Claude
//   starts, a replay with the report and a later pass: what each failed to learn or mask, its error, the unreadable callbacks.
// - `transition`: the readers' reads recorded clean, then replayed with an instance warmed under the order's first host, against
//   the uncached replay (and a new instance) under its second; what the warmed instance kept while changed.
// - `reproduction`: the review's: the user settings replayed under a setter at 1 on Array.prototype's parent with a new instance,
//   then the pass before Claude starts replayed clean without an instance, with that one and with a new one.
// The worker's own records are null-prototype objects, `Map`s and arrays made by spread or `Array.from`, so the host reaches none
// of them. It prints one JSON line once the host is restored.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { claudeCodeReadJson } from '../../dist/node/configurationReads.js';
import { claudeCodeReportedCredentials } from '../../dist/node/configuredCredentials.js';
import { createClaudeCodeCredentialGuard } from '../../dist/node/credentials.js';
import { credentialFieldSpelling, parseCredentialJson } from '../../dist/node/credentialSpellings.js';
import { claudeCodeLearnedText } from '../../dist/node/credentialVariables.js';
import { claudeCodeFileRecord } from '../../dist/node/fileAccess.js';
import { ClaudeCodeParsedJson } from '../../dist/node/parsedJson.js';

const [part, condition = 'stock', corpus, root, order = 'steady'] = process.argv.slice(2);
const texts = part === 'corpus' ? JSON.parse(readFileSync(corpus, 'utf8')) : [];
const bare = (fields) => Object.assign(Object.create(null), fields);
const host = bare({ calls: 0 });
const NAMES = ['get', 'set', 'value', 'writable', 'enumerable', 'configurable'];
/** Every property name the walk, its records, the instance and the iterator results read or write, `key` aside. */
const FIELDS = ['array', 'owner', 'outer', 'index', 'text', 'offsets', 'length', 'children', 'spellings', 'parent', 'depth', 'record',
  'next', 'done', 'value', 'size', 'documents', 'input', 'groups', 'lastIndex'];
const MATCHES = Object.getPrototypeOf(''.matchAll(/x/gu));
const DEFAULT = 'test-value-0380-project-default';
const WRITTEN = '\\u0074\\u0065\\u0073\\u0074-value-123456789';
const FORMS = bare({ decoded: 'test-value-123456789', written: WRITTEN, escaped: JSON.stringify(WRITTEN).slice(1, -1) });
// Paths are joined before the host changes: an index on Array.prototype breaks `path.join` itself.
const vault = join(root, 'plugins', 'vault');
const [claude, managed, cwd] = [join(root, '.claude'), join(root, 'managed'), join(root, 'work', 'near')];
const settings = join(claude, 'settings.json');
const report = { servers: [{ name: 'svc', status: 'connected', scope: 'project', config: { type: 'stdio', command: 'near-mcp' } },
  { name: 'plugin:vault:svc', status: 'connected', scope: 'dynamic', source: 'plugin', config: { type: 'stdio', command: 'vault-mcp' } }] };

/** What a condition adds to the host; returns how to take it away. */
function install(kind) {
  const added = new Map();
  let restore = () => undefined;
  const define = (target, key, descriptor) => {
    Object.defineProperty(target, key, bare({ ...descriptor, configurable: true }));
    added.set(target, [...added.get(target) ?? [], key]);
  };
  const counted = () => { host.calls += 1; };
  const accessor = () => bare({ get: () => { host.calls += 1; return undefined; }, set: counted });
  const method = (make) => bare({ value: make, writable: true });
  const named = (list, make) => { for (let at = 0; at < list.length; at += 1) define(Object.prototype, list[at], make()); };
  const [, place, index, form] = /^index-(object|array)-(\d+)-(readonly|setter)$/u.exec(kind) ?? [];
  const [, parentIndex] = /^array-parent-index-(\d+)-setter$/u.exec(kind) ?? [];
  if (kind === 'freeze-object') Object.freeze(Object.prototype);
  if (kind === 'freeze-array') Object.freeze(Array.prototype);
  if (kind === 'descriptor-accessors' || kind === 'toggled-names' || kind === 'toggled') named(NAMES, accessor);
  if (kind === 'descriptor-methods') named(NAMES, () => method(counted));
  if (place) define(place === 'object' ? Object.prototype : Array.prototype, index, form === 'readonly' ? bare({ value: 'host', writable: false }) : bare({ set: counted }));
  if (kind === 'toggled') for (const target of [Object.prototype, Array.prototype]) for (const at of ['0', '127']) define(target, at, bare({ set: counted }));
  if (parentIndex) {
    const parent = Object.create(Object.prototype);
    Object.defineProperty(parent, parentIndex, bare({ set: counted, configurable: true }));
    Object.setPrototypeOf(Array.prototype, parent);
    restore = () => Object.setPrototypeOf(Array.prototype, Object.prototype);
  }
  if (kind === 'object-iterator') define(Object.prototype, Symbol.iterator, method(function () { host.calls += 1; return [][Symbol.iterator](); }));
  if (kind === 'object-key') define(Object.prototype, 'key', accessor());
  if (kind === 'iterator-return') define(Object.prototype, 'return', method(() => { host.calls += 1; return bare({}); }));
  if (kind === 'regexp-iterator') define(MATCHES, Symbol.iterator, method(function () { host.calls += 1; return [][Symbol.iterator](); }));
  if (kind === 'field-accessors') named(FIELDS, accessor);
  return () => { restore(); added.forEach((keys, target) => { for (let at = 0; at < keys.length; at += 1) delete target[keys[at]]; }); };
}

/** Where `actual` first differs from `expected`, another parse of the same text; undefined if nowhere. */
function difference(actual, expected) {
  let pending = bare({ one: actual, other: expected, at: '$', next: undefined });
  const spelled = (owner, key) => {
    const spelling = credentialFieldSpelling(owner, key);
    return spelling ? `${spelling.text}|${Array.from(spelling.offsets, String).join(',')}` : '';
  };
  while (pending) {
    const { one, other, at } = pending;
    pending = pending.next;
    if (one === null || typeof one !== 'object' || other === null || typeof other !== 'object') {
      if (!Object.is(one, other)) return `${at}: ${String(one)} against ${String(other)}`;
      continue;
    }
    if (one === other) return `${at}: one object shared`;
    if (Object.getPrototypeOf(one) !== Object.getPrototypeOf(other)) return `${at}: prototype`;
    if (Object.isExtensible(one) !== Object.isExtensible(other)) return `${at}: extensibility`;
    const mine = Reflect.ownKeys(one);
    const theirs = Reflect.ownKeys(other);
    if (mine.length !== theirs.length) return `${at}: ${mine.length} own keys against ${theirs.length}`;
    for (let index = 0; index < mine.length; index += 1) {
      const key = mine[index];
      if (key !== theirs[index]) return `${at}: own key ${String(key)} against ${String(theirs[index])}`;
      const a = Object.getOwnPropertyDescriptor(one, key);
      const b = Object.getOwnPropertyDescriptor(other, key);
      if (a.writable !== b.writable || a.enumerable !== b.enumerable || a.configurable !== b.configurable || Object.hasOwn(a, 'get') !== Object.hasOwn(b, 'get')) {
        return `${at}.${String(key)}: attributes`;
      }
      if (typeof key === 'string' && spelled(one, key) !== spelled(other, key)) return `${at}.${key}: spelling`;
      pending = bare({ one: a.value, other: b.value, at: `${at}.${String(key)}`, next: pending });
    }
  }
  return undefined;
}

const read = (parse) => {
  const before = host.calls;
  try {
    const value = parse();
    return bare({ value, error: undefined, calls: host.calls - before });
  } catch (error) {
    return bare({ value: undefined, error: `${error.name}: ${error.message}`, calls: host.calls - before });
  }
};
const compared = (memo, fresh) => (memo.error !== fresh.error ? `error ${memo.error} against ${fresh.error}`
  : memo.error ? undefined : difference(memo.value, fresh.value));

const toggled = condition === 'toggled' || condition === 'toggled-names';
const PHASES = bare({ steady: ['changed', 'changed', 'changed'], 'to-clean': ['changed', 'clean', 'clean'], 'to-changed': ['clean', 'changed', 'changed'] });
/** The corpus, each text read three times through the instance and the parser, each read under its phase's host. */
function corpusReads() {
  const phases = toggled ? ['clean', 'changed', 'clean'] : PHASES[order];
  const memo = new ClaudeCodeParsedJson();
  let [mismatches, calls, comparisons, stored, firstChanged] = [[], [], 0, 0, 0];
  for (let at = 0; at < texts.length; at += 1) {
    const text = texts[at];
    for (let index = 0; index < 3; index += 1) {
      const changed = phases[index] === 'changed';
      const undo = changed ? install(condition) : () => undefined;
      const held = memo.held().documents;
      const fresh = read(() => parseCredentialJson(text));
      const mine = read(() => memo.parse(text));
      const grew = memo.held().documents > held;
      undo();
      comparisons += 1;
      if (changed && index === 0) firstChanged += 1;
      if (changed && grew) stored += 1;
      const found = compared(mine, fresh);
      if (found && mismatches.length < 5) mismatches = [...mismatches, `${phases[index]} read ${index + 1} of ${text.slice(0, 50)}: ${found}`];
      if (mine.calls !== fresh.calls && calls.length < 5) calls = [...calls, `${phases[index]} read ${index + 1} of ${text.slice(0, 50)}: ${mine.calls} host calls against ${fresh.calls}`];
    }
  }
  return { texts: texts.length, compared: comparisons, mismatches, calls, stored, firstChanged };
}

const place = (parsed, onUnreadable) => ({ env: { HOME: root, CLAUDE_CONFIG_DIR: claude, CLAUDE_CODE_MANAGED_SETTINGS_PATH: managed },
  cwd, plugins: [['vault', vault]], onUnreadable, ...parsed ? { parsed } : {} });
/** What a run's values fail to learn or mask: the plugin root and the project's default (unless `token` only) and the settings token in each form. */
function lacking(values, token) {
  const learned = new Set(values.map(claudeCodeLearnedText));
  const guard = createClaudeCodeCredentialGuard([], { always: true });
  guard.learn(values);
  const masked = (text) => guard.redact(`said ${text} and westward`) === 'said [REDACTED] and westward';
  const roots = token ? [] : [['the plugin root', vault], ['the default', DEFAULT]].filter((entry) => !learned.has(entry[1]) || !masked(entry[1])).map((entry) => entry[0]);
  return [...roots, ...Object.keys(FORMS).filter((form) => !masked(FORMS[form])).map((form) => `the token ${form}`)];
}
/** One run judged: what it lacks, or its error; and its unreadable callbacks. */
async function judged(run, token = false) {
  let unreadable = 0;
  try {
    return bare({ lacking: lacking(await run(() => { unreadable += 1; }), token), unreadable });
  } catch (error) {
    return bare({ lacking: [`${error.name}: ${error.message}`], unreadable });
  }
}

/** The cross-scope reader on the pass before Claude starts, a replay with the report and a later pass, each judged. */
async function steady(cached) {
  const parsed = cached ? new ClaudeCodeParsedJson() : undefined;
  const record = claudeCodeFileRecord();
  const steps = [
    ['before start', (unreadable) => record.record(() => claudeCodeReportedCredentials({}, { ...place(parsed, unreadable), beforeStart: true }))],
    ['replay', async (unreadable) => (await record.replay(() => claudeCodeReportedCredentials(report, place(parsed, unreadable)))).flat()],
    ['later pass', (unreadable) => record.record(() => claudeCodeReportedCredentials(report, place(parsed, unreadable)))],
  ];
  let [missed, unreadable] = [[], 0];
  for (let index = 0; index < steps.length; index += 1) {
    const undo = toggled && index === 1 ? install(condition) : () => undefined;
    const result = await judged(steps[index][1]);
    undo();
    unreadable += result.unreadable;
    if (result.lacking.length > 0) missed = [...missed, `${steps[index][0]}: ${result.lacking.join('; ')}`];
  }
  return bare({ missed, unreadable });
}

/** Both readers' replays with `parsed`: the pass before Claude starts and the run with the report. */
const replays = (record, parsed) => judged(async (unreadable) => [
  ...(await record.replay(() => claudeCodeReportedCredentials({}, { ...place(parsed, unreadable), beforeStart: true }))).flat(),
  ...(await record.replay(() => claudeCodeReportedCredentials(report, place(parsed, unreadable)))).flat()]);
async function transition() {
  const record = claudeCodeFileRecord();
  await record.record(() => claudeCodeReportedCredentials({}, { ...place(undefined, undefined), beforeStart: true }));
  await record.record(() => claudeCodeReportedCredentials(report, place(undefined, undefined)));
  const warmed = new ClaudeCodeParsedJson();
  if (order === 'to-clean') {
    const remove = install(condition);
    await replays(record, warmed).finally(remove);
    const kept = warmed.held().documents;
    return bare({ uncached: await replays(record, undefined), warmed: await replays(record, warmed), fresh: await replays(record, new ClaudeCodeParsedJson()), kept });
  }
  await replays(record, warmed);
  const remove = install(condition);
  const result = bare({ uncached: await replays(record, undefined), warmed: await replays(record, warmed) });
  remove();
  return result;
}

async function reproduction() {
  const record = claudeCodeFileRecord();
  await record.record(() => claudeCodeReadJson(settings, place(undefined, undefined)));
  const warmed = new ClaudeCodeParsedJson();
  const remove = install('array-parent-index-1-setter');
  await record.replay(() => claudeCodeReadJson(settings, place(warmed, undefined))).finally(remove);
  const [calls, kept] = [host.calls, warmed.held()];
  const clean = (parsed) => judged(async (unreadable) => (await record.replay(() => claudeCodeReportedCredentials({}, { ...place(parsed, unreadable), beforeStart: true }))).flat(), true);
  return bare({ calls, kept: { ...kept }, uncached: await clean(undefined), warmed: await clean(warmed), fresh: await clean(new ClaudeCodeParsedJson()) });
}

const READERS = bare({ corpus: async () => corpusReads(), cached: () => steady(true), uncached: () => steady(false), transition, reproduction });
const remove = part === 'cached' || part === 'uncached' ? (toggled ? () => undefined : install(condition)) : () => undefined;
const result = await READERS[part]();
remove();
process.stdout.write(`${JSON.stringify(result)}\n`);
