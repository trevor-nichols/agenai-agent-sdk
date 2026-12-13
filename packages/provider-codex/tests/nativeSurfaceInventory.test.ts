// ------------------------------------------------------------------------------------------------
//                nativeSurfaceInventory.test.ts - Every element of Codex's native surface has exactly one disposition (D29) - Dependencies: nativeSurfaceInventory, nativeSurfaceSchema
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODEX_NEWEST_RECORDED_RELEASE, codexInstalledRecord, codexReleaseFile, readCodexRelease } from './support/codexReleases.js';
import { installedCodexHome, runInstalledCodex, writeInstalledCodexConfig } from './support/installedCodex.js';
import { CODEX_PROTOCOL_GAP_QUESTIONS, codexProtocolGapEntry } from './support/nativeSurfaceGapQuestions.js';
import {
  CODEX_NATIVE_SURFACE_INVENTORY,
  recordedCodexNativeSurface,
  recordedCodexNativeSurfaces,
  type CodexNativeSurfaceEntry,
} from './support/nativeSurfaceInventory.js';
import { recordedCodexAdvertisements } from './support/nativeSurfaceNames.js';
import { renderCodexNativeSurfaceMarkdown } from './support/nativeSurfaceMarkdown.js';
import {
  CODEX_NATIVE_SURFACE_KINDS,
  codexNativeSurfaceDifferences,
  generateInstalledCodexNativeSurface,
  readCodexNativeSurface,
  type CodexNativeSurface,
} from './support/nativeSurfaceSchema.js';

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RECORDED = recordedCodexNativeSurfaces();
const key = (kind: string, name: string) => `${kind} ${name}`;

// ------------------------------------------------------------------------------------------------
//                Test Reach
// ------------------------------------------------------------------------------------------------

/** The public driver or registry, or the scripted Codex of `@agen-ai/provider-codex/testing`. */
const PUBLIC_ENTRIES = /\b(createCodexProviderDriver|createAgentProviderRegistry|createScriptedCodexProcess|createScriptedCodexSpawn|writeScriptedCodexExecutable)\b/u;

/** True when the file, or a test support module it imports, reaches the provider through a public entry. */
function reachesPublicEntry(file: string, seen = new Set<string>()): boolean {
  if (seen.has(file)) return false;
  seen.add(file);
  const text = readFileSync(file, 'utf8');
  if (PUBLIC_ENTRIES.test(text)) return true;
  return [...text.matchAll(/from '(\.\.?\/support\/[^']+|\.\/[^']+)\.js'/gu)].some(([, path]) => {
    const target = resolve(dirname(file), `${path!}.ts`);
    return target.startsWith(join(PACKAGE, 'tests')) && existsSync(target) && reachesPublicEntry(target, seen);
  });
}

/** A method appears quoted; a capability appears as a key of the `initialize` frame's `capabilities`. */
const literals = ({ kind, name }: CodexNativeSurfaceEntry) =>
  [`'${name}'`, `"${name}"`, `\`${name}\``, ...(kind === 'client_capability' ? [`${name}: `] : [])];

// ------------------------------------------------------------------------------------------------
//                Inventory
// ------------------------------------------------------------------------------------------------

test('the inventory has exactly one disposition for each element of every recorded release\'s Codex surface', () => {
  const expected = CODEX_NATIVE_SURFACE_KINDS.flatMap((kind) => RECORDED.surface[kind].map((name) => key(kind, name)));
  const disposed = CODEX_NATIVE_SURFACE_INVENTORY.map((entry) => key(entry.kind, entry.name));
  const counts = Map.groupBy(disposed, (entry) => entry);
  assert.deepEqual([...counts].flatMap(([entry, all]) => all.length > 1 ? [entry] : []), [], 'Elements with more than one disposition.');
  const present = new Set(disposed);
  assert.deepEqual(expected.filter((entry) => !present.has(entry)), [], 'Codex surface elements without a disposition.');
  // Codex's decoder also accepts requests its schema leaves out (`releases/<version>/advertised.json`).
  const known = new Set([...expected, ...recordedCodexAdvertisements().map((name) => key('client_request', name))]);
  assert.deepEqual(disposed.filter((entry) => !known.has(entry)), [], 'Dispositions for names neither the schema nor the advertisement declares.');
});

