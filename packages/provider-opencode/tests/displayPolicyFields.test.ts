// ------------------------------------------------------------------------------------------------
//                displayPolicyFields.test.ts - Display policies preserve protocol data (D33)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEvent } from '@agen-ai/agent-protocol';
import {
  AGENT_ACCOUNT_QUOTA_SNAPSHOT_JSON_SCHEMA,
  AGENT_ARTIFACT_DESCRIPTOR_JSON_SCHEMA,
  AGENT_COLLABORATION_NODE_JSON_SCHEMA,
  AGENT_CONFIGURATION_CATALOG_JSON_SCHEMA,
  AGENT_ENVIRONMENT_SNAPSHOT_JSON_SCHEMA,
  AGENT_EVENT_JSON_SCHEMA,
} from '@agen-ai/agent-protocol/json-schema';
import { validateAgentProviderOutput, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { OPENCODE_RECORDINGS } from '../src/testing/index.js';
import { assertSameReplay, readOutputs } from './support/differential.js';
import { drive } from './support/drives.js';
import { createOpenCodeHarness, ofType, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY,
  OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';
import { ACCOUNTS, CANCELED_LOGIN, CONSOLE_QUOTA, ENVIRONMENT, LOGIN, QUOTA, SIGN_IN_NEEDED } from './support/httpSources.js';
import { runParity, type ParityScenario } from './support/parity.js';
import { bracketingPolicy } from './support/policies.js';
import { publishedView } from './support/publishedView.js';
import { record } from './support/tolerance.js';

const UNTAG = /[⟦⟧]/gu;
const TAGGED = /[⟦⟧]/u;

test('a native retry keeps its owner and HTTP facts, publishes its warning text once, and delivers the answer', async () => {
  const sessionID = OPENCODE_TEST_SESSION;
  const message = { sessionID, assistantMessageID: 'msg_policy_retry_answer', ordinal: 0 };
  const native = [
    { event: { type: 'session.retry.scheduled', data: { sessionID, attempt: 2, at: 1, error: { status: 429 } } } },
    { event: { type: 'tui.toast.show', data: { title: 'Formatter', message: 'File skipped', variant: 'warning', duration: 5_000 } } },
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: `The answer included ${OPENCODE_TEST_KEY}.` } } },
    { event: { type: 'session.text.ended', data: { ...message, text: `The answer included ${OPENCODE_TEST_KEY}.` } } },
  ];
  const inputs: string[] = [];
  const policy: ProviderDisplayPolicy = (value, context) => {
    if (context.kind === 'display') inputs.push(value);
    return bracketingPolicy(value, context);
  };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(native)] }, { options: { displayPolicy: policy } });
  try {
    const session = await harness.createSession();
    const events = await runOpenCodeTurn(session, openCodeTurn('User prompt')).catch((error: unknown) => {
      throw new assert.AssertionError({ message: 'retry and the subsequent answer must finish', actual: error, expected: 'completed' });
    });
    assert.ok(inputs.every((value) => !value.includes(OPENCODE_TEST_KEY)));
    assert.ok(!inputs.includes('provider'), 'retry ownership is protocol vocabulary');
    assert.deepEqual(ofType(events, 'runtime.retrying').map(({ payload }) => payload), [{
      owner: 'provider', attempt: 2, delayMs: 0,
      error: { category: 'rate_limited', code: 'opencode_model_call_retrying', message: '⟦OpenCode is retrying the model call.⟧',
        recovery: { kind: 'none' }, context: { component: 'provider-opencode', operation: 'opencode.turn', status: '429' } },
    }]);
    assert.equal(ofType(events, 'turn.started')[0]?.payload.message, 'User prompt');
    assert.equal(ofType(events, 'runtime.warning')[0]?.payload.message, '⟦Formatter⟧: ⟦File skipped⟧');
    assert.equal(ofType(events, 'content.delta').map(({ payload }) => payload.delta).join(''), '⟦The answer included [REDACTED].⟧');
    assert.deepEqual(ofType(events, 'turn.completed').map(({ payload }) => payload), [{ outcome: 'completed', structuredOutput: { kind: 'not_requested' } }]);
    events.forEach(parseAgentEvent);
  } finally {
    await harness.dispose();
  }
});

