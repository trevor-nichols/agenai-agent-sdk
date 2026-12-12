// ------------------------------------------------------------------------------------------------
//                identifierPlanting.test.ts - A protected marker in every native identifier comes out byte-identical everywhere (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { OPENCODE_IDENTIFIER_NAME, openCodeIdentifierSchema } from '../src/node/nativeIdentifiers.js';
import { OPENCODE_RECORDED_SESSION_ID, OPENCODE_RECORDINGS, openCodeRecordingPath, readOpenCodeRecording, type OpenCodeRecording } from '../src/testing/index.js';
import { drive } from './support/drives.js';
import { createOpenCodeHarness, openCodeSelectedConfiguration } from './support/harness.js';
import { publishedView } from './support/publishedView.js';
import { readOpenCodeOpenApi } from './support/schema.js';

/** Protected in one run and not the other; letters only, so it fits every id OpenCode writes. */
const MARKER = 'Mk7pLanted';
const schema = openCodeIdentifierSchema(readOpenCodeOpenApi())!;
/** An identifier or digest position: what the document declares, or what a member's name marks for one it does not. */
const identifierKey = (key: string) => schema.members.has(key) || OPENCODE_IDENTIFIER_NAME.test(key);
/** Members whose strings are text or tags, never a reference to an id by value. */
const TEXT_OR_TAG = new Set(['type', '_tag', 'text', 'delta', 'title', 'name', 'description', 'message', 'label', 'content', 'output', 'command',
  'url', 'path', 'filePath', 'file', 'directory', 'pattern', 'prompt', 'summary', 'slug', 'version', 'status', 'reason']);
/** Published members that are display text (or a locator the guard settles), which the protected run rightly replaces. */
const PUBLISHED_TEXT = /^(?:message|title|summary|delta|label|description|prompt|text|objective|progress|commandSummary|actionSummary|querySummary|path|workingPath|accountLabel|planLabel|displayName|name|output|confirmLabel|placeholder|explanation)$/u;

type Json = unknown;
const record = (value: Json): Record<string, Json> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, Json> : undefined;
const planted = (native: string) => {
  const prefix = /^[a-z]{2,5}_/u.exec(native)?.[0] ?? '';
  return `${prefix}${MARKER}${native.slice(prefix.length)}`;
};

/** Every string at an identifier position, a list's entries included. */
function identifiersIn(value: Json, into: Set<string>, key = ''): Set<string> {
  if (typeof value === 'string') { if (identifierKey(key) && value) into.add(value); }
  else if (Array.isArray(value)) value.forEach((entry) => identifiersIn(entry, into, key));
  else for (const [name, entry] of Object.entries(record(value) ?? {})) identifiersIn(entry, into, name);
  return into;
}

interface Counts { positions: number; references: number }

/** `value` with each identifier planted at its positions and wherever a member refers to it by value; gates name them too. */
function plant(value: Json, ids: ReadonlySet<string>, counts: Counts, key = ''): Json {
  if (typeof value === 'string') {
    if (key === 'gate') return value.replace(/^([a-z]+):(.+)$/u, (whole, kind: string, id: string) => (ids.has(id) ? `${kind}:${planted(id)}` : whole));
    if (!ids.has(value)) return value;
    if (identifierKey(key)) counts.positions += 1;
    else if (!TEXT_OR_TAG.has(key)) counts.references += 1;
    else return value;
    return planted(value);
  }
  if (Array.isArray(value)) return value.map((entry) => plant(entry, ids, counts, key));
  const object = record(value);
  return object ? Object.fromEntries(Object.entries(object).map(([name, entry]) => [name, plant(entry, ids, counts, name)])) : value;
}

/** An option id as the planted catalog offers it: each part OpenCode named (`provider/model`) planted. */
const plantedOption = (ids: ReadonlySet<string>) => (optionId: string) => optionId.split('/').map((part) => (ids.has(part) ? planted(part) : part)).join('/');

/** The session, its selections made by the planted option ids a drive names by OpenCode's recorded ones. */
function selectingPlanted(session: AgentProviderSession, option: (id: string) => string): AgentProviderSession {
  if (session.configuration.kind !== 'selectable') return session;
  const configuration = session.configuration;
  return { ...session, configuration: { ...configuration, applyConfigurationSelection: (input) => configuration.applyConfigurationSelection({
    ...input, selection: { ...input.selection, value: input.selection.value.fieldKind === 'single_select'
      ? { ...input.selection.value, optionId: option(input.selection.value.optionId) } : input.selection.value },
  }) } } as AgentProviderSession;
}

/** What a member sees, as JSON: run-seeded derived ids, timestamps, durations and this run's directories left out. */
function comparable(value: Json, root: string): Json {
  return JSON.parse(JSON.stringify(value, (key, entry: Json) => (/At$|^durationMs$|^checkedAt$/u.test(key) ? undefined : entry))
    .replaceAll(root, '<root>').replace(/[0-9a-f]{12,}/gu, '#'));
}

