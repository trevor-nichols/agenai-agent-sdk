// ------------------------------------------------------------------------------------------------
//                configurationReadCost.test.ts - Reading a large plugin directory: every read as before, each text's spellings read once
// ------------------------------------------------------------------------------------------------
// Over a Claude home whose plugin directory is laid out as Claude Code writes it (tests/support/pluginHome.ts): with the instance's
// parsed documents (parsedJson.ts) a pass and its replays make exactly the file calls they make without them, and walk each text's
// tokens for its spellings (tests/support/spellingWalks.ts) once, however many reads and replays read it, so what they walk is the
// directory's own size; without them every read walks again, and what a pass and its replays walk grows with the square of the
// directory. The instance holds what its limits allow
// (text, values and spelling offsets, documents), the earliest kept leaving first, and leaves a document past the size limit as soon
// as that is known (a cached read is a fresh parse's:
// tests/configurationReadParse.test.ts). Claude Code's plugin directory listing names plugins one may install, never ones it
// loads, and is never read. Counts and ratios only; fake values only.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, relative, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';

import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';
import { recordCredentialJsonSpellings } from '../src/node/credentialSpellings.js';
import { claudeCodeFileRecord } from '../src/node/fileAccess.js';
import { ClaudeCodeParsedJson } from '../src/node/parsedJson.js';
import { temporaryDirectory } from './support/harness.js';
import { writePluginHome, type PluginHomeShape } from './support/pluginHome.js';
import { countWalks } from './support/spellingWalks.js';

const SHAPE: PluginHomeShape = { marketplaces: 3, plugins: 6, listed: 20, installs: 4, directoryBytes: 0 };

test('policy-only changes never add credential replays or classification notifications', async (t) => {
  const home = await temporaryDirectory(t);
  const policy = join(home, 'policy');
  const directory = join(policy, 'managed-settings.d');
  const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_MANAGED_SETTINGS_PATH: policy };
  const record = claudeCodeFileRecord();
  // The project walk has a separate reason to list every subdirectory of the working tree.
  const cwd = join(home, 'project');
  const read = () => claudeCodeReportedCredentials({}, { env, cwd });
  const scan = () => record.record(read);
  await mkdir(cwd);
  await mkdir(directory, { recursive: true });
  await scan();
  const size = record.size();
  let notifications = 0;
  const stop = record.listen(() => { notifications += 1; });
  try {
    for (let index = 0; index < 5; index += 1) {
      await writeFile(join(directory, 'locale.json'), JSON.stringify({ language: `fixture-${index}` }));
      await scan();
    }
  } finally {
    stop();
  }
  const versions = (await record.replay(read)).length;
  assert.deepEqual({ versions, notifications, added: record.size() - size }, { versions: 1, notifications: 0, added: 0 });
  await mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true });
  const token = 'synthetic-settings-secret-0117';
  await writeFile(join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: token } }));
  await scan();
  const replayed = await record.replay(read);
  assert.equal(replayed.length, 2);
  assert.ok(replayed.flat().map(claudeCodeLearnedText).includes(token));
});

/** Every file call on a path under `root`, as `<call> <path relative to root>`, counted. */
function countCalls(t: TestContext, root: string): Map<string, number> {
  const calls = new Map<string, number>();
  const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const originals = ['open', 'stat', 'lstat', 'readdir', 'realpath'].map((name) => [name, promises[name]!] as const);
  for (const [name, original] of originals) {
    promises[name] = function (this: unknown, ...args: unknown[]) {
      const path = typeof args[0] === 'string' ? resolve(args[0]) : '';
      if (path.startsWith(root)) calls.set(`${name} ${relative(root, path)}`, (calls.get(`${name} ${relative(root, path)}`) ?? 0) + 1);
      return Reflect.apply(original, this, args);
    };
  }
  syncBuiltinESMExports();
  t.after(() => {
    for (const [name, original] of originals) promises[name] = original;
    syncBuiltinESMExports();
  });
  return calls;
}

async function home(t: TestContext, shape: PluginHomeShape, parsed?: ClaudeCodeParsedJson) {
  const root = await temporaryDirectory(t);
  const written = await writePluginHome(root, shape);
  await mkdir(join(root, 'work'), { recursive: true });
  return { ...written, root, place: { env: { HOME: root, PATH: '/usr/bin:/bin' }, cwd: join(root, 'work'), ...parsed ? { parsed } : {} } };
}

