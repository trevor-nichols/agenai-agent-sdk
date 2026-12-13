// ------------------------------------------------------------------------------------------------
//                scenarios.ts - Recording spike scenarios - Dependencies: Claude Agent SDK
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { type PermissionResult, type Query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import { RecordingSession, type PermissionCall } from './session.js';
import { baseOptions, createWorkspace, MCP_SERVER, RAW_ROOT, teeOptions } from './workspace.js';

const require = createRequire(import.meta.url);
const SDK_ROOT = path.dirname(require.resolve('@anthropic-ai/claude-agent-sdk'));
export const BUNDLED = createRequire(path.join(SDK_ROOT, 'package.json'))
  .resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);

const allow = (call: PermissionCall): PermissionResult => ({ behavior: 'allow', updatedInput: call.input });
const remember = (call: PermissionCall): PermissionResult => ({
  behavior: 'allow', updatedInput: call.input,
  updatedPermissions: (call.options.suggestions as PermissionResult extends never ? never : any[]) ?? [],
});
const deny = (message: string): PermissionResult => ({ behavior: 'deny', message });
const isResult = (message: SDKMessage) => message.type === 'result';

type Scenario = (name: string) => Promise<RecordingSession>;

async function single(name: string, prompt: string, setup: (s: RecordingSession) => void, extra = {}): Promise<RecordingSession> {
  const s = new RecordingSession(name);
  setup(s);
  await s.start(baseOptions(createWorkspace(name), extra));
  s.send(prompt);
  await s.waitFor(isResult);
  await s.close();
  return s;
}

