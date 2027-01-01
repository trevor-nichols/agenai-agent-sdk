// ------------------------------------------------------------------------------------------------
//                controlledLaunchOptions.ts - Scripted CLI preferences through the public Grok session ports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import type { AgentSessionId } from '@agen-ai/agent-protocol';
import type { MaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';
import type { GrokBuildControlReceipt, GrokBuildControlSelection } from '../../src/index.js';
import type { GrokBuildControlledProvider, GrokBuildControlledProviderOptions } from '../../src/node/index.js';
import type { GrokBuildPeer } from '../../src/testing/index.js';

export const permissionModes = ['default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions', 'plan'] as const;
export const launchOptions = [
  'disableWebSearch', 'disableMemory', 'disableSubagents', 'disablePlan', 'disallowedTools', 'denyRules', 'tools',
] as const;
export const launchHelp = `  --permission-mode <MODE>
      Permission mode [possible values: default, acceptEdits, auto, dontAsk, bypassPermissions, plan]
  --disable-web-search
  --no-memory
  --no-subagents
  --no-plan
  --disallowed-tools <TOOLS>
  --sandbox <PROFILE>
  --tools <TOOLS>
  --deny <RULE>`;

type Preferences = Pick<GrokBuildControlSelection, 'permissionMode' | 'webSettings' | 'instructionFiles' | 'nativeSources' | 'sandboxProfile' | typeof launchOptions[number]>;
export type LaunchTrial = {
  apiKey?: boolean;
  planOnly?: boolean;
  sandbox?: GrokBuildControlledProviderOptions['sandbox'];
  warning?: boolean;
  reserved?: boolean;
  approvedSettings?: GrokBuildControlledProviderOptions['approvedSettings'];
  prewritten?: boolean;
  profileText?: string;
  onNewSession?: (session: { homePath: string; cwd: string; id: string; probe: boolean }) => void;
  beforeInput?: (profile: string) => void;
  preferences?: Preferences;
  withdraw?: boolean;
  closeUncertain?: boolean;
};

type Discover = (t: TestContext, trial: LaunchTrial) => Promise<{
  discovery: Awaited<ReturnType<GrokBuildControlledProvider['discover']>>;
  provider: GrokBuildControlledProvider;
  sessionId: AgentSessionId;
  instance: Pick<MaterializedAgentProviderInstance, 'dispose'>;
  peer: GrokBuildPeer;
}>;
type Dispatch = (t: TestContext, trial: LaunchTrial, allowed: boolean) => Promise<{
  peer: GrokBuildPeer;
  result: GrokBuildControlReceipt;
}>;

const base = ['agent', '--no-leader', 'stdio'];
const combined = {
  permissionMode: 'dontAsk', disableWebSearch: true, disableMemory: true, disableSubagents: true, disablePlan: true,
  disallowedTools: ['read_file', 'grep'], denyRules: ['Bash', 'Edit'],
} as const satisfies Preferences;
const combinedArgs = [
  '--permission-mode', 'dontAsk', '--disable-web-search', '--no-memory', '--no-subagents', '--no-plan',
  '--disallowed-tools', 'read_file,grep', '--deny', 'Bash', '--deny', 'Edit',
];

function verifyDelivery({ peer, result }: Awaited<ReturnType<Dispatch>>, preferences: Preferences, flags: readonly string[]) {
  assert.deepEqual(peer.launches.map(launch => launch.args), [base, [...flags, ...base]]);
  const keys = ['permissionMode', ...launchOptions] as const;
  for (const field of keys) {
    const state = result.fields.find(row => row.field === field);
    assert.ok(state);
    assert.equal(state.outcome, 'unavailable');
    assert.equal(Object.hasOwn(state, 'selected'), Object.hasOwn(preferences, field));
    assert.deepEqual(state.selected, preferences[field]);
    const facts = result.observations.filter(fact => 'field' in fact && fact.field === field);
    assert.deepEqual(facts, preferences[field] === undefined ? [] : [{
      kind: 'sent', timing: 'before_input', field, destination: 'launch.' + field, value: preferences[field],
    }]);
  }
}

export function testControlledLaunchOptions(discover: Discover, dispatch: Dispatch, selection: GrokBuildControlSelection) {
  for (const apiKey of [false, true]) {
    const route = apiKey ? 'api-key' : 'harness-login';
    test(`${route} isolates approved launch options from a simultaneous inherited session`, async t => {
      const approvedSettings = { project: { disabledPlugins: [] }, profile: { autoCompactThresholdPercent: 65 } } as const;
      const [explicit, inherited] = await Promise.all([
        dispatch(t, { apiKey, reserved: apiKey, preferences: combined, approvedSettings }, true),
        dispatch(t, { apiKey, reserved: !apiKey }, true),
      ]);
      assert.equal(explicit.result.runtime?.route, route);
      assert.equal(inherited.result.runtime?.route, route);
      verifyDelivery(explicit, combined, combinedArgs);
      const sent = explicit.result.observations.flatMap(fact => fact.kind === 'sent' ? [fact.field] : []);
      const expectedOrder = ['permissionMode', ...launchOptions.filter(field => field in combined), 'autoCompactThresholdPercent'];
      assert.deepEqual(sent.slice(0, expectedOrder.length), expectedOrder);
      assert.equal(explicit.result.fields.find(row => row.field === 'autoCompactThresholdPercent')?.outcome, 'matched');
      verifyDelivery(inherited, {}, []);
    });

    test(`${route} sends each native permission mode without inferring a decision or a mode setter`, async t => {
      for (const permissionMode of permissionModes) {
        const preferences = { permissionMode };
        const run = await dispatch(t, { apiKey, preferences }, true);
        verifyDelivery(run, preferences, ['--permission-mode', permissionMode]);
        assert.equal(run.peer.received.some(frame => frame.method === 'session/set_mode'), false);
      }
    });

    test(`${route} rejects invalid filters, competing writers and impossible confirmation before launch`, async t => {
      const { discovery, provider, sessionId, instance, peer } = await discover(t, { apiKey });
      assert.equal(discovery.kind, 'available');
      assert.deepEqual(discovery.menu.launchOptions, launchOptions);
      assert.deepEqual(discovery.menu.permissionModes, permissionModes);
      assert.deepEqual(discovery.menu.toolIds, [
        'read_file', 'grep', 'search_replace', 'run_terminal_cmd', 'task', 'web_search', 'web_fetch', 'list_dir',
        'write', 'todo_write', 'ask_user_question', 'send_feedback', 'image_gen', 'video_gen', 'x_search',
      ]);
      assert.deepEqual(discovery.menu.includedToolIds, discovery.menu.toolIds);
      assert.deepEqual(discovery.menu.denyRules, [
        'Bash', 'Edit', 'Read', 'Grep', 'MCPTool', 'WebFetch', 'WebSearch', 'Task', 'Write', 'Glob', 'Bash(git *)',
      ]);
      const input = { discovery, sessionId, expiresAtMs: Date.now() + 30_000 };
      for (const invalid of [
        ...launchOptions.slice(0, 4).flatMap(name => [false, 1, 'true', null].map(value => ({ [name]: value }))),
        ...['disallowedTools', 'tools', 'denyRules'].flatMap(name => [null, [], 'Read', [''], ['unknown']].map(value => ({ [name]: value }))),
        { disallowedTools: ['Read'] }, { disallowedTools: ['read_file', 'read_file'] }, { disallowedTools: ['read_file,grep'] },
        { denyRules: ['read_file'] }, { denyRules: ['Bash', 'Bash'] }, { denyRules: ['Bash(*)'] },
        { permissionMode: 'plan', disablePlan: true }, { disableSubagents: true, disallowedTools: ['task'] },
        { disableSubagents: true, denyRules: ['Task'] }, { disallowedTools: ['task'], denyRules: ['Task'] },
        { disableWebSearch: true, disallowedTools: ['web_search'] }, { disableWebSearch: true, disallowedTools: ['web_fetch'] },
        { disallowedTools: ['web_search'], denyRules: ['WebSearch'] }, { disallowedTools: ['web_fetch'], denyRules: ['WebFetch'] },
        { disallowedTools: ['WebSearch'] }, { denyRules: ['task'] }, { tools: ['Read'] }, { allow: ['Read'] },
        { tools: ['write'], disallowedTools: ['write'] }, { tools: ['write', 'write'] }, { tools: ['read_file,grep'] },
        { tools: ['web_fetch'], disableWebSearch: true }, { tools: ['task'], disableSubagents: true },
        { denyRules: ['Write', 'Edit'] }, { denyRules: ['Grep', 'Glob'] }, { denyRules: ['Bash', 'Bash(git *)'] },
        { denyRules: ['Bash(git status)'] }, { disallowedTools: ['write'], denyRules: ['Edit'] },
        { disallowedTools: ['run_terminal_cmd'], denyRules: ['Bash(git *)'] },
        { disableWebSearch: true, denyRules: ['WebSearch'] }, { disableWebSearch: true, denyRules: ['WebFetch'] },
        { disallowedTools: ['read_file'], denyRules: ['Read'] },
        { disallowedTools: ['grep'], denyRules: ['Grep'] }, { disallowedTools: ['run_terminal_cmd'], denyRules: ['Bash'] },
        { disallowedTools: ['search_replace'], denyRules: ['Edit'] }, { flags: ['--no-plan'] }, { permissionMode: 'yoloMode' },
      ]) {
        const result = provider.prepare({ ...input, selection: JSON.parse(JSON.stringify({ ...selection, ...invalid })) });
        assert.equal(result.kind, 'rejected', JSON.stringify(invalid));
        assert.equal(result.receipt.send, 'refused');
      }
      for (const field of ['permissionMode', ...launchOptions] as const) {
        const result = provider.prepare({ ...input, selection: { ...selection, ...combined, tools: ['list_dir'] }, requireBeforeInput: [field] });
        assert.equal(result.kind, 'rejected', field);
        assert.equal(result.receipt.send, 'refused');
      }
      assert.equal(await instance.dispose(), undefined);
      assert.deepEqual(peer.launches.map(launch => launch.args), [base]);
      assert.equal(peer.received.some(frame => frame.method === 'session/prompt'), false);
    });
  }

  test('both routes deliver the built-in allowlist independently of exclusions and command rules', async t => {
    for (const apiKey of [true, false]) {
      const preferences = {
        tools: ['read_file', 'grep', 'list_dir'], disallowedTools: ['write', 'task'], denyRules: ['Bash(git *)', 'Glob'],
      } as const;
      verifyDelivery(await dispatch(t, { apiKey, preferences }, true), preferences, [
        '--disallowed-tools', 'write,task', '--deny', 'Bash(git *)', '--deny', 'Glob', '--tools', 'read_file,grep,list_dir',
      ]);
    }
  });

  test('web and directory removals use canonical inventory IDs independently of the Task rule', async t => {
    const preferences = { disallowedTools: ['web_search', 'web_fetch', 'list_dir'], denyRules: ['Task'] } as const;
    for (const apiKey of [true, false]) {
      verifyDelivery(await dispatch(t, { apiKey, preferences }, true), preferences,
        ['--disallowed-tools', 'web_search,web_fetch,list_dir', '--deny', 'Task']);
    }
  });

  test('a partial installation withholds unavailable menus and rejects each unadvertised option', async t => {
    const { discovery, provider, sessionId, instance, peer } = await discover(t, { planOnly: true });
    assert.equal(discovery.kind, 'available');
    assert.deepEqual(discovery.menu.launchOptions, ['disablePlan']);
    assert.deepEqual(discovery.menu.permissionModes, []);
    assert.equal(discovery.menu.toolIds, undefined);
    assert.equal(discovery.menu.includedToolIds, undefined);
    assert.equal(discovery.menu.denyRules, undefined);
    const input = { discovery, sessionId, expiresAtMs: Date.now() + 30_000 };
    for (const [name, value] of Object.entries(combined)) {
      if (name === 'disablePlan') continue;
      const result = provider.prepare({ ...input, selection: { ...selection, [name]: value } });
      assert.equal(result.kind, 'rejected', name);
      assert.equal(result.receipt.refusal?.code, 'unsupported');
    }
    assert.equal(await instance.dispose(), undefined);
    assert.deepEqual(peer.launches.map(launch => launch.args), [base]);
  });

  test('each disable flag can be selected without affecting any other launch preference', async t => {
    for (const [preferences, flag] of [
      [{ disableWebSearch: true }, '--disable-web-search'], [{ disableMemory: true }, '--no-memory'],
      [{ disableSubagents: true }, '--no-subagents'], [{ disablePlan: true }, '--no-plan'],
    ] as const) {
      verifyDelivery(await dispatch(t, { preferences }, true), preferences, [flag]);
    }
  });

  test('a native rule and an inventory filter are independent launch options', async t => {
    const inventory = { disallowedTools: ['run_terminal_cmd', 'task', 'search_replace'] } as const;
    const rules = { denyRules: ['Read', 'Grep', 'MCPTool', 'WebFetch', 'WebSearch'] } as const;
    verifyDelivery(await dispatch(t, { preferences: inventory }, true), inventory, ['--disallowed-tools', 'run_terminal_cmd,task,search_replace']);
    verifyDelivery(await dispatch(t, { preferences: rules }, true), rules,
      ['--deny', 'Read', '--deny', 'Grep', '--deny', 'MCPTool', '--deny', 'WebFetch', '--deny', 'WebSearch']);
  });

  test('sent settings cannot overcome withdrawn approval or confirm uncertain cleanup', async t => {
    verifyDelivery(await dispatch(t, { preferences: combined, withdraw: true }, false), combined, combinedArgs);
    verifyDelivery(await dispatch(t, { preferences: combined, closeUncertain: true }, true), combined, combinedArgs);
  });
}
