// ------------------------------------------------------------------------------------------------
//                installedGitOrigin.ts - What the installed Codex reports as a thread's git origin when the remote carries a password, offline - Dependencies: installedCodex
// ------------------------------------------------------------------------------------------------

import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';

import { installedCodexHome, installedCodexListener, spawnInstalledCodex, writeInstalledCodexConfig } from './installedCodex.js';

type Message = { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };

const sse = (events: readonly object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

export interface InstalledGitOrigin {
  /** The thread's `gitInfo.originUrl` once a turn ran. */
  readonly originUrl: unknown;
  /** Whether the password reached any frame Codex wrote or any model request it made. */
  readonly passwordSeen: boolean;
}

/**
 * A repository whose `origin` is `https://<user>:<password>@example.invalid/repo.git`; Codex runs one turn in it
 * against a local fake Responses endpoint, and `thread/read` reports the thread's git origin.
 */
export async function installedGitOrigin(password: string): Promise<InstalledGitOrigin> {
  const bodies: string[] = [];
  const scope = await installedCodexHome('codex-git-origin-');
  const endpoint = await installedCodexListener(scope, (request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    request.on('end', () => {
      if (!request.url?.includes('/responses')) { response.statusCode = 404; response.end(); return; }
      bodies.push(body);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(sse([
        { type: 'response.created', response: { id: 'resp_1' } },
        { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: 'ok' }] } },
        { type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
      ]));
    });
  });
  const { home, codexHome, work } = scope;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: work, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome, GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q');
  git('remote', 'add', 'origin', `https://census-user:${password}@example.invalid/repo.git`);
  git('-c', 'user.name=census', '-c', 'user.email=census@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'census');
  await writeInstalledCodexConfig(codexHome, `model = "census-model"\nmodel_provider = "local"\n[model_providers.local]\nname = "Local"\nbase_url = "${endpoint.url}/v1"\nwire_api = "responses"\n`);
  const codex = spawnInstalledCodex(['app-server'], { home, codexHome, cwd: work });
  const lines: string[] = [];
  const answers = new Map<number, (message: Message) => void>();
  let completed: (() => void) | undefined;
  createInterface({ input: codex.stdout }).on('line', (line) => {
    lines.push(line);
    const message = JSON.parse(line) as Message;
    if (message.id !== undefined && message.method === undefined) answers.get(message.id)?.(message);
    if (message.method === 'turn/completed') completed?.();
  });
  let next = 1;
  const request = (method: string, params: object) => new Promise<Message>((resolve) => {
    const id = next++;
    answers.set(id, resolve);
    codex.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  try {
    await request('initialize', { clientInfo: { name: 'census', title: 'census', version: '0.0.0' }, capabilities: { experimentalApi: true } });
    codex.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
    const threadId = ((await request('thread/start', { cwd: work })).result?.thread as { id?: string } | undefined)?.id;
    let timer: NodeJS.Timeout | undefined;
    const turned = new Promise<void>((resolve) => { completed = resolve; timer = setTimeout(resolve, 20_000); });
    await request('turn/start', { threadId, input: [{ type: 'text', text: 'Continue.' }] });
    await turned;
    clearTimeout(timer);
    const thread = (await request('thread/read', { threadId, includeTurns: false })).result?.thread as { gitInfo?: { originUrl?: unknown } } | undefined;
    return { originUrl: thread?.gitInfo?.originUrl, passwordSeen: [...lines, ...bodies].some((text) => text.includes(password)) };
  } finally {
    codex.kill('SIGTERM');
    await endpoint.close();
    await scope.dispose();
  }
}