test('the publication backstop leaves the provider\'s own descriptors as written, even one a credential equals, and sends no credential to the '
  + 'display policy', async () => {
  const credential = 'provider-opencode';
  const sessionID = OPENCODE_TEST_SESSION;
  const retry = { event: { type: 'session.retry.scheduled', data: { sessionID, attempt: 1, error: { status: 503 } } } };
  const inputs: string[] = [];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([retry])], credentialValue: credential }, {
    driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: credential } } },
    options: { displayPolicy: (value, context) => {
      inputs.push(value);
      return bracketingPolicy(value, context);
    } },
  });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Keep going'));
    assert.deepEqual(ofType(events, 'runtime.retrying').map(({ payload }) => payload.error.context),
      [{ component: 'provider-opencode', operation: 'opencode.turn', status: '503' }]);
    assert.ok(inputs.every((value) => !value.includes(credential)));
  } finally {
    await harness.dispose();
  }
});

type Schema = Readonly<Record<string, unknown>>;
const schemas = (value: unknown): readonly Schema[] => Array.isArray(value) ? value.map(record).filter((entry) => entry !== undefined) : [];
const valuesOf = (schema: Schema): readonly unknown[] | undefined =>
  Object.hasOwn(schema, 'const') ? [schema.const] : Array.isArray(schema.enum) ? schema.enum : undefined;

/** Resolve the generated schema independently of the provider and find every vocabulary or constrained string present. */
function protectedStrings(root: Schema, value: unknown): readonly string[] {
  const definitions = record(root.$defs);
  const resolve = (schema: Schema): Schema => typeof schema.$ref === 'string'
    ? resolve(record(definitions?.[schema.$ref.slice('#/$defs/'.length)]) ?? {}) : schema;
  function matches(input: Schema, member: unknown): boolean {
    const schema = resolve(input);
    const choices = valuesOf(schema);
    if (choices && !choices.includes(member)) return false;
    const object = record(member);
    if (schema.type === 'object' && !object) return false;
    if (schema.type === 'array' && !Array.isArray(member)) return false;
    if (schema.type === 'string' && typeof member !== 'string') return false;
    if (!object) return true;
    if (Array.isArray(schema.required) && !schema.required.every((key) => typeof key === 'string' && Object.hasOwn(object, key))) return false;
    return Object.entries(record(schema.properties) ?? {}).every(([key, property]) =>
      !Object.hasOwn(object, key) || matches(record(property) ?? {}, object[key]));
  }
  function walk(input: Schema, member: unknown): readonly string[] {
    const schema = resolve(input);
    const candidates = [...schemas(schema.anyOf), ...schemas(schema.oneOf)];
    const variants = [...schemas(schema.allOf), ...candidates.filter((branch) => matches(branch, member))];
    const nested = variants.flatMap((variant) => walk(variant, member));
    if (typeof member === 'string') {
      const constraint = schema.pattern !== undefined && schema.pattern !== '^(?:\\S|\\S[\\s\\S]*\\S)$';
      return valuesOf(schema) || schema.format !== undefined || constraint ? [member, ...nested] : nested;
    }
    if (Array.isArray(member) && record(schema.items)) return [...nested, ...member.flatMap((entry: unknown) => walk(record(schema.items)!, entry))];
    const properties = record(schema.properties);
    return [...nested, ...Object.entries(record(member) ?? {}).flatMap(([key, entry]) => {
      const child = record(properties?.[key]);
      return child ? walk(child, entry) : [];
    })];
  }
  return walk(root, value);
}

const structural = (schema: Schema, value: unknown) => {
  const protectedValues = protectedStrings(schema, value);
  assert.deepEqual(protectedValues.filter((entry) => TAGGED.test(entry)), [], 'protocol vocabulary and constrained data carry no display tags');
  return protectedValues;
};

function untagged(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(UNTAG, '');
  if (Array.isArray(value)) return value.map(untagged);
  if (value instanceof Uint8Array) return value;
  const object = record(value);
  return object ? Object.fromEntries(Object.entries(object).map(([key, entry]) => [key, untagged(entry)])) : value;
}

