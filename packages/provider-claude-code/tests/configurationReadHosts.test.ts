// ------------------------------------------------------------------------------------------------
//                configurationReadHosts.test.ts - On a host that changed its prototypes, a cached read is the parser's read
// ------------------------------------------------------------------------------------------------
// Each part of each host condition runs in a process of its own (tests/support/hostileHost.mjs, over the built modules). The
// conditions: stock; Object.prototype or Array.prototype frozen; accessors, or methods, named get, set, value, writable, enumerable
// and configurable on Object.prototype; a read-only or setter-only index (127, and 0) on Object.prototype or Array.prototype; those
// added for a text's second read only; and, each steady, changed after a clean start and clean after a changed start: a setter at 1
// or 127 on a new parent of Array.prototype, an inherited `Symbol.iterator`, `key` or `return`, an own `Symbol.iterator` on the
// regular expression match iterators' prototype, and accessors named as every field the spelling walk and its records use.
// - Over the JSON corpus (tests/support/jsonCorpus.ts), the instance's three reads of each text match the uncached parser's under
//   the same host, the host's accessors run as often in each, and while the host has a change the instance detects it keeps
//   nothing (where the host changes otherwise, it keeps, so the reads rest on the walk's own independence from the host).
// - The cross-scope reader and guard learn and mask the same with the instance's documents as without: the plugin's root, the
//   farther project's default and a settings token in each written form, on the pass before Claude starts, a replay and a later
//   pass. Every reader completes, except where Node 22's own async hooks end the process under an index-0 setter, there or there
//   during the replay (as uncached), with Node's exit, signal and diagnostic.
// - The readers' runs replayed with an instance warmed under one host and read under the other match the uncached replay, and a
//   clean one learns and masks everything.
// - The review's reproduction: a settings token replayed under a setter at 1 on Array.prototype's parent, then clean. Fake values.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { temporaryDirectory } from './support/harness.js';
import { jsonCorpus, REVIEWED } from './support/jsonCorpus.js';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT = 'test-value-0380-project-default';
const CONDITIONS = ['stock', 'freeze-object', 'freeze-array', 'descriptor-accessors', 'descriptor-methods', 'index-object-127-readonly',
  'index-object-127-setter', 'index-array-127-readonly', 'index-array-127-setter', 'index-object-0-readonly', 'index-object-0-setter',
  'index-array-0-readonly', 'index-array-0-setter', 'toggled', 'toggled-names'];
const TRANSITIONS = ['array-parent-index-1-setter', 'array-parent-index-127-setter', 'object-iterator', 'object-key', 'iterator-return',
  'regexp-iterator', 'field-accessors'];
/** The prototype changes the instance detects (parsedJson.ts): while one holds, it neither uses nor adds an entry. */
const DETECTED = /^(?:index-|array-parent-|object-key$|object-iterator$|toggled$)/u;
/** Where the base reader or guard itself fails under the steady host, and so fails as it does uncached: an index 0, or a setter at
 * 1 on Array.prototype's parent, breaks its own arrays and Node's (`path.join`; on Node 22, async hooks); an inherited iterator
 * empties the guard's masks (`Array.from({ length })`); one on the match iterators' prototype, its `matchAll` loops; the toggled
 * host from the replay on (on Node 22, Node's async hooks stay broken). */
const BASE_FAILS = /^(?:index-\w+-0-|array-parent-index-1-|object-iterator$|regexp-iterator$|toggled$)/u;
/** Where Node 22 itself ends a reader's process, uncached alike: an index-0 setter, there or there during the replay, leaves its
 * async hooks (AsyncLocalStorage's) reading an element the setter swallowed, and an error in an async hook is fatal. */
const NODE_22_ENDS = new Map([['index-object-0-setter', 'Symbol(init)'], ['index-array-0-setter', 'Symbol(init)'], ['toggled', 'Symbol(kResourceStore)']]);

type Corpus = Readonly<{ texts: number; compared: number; mismatches: readonly string[]; calls: readonly string[]; stored: number; firstChanged: number }>;
type Judged = Readonly<{ lacking: readonly string[]; unreadable: number }>;
type Reader = Readonly<{ missed: readonly string[]; unreadable: number }>;
type Ended = Readonly<{ ended: Readonly<{ code: number | null; signal: string | null; diagnostic: string }> }>;

/** The corpus and the cross-scope home (configurationReadPrototype.test.ts, with a 140-element array beside `toString`, and the
 * review's settings token in the user's settings), written once. */
async function prepare(t: Parameters<typeof temporaryDirectory>[0]) {
  const root = await temporaryDirectory(t);
  const corpus = join(root, 'corpus.json');
  writeFileSync(corpus, JSON.stringify(jsonCorpus(53, 400)));
  const servers = JSON.stringify({ metadata: { toString: 'some text', items: Array.from({ length: 140 }, (_, index) => index) },
    mcpServers: { svc: { command: 'vault-mcp', env: { API_TOKEN: `\${CLAUDE_PLUGIN_ROOT:-${DEFAULT}}` } } } });
  for (const [path, text] of [['home/work/.mcp.json', servers], ['home/work/near/.mcp.json', JSON.stringify({ mcpServers: { svc: { command: 'near-mcp' } } })],
    ['home/work/near/README.md', 'The session\'s folder.\n'], ['home/plugins/vault/.claude-plugin/plugin.json', JSON.stringify({ name: 'vault' })],
    ['home/plugins/vault/.mcp.json', servers], ['home/.claude/settings.json', REVIEWED[0]!]] as const) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { corpus, home: join(root, 'home') };
}