test('every named test exists, contains the name literally and drives the provider through a public entry', () => {
  const problems = CODEX_NATIVE_SURFACE_INVENTORY.flatMap((entry): string[] => {
    const label = key(entry.kind, entry.name);
    if (entry.test === undefined) return entry.status === 'supported' ? [`${label} is supported without a test`] : [];
    const file = join(PACKAGE, entry.test);
    if (!/^tests\/[A-Za-z]+\.test\.ts$/u.test(entry.test) || !existsSync(file)) return [`${label} names ${entry.test}, which is not a test file`];
    if (!literals(entry).some((literal) => readFileSync(file, 'utf8').includes(literal))) return [`${entry.test} does not contain '${entry.name}'`];
    return reachesPublicEntry(file) ? [] : [`${entry.test} (${label}) does not reach the provider through the driver or the scripted Codex`];
  });
  assert.deepEqual(problems, []);
});

test('every disposition explains itself in one sentence, and only supported elements record a partial gap', () => {
  for (const entry of CODEX_NATIVE_SURFACE_INVENTORY) {
    const label = key(entry.kind, entry.name);
    assert.match(entry.note, /^\S[^\n]*\.$/u, `${label} needs a one-sentence note.`);
    if (entry.gap !== undefined) {
      assert.equal(entry.status, 'supported', `${label} records a partial gap without being supported.`);
      assert.match(entry.gap, /^\S[^\n]*\.$/u, `${label} needs a one-sentence gap.`);
    }
  }
});

test('the milestone Markdown has one row per disposition, and each protocol gap one question for MS012', () => {
  const rows = renderCodexNativeSurfaceMarkdown(CODEX_NATIVE_SURFACE_INVENTORY, RECORDED).split('\n').filter((line) => line.startsWith('| `'));
  assert.equal(rows.length, CODEX_NATIVE_SURFACE_INVENTORY.length);
  const gaps = CODEX_NATIVE_SURFACE_INVENTORY.filter(codexProtocolGapEntry);
  assert.deepEqual(gaps.flatMap((entry) => {
    const questions = CODEX_PROTOCOL_GAP_QUESTIONS.filter(({ covers }) => covers(entry)).length;
    return questions === 1 ? [] : [`${key(entry.kind, entry.name)} has ${questions} questions`];
  }), []);
  assert.deepEqual(CODEX_PROTOCOL_GAP_QUESTIONS.filter(({ covers }) => !gaps.some(covers)).map(({ question }) => question), []);
});

// ------------------------------------------------------------------------------------------------
//                Generator
// ------------------------------------------------------------------------------------------------

const variant = (name: string, index: number) => index % 2 === 0
  ? { properties: { method: { enum: [name], type: 'string' } } }
  : { properties: { method: { const: name, type: 'string' } } };

/** A bundle that declares exactly `surface`, without the experimental requests when `plain`. */
async function writeBundle(directory: string, surface: CodexNativeSurface, plain: boolean): Promise<void> {
  await mkdir(directory, { recursive: true });
  const files = { client_request: 'ClientRequest', server_request: 'ServerRequest', server_notification: 'ServerNotification',
    client_notification: 'ClientNotification' } as const;
  for (const [kind, file] of Object.entries(files) as [keyof typeof files, string][]) {
    const hidden = new Set(plain && (kind === 'client_request' || kind === 'server_request') ? surface.experimental[kind] : []);
    const names = surface.surface[kind].filter((name) => !hidden.has(name));
    await writeFile(join(directory, `${file}.json`), JSON.stringify({ oneOf: names.toReversed().map(variant) }));
  }
  const properties = Object.fromEntries(surface.surface.client_capability.map((name) => [name, { type: 'boolean' }]));
  await writeFile(join(directory, 'codex_app_server_protocol.schemas.json'), JSON.stringify({ definitions: { InitializeCapabilities: { properties } } }));
}

