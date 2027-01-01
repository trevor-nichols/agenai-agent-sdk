// ------------------------------------------------------------------------------------------------
//                structured.ts - One approved Claude structured query through the installed peer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { createAgentHost } from '@agen-ai/agent-host';
import {
  parseAgentInstanceId, parseAgentSessionId, type AgentStructuredOutputRequest, type AgentStructuredOutputResult,
} from '@agen-ai/agent-protocol';
import { CLAUDE_CODE_PROVIDER_KEY, parseClaudeCodeControlReceipt } from '@agen-ai/provider-claude-code';
import { createClaudeCodeControlledProvider, type ClaudeCodeControlledProviderOptions } from '@agen-ai/provider-claude-code/node';
import { claudeFixture } from './controls.js';

const answer = { title: 'private-structured-value' };
const description = 'private-structured-schema';
const text = 'Complete one private structured task.';
const cases = {
  valid: { stop_reason: 'tool_use', structured_output: answer, result: '' },
  // Model the content-filter regression with a success-shaped frame and a plausible stale answer.
  // An inert CLI can verify the consumer response. Real pair qualification is separate.
  filtered: { stop_reason: 'refusal', structured_output: answer, result: '' },
  invalid: { stop_reason: 'tool_use', structured_output: { ...answer, undeclared: true }, result: '' },
  missing: { stop_reason: 'end_turn', result: JSON.stringify(answer) },
} as const;
const reasons = { filtered: 'refused', invalid: 'schema_mismatch', missing: 'missing_output' } as const;
type Scenario = keyof typeof cases;
type Route = 'api-key' | 'harness-login';

// Each threshold is an independent context report. A percentage on the environment
// does not establish a particular trigger or an observed compaction.
const tuning = {
  'api-key': {
    selection: { autoCompactWindow: 100_000 },
    compaction: { settings: { autoCompactEnabled: true, autoCompactWindow: 100_000 }, threshold: 67_000 },
  },
  'harness-login': {
    selection: { autoCompactPercent: 65 },
    compaction: { settings: { autoCompactEnabled: true }, threshold: 87_000, percent: 65 },
  },
} as const;

function request() {
  return {
    kind: 'json_schema', schema: {
      type: 'object', properties: { title: { type: 'string', description } }, required: ['title'], additionalProperties: false,
    },
  } satisfies AgentStructuredOutputRequest;
}

