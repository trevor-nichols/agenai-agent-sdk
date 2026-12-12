// ------------------------------------------------------------------------------------------------
//                protocolValueCredentials.test.ts - A credential that spells part of a protocol value changes text only (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

import {
  AGENT_COLLABORATION_NODE_JSON_SCHEMA,
  AGENT_CONFIGURATION_CATALOG_JSON_SCHEMA,
  AGENT_ENVIRONMENT_SNAPSHOT_JSON_SCHEMA,
  AGENT_EVENT_JSON_SCHEMA,
} from '@agen-ai/agent-protocol/json-schema';
import { validateAgentProviderOutput } from '@agen-ai/agent-runtime';

import { OPENCODE_RECORDINGS, readOpenCodeRecording, type OpenCodeRecordedEvent, type OpenCodeRecording } from '../src/testing/index.js';
import { drive } from './support/drives.js';
import { OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeSyntheticTurn } from './support/harness.js';
import { openRoute } from './support/plantingRoutes.js';
import { PLANTING_SILENCE_MS } from './support/plantingReplay.js';
import { protocolStrings, type ProtocolString } from './support/protocolStrings.js';
import { publishedView } from './support/publishedView.js';

/** The ones the review named, each also planted alone. */
const NAMED = ['tool', 'call', 'completed', 'in_progress'];

const sessionID = OPENCODE_TEST_SESSION;
const todos = Array.from({ length: 105 }, (_, index) => ({ content: `Step ${index}`, status: index % 2 ? 'completed' : 'in_progress' }));
const todoCall = { sessionID, assistantMessageID: 'msg_notices_plan', id: 'call_notices_plan' };
/** A turn whose provider warnings no recording has: OpenCode's toasts, a retry, and a todo list longer than a plan carries. */
const NOTICES: readonly OpenCodeRecordedEvent[] = [
  { event: { type: 'session.retry.scheduled', data: { sessionID, attempt: 2, at: 1, error: { status: 429 } } } },
  { event: { type: 'tui.toast.show', data: { title: 'Formatter', message: 'File skipped', variant: 'warning', duration: 5_000 } } },
  { event: { type: 'tui.toast.show', data: { title: 'Server', message: 'Tool call failed', variant: 'error', duration: 5_000 } } },
  { event: { type: 'session.tool.input.started', data: { ...todoCall, name: 'todowrite' } } },
  { event: { type: 'session.tool.called', data: { ...todoCall, input: { todos }, executed: false } } },
  { event: { type: 'session.tool.success', data: { ...todoCall, content: [{ type: 'text', text: 'Updated' }], metadata: { todos }, executed: false } } },
];
type Scenario = OpenCodeRecording | 'notices';
const SCENARIOS: readonly Scenario[] = [...OPENCODE_RECORDINGS, 'notices'];

/** Every code the provider's source can publish (`opencode_...`), whether or not a replay reaches it. */
function sourceCodes(directory = new URL('../src/node/', import.meta.url)): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? sourceCodes(new URL(`${entry.name}/`, directory))
    : entry.name.endsWith('.ts') ? [...readFileSync(new URL(entry.name, directory), 'utf8').matchAll(/'(opencode_[a-z_]+)'/gu)].map((match) => match[1]!) : []);
}

type Run = Readonly<{ ends: readonly string[]; errors: readonly string[]; strings: readonly (readonly ProtocolString[])[] }>;

/** Identifiers, verbatim like protocol values: references, a form option's value, and a catalog's option ids and selections. */
const EVENT_REFERENCES = new Set(['providerRefs', 'value']);
const CATALOG_REFERENCES = new Set(['providerRefs', 'optionId', 'currentValue']);