async function replay(name: OpenCodeRecording, ids: ReadonlySet<string>, inputs: Readonly<{ events: Json; catalogs: Json; openapi?: 'held' }>,
  protectedRun: boolean) {
  const harness = await createOpenCodeHarness({ events: [inputs.events as never], catalogs: inputs.catalogs as never, rootSessionId: planted(OPENCODE_RECORDED_SESSION_ID),
    ...(inputs.openapi ? { openapi: inputs.openapi } : {}) }, protectedRun ? { options: { extraSecretValues: [MARKER] } } : {});
  try {
    const option = plantedOption(ids);
    const open = async (selections: readonly Readonly<{ key: string; optionId: string }>[] = []) => selectingPlanted(await harness.createSession(
      openCodeSelectedConfiguration(selections.map((selection) => ({ ...selection, optionId: option(selection.optionId) })))), option);
    const { record: driven, session } = await drive(name, open);
    const view = await publishedView(session, driven.outputs);
    const readiness = await harness.checkReadiness();
    return comparable({ binding: session.binding, results: driven.results, ...view, readiness }, harness.root);
  } finally {
    await harness.dispose();
  }
}

/** Strings holding the marker, by member, across the whole published view. */
function marked(value: Json, into: Map<string, Set<string>> = new Map(), key = ''): Map<string, Set<string>> {
  if (typeof value === 'string') {
    if (value.includes(MARKER)) into.set(key, (into.get(key) ?? new Set()).add(value));
  } else if (Array.isArray(value)) value.forEach((entry) => marked(entry, into, key));
  else for (const [name, entry] of Object.entries(record(value) ?? {})) marked(entry, into, name);
  return into;
}

/** Per recording: identifier and digest positions planted, members referring to one by value, and distinct identifiers. */
const CASES: Readonly<Record<OpenCodeRecording, Counts & { values: number }>> = {
  'compaction': { positions: 605, references: 51, values: 292 },
  'execution-failures': { positions: 120, references: 53, values: 48 },
  'image-and-skill': { positions: 260, references: 55, values: 102 },
  'model-variant': { positions: 181, references: 56, values: 67 },
  'native-turn': { positions: 452, references: 56, values: 162 },
  'nested-subagents-interrupt': { positions: 449, references: 62, values: 154 },
  'plan-agent': { positions: 236, references: 55, values: 85 },
  'todos-mcp-question-subagent': { positions: 591, references: 67, values: 199 },
};

test('a protected marker planted in every native identifier of every recording comes out byte-identical in every public result', { timeout: 600_000 },
  async (t) => {
    const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')) as Json;
    const cases: Record<string, Counts & { values: number }> = {};
    const verbatims: Record<string, number> = {};
    for (const name of OPENCODE_RECORDINGS) {
      const events = readOpenCodeRecording(name);
      const ids = identifiersIn([events, catalogs], new Set());
      const counts: Counts = { positions: 0, references: 0 };
      const inputs = { events: plant(events, ids, counts), catalogs: plant(catalogs, ids, counts) };
      const [open, guarded] = [await replay(name, ids, inputs, false), await replay(name, ids, inputs, true)];
      const [seen, kept] = [marked(open), marked(guarded)];
      for (const [key, values] of kept) {
        assert.ok(!PUBLISHED_TEXT.test(key), `${name}: the protected marker reached text at ${key}: ${[...values][0]}`);
      }
      let verbatim = 0;
      for (const [key, values] of seen) {
        if (PUBLISHED_TEXT.test(key)) continue;
        const shown = kept.get(key) ?? new Set();
        assert.deepEqual([...values].filter((value) => !shown.has(value)), [], `${name}: an identifier at ${key} was not published byte-identical`);
        verbatim += values.size;
      }
      assert.ok(verbatim > 0, `${name}: no identifier reached a public result`);
      cases[name] = { ...counts, values: ids.size };
      verbatims[name] = verbatim;
    }
    assert.deepEqual(cases, CASES);
    t.diagnostic(`identifiers published byte-identical, distinct per member: ${JSON.stringify(verbatims)}`);
  });

test('with OpenCode\'s own document never answered, the session starts, the turn completes and every identifier is published as with it: '
  + 'the identifiers generated at build time decide and nothing waits for the read', { timeout: 120_000 }, async () => {
  const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')) as Json;
  const events = readOpenCodeRecording('native-turn');
  const ids = identifiersIn([events, catalogs], new Set());
  const counts: Counts = { positions: 0, references: 0 };
  const inputs = { events: plant(events, ids, counts), catalogs: plant(catalogs, ids, counts) };
  const answered = await replay('native-turn', ids, inputs, true);
  const started = performance.now();
  const held = await replay('native-turn', ids, { ...inputs, openapi: 'held' }, true);
  const elapsed = performance.now() - started;
  // OpenCode's request timeout is 30 seconds: a read that waited for the document would take at least that.
  assert.ok(elapsed < 20_000, `the replay with the document held took ${Math.round(elapsed)} ms`);
  // Each server's own random password decides where a stream holds a tail, so only the identifiers are compared whole.
  const identifiers = (view: Json) => Object.fromEntries([...marked(view)].map(([key, values]) => [key, [...values].sort()]).sort());
  assert.deepEqual(identifiers(held), identifiers(answered));
  assert.ok(Object.keys(identifiers(held)).length > 0);
  assert.match(JSON.stringify(held), /"type":"turn\.completed"/u);
});
