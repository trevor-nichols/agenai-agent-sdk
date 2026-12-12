// ------------------------------------------------------------------------------------------------
//                installedThreadBinding.ts - Whether the installed Codex's running or resumed thread follows a changed config.toml, offline - Dependencies: installedCodex
// ------------------------------------------------------------------------------------------------

import { createInterface } from 'node:readline';

import { installedCodexHome, installedCodexListener, spawnInstalledCodex, writeInstalledCodexConfig } from './installedCodex.js';

type Message = { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };

const sse = (events: readonly object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

/** The approval policy a request's permission instructions describe. */
function policyOf(body: string): string {
  const input = (JSON.parse(body || '{}') as { input?: { content?: { text?: string }[] }[] }).input ?? [];
  const block = input.flatMap((item) => (item.content ?? []).map((part) => part.text ?? ''))
    .map((text) => /<permissions instructions>[\s\S]*?<\/permissions instructions>/u.exec(text)?.[0]).find(Boolean) ?? '';
  return /Approval policy is currently never/u.test(block) ? 'never' : /escalat|sandbox_permissions/u.test(block) ? 'on-request' : 'unknown';
}

export interface InstalledThreadBinding {
  /** The policy each turn's model request describes: the first thread before and after the change, and a new thread. */
  readonly first: string;
  readonly second: string;
  readonly fresh: string;
  /** What `config/read` reports after the change. */
  readonly configured: Readonly<{ approval?: unknown; sandbox?: unknown }>;
  /** The first thread resumed by a new process with nothing sent: what `thread/resume` reports, and its turn's policy. */
  readonly resumed: Readonly<{ approval?: unknown; sandbox?: unknown; turn: string }>;
}

/**
 * A thread starts under `on-request` and `read-only` and runs a turn; `config.toml` then says `never` and
 * `danger-full-access`, with no request to Codex, and the thread runs another turn; a new thread runs a third.
 * A new process then resumes the first thread, sending nothing, and runs a turn. The policy each turn's model
 * request describes, from a local fake Responses endpoint in a throwaway home.
 */
export async function installedThreadBinding(): Promise<InstalledThreadBinding> {
  const bodies: string[] = [];
  const scope = await installedCodexHome('codex-thread-binding-');
  const endpoint = await installedCodexListener(scope, (request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    request.on('end', () => {
      if (!request.url?.includes('/responses')) {
        response.statusCode = 404;
        response.end();
        return;
      }
      bodies.push(body);
      const id = `resp_${bodies.length}`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(sse([
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${bodies.length}`, content: [{ type: 'output_text', text: 'ok' }] } },
        { type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
      ]));
    });
  });
  const { home, codexHome, work } = scope;
  const toml = (policy: string, sandbox: string) => `model = "census-model"\nmodel_provider = "local"\napproval_policy = "${policy}"\nsandbox_mode = "${sandbox}"\n`
    + `[model_providers.local]\nname = "Local"\nbase_url = "${endpoint.url}/v1"\nwire_api = "responses"\n`;
  const processes: ReturnType<typeof spawnInstalledCodex>[] = [];

  /** A Codex app-server in the throwaway home, initialized, with requests, turns that wait for Codex, and its exit. */
  const connect = async () => {
    const codex = spawnInstalledCodex(['app-server'], { home, codexHome, cwd: work });
    processes.push(codex);
    const exited = new Promise<void>((resolve) => { codex.once('exit', () => resolve()); });
    const answers = new Map<number, (message: Message) => void>();
    const waiting = new Set<(message: Message) => void>();
    createInterface({ input: codex.stdout }).on('line', (line) => {
      const message = JSON.parse(line) as Message;
      if (message.id !== undefined && message.method === undefined) answers.get(message.id)?.(message);
      else for (const waiter of waiting) waiter(message);
    });
    let next = 1;
    const request = (method: string, params: object) => new Promise<Message>((resolve) => {
      const id = next++;
      answers.set(id, resolve);
      codex.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
    const turn = async (threadId: unknown) => {
      const completed = new Promise<void>((resolve) => {
        const waiter = (message: Message) => {
          if (message.method === 'turn/completed' && message.params?.threadId === threadId) { waiting.delete(waiter); resolve(); }
        };
        waiting.add(waiter);
        setTimeout(() => { waiting.delete(waiter); resolve(); }, 20_000);
      });
      const before = bodies.length;
      await request('turn/start', { threadId, input: [{ type: 'text', text: 'Continue.' }] });
      await completed;
      return bodies.length > before ? policyOf(bodies.at(-1)!) : 'none';
    };
    await request('initialize', { clientInfo: { name: 'census', title: 'census', version: '0.0.0' }, capabilities: { experimentalApi: true } });
    codex.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
    return { request, turn, close: async () => { codex.kill('SIGTERM'); await exited; } };
  };

  await writeInstalledCodexConfig(codexHome, toml('on-request', 'read-only'));
  try {
    const running = await connect();
    const thread = (await running.request('thread/start', { cwd: work })).result?.thread as { id?: string } | undefined;
    const first = await running.turn(thread?.id);
    await writeInstalledCodexConfig(codexHome, toml('never', 'danger-full-access'));
    const config = (await running.request('config/read', { includeLayers: false, cwd: work })).result?.config as { approval_policy?: unknown; sandbox_mode?: unknown } | undefined;
    const second = await running.turn(thread?.id);
    const freshThread = (await running.request('thread/start', { cwd: work })).result?.thread as { id?: string } | undefined;
    const fresh = await running.turn(freshThread?.id);
    // The thread is Codex's to persist: the next process starts once this one has exited.
    await running.close();

    const later = await connect();
    const resume = (await later.request('thread/resume', { threadId: thread?.id, cwd: work })).result ?? {};
    const resumedTurn = await later.turn(thread?.id);
    return {
      first, second, fresh, configured: { approval: config?.approval_policy, sandbox: config?.sandbox_mode },
      resumed: { approval: resume.approvalPolicy, sandbox: (resume.sandbox as { type?: unknown } | undefined)?.type, turn: resumedTurn },
    };
  } finally {
    for (const codex of processes) codex.kill('SIGTERM');
    await endpoint.close();
    await scope.dispose();
  }
}
