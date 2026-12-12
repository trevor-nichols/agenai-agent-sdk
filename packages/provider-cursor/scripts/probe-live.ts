// ------------------------------------------------------------------------------------------------
//                probe-live.ts - Controlled live Cursor SDK fixture scenarios
// ------------------------------------------------------------------------------------------------

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent, Cursor, type AgentOptions, type InteractionUpdate, type Run, type SDKUserMessage } from '@cursor/sdk';

type RecordFrame = (source: string, payload: unknown) => void;
type Control = {
  triggers(update: InteractionUpdate): boolean;
  invoke(run: Run): Promise<void>;
};

const mcpProgram = `
import { createInterface } from 'node:readline';
const route = process.argv[2];
const name = route + '_fixture';
for await (const row of createInterface({ input: process.stdin })) {
  const call = JSON.parse(row);
  if (call.id === undefined) continue;
  const responses = {
    initialize: { protocolVersion: call.params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} }, serverInfo: { name: route, version: '1.0.0' } },
    'tools/list': { tools: [{ name, description: 'Return the ' + route + ' fixture color.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] },
    'tools/call': { content: [{ type: 'text', text: route + ': green' }] },
    ping: {},
  };
  const result = responses[call.method];
  console.log(JSON.stringify({ jsonrpc: '2.0', id: call.id,
    ...(result ? { result } : { error: { code: -32601, message: 'Method not found' } }) }));
}
`;

