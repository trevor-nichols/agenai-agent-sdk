// ------------------------------------------------------------------------------------------------
//                displayBypass.test.ts - Every published OpenCode text passes the display policy exactly once (D33)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { OPENCODE_RECORDINGS, openCodeRecordingPath, readOpenCodeRecording, type OpenCodeScriptedScenario } from '../src/testing/index.js';
import { displayCatalogs, displayRecording, PADDED_ITEMS } from './support/displayRecording.js';
import { createOpenCodeHarness, openCodeSelectedConfiguration } from './support/harness.js';
import { DRIVES } from './support/drives.js';
import { PLANTED, plantStrings } from './support/planting.js';
import { publishedView as published, streamedItems } from './support/publishedView.js';

interface Call { readonly value: string; readonly field: string }

/** Wraps display text in brackets, so text it saw twice nests and text it never saw has none. */
function taggingPolicy(calls: Call[]): ProviderDisplayPolicy {
  return (value, context) => {
    calls.push({ value, field: context.field });
    return `⟦${value}⟧`;
  };
}

/** The field the publication boundary's final pass names; native text reaching it bypassed the provider's own pass. */
const FINAL_PASS = 'display';

/** Every string OpenCode itself wrote in the recording and its catalogs. */
function nativeStrings(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === 'string') into.add(value);
  else if (value && typeof value === 'object') for (const entry of Object.values(value)) nativeStrings(entry, into);
  return into;
}

/** Strings under the given keys anywhere in a published value. */
function textsAt(value: unknown, keys: readonly string[]): readonly string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, entry]) => keys.includes(key) && typeof entry === 'string' ? [entry] : textsAt(entry, keys));
}

/** Families of OpenCode text the recordings carry; each must reach a member tagged at least once. */
const FAMILIES: readonly (readonly [string, RegExp])[] = [
  ['question title', /^question\.title$/u], ['question field label', /^question\.field\.label$/u],
  ['question field description', /^question\.field\.description$/u], ['question choice label', /^question\.option\.label$/u],
  ['question choice description', /^question\.option\.description$/u], ['tool title', /^tool\.title$/u], ['tool details', /^tool\.(?!title)/u],
  ['model label', /^model\.label$/u], ['agent label', /^agent\.label$/u], ['variant label', /^variant\.label$/u],
  ['OpenCode default name', /^configuration\.default$/u], ['subagent title', /^collaboration\.title$/u],
  ['subagent objective', /^collaboration\.objective$/u], ['assistant text', /^content\.text$/u], ['reasoning', /^content\.reasoning$/u],
  ['plan step', /^plan\.step$/u], ['environment', /^environment$/u],
];