export const SCENARIOS: Record<string, Scenario> = {
  'native-turn': (name) => {
    const seen = new Map<string, number>();
    return single(name, [
      'Do these steps in order, one tool call per step:',
      '1) Run `echo spike-hello` with Bash.',
      '2) Run `touch made-by-bash.txt` with Bash.',
      '3) Create notes.txt containing exactly `alpha` with Write.',
      '4) Read notes.txt with Read, then change alpha to beta with Edit.',
      '5) Run `echo ask-rule-check` with Bash.',
      '6) Use ToolSearch to load the task tools, create one task named "spike task" with TaskCreate, then mark it completed with TaskUpdate.',
      '7) Run `ls *.txt` and `grep -n two sample.txt` with Bash.',
      'Then reply with the single word done.',
    ].join('\n'), (s) => {
      s.permission = (call) => {
        const count = (seen.get(call.toolName) ?? 0) + 1;
        seen.set(call.toolName, count);
        if (call.toolName === 'Write') return remember(call);
        if (call.toolName === 'Bash' && count === 2) return deny('The recording denies this command.');
        return allow(call);
      };
    }, teeOptions(name, BUNDLED));
  },
  web: (name) => single(name, 'Use WebFetch on https://example.com and give me its title, then use WebSearch for "Claude Agent SDK" and give one result title. Be brief.', (s) => {
    s.permission = allow;
  }),
  questions: (name) => single(name, 'Use the AskUserQuestion tool exactly once, asking two questions together: (1) single-select "Which color do you prefer?" with options Red and Blue; (2) multi-select "Which fruits do you like?" with options Apple, Banana and Cherry. Then repeat my answers in one line.', (s) => {
    s.permission = (call) => {
      if (call.toolName !== 'AskUserQuestion') return allow(call);
      const questions = call.input.questions as { question: string }[];
      return { behavior: 'allow', updatedInput: { questions, answers: Object.fromEntries([[questions[0]!.question, 'Teal'], [questions[1]!.question, 'Apple, Cherry']]) } };
    };
  }),
  'plan-mode': (name) => {
    let exits = 0;
    return single(name, 'Make a two-step plan to create plan.txt containing "planned", then present it with ExitPlanMode. If I ask for changes, revise once and present it again. After approval, create the file.', (s) => {
      s.permission = (call) => {
        if (call.toolName !== 'ExitPlanMode') return allow(call);
        exits += 1;
        if (exits === 1) return deny('Please add a verification step that reads the file back.');
        const suggestions = (call.options.suggestions as unknown[] | undefined) ?? [];
        return { behavior: 'allow', updatedInput: call.input, updatedPermissions: suggestions as never };
      };
    }, { permissionMode: 'plan' });
  },
  subagents: async (name) => {
    const s = new RecordingSession(name);
    s.permission = (call) => call.toolName === 'Bash' && call.options.agentID ? remember(call) : allow(call);
    await s.start(baseOptions(createWorkspace(name)));
    s.send('Use the Agent tool with subagent_type "reviewer" to review sample.txt; tell it to run `touch reviewed.txt` with Bash after reviewing, and to delegate one quick check to an Explore agent. At the same time start a second Agent (subagent_type "general-purpose", run_in_background true) that runs `sleep 20; touch bg-done.txt` with Bash and reports. Reply briefly as soon as the reviewer finishes; do not wait for the background agent.');
    await s.waitFor(isResult);
    await new Promise((resolve) => setTimeout(resolve, 35_000));
    s.send('Did the background agent finish? Answer in five words.');
    await s.waitResult();
    await s.close();
    return s;
  },
  mcp: (name) => single(name, 'Call the spike-echo echo tool with text "from-project", then the caller-echo echo tool with text "from-caller", then call spike-echo ask_name. Report the results briefly.', (s) => {
    s.permission = allow;
    s.elicitation = () => ({ action: 'accept', content: { name: 'Ada', loud: true } });
  }, { mcpServers: { 'caller-echo': { type: 'stdio', command: process.execPath, args: [MCP_SERVER] } } }),
  'compact-resume-fork': async (name) => {
    const cwd = createWorkspace(name);
    const s = new RecordingSession(name);
    s.permission = allow;
    await s.start(baseOptions(cwd));
    s.send('Remember the word "kiwi". Reply ok.');
    const firstResult = await s.waitFor(isResult) as { session_id: string };
    await s.close();
    const resumed = new RecordingSession(`${name}-resume`);
    resumed.permission = allow;
    await resumed.start(baseOptions(cwd, { resume: firstResult.session_id }));
    resumed.send('What word did I ask you to remember? One word.');
    await resumed.waitFor(isResult);
    await resumed.close();
    const lastAssistant = [...s.messages].reverse().find((m) => m.type === 'assistant' && s.messages.indexOf(m) < s.messages.indexOf(firstResult as never)) as { uuid: string };
    const forked = new RecordingSession(`${name}-fork`);
    forked.permission = allow;
    await forked.start(baseOptions(cwd, { resume: firstResult.session_id, forkSession: true, resumeSessionAt: lastAssistant.uuid }));
    forked.send('Repeat the word from earlier. One word.');
    await forked.waitFor(isResult);
    await forked.close();
    const compact = new RecordingSession(`${name}-compact`);
    compact.permission = allow;
    await compact.start(baseOptions(cwd, { resume: firstResult.session_id }));
    compact.send('/compact');
    await compact.waitFor(isResult);
    compact.send('Reply with the word compacted.');
    await compact.waitResult();
    await compact.call('contextUsage', (q) => q.getContextUsage());
    await compact.close();
    compact.write(RAW_ROOT);
    resumed.write(RAW_ROOT);
    forked.write(RAW_ROOT);
    return s;
  },
  interrupt: async (name) => {
    const s = new RecordingSession(name);
    s.permission = () => 'hold';
    await s.start(baseOptions(createWorkspace(name)));
    s.send('Run `touch interrupted.txt` with Bash.');
    await s.waitForEvent((event) => event.kind === 'can_use_tool');
    await s.call('interrupt', (query) => query.interrupt());
    await s.waitFor(isResult, 60_000).catch(() => undefined);
    for (const held of s.held) held.resolve(deny('The application did not answer before the turn ended.'));
    s.send('Reply with the word after.');
    await s.waitResult();
    await s.close();
    return s;
  },
  config: async (name) => {
    const s = new RecordingSession(name);
    s.permission = allow;
    const { permissionMode: _omit, ...options } = baseOptions(createWorkspace(name));
    await s.start(options);
    const calls: ReadonlyArray<readonly [string, (q: Query) => Promise<unknown>]> = [
      ['initializationResult', (q) => q.initializationResult()],
      ['supportedModels', (q) => q.supportedModels()],
      ['supportedAgents', (q) => q.supportedAgents()],
      ['supportedCommands', (q) => q.supportedCommands()],
      ['mcpServerStatus', (q) => q.mcpServerStatus()],
      ['accountInfo', (q) => q.accountInfo()],
      ['usage', (q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })],
      ['contextUsage', (q) => q.getContextUsage()],
      ['setPermissionMode:auto', (q) => q.setPermissionMode('auto')],
      ['setPermissionMode:acceptEdits', (q) => q.setPermissionMode('acceptEdits')],
      ['setModel:sonnet', (q) => q.setModel('sonnet')],
      ['applyFlagSettings:low', (q) => q.applyFlagSettings({ effortLevel: 'low' })],
      ['setModel:undefined', (q) => q.setModel(undefined)],
      ['applyFlagSettings:null', (q) => q.applyFlagSettings({ effortLevel: null })],
      ['setModel:haiku', (q) => q.setModel('haiku')],
    ];
    for (const [action, run] of calls) await s.call(action, run);
    s.send('Reply with the word configured.');
    await s.waitFor(isResult);
    await s.call('contextUsage:after', (q) => q.getContextUsage());
    await s.call('usage:after', (q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
    await s.close();
    return s;
  },
  steering: async (name) => {
    const s = new RecordingSession(name);
    s.permission = allow;
    await s.start(baseOptions(createWorkspace(name)));
    s.send('Run `sleep 8; touch slept.txt` with Bash, then tell me it finished.');
    await s.waitForEvent((event) => event.kind === 'can_use_tool_reply');
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    s.send('Also mention the word mango in your final reply.', { priority: 'now' } as never);
    await s.waitFor(isResult);
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    const second = s.messages.length;
    s.send('Run `sleep 8; touch slept-again.txt` with Bash, then tell me it finished.');
    await s.waitForEvent((event) => event.kind === 'can_use_tool_reply' && (event.index as number) >= 1);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    s.send('Add the word papaya to your reply.');
    await s.waitFor(isResult, 120_000, second);
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    await s.close();
    return s;
  },
  'structured-output': (name) => single(name, 'Give the capital of France.', (s) => { s.permission = allow; }, {
    outputFormat: { type: 'json_schema', schema: { type: 'object', properties: { capital: { type: 'string' } }, required: ['capital'], additionalProperties: false } },
  }),
  'image-turn': async (name) => {
    const s = new RecordingSession(name);
    await s.start(baseOptions(createWorkspace(name)));
    const png = readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'red.png')).toString('base64');
    s.send([{ type: 'text', text: 'What color is this image? One word.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }]);
    await s.waitFor(isResult);
    await s.close();
    return s;
  },
  'owner-executable': (name) => single(name, 'Run `echo owner-cli` with Bash and reply with its output.', (s) => { s.permission = allow; },
    teeOptions(name, '/Users/tan/.local/bin/claude')),
  'invalid-key': (name) => single(name, 'Reply ok.', () => undefined, {
    env: { ...baseOptions('/').env, ANTHROPIC_API_KEY: 'sk-ant-api03-FAKE-recording-invalid-key-000000000000' },
  }),
  crash: async (name) => {
    const s = new RecordingSession(name);
    s.permission = allow;
    await s.start(baseOptions(createWorkspace(name), teeOptions(name, BUNDLED, undefined, '"type":"assistant"')));
    s.send('Reply ok.');
    await s.waitForEvent((event) => event.kind === 'error' || event.kind === 'end', 60_000).catch(() => undefined);
    await s.close();
    return s;
  },
  'bad-cwd': async (name) => {
    const s = new RecordingSession(name);
    try {
      await s.start(baseOptions('/tmp/nhf-claude-spike/does-not-exist'));
      s.send('Reply ok.');
      await s.waitForEvent((event) => event.kind === 'error' || event.kind === 'end', 60_000);
    } catch (error) {
      s.record('error', { phase: 'start', name: (error as Error).name, message: String((error as Error).message).slice(0, 2000) });
    }
    await s.close().catch(() => undefined);
    return s;
  },
};