async function verifyQuery(root: string, route: Route, scenario: Scenario) {
  const workingDirectory = join(root, 'trial');
  const configDir = join(root, 'state');
  for (const path of [root, workingDirectory, configDir]) await mkdir(path, { mode: 0o700 });
  const advanced = scenario === 'valid' ? tuning[route] : undefined;
  const cli = await claudeFixture(root, 'low', {
    structured: { route, result: cases[scenario], ...(advanced && { compaction: advanced.compaction }) },
  });
  const instanceId = parseAgentInstanceId('claude-structured');
  const sessionId = parseAgentSessionId(randomUUID());
  const marker = randomUUID();
  const sourcePolicy = { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const;
  let approval: ReturnType<ClaudeCodeControlledProviderOptions['readApproval']> = null;
  const provider = createClaudeCodeControlledProvider({
    version: 1, credentials: route === 'api-key' ? { apiKey: marker } : 'harness-login', configDir, sourcePolicy,
    pathToClaudeCodeExecutable: cli.command, env: { HOME: root, PATH: dirname(process.execPath) },
    readAuthority: () => 'approved-structured-revision',
    readApproval: scope => scope.instanceId === instanceId && scope.sessionId === sessionId
      && scope.workingDirectory === workingDirectory ? approval : null,
  });
  const host = await createAgentHost({
    drivers: [provider.driver], instances: [{ instanceId, providerKey: CLAUDE_CODE_PROVIDER_KEY, driverConfiguration: {} }],
  });
  async function execute() {
    const discovery = await provider.discover({ instanceId, workingDirectory });
    if (discovery.kind !== 'available') throw new Error(discovery.reason.code);
    const output = request();
    const prepared = provider.prepare({
      discovery, sessionId, output, expiresAtMs: Date.now() + 60_000,
      selection: {
        ...sourcePolicy, model: cli.model, permissionMode: 'default', effort: 'low',
        ...(advanced && { ...advanced.selection, compaction: 'auto', permissionPrompts: 'none' } as const),
      },
      requireBeforeInput: ['effort', 'permissionMode'],
    });
    if (prepared.kind !== 'ready') throw new Error(prepared.reason.code);
    const { launch } = prepared;
    assert.equal(launch.proposal.structuredOutput, 'session');
    output.schema.properties.title.description = 'changed-after-preparation';
    const approved = launch.readOutput?.();
    assert.ok(approved && isDeepStrictEqual(approved, request()));
    assert.ok(Object.isFrozen(approved.schema));
    assert.equal(JSON.stringify(launch).includes(description), false);
    assert.equal((await cli.inputs()).length, 0);
    approval = launch.approval;
    const session = await host.openSession({
      instanceId, sessionId, cwd: workingDirectory, configuration: launch.configuration, output: approved,
    });
    const parts = [{ type: 'text', text }] as const;
    const results: AgentStructuredOutputResult[] = [];
    try {
      const turn = await session.run({ parts, interactionMode: launch.interactionMode }, {
        onEvent(event) { if (event.type === 'turn.completed') results.push(event.payload.structuredOutput); },
        async onRequest() { throw new Error('Unexpected structured query request'); },
      });
      assert.equal(turn.outcome, 'completed');
      assert.equal(results.length, 1);
      const [result] = results;
      assert.ok(result && isDeepStrictEqual(turn.structuredOutput, result));
      if (scenario === 'valid') assert.ok(isDeepStrictEqual(result, { kind: 'json', value: answer }));
      else {
        assert.equal(result.kind, 'unavailable');
        assert.equal(result.reason, reasons[scenario]);
        assert.equal(JSON.stringify(result).includes(answer.title), false);
      }
    } finally {
      await session.close();
    }
    return { launch, approved, parts };
  }
  const { launch, approved, parts } = await execute().finally(async () => {
    approval = null;
    await host.dispose();
  });

  const processes = await cli.launches();
  const initializations = await cli.initializations();
  assert.equal(processes.length, 2);
  assert.equal(initializations.length, 2);
  for (const [index, { argv, envNames }] of processes.entries()) {
    const schema = argv.filter(arg => arg.startsWith('--json-schema'));
    assert.ok(isDeepStrictEqual(schema, index === 0 ? [] : ['--json-schema=' + JSON.stringify(approved.schema)]));
    assert.ok(isDeepStrictEqual(initializations[index]?.jsonSchema, index === 0 ? undefined : approved.schema));
    assert.equal(envNames.includes('ANTHROPIC_API_KEY'), route === 'api-key');
    const tuned = index === 1 && advanced;
    assert.deepEqual(argv.filter(arg => arg.startsWith('--permission-prompts')), tuned ? ['--permission-prompts=none'] : []);
    assert.equal(envNames.includes('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'), Boolean(tuned && route === 'harness-login'));
    assert.equal(argv.filter(arg => arg === '--settings').length, tuned ? 1 : 0);
    if (tuned) assert.ok(isDeepStrictEqual(JSON.parse(argv[argv.indexOf('--settings') + 1]!), tuned.compaction.settings));
  }
  const prompts = await cli.inputs();
  assert.equal(prompts.length, 1);
  assert.ok(isDeepStrictEqual(prompts[0]?.message, { role: 'user', content: parts }));
  const json = JSON.stringify(launch.receipt());
  for (const value of [root, marker, text, description, answer.title]) assert.equal(json.includes(value), false);
  const receipt = parseClaudeCodeControlReceipt(JSON.parse(json));
  assert.equal(receipt.runtime?.route, route);
  assert.equal(receipt.ids.sessionId, prompts[0]?.session_id);
  assert.equal(receipt.ids.requestId, prompts[0]?.uuid);
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.send, 'settled');
  assert.equal(receipt.cleanup, 'confirmed');
  assert.equal(receipt.invalidation, undefined);
  if (advanced) {
    const events = receipt.observations;
    assert.ok(events.some(event => event.kind === 'sent' && event.field === 'permissionPrompts' && event.value === 'none'));
    assert.ok(events.some(event => event.kind === 'reported' && event.source === 'context'
      && event.field === 'autoCompactEnabled' && event.value === true));
    assert.ok(events.some(event => event.kind === 'reported' && event.source === 'context'
      && event.field === 'autoCompactThreshold' && event.value === advanced.compaction.threshold));
    if (route === 'api-key') {
      assert.ok(events.some(event => event.kind === 'reported' && event.source === 'context'
        && event.field === 'autoCompactWindow' && event.value === 100_000));
    } else {
      assert.ok(events.some(event => event.kind === 'sent' && event.field === 'autoCompactPercent'
        && event.value === 65 && event.destination === 'queryOptions.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'));
      assert.equal(receipt.fields.find(row => row.field === 'autoCompactPercent')?.outcome, 'unavailable');
    }
  }
}

export async function verifyStructuredControls(root: string) {
  for (const route of ['api-key', 'harness-login'] as const) {
    for (const scenario of ['valid', 'filtered', 'invalid', 'missing'] as const) {
      await verifyQuery(join(root, route + '-' + scenario), route, scenario);
    }
  }
}