/** One file pass and `replays` replays of it, in one record. */
async function passAndReplays(place: Parameters<typeof claudeCodeReportedCredentials>[1], replays: number) {
  const record = claudeCodeFileRecord();
  await record.record(() => claudeCodeReportedCredentials({}, { ...place, beforeStart: true }));
  for (let index = 0; index < replays; index += 1) await record.replay(() => claudeCodeReportedCredentials({}, place));
}

test('with the instance\'s parsed documents a pass and its replays make exactly the file calls they make without them', async (t) => {
  const counted = [];
  for (const parsed of [undefined, new ClaudeCodeParsedJson()]) {
    const { root, place } = await home(t, SHAPE, parsed);
    const calls = countCalls(t, root);
    await passAndReplays(place, 3);
    counted.push(calls);
  }
  assert.ok(counted[0]!.size > 0);
  assert.deepEqual(counted[1], counted[0]);
});

test('each text is walked once through a pass, its replays and a later pass that finds a file changed; without the parsed documents, at every read', async (t) => {
  const walkCount = async (parsed?: ClaudeCodeParsedJson) => {
    const { root, place, documents } = await home(t, SHAPE, parsed);
    const manifest = join(root, '.claude', 'plugins', 'cache', 'market0', 'market0-plugin-0', '1.0.0', '.claude-plugin', 'plugin.json');
    const replaced = JSON.stringify({ name: 'market0-plugin-0', version: '1.0.1', description: 'A newer manifest.\n' });
    const { counted, stop } = countWalks(t, [...documents.values(), replaced]);
    await passAndReplays(place, 6);
    await writeFile(manifest, replaced);
    await passAndReplays(place, 6);
    stop();
    return { counted, replaced, marketplace: documents.get(join(root, '.claude', 'plugins', 'marketplaces', 'market0', '.claude-plugin', 'marketplace.json'))! };
  };
  const memo = await walkCount(new ClaudeCodeParsedJson());
  assert.deepEqual([...memo.counted.walks.values()].filter((count) => count > 1), [], 'a text walked more than once');
  assert.equal(memo.counted.walks.get(memo.replaced), 1, 'the changed version is walked once too');
  const base = await walkCount();
  // A marketplace manifest is read by every plugin's lookups, in each of the 14 runs.
  assert.ok(base.counted.walks.get(base.marketplace)! >= 14 * (SHAPE.plugins + SHAPE.installs), `${base.counted.walks.get(base.marketplace)} walks`);
  assert.ok(base.counted.units / memo.counted.units > 50, `walked ${base.counted.units} units without, ${memo.counted.units} with`);
});

test('what a pass and its replays walk is the plugin directory\'s own size: twice the plugins, at most twice and a half the units, against more than three times without', async (t) => {
  const walked = async (shape: PluginHomeShape, memo?: ClaudeCodeParsedJson) => {
    const { place, documents } = await home(t, shape, memo);
    const { counted, stop } = countWalks(t, documents.values());
    await passAndReplays(place, 4);
    stop();
    return { units: counted.units, written: [...documents.values()].reduce((sum, text) => sum + text.length, 0) };
  };
  const [small, large]: PluginHomeShape[] = [{ marketplaces: 3, plugins: 4, listed: 10, installs: 2, directoryBytes: 0 },
    { marketplaces: 3, plugins: 8, listed: 20, installs: 4, directoryBytes: 0 }];
  const [one, two] = [await walked(small, new ClaudeCodeParsedJson()), await walked(large, new ClaudeCodeParsedJson())];
  assert.ok(one.units <= one.written && two.units <= two.written, `each document walked at most once: ${JSON.stringify({ one, two })}`);
  assert.ok(two.units / one.units < 2.5, `walked ${one.units} then ${two.units} units`);
  const [before, after] = [await walked(small), await walked(large)];
  assert.ok(after.units / before.units > 3, `without the parsed documents: ${before.units} then ${after.units} units`);
});