test('recorded turns, operations, catalogs and inspected nodes keep protocol vocabulary and data under a bracketing policy', async () => {
  for (const name of OPENCODE_RECORDINGS) {
    const run = async (displayPolicy?: ProviderDisplayPolicy) => {
      const harness = await createOpenCodeHarness({ events: [name] }, displayPolicy ? { options: { displayPolicy } } : {});
      try {
        const { record: { outputs, results }, session } = await drive(name,
          (selections) => harness.createSession(openCodeSelectedConfiguration(selections)));
        const view = await publishedView(session, outputs);
        const vocabulary = outputs.flatMap((output) => {
          validateAgentProviderOutput(output);
          return output.kind === 'event' ? structural(AGENT_EVENT_JSON_SCHEMA.schema, output.event) : output.kind === 'artifact'
            ? structural(AGENT_ARTIFACT_DESCRIPTOR_JSON_SCHEMA.schema, output.candidate.descriptor) : [];
        });
        vocabulary.push(...structural(AGENT_CONFIGURATION_CATALOG_JSON_SCHEMA.schema, view.catalog),
          ...structural(AGENT_ENVIRONMENT_SNAPSHOT_JSON_SCHEMA.schema, view.environment),
          ...view.inspected.flatMap((node) => structural(AGENT_COLLABORATION_NODE_JSON_SCHEMA.schema, node)));
        assert.ok(vocabulary.length > 0, name);
        const published = outputs.flatMap((output): readonly AgentProviderOutput[] =>
          // D55 marks report what the policy changed and are covered by the request tests; artifacts are counted apart.
          output.kind === 'artifact' || (output.kind === 'event' && output.event.type === 'runtime.warning' &&
          ['opencode_permission_display_altered', 'opencode_form_display_altered'].includes(output.event.payload.code))
            ? [] : [untagged(output) as AgentProviderOutput]);
        return { artifacts: outputs.filter((output) => output.kind === 'artifact').length, replay: {
          public: { outputs: readOutputs(published), results, catalog: untagged(view.catalog), inspected: untagged(view.inspected),
            environment: untagged(view.environment) }, roots: [harness.root],
          // A compaction's message id is new on every request, so the two replays compare it by its presence.
          writes: harness.requests().filter(({ kind, method }) => kind === 'request' && method !== 'GET').map(({ method, path, body }) => ({ method, path,
            body: String(path).endsWith('/compact') && typeof body?.id === 'string' ? { ...body, id: '<compaction>' } : body })) } };
      } finally {
        await harness.dispose();
      }
    };
    const baseline = await run();
    const tagged = await run(bracketingPolicy);
    // A plan artifact is OpenCode's Markdown byte for byte: a policy that changes its text leaves none, the answer staying the transcript.
    assert.deepEqual([baseline.artifacts, tagged.artifacts], [name === 'plan-agent' ? 1 : 0, 0], name);
    assertSameReplay(name, { credential: baseline.replay, ordinary: tagged.replay });
  }
});

test('scripted authentication, environment and quota reads keep protocol data under a bracketing policy', async () => {
  for (const source of [ACCOUNTS, SIGN_IN_NEEDED, LOGIN, CANCELED_LOGIN, ENVIRONMENT, QUOTA, CONSOLE_QUOTA]) {
    const tagged: ParityScenario = {
      ...source,
      harness: { ...source.harness, options: { ...source.harness?.options, displayPolicy: bracketingPolicy } },
    };
    const [before, after] = [await runParity(source), await runParity(tagged)];
    if (source === ENVIRONMENT) after.published.values.forEach((value) => structural(AGENT_ENVIRONMENT_SNAPSHOT_JSON_SCHEMA.schema, value));
    if (source === QUOTA || source === CONSOLE_QUOTA) {
      after.published.values.forEach((value) => structural(AGENT_ACCOUNT_QUOTA_SNAPSHOT_JSON_SCHEMA.schema, value));
    }
    for (const value of after.published.values) {
      if (record(value)?.kind !== 'authentication') continue;
      const output = validateAgentProviderOutput(value);
      assert.ok(output.kind === 'authentication');
      const { accountLabel: _label, error: _error, ...technical } = output.progress;
      assert.ok(!TAGGED.test(JSON.stringify(technical)));
    }
    assertSameReplay(source.name, {
      credential: { public: { published: before.published }, writes: before.writes, roots: [] },
      ordinary: { public: { published: untagged(after.published) }, writes: after.writes, roots: [] },
    });
  }
});