test('every recording, driven through the public driver with a tagging policy, publishes each OpenCode text tagged exactly once', { timeout: 300_000 },
  async (t: TestContext) => {
    const runs = [...OPENCODE_RECORDINGS.map((name) => [name, name] as const), ['padded French text', 'todos-mcp-question-subagent'] as const];
    assert.deepEqual(OPENCODE_RECORDINGS.filter((name) => !DRIVES[name]), [], 'every recording has a drive');
    const reached = new Set<string>();
    let paths = 0;
    for (const [name, drive] of runs) {
      const padded = name !== drive;
      const events = padded ? displayRecording() : readOpenCodeRecording(drive as (typeof OPENCODE_RECORDINGS)[number]);
      const catalogs = padded ? displayCatalogs() : JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
      const calls: Call[] = [];
      const scenario: OpenCodeScriptedScenario = { events: [events], catalogs };
      const harness = await createOpenCodeHarness(scenario, { options: { displayPolicy: taggingPolicy(calls) } });
      // As the scripted server sends them: the recording's workspace and home named as this run's (a diff's paths included).
      const native = nativeStrings(JSON.parse(JSON.stringify([events.map(({ event }) => event.data), catalogs])
        .replaceAll('/srv/agenai/workspace', harness.workspace).replaceAll('/home/someone', harness.home)));
      try {
        const outputs: AgentProviderOutput[] = [];
        const session = await DRIVES[drive as (typeof OPENCODE_RECORDINGS)[number]]((selections = []) => harness.createSession(openCodeSelectedConfiguration(selections)),
          { outputs, results: [] });
        const shown = JSON.stringify(await published(session, outputs));
        assert.deepEqual(calls.filter(({ value }) => /[⟦⟧]/u.test(value)), [], `${name}: the policy saw its own output`);
        const seen = calls.filter(({ field }) => field !== FINAL_PASS && !field.startsWith('content.')).map(({ field, value }) => JSON.stringify([field, value]));
        assert.deepEqual(seen.filter((entry, index) => seen.indexOf(entry) !== index), [], `${name}: the policy saw one OpenCode value twice`);
        assert.deepEqual(calls.filter(({ field, value }) => field === FINAL_PASS && native.has(value)), [],
          `${name}: OpenCode text reached the final publication pass without the provider's own pass`);
        assert.deepEqual(streamedItems(outputs).filter((text) => !/^(?:⟦[^⟦⟧]*⟧)+$/u.test(text)).map((text) => text.slice(0, 120)), [],
          `${name}: streamed text not tagged once per OpenCode delta`);
        const streamed = new Set(calls.filter(({ field }) => field.startsWith('content.')).map(({ value }) => value));
        assert.ok(!padded || PADDED_ITEMS.every(({ deltas }) => deltas.every((delta) => streamed.has(delta))), 'the policy sees each delta whole, before chunks');
        const visible = JSON.parse(shown) as Awaited<ReturnType<typeof published>>;
        const environment = textsAt(visible.environment, ['name', 'summary']);
        assert.ok(environment.length > 0);
        assert.deepEqual(environment.filter((text) => !/^⟦[^⟦⟧]*⟧?$/u.test(text)), [], `${name}: environment text not tagged once`);
        // A path is an identifier: published as OpenCode wrote it, never shown to the policy.
        const shownPaths = textsAt(visible.events, ['path', 'workingPath']);
        paths += shownPaths.length;
        assert.deepEqual(shownPaths.filter((path) => ![...native].some((text) => text.includes(path))), [], `${name}: a path was rewritten`);
        for (const { field, value } of calls) {
          if (field !== FINAL_PASS && shown.includes(JSON.stringify(`⟦${value}`.slice(0, 60)).slice(1, -1))) reached.add(field);
        }
      } finally {
        await harness.dispose();
      }
    }
    t.diagnostic(`fields reaching members: ${[...reached].sort().join(', ')}; paths shown: ${paths}`);
    assert.ok(paths > 0, 'the recordings publish file paths');
    assert.deepEqual(FAMILIES.filter(([, pattern]) => ![...reached].some((field) => pattern.test(field))).map(([family]) => family), []);
  });

test('OpenCode\'s file diffs pass an identity policy whole, under their own field, before they are cut', { timeout: 60_000 }, async () => {
  const fields: string[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'] },
    { options: { displayPolicy: (value, context) => { fields.push(context.field); return value; } } });
  try {
    const outputs: AgentProviderOutput[] = [];
    await DRIVES['native-turn']((selections = []) => harness.createSession(openCodeSelectedConfiguration(selections)), { outputs, results: [] });
    const diffs = outputs.filter((output) => output.kind === 'event' && output.event.type === 'content.delta'
      && output.event.payload.streamKind === 'file_change_output');
    assert.ok(diffs.length > 0, 'the recording publishes OpenCode\'s diff');
    assert.equal(fields.filter((field) => field === 'content.file_change').length, 2);
  } finally {
    await harness.dispose();
  }
});

test('a path carrying the instance\'s credential is published with it replaced and, like any path, never passed to the policy as text', { timeout: 60_000 },
  async () => {
    const calls: Call[] = [];
    const events = readOpenCodeRecording('native-turn').map((entry) => !entry.event ? entry
      : { ...entry, event: { ...entry.event, data: plantStrings(entry.event.data, (key) => ['filePath', 'path', 'file'].includes(key)) as Record<string, unknown> } });
    const harness = await createOpenCodeHarness({ events: [events], credentialValue: PLANTED },
      { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: PLANTED } } }, options: { displayPolicy: taggingPolicy(calls) } });
    try {
      const outputs: AgentProviderOutput[] = [];
      const session = await DRIVES['native-turn']((selections = []) => harness.createSession(openCodeSelectedConfiguration(selections)), { outputs, results: [] });
      const paths = textsAt((await published(session, outputs)).events, ['path']);
      assert.ok(paths.some((path) => path.endsWith('[REDACTED]')), `paths: ${paths.join(', ')}`);
      assert.deepEqual(paths.filter((path) => /[⟦⟧]/u.test(path)), [], 'a path was rewritten by the policy');
      assert.deepEqual(calls.filter(({ field, value }) => field === FINAL_PASS && value.includes('[REDACTED]')), [], 'a replaced path reached the final pass as text');
    } finally {
      await harness.dispose();
    }
  });