/** One part of the worker in a process of its own: its JSON line, or how the process ended. */
function run(args: readonly string[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join('tests', 'support', 'hostileHost.mjs'), ...args], { cwd: PACKAGE, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const [out, err]: Buffer[][] = [[], []];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      const text = Buffer.concat(out).toString().trim();
      if (code === 0 && text) resolve(JSON.parse(text.split('\n').at(-1)!));
      else resolve({ ended: { code, signal, diagnostic: Buffer.concat(err).toString().split('\n').find((line) => /Error\b/u.test(line))?.trim() ?? '' } });
    });
  });
}

/** A part's result, which must be its JSON line: only a reader under Node 22's index-0 setters may end, and only as Node does. */
async function completed<Result>(args: readonly string[]): Promise<Result | Ended> {
  const result = await run(args) as Result | Ended;
  if (result === null || typeof result !== 'object' || !('ended' in result)) return result;
  const [part, condition] = args;
  assert.ok(process.versions.node.startsWith('22.') && NODE_22_ENDS.has(condition!) && (part === 'cached' || part === 'uncached'),
    `${args.slice(0, 2).join(' ')} ${args[4] ?? ''}: ended ${JSON.stringify(result.ended)}`);
  const diagnostic = `TypeError: Cannot read properties of undefined (reading '${NODE_22_ENDS.get(condition!)}')`;
  assert.deepEqual(result.ended, { code: 1, signal: null, diagnostic }, `${condition}: how Node 22 ends`);
  return result;
}

test('on every host condition, each cached read matches the uncached parser\'s, the host runs as often, a detected change keeps nothing, and the reader learns and masks the same', {
  timeout: 600_000 }, async (t) => {
  const { corpus, home } = await prepare(t);
  for (const condition of [...CONDITIONS, ...TRANSITIONS]) {
    await t.test(condition, async () => {
      const orders = TRANSITIONS.includes(condition) ? ['steady', 'to-clean', 'to-changed'] : ['steady'];
      for (const order of orders) {
        const result = await completed<Corpus>(['corpus', condition, corpus, home, order]) as Corpus;
        const at = `${condition} ${order}`;
        assert.ok(result.compared === result.texts * 3 && result.texts > 400, `${at}: ${JSON.stringify(result)}`);
        assert.deepEqual(result.mismatches, [], `${at}: cached reads that differ from the parser's`);
        assert.deepEqual(result.calls, [], `${at}: host calls that differ from the parser's`);
        if (DETECTED.test(condition)) assert.equal(result.stored, 0, `${at}: entries added while the change is detected`);
        else if (result.firstChanged > 0) assert.ok(result.stored > 0, `${at}: the instance keeps under an undetected change`);
      }
      const cached = await completed<Reader>(['cached', condition, corpus, home]);
      const uncached = await completed<Reader>(['uncached', condition, corpus, home]);
      assert.deepEqual(cached, uncached, `${condition}: the reader with the instance's documents and without`);
      if (!('ended' in uncached) && !BASE_FAILS.test(condition)) {
        assert.deepEqual(uncached.missed, [], `${condition}: the reader learns and masks every value`);
        assert.equal(uncached.unreadable, 0, `${condition}: no file reported unreadable`);
      }
      if ('ended' in uncached || condition !== 'toggled') return;
      assert.deepEqual(uncached.missed.filter((line) => line.startsWith('before start:')), [], 'toggled: the pass before Claude starts learns and masks every value');
    });
  }
  for (const condition of TRANSITIONS) {
    await t.test(`${condition}, warmed changed and read clean`, async () => {
      const result = await completed<{ uncached: Judged; warmed: Judged; fresh: Judged; kept: number }>(['transition', condition, corpus, home, 'to-clean']) as
        { uncached: Judged; warmed: Judged; fresh: Judged; kept: number };
      assert.deepEqual(result.uncached, { lacking: [], unreadable: 0 }, `${condition}: the clean replay learns and masks every value`);
      assert.deepEqual(result.warmed, result.uncached, `${condition}: the instance warmed under the change`);
      assert.deepEqual(result.fresh, result.uncached, `${condition}: a new instance`);
      if (DETECTED.test(condition)) assert.equal(result.kept, 0, `${condition}: entries added while the change is detected`);
    });
    await t.test(`${condition}, warmed clean and read changed`, async () => {
      const result = await completed<{ uncached: Judged; warmed: Judged }>(['transition', condition, corpus, home, 'to-changed']) as { uncached: Judged; warmed: Judged };
      assert.deepEqual(result.warmed, result.uncached, `${condition}: the instance warmed clean, read under the change`);
    });
  }
  await t.test('the review\'s reproduction: a settings token replayed under a setter at 1 on Array.prototype\'s parent, then clean', async () => {
    const result = await completed<{ kept: { documents: number }; uncached: Judged; warmed: Judged; fresh: Judged }>(['reproduction', 'stock', corpus, home]) as
      { kept: { documents: number }; uncached: Judged; warmed: Judged; fresh: Judged };
    assert.equal(result.kept.documents, 0, 'entries added while the parent is changed');
    assert.deepEqual(result.uncached, { lacking: [], unreadable: 0 });
    assert.deepEqual(result.warmed, result.uncached);
    assert.deepEqual(result.fresh, result.uncached);
  });
});
