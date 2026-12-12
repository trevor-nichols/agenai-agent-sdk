// ------------------------------------------------------------------------------------------------
//                grokBuildPublicationFuzz.test.ts - Credential-shaped Grok turn text never reaches members, via the real adapter
// ------------------------------------------------------------------------------------------------

import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createGrokBuildAdapterHarness } from './support/grokBuildAdapterTestHarness.js';
import { readGrokBuildFixture, replayGrokBuildTurn, type GrokBuildJson, type GrokBuildPeerMessage, type GrokBuildPeerTurn, type GrokBuildRecordedStep } from '@agen-ai/provider-grok-build/testing';
import {
  assertNotPublished, inspectPublishedCatalogs, injector, list, PUBLICATION_CHECKPOINT, rec, runAnsweredTurn, SECRETS, strings,
  type Holder, type Rec, type Secret,
} from './support/grokBuildPublicationFuzzSupport.js';

const update = (params: Rec) => rec(params.update);
const tool = (params: Rec) => ['tool_call', 'tool_call_update'].includes(String(update(params)?.sessionUpdate)) ? update(params) : undefined;
const grokTool = (holder: Rec | undefined) => rec(rec(holder?._meta)?.['x.ai/tool']);
const usageModels = (params: Rec) => update(params)?.sessionUpdate === 'turn_completed' ? rec(rec(update(params)?.usage)?.modelUsage) : undefined;
const RAW_INPUT = ['command', 'description', 'prompt', 'file_path', 'target_file', 'path', 'url', 'query', 'q'];

interface Field {
  readonly name: string;
  /** `text` keeps Grok's text and adds a secret; `id`, `mcp` and `key` replace a value, an MCP namespace or a key. */
  readonly mode: 'text' | 'id' | 'mcp' | 'key';
  /**
   * Grok's tool name, kind and namespace decide an item's kind, so they are injected in a second pass of their own:
   * in the first, Grok's own tools keep reaching the native mappers that read their input, output and paths.
   */
  readonly classifying?: true;
  readonly find: (method: string, params: Rec) => Holder[];
}

/** Every Grok string the turn mapper reads; assistant and reasoning chunks are the transcript and stay as Grok wrote them. */
const TURN_FIELDS: readonly Field[] = [
  { name: 'tool title', mode: 'text', find: (_, p) => strings(tool(p), ['title']) },
  { name: 'tool input', mode: 'text', find: (_, p) => strings(rec(tool(p)?.rawInput), RAW_INPUT) },
  { name: 'tool output', mode: 'text', find: (_, p) => strings(rec(tool(p)?.rawOutput), ['command', 'current_dir']) },
  { name: 'tool diff path', mode: 'text', find: (_, p) => list(tool(p)?.content).filter((block) => block.type === 'diff').flatMap((block) => strings(block, ['path'])) },
  { name: 'Grok tool label', mode: 'text', find: (_, p) => strings(grokTool(tool(p)), ['label']) },
  { name: 'Grok tool name and kind', mode: 'text', classifying: true, find: (_, p) => strings(grokTool(tool(p)), ['name', 'kind']) },
  { name: 'MCP server namespace', mode: 'mcp', classifying: true, find: (_, p) => strings(grokTool(tool(p)), ['namespace']) },
  { name: 'permission tool call', mode: 'text', find: (m, p) => m !== 'session/request_permission' ? [] : [
    ...strings(rec(p.toolCall), ['title']), ...strings(rec(rec(p.toolCall)?.rawInput), RAW_INPUT), ...strings(grokTool(rec(p.toolCall)), ['name']),
  ] },
  { name: 'permission option name', mode: 'text', find: (m, p) => m === 'session/request_permission' ? list(p.options).flatMap((o) => strings(o, ['name'])) : [] },
  { name: 'permission option id', mode: 'id', find: (m, p) => m === 'session/request_permission' ? list(p.options).flatMap((o) => strings(o, ['optionId'])) : [] },
  { name: 'question text', mode: 'text', find: (m, p) => m === '_x.ai/ask_user_question' ? list(p.questions).flatMap((q) => strings(q, ['question'])) : [] },
  { name: 'question label and description', mode: 'text', find: (m, p) => m !== '_x.ai/ask_user_question' ? []
    : list(p.questions).flatMap((q) => list(q.options).flatMap((o) => strings(o, ['label', 'description']))) },
  { name: 'plan step', mode: 'text', find: (_, p) => update(p)?.sessionUpdate === 'plan' ? list(update(p)?.entries).flatMap((e) => strings(e, ['content'])) : [] },
  { name: 'plan Markdown', mode: 'text', find: (m, p) => m === '_x.ai/exit_plan_mode' ? strings(p, ['planContent']) : [] },
  { name: 'subagent description and type', mode: 'text', find: (_, p) => update(p)?.sessionUpdate === 'subagent_spawned' ? strings(update(p), ['description', 'subagent_type']) : [] },
  { name: 'usage model', mode: 'key', find: (_, p) => Object.keys(usageModels(p) ?? {}).map((model) => [usageModels(p)!, model] as const) },
];