test('the instance holds what its limits allow, the earliest kept leaving first; a text or document past them is walked at every read', (t) => {
  // Each text has an escape, so a read that has not kept it walks it. Sizes (eight for each object or array, one for each value and
  // spelling offset, two for each `\u` escape here): `small` 11, `other` 22, `third` 11, `wide` 30.
  const texts = { small: '{"a":"\\u0041"}', other: '{"b":["\\u0042",1,2]}', third: '{"c":"\\u0043"}', wide: `["\\u0041",${Array(19).fill(0).join(',')}]`,
    long: `{"long":"\\u0041${'x'.repeat(64)}"}` };
  const { walks } = countWalks(t, Object.values(texts));
  const parsed = new ClaudeCodeParsedJson({ text: 60, size: 25, documents: 2 });
  for (let read = 0; read < 3; read += 1) [texts.long, texts.wide].forEach((text) => parsed.parse(text));
  assert.deepEqual([walks(texts.long), walks(texts.wide)], [3, 3], 'a text past the text limit, and a document past the size limit, are walked at every read');
  assert.deepEqual(parsed.held(), { text: 0, size: 0, documents: 0 }, 'neither is kept');
  for (let read = 0; read < 3; read += 1) parsed.parse(texts.small);
  assert.equal(walks(texts.small), 1, 'a text within the limits is walked once');
  assert.deepEqual(parsed.held(), { text: texts.small.length, size: 11, documents: 1 });
  parsed.parse(texts.other);
  assert.deepEqual(parsed.held(), { text: texts.other.length, size: 22, documents: 1 }, 'past the size limit, the earliest kept left');
  parsed.parse(texts.small);
  assert.equal(walks(texts.small), 2, 'the earliest kept is walked again');
  const [other, third] = [walks(texts.other), walks(texts.third)];
  const documents = new ClaudeCodeParsedJson({ documents: 2 });
  for (const text of [texts.small, texts.other, texts.third, texts.other, texts.third]) documents.parse(text);
  assert.equal(documents.held().documents, 2);
  assert.deepEqual([walks(texts.other) - other, walks(texts.third) - third], [1, 1], 'past the document limit the earliest kept left; the later two stay');
});

test('a document past the size limit is left as soon as that is known: a wide array before any element is read, a wide object at the first value past it', () => {
  // Each own-property read the walk makes of a container's value, counted (listing a container's keys reads each once too).
  let reads = 0;
  const counted = <Container extends object>(container: Container) => new Proxy(container, {
    getOwnPropertyDescriptor: (target, key) => { reads += 1; return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  assert.equal(recordCredentialJsonSpellings(counted(Array.from({ length: 5_000 }, () => ({}))), 9), undefined);
  assert.equal(reads, 0, 'its length alone is past the limit');
  // Eight for the object, then nine for each value that is an object: the third reaches 35, past 30.
  assert.equal(recordCredentialJsonSpellings(counted(Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`key${index}`, {}]))), 30), undefined);
  assert.equal(reads, 5_000 + 3, 'its keys listed, then three values read');
});

test('Claude Code\'s plugin directory listing is never read, and the plugin servers it does load are', async (t) => {
  const { root, place, directoryCache } = await home(t, { ...SHAPE, directoryBytes: 600_000 }, new ClaudeCodeParsedJson());
  const [listed, loaded] = ['test-value-0201-listing-only', 'test-value-0202-plugin-server'];
  // A listing as Claude writes it (`schemaVersion`, `listings`), here with a server-shaped entry no loader takes servers from.
  await writeFile(directoryCache, JSON.stringify({ schemaVersion: 2, fetchedAt: '2026-12-12T00:00:00.000Z', listings: [{ id: 'listed', name: 'listed',
    source: { repository: { url: 'https://example.invalid/listed.git' } }, mcpServers: { listed: { command: 'listed-server', env: { API_TOKEN: listed } } } }],
  padding: 'x'.repeat(600_000) }));
  await writeFile(join(root, '.claude', 'plugins', 'marketplaces', 'market0', 'plugins', 'market0-plugin-0', '.mcp.json'),
    JSON.stringify({ mcpServers: { svc: { command: 'plugin-server', env: { API_TOKEN: loaded } } } }));
  const calls = countCalls(t, root);
  const values = (await claudeCodeFileRecord().record(() => claudeCodeReportedCredentials({}, { ...place, beforeStart: true }))).map(claudeCodeLearnedText);
  assert.equal([...calls.keys()].filter((call) => call.endsWith(relative(root, directoryCache))).length, 0, 'the listing is never opened or looked at');
  assert.ok(!values.some((value) => value.includes(listed)), 'nothing is learned from the listing');
  assert.ok(values.some((value) => value.includes(loaded)), 'a server a plugin Claude loads defines is learned');
});