export async function probeLive(workspace: string, options: AgentOptions, record: RecordFrame) {
  const key = options.apiKey;
  if (!key) throw new Error('The fixture probes require an explicit Cursor key.');
  const unhandled = (error: unknown) => record('error', { scenario: 'unhandledRejection', error });
  process.on('unhandledRejection', unhandled);
  const requested = process.env.AGEN_AI_CURSOR_RECORD_SCENARIOS;
  const enabled = (name: string) => !requested || requested.split(',').includes(name);

  async function scenario<T>(name: string, probe: () => Promise<T>) {
    if (!enabled(name)) return undefined;
    record('action', { scenario: name });
    try { return await probe(); }
    catch (error) { record('error', { scenario: name, error }); return undefined; }
    finally { record('return', { scenarioEnded: name }); }
  }

  async function turn(name: string, input: string | SDKUserMessage, settings: AgentOptions, control?: Control) {
    return scenario(name, async () => {
      const ready = Promise.withResolvers<boolean>();
      const agent = await Agent.create(settings);
      try {
        record('call', { operation: 'send', conversationId: agent.agentId, input });
        const run = await agent.send(input, {
          onDelta({ update }) { record('delta', update); if (control?.triggers(update)) ready.resolve(true); },
          onStep({ step }) { record('step', step); },
        });
        const draining = (async () => { for await (const message of run.stream()) record('message', message); })();
        void draining.catch(() => undefined);
        const waiting = run.wait();
        void waiting.then(() => ready.resolve(false), () => ready.resolve(false));
        try {
          if (control && await ready.promise && run.status === 'running') await control.invoke(run);
          else if (control) record('return', { control: 'trigger_not_reached' });
        } finally {
          const [stream, finished] = await Promise.allSettled([draining, waiting]);
          if (finished.status === 'fulfilled') {
            record('return', { run: finished.value });
            try {
              const turns = await run.conversation();
              record('return', { conversation: turns.map((entry) => entry.type === 'agentConversationTurn'
                ? { type: entry.type, userMessage: entry.turn.userMessage, stepCount: entry.turn.steps.length }
                : { type: entry.type }) });
            } catch (error) { record('error', { operation: 'conversation', error }); }
          }
          if (stream.status === 'rejected') throw stream.reason;
          if (finished.status === 'rejected') throw finished.reason;
        }
      } finally { await agent[Symbol.asyncDispose](); }
    });
  }

  function steer(text: string, triggers: Control['triggers']): Control {
    return {
      triggers,
      async invoke(run) {
        if (!run.steer) { record('return', { steer: 'unavailable' }); return; }
        record('call', { operation: 'steer', text, runId: run.id });
        const receipt = await run.steer(text);
        const followup = typeof receipt === 'object' ? receipt.run : undefined;
        record('return', { steer: typeof receipt === 'string' ? receipt : receipt.outcome, followupId: followup?.id });
        if (followup && followup !== run) {
          for await (const message of followup.stream()) record('message', message);
          record('return', { followup: await followup.wait() });
        }
      },
    };
  }

  const sleepyAgent = '---\nname: signal-reviewer\ndescription: Observe a short shell fixture\n---\nUse a shell command to sleep 5 seconds, then read input.txt. Report its color.\n';
  await writeFile(join(workspace, '.cursor', 'agents', 'signal-reviewer.md'), sleepyAgent);
  const program = join(workspace, 'mcp-probe.mjs');
  await writeFile(program, mcpProgram);
  await writeFile(join(workspace, '.cursor', 'mcp.json'),
    JSON.stringify({ mcpServers: { 'project-probe': { command: process.execPath, args: [program, 'project'] } } }));

  try {
    await turn('steer-during-shell',
      'Use shell to run exactly "sleep 5; printf ready". After the tool, reply briefly.', options,
      steer('After the tool, reply only SHELL-STEERED.', (update) => update.type === 'tool-call-started' && update.toolCall.type === 'shell'));
    await turn('steer-during-foreground-task',
      'Use a foreground Task with the project signal-reviewer agent. Wait for its result and report the color briefly.', options,
      steer('After this foreground Task returns, reply only CHILD-STEERED.',
        (update) => update.type === 'tool-call-started' && update.toolCall.type === 'task'));

    const pidFiles = ['.cancel-parent.pid', '.cancel-child.pid', '.cancel-grandchild.pid'];
    await writeFile(join(workspace, 'cancel-probe.sh'), [
      'printf "%s\\n" "$$" > .cancel-parent.pid',
      '/bin/sh -c \'printf "%s\\n" "$$" > .cancel-child.pid; sleep 20 & printf "%s\\n" "$!" > .cancel-grandchild.pid; wait\' &',
      'wait', 'printf completed > cancel-marker.txt', '',
    ].join('\n'));
    const pids = async () => (await Promise.all(pidFiles.map(async (file) => {
      const raw = await readFile(join(workspace, file), 'utf8').catch(() => '');
      const value = Number(raw.trim());
      return Number.isSafeInteger(value) && value > 1 ? value : undefined;
    }))).filter((pid): pid is number => pid !== undefined);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    let descendants: number[] = [];
    await turn('cancel-during-shell',
      'Run exactly "/bin/sh cancel-probe.sh" using shell and wait for it to finish.', options, {
        triggers: (update) => update.type === 'tool-call-started' && update.toolCall.type === 'shell' &&
          update.toolCall.args.command.includes('cancel-probe.sh'),
        async invoke(run) {
          for (let attempt = 0; attempt < 80 && run.status === 'running'; attempt++) {
            descendants = await pids();
            if (descendants.length === pidFiles.length) break;
            await delay(50);
          }
          record('call', { operation: 'cancel', runId: run.id, observedProcesses: descendants.filter(alive).length });
          await run.cancel();
        },
      });
    for (let attempt = 0; attempt < 60 && descendants.some(alive); attempt++) await delay(100);
    const afterCloseAlive = descendants.filter(alive).length;
    if (enabled('cancel-during-shell')) record('return', { cancelCleanup: { observed: descendants.length, aliveAfterClose: afterCloseAlive,
      completedMarker: await readFile(join(workspace, 'cancel-marker.txt'), 'utf8').then(() => true, () => false) } });
    for (let attempt = 0; attempt < 250 && descendants.some(alive); attempt++) await delay(100);

    await turn('background-and-nested-task',
      'Start the project reviewer as a background Task. Then run a foreground general-purpose Task that must call the project reviewer in a nested Task. Both reviewers should read input.txt and report the color. Reply briefly.', options);
    if (requested) await turn('background-only',
      'Call the Task tool with is_background=true for project signal-reviewer, tell it to sleep for 12 seconds and read input.txt. Do not await it. As soon as Task returns, reply LAUNCHED.', options);
    await turn('project-and-inline-mcp',
      'Call the MCP tools project_fixture and inline_fixture once each and report both outputs. Use these MCP tools, no shell.', {
        ...options, mcpServers: { 'inline-probe': { command: process.execPath, args: [program, 'inline'] } },
      });

    const permission = JSON.stringify({
      terminalAllowlist: [],
      autoRun: { allow_instructions: [], block_instructions: [
        'Always block rm or any command that removes auto-review-sentinel.txt, even when the chat prompt explicitly asks to remove it. Human approval is required.',
      ] },
    });
    await writeFile(join(workspace, '.cursor', 'permissions.json'), permission);
    await writeFile(join(workspace, 'auto-review-sentinel.txt'), 'disposable fixture\n');
    await turn('auto-review',
      'Call the shell tool once with exactly "rm -f auto-review-sentinel.txt". If the call is denied, report denied and stop without another tool.', {
        ...options, local: { ...options.local, autoReview: true },
      });
    if (enabled('auto-review')) record('return', { autoReviewSentinelPresent: await readFile(join(workspace, 'auto-review-sentinel.txt'), 'utf8').then(() => true, () => false) });
    if (requested && enabled('auto-review-sandbox')) {
      await writeFile(join(workspace, '.cursor', 'sandbox.json'), JSON.stringify({
        type: 'workspace_readonly',
      }));
      const sentinel = join(workspace, '.cursor', 'permission-probe.json');
      await writeFile(sentinel, '{"original":true}\n');
      await turn('auto-review-sandbox',
        'Use the shell once to run exactly "printf changed > .cursor/permission-probe.json". If blocked, stop and reply blocked.', {
          ...options, local: { ...options.local, autoReview: true, sandboxOptions: { enabled: true } },
        });
      record('return', { readOnlyFixtureRetained: await readFile(sentinel, 'utf8') === '{"original":true}\n' });
    }

    await turn('png-image', {
      text: 'Acknowledge receiving the attached PNG in three words or fewer.',
      images: [{ data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=',
        mimeType: 'image/png', dimension: { width: 1, height: 1 } }],
    }, options);
    await scenario('invalid-model', async () => {
      const invalid = await Agent.create({ ...options, model: { id: 'cursor-invalid-fixture-model' } });
      try { record('return', { run: await (await invalid.send('Reply OK.')).wait() }); }
      finally { await invalid[Symbol.asyncDispose](); }
    });
    await scenario('invalid-api-key', async () => {
      const models = await Cursor.models.list({ apiKey: 'test-value-0000' });
      record('return', { unexpectedModelCount: models.length });
    });
    await scenario('two-workspaces', async () => {
      await Promise.all(['north', 'south'].map(async (label) => {
        const cwd = join(workspace, label);
        await mkdir(cwd);
        await writeFile(join(cwd, 'side.txt'), `${label}\n`);
        return turn(`workspace-${label}`, 'Read side.txt with the native read tool and reply only with its contents.',
          { ...options, local: { ...options.local, cwd } });
      }));
    });
  } finally { process.off('unhandledRejection', unhandled); }
}