/** Grok's own ids, rewritten wherever they occur so the recorded traffic stays one consistent session. */
const ID_FIELDS: readonly { name: string; find: (params: Rec) => GrokBuildJson[] }[] = [
  { name: 'tool call id', find: (p) => [tool(p)?.toolCallId ?? null] },
  { name: 'subagent session id', find: (p) => update(p)?.sessionUpdate === 'subagent_spawned' ? [update(p)?.child_session_id ?? null] : [] },
];

function messages(steps: readonly GrokBuildRecordedStep[]): (readonly [string, Rec])[] {
  return steps.flatMap((step) => {
    const message = 'notify' in step ? step.notify : 'request' in step ? step.request : undefined;
    const params = rec(message?.params);
    return message && params ? [[message.method, params] as const] : [];
  });
}

/** Recorded-shape steps for what the recordings lack: an ACP plan, an MCP tool, web fetch and web search. */
function withDerivedSteps(recorded: readonly GrokBuildRecordedStep[]): GrokBuildRecordedStep[] {
  const sessionId = messages(recorded).map(([, params]) => params.sessionId).find((id) => typeof id === 'string') ?? null;
  const notify = (value: Rec): GrokBuildRecordedStep => ({ notify: { method: 'session/update', params: { sessionId, update: value } } });
  const call = (toolCallId: string, name: string, kind: string, namespace: string, rawInput: Rec) => [
    notify({ sessionUpdate: 'tool_call', toolCallId, title: name, kind, rawInput, _meta: { 'x.ai/tool': { version: 1, name, kind, namespace, label: name } } }),
    notify({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' }),
  ];
  return [
    notify({ sessionUpdate: 'plan', entries: [{ content: 'Read notes.txt', status: 'completed', priority: 'high' }, { content: 'Report back', status: 'pending', priority: 'low' }] }),
    ...call('call-derived-mcp', 'query', 'other', 'mcp_github', { query: 'open issues' }),
    ...call('call-derived-fetch', 'web_fetch', 'fetch', 'grok_build', { url: 'https://docs.x.ai/overview' }),
    ...call('call-derived-search', 'web_search', 'search', 'grok_build', { query: 'grok build acp' }),
    ...recorded,
  ];
}

/** Injects the secret into every listed field of the recorded steps and counts each field it reached. */
function inject(steps: readonly GrokBuildRecordedStep[], secret: Secret, classifying: boolean, coverage: Map<string, number>) {
  const next = injector(secret);
  const count = (name: string, reached: number) => coverage.set(name, (coverage.get(name) ?? 0) + reached);
  let text = JSON.stringify(steps);
  for (const field of ID_FIELDS) {
    const ids = new Set(messages(steps).flatMap(([, params]) => field.find(params)).filter((id): id is string => typeof id === 'string'));
    for (const id of ids) text = text.replaceAll(JSON.stringify(id), JSON.stringify(next.id()));
    count(field.name, ids.size);
  }
  const injected = JSON.parse(text) as GrokBuildRecordedStep[];
  for (const [method, params] of messages(injected)) {
    for (const field of TURN_FIELDS.filter((candidate) => classifying || !candidate.classifying)) {
      const holders = field.find(method, params);
      count(field.name, holders.length);
      for (const [holder, key] of holders) {
        if (field.mode === 'key') {
          holder[next.id()] = holder[key]!;
          delete holder[key];
        } else {
          holder[key] = field.mode === 'text' ? `${String(holder[key])} ${next.text()}` : field.mode === 'mcp' ? `mcp_${next.id()}` : next.id();
        }
      }
    }
  }
  return injected;
}

interface Asked { readonly method: string; readonly params: Rec; readonly answer: GrokBuildPeerMessage }

/** Replays the steps, recording what Grok asked and what Hostd answered. */
function replayRecording(turn: GrokBuildPeerTurn, steps: readonly GrokBuildRecordedStep[], asked: Asked[]) {
  return replayGrokBuildTurn({ ...turn, async request(method, params) {
    const answer = await turn.request(method, params, { acknowledge: false });
    asked.push({ method, params: rec(params)!, answer });
    return answer;
  } }, steps);
}

/** Every answer Grok received carries Grok's own option id, question text and labels, or Grok's own cancel. */
function assertGrokOwnAnswers(asked: readonly Asked[]) {
  for (const { method, params, answer } of asked) {
    if (answer.error !== undefined) {
      // A plan review's native cancel is ACP's request cancellation; any other error is a broken answer.
      assert.deepEqual([method, answer.error], ['_x.ai/exit_plan_mode', { code: -32_800, message: 'Request cancelled' }]);
      continue;
    }
    const result = rec(answer.result)!;
    if (method === 'session/request_permission') {
      const outcome = rec(result.outcome)!;
      if (outcome.outcome !== 'cancelled') assert.ok(list(params.options).some((option) => option.optionId === outcome.optionId));
    } else if (method === '_x.ai/ask_user_question' && result.outcome === 'accepted') {
      for (const [text, labels] of Object.entries(rec(result.answers)!)) {
        const question = list(params.questions).find((candidate) => candidate.question === text);
        assert.ok(question, "Grok's answer is keyed by its own question text");
        for (const label of labels as string[]) assert.ok(label === 'Other' || list(question.options).some((option) => option.label === label));
      }
    }
  }
}

const RECORDED_TURNS = ['v1.0.77/native-turn.json', 'v1.0.77/shell-permission-and-question.json', 'v1.0.77/plan-mode.json', 'v1.0.77/subagent-permission.json'];
const NATIVE_ITEM_KINDS = ['collaboration_tool_call', 'command_execution', 'file_change', 'mcp_tool_call', 'web_search'];

test('credential-shaped text in every Grok turn field the mapper reads never reaches a member, and Grok receives its own values', async (t: TestContext) => {
  const coverage = new Map<string, number>();
  const firstPassKinds = new Set<string>();
  let selectedInjected = 0;
  for (const secret of SECRETS) {
    for (const [index, path] of RECORDED_TURNS.entries()) {
      for (const classifying of [false, true]) {
        const asked: Asked[] = [];
        const published = Promise.withResolvers<void>();
        let workspace = '';
        const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { displayPolicy: createRedactingDisplayPolicy() }, script: { async onPrompt(turn) {
          const recorded = readGrokBuildFixture<{ turn: GrokBuildRecordedStep[] }>(path, workspace).turn;
          const result = await replayRecording(turn, inject(index === 0 ? withDerivedSteps(recorded) : recorded, secret, classifying, coverage), asked);
          const { sessionId } = turn.prompt.params as { sessionId: string };
          turn.notify('session/update', { sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: PUBLICATION_CHECKPOINT },
          } });
          await published.promise;
          return result;
        } } });
        workspace = harness.workspaceRoot;
        try {
          const session = await harness.openSession();
          const outputs: AgentProviderOutput[] = [];
          let catalogs: unknown;
          await runAnsweredTurn(session, '4', outputs, async () => {
            catalogs = await inspectPublishedCatalogs(session, outputs);
            published.resolve();
          });
          for (const output of classifying ? [] : outputs) {
            if (output.kind === 'event' && output.event.type === 'item.completed') firstPassKinds.add(output.event.payload.itemKind);
          }
          assertNotPublished(catalogs, outputs, secret, path);
          assertGrokOwnAnswers(asked);
          selectedInjected += asked.filter(({ method, answer }) => method === 'session/request_permission'
            && String(rec(rec(answer.result)?.outcome)?.optionId).includes(secret.marker)).length;
        } finally {
          published.resolve();
          await harness.cleanup();
        }
      }
    }
  }
  t.diagnostic(`turn field coverage (injections over ${SECRETS.length} shapes): ${[...coverage].map(([name, count]) => `${name}=${count}`).join(', ')}`);
  assert.deepEqual([...TURN_FIELDS, ...ID_FIELDS].filter(({ name }) => !coverage.get(name)).map(({ name }) => name), []);
  assert.deepEqual(NATIVE_ITEM_KINDS.filter((kind) => !firstPassKinds.has(kind)), [], 'the first pass reaches every tool mapper');
  assert.ok(selectedInjected >= SECRETS.length * 2, 'members answered prompts whose Grok option ids carry credentials');
});