test('the generator reproduces the recorded surface from a bundle that declares it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-native-surface-recorded-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeBundle(join(directory, 'exp'), RECORDED, false);
  await writeBundle(join(directory, 'plain'), RECORDED, true);
  const generated = readCodexNativeSurface(join(directory, 'exp'), join(directory, 'plain'));
  assert.deepEqual(generated.surface, RECORDED.surface);
  assert.deepEqual(generated.experimental, RECORDED.experimental);
});

test('the generator names each method a bundle adds or removes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-native-surface-changed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const changed: CodexNativeSurface = {
    ...RECORDED,
    surface: { ...RECORDED.surface, server_notification: [...RECORDED.surface.server_notification.filter((name) => name !== 'warning'), 'thread/future/updated'] },
  };
  await writeBundle(join(directory, 'exp'), changed, false);
  await writeBundle(join(directory, 'plain'), changed, true);
  const updated = readCodexNativeSurface(join(directory, 'exp'), join(directory, 'plain'));
  assert.deepEqual(codexNativeSurfaceDifferences({ ...RECORDED, definitionFields: updated.definitionFields }, updated),
    ['server_notification added: thread/future/updated', 'server_notification removed: warning']);
});

test('the installed-surface comparison reports nested Codex schema field additions', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-native-surface-fields-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const experimental = join(directory, 'exp');
  const plain = join(directory, 'plain');
  await writeBundle(experimental, RECORDED, false);
  await writeBundle(plain, RECORDED, true);
  const bundle = JSON.parse(readFileSync(codexReleaseFile(CODEX_NEWEST_RECORDED_RELEASE, 'ServerNotification.schema.json'), 'utf8'));
  const file = join(experimental, 'ServerNotification.json');
  await writeFile(file, JSON.stringify(bundle));
  const expected = readCodexNativeSurface(experimental, plain);
  const properties = bundle.definitions.HookPromptFragment.properties;
  properties.futureRunId = { type: 'string' };
  properties.futureDigest = { type: 'string' };
  await writeFile(file, JSON.stringify(bundle));
  assert.deepEqual(codexNativeSurfaceDifferences(expected, readCodexNativeSurface(experimental, plain)), [
    'server_notification schema field added: /definitions/HookPromptFragment/properties/futureDigest',
    'server_notification schema field added: /definitions/HookPromptFragment/properties/futureRunId',
  ]);
});

test('the installed Codex declares its release\'s recorded surface (AGEN_AI_CODEX_SCHEMA=1)', async (t) => {
  if (process.env.AGEN_AI_CODEX_SCHEMA !== '1') return t.skip('Set AGEN_AI_CODEX_SCHEMA=1 to compare with the installed Codex.');
  const scope = await installedCodexHome('codex-native-surface-version-');
  try {
    await writeInstalledCodexConfig(scope.codexHome);
    await runInstalledCodex(['--version'], { ...scope, cwd: scope.work });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('No codex on the PATH.');
    throw error;
  } finally {
    await scope.dispose();
  }
  const { version, surface, modelListSchema } = await generateInstalledCodexNativeSurface();
  const installed = codexInstalledRecord(version);
  const differences = codexNativeSurfaceDifferences(recordedCodexNativeSurface(installed.compared), surface);
  assert.deepEqual(differences, [], `${version} differs from the recorded codex-cli ${installed.compared} surface; give each change a disposition and `
    + `record it in tests/support/releases/${installed.release}/:\n${differences.join('\n')}`);
  assert.ok(installed.recorded, installed.drift);
  assert.deepEqual(modelListSchema, readCodexRelease(installed.release, 'ModelListResponse.schema.json'));
});