/** Every string the application can see after the drive, each published value's own list, deltas left out of the order. */
async function run(name: Scenario, credentials: readonly string[]): Promise<Run> {
  const events = name === 'notices' ? openCodeSyntheticTurn(NOTICES) : readOpenCodeRecording(name);
  const harness = await openRoute('provider_env', undefined, { events: [events] },
    { ...(credentials.length ? { extraSecretValues: credentials } : {}), limits: { eventSilenceMs: PLANTING_SILENCE_MS, serverStartTimeoutMs: 10_000 } });
  try {
    const errors: string[] = [];
    const { record, session } = await drive(name === 'notices' ? 'native-turn' : name,
      (selections) => harness.createSession(openCodeSelectedConfiguration(selections)));
    const view = await publishedView(session, record.outputs, { errors });
    const strings: (readonly ProtocolString[])[] = [];
    for (const output of record.outputs) {
      try {
        validateAgentProviderOutput(output);
      } catch (error) {
        errors.push(`invalid ${output.kind}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (output.kind === 'event' && output.event.type !== 'content.delta') {
        strings.push(protocolStrings(AGENT_EVENT_JSON_SCHEMA.schema, output.event, EVENT_REFERENCES));
      }
    }
    strings.push(protocolStrings(AGENT_CONFIGURATION_CATALOG_JSON_SCHEMA.schema, view.catalog, CATALOG_REFERENCES),
      protocolStrings(AGENT_ENVIRONMENT_SNAPSHOT_JSON_SCHEMA.schema, view.environment),
      ...view.inspected.map((node) => protocolStrings(AGENT_COLLABORATION_NODE_JSON_SCHEMA.schema, node)));
    const deltas = record.outputs.flatMap((output) => (output.kind === 'event' && output.event.type === 'content.delta' ? [output.event] : []));
    strings.push(deltas.flatMap((event) => protocolStrings(AGENT_EVENT_JSON_SCHEMA.schema, event).filter(({ kind }) => kind === 'text')));
    const ends = [...record.outputs.flatMap((output) => (output.kind === 'event' && output.event.type === 'turn.completed'
      ? [`turn ${output.event.payload.outcome}`] : [])), ...record.results];
    return { ends, errors: errors.map(String), strings };
  } finally {
    await harness.dispose();
  }
}

/**
 * Its vocabulary, protocol values and identifiers. Timestamps, and the digests in ids a run's materialization seeds,
 * differ from run to run; neither holds a planted word.
 */
const protocolOf = (strings: readonly ProtocolString[]) => strings.filter(({ kind, value }) => kind !== 'text'
  && !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/u.test(value)).map(({ path, value }) => `${path}=${value.replace(/[0-9a-f]{12,}/gu, '#')}`);

/** Each kind, status, state, outcome, code and other enum member the provider published, and every word of it. */
function credentialsFrom(baselines: readonly Run[]): readonly string[] {
  const values = new Set([...sourceCodes(), ...baselines.flatMap(({ strings }) => strings.flat().filter(({ kind, path }) =>
    kind === 'vocabulary' || /(?:^|\.)code$/u.test(path)).map(({ value }) => value))]);
  const words = [...values].flatMap((value) => [value, ...value.split(/[^a-z]+/u)]);
  return [...new Set(words.filter((word) => /^[a-z][a-z_]{2,}$/u.test(word)))].sort();
}

test('short credentials equal to every kind, status and code the provider publishes, and each word of one, leave every protocol value and '
  + 'identifier as it is: every recording\'s turns complete as with no credential, with valid events, and no text carries a credential',
  { timeout: 900_000 }, async () => {
  const baselines = new Map<Scenario, Run>();
  for (const name of SCENARIOS) baselines.set(name, await run(name, []));
  for (const [name, baseline] of baselines) assert.deepEqual(baseline.errors, [], `${name} baseline`);
  const planted = credentialsFrom([...baselines.values()]);
  assert.deepEqual([...NAMED, 'dynamic_tool_call', 'opencode', 'item', 'started', 'turn', 'warning', 'opencode_toast_warning', 'retrying', 'truncated']
    .filter((word) => !planted.includes(word)), [], planted.join(' '));
  const notices = baselines.get('notices')!.strings.flat().filter(({ path }) => /(?:^|\.)code$/u.test(path)).map(({ value }) => value);
  assert.deepEqual([...new Set(notices)].sort(), ['opencode_model_call_retrying', 'opencode_plan_truncated', 'opencode_toast_error', 'opencode_toast_warning']);

  for (const [name, baseline] of baselines) {
    for (const credentials of [planted, ...NAMED.map((credential) => [credential])]) {
      const label = `${name}, ${credentials.length === 1 ? credentials[0] : `${credentials.length} credentials`}`;
      const shown = await run(name, credentials);
      assert.deepEqual({ ends: shown.ends, errors: shown.errors }, { ends: baseline.ends, errors: [] }, label);
      // Each published value's protocol values, as a multiset: when OpenCode's events interleave depends on timing alone.
      const values = (run: Run) => run.strings.map((strings) => JSON.stringify(protocolOf(strings))).sort();
      assert.deepEqual(values(shown), values(baseline), `${label}: every protocol value as with no credential`);
      const leaked = shown.strings.flat().filter(({ kind, value }) => kind === 'text' && credentials.some((credential) => value.includes(credential)));
      assert.deepEqual(leaked, [], `${label}: no text carries a credential`);
    }
  }
});
