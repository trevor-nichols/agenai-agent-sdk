// ------------------------------------------------------------------------------------------------
//                sdkDirect.ts - The installed SDK alone against the peer, to check the frame conversion
// ------------------------------------------------------------------------------------------------
// Prompts are the recorded user messages; recorded Query calls are made once the SDK has yielded the
// messages recorded before them; callbacks return the recorded replies (a prompt whose reply was not
// adjacent is answered after the SDK aborts it). Returns what the SDK yielded and called back.

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { writeScriptedClaudeCodeExecutable, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { CONTROL_SUBTYPES, peerFromRecording } from './cliPeer.js';

export interface DirectRun {
  readonly messages: unknown[];
  readonly prompts: unknown[];
  readonly aborted: number[];
  readonly error?: string;
}

type Callback = (...args: unknown[]) => Promise<unknown>;

const ARGUMENTS: Readonly<Record<string, (value: string | undefined) => unknown[]>> = {
  setPermissionMode: (value) => [value], setModel: (value) => [value === 'undefined' ? undefined : value],
  applyFlagSettings: (value) => [{ effortLevel: value === 'null' ? null : value }], interrupt: () => [], stopTask: (value) => [value],
};

export async function runSdkDirect(fixture: ClaudeCodeSdkFixture): Promise<DirectRun> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-direct-')));
  const run: { messages: unknown[]; prompts: unknown[]; aborted: number[]; error?: string } = { messages: [], prompts: [], aborted: [] };
  const events = fixture.events;
  const replyAfter = (index: number) => events.slice(index + 1).find((event) => event.kind === `${events[index]!.kind}_reply`
    && (event.index === undefined || event.index === events[index]!.index || event.requestId === events[index]!.requestId));
  const answer = (kind: string): Callback => async (...args: unknown[]) => {
    const index = events.findIndex((event, position) => event.kind === kind && !run.prompts.some((prompt) => (prompt as { at: number }).at === position));
    const signal = (args.at(-1) as { signal: AbortSignal }).signal;
    const recorded = args.map((arg) => (arg === args.at(-1) ? { ...(arg as object), signal: undefined } : arg));
    run.prompts.push({ at: index, args: JSON.parse(JSON.stringify(recorded).split(directory).join('/workspace/project')) });
    const reply = replyAfter(index);
    if (events[index + 1]?.kind !== `${kind}_reply`) {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      run.aborted.push(Number(events[index]!.index));
    }
    return reply?.reply ?? { behavior: 'deny', message: 'withdrawn' };
  };
  try {
    const { behavior } = peerFromRecording(fixture);
    const executable = await writeScriptedClaudeCodeExecutable(directory, behavior);
    const inputs = events.filter((event) => event.kind === 'client' && event.action === 'push_user').map((event) => event.message);
    const controls = events.flatMap((event, index) => {
      const [method, value] = String(event.action ?? '').split(':');
      return event.kind === 'client' && method && CONTROL_SUBTYPES[method]
        ? [{ method, value, after: events.slice(0, index).filter((earlier) => earlier.kind === 'message').length }] : [];
    });
    const q = query({
      prompt: (async function* () { for (const input of inputs) yield input as never; })(),
      options: {
        cwd: directory, pathToClaudeCodeExecutable: executable.path, includePartialMessages: true, includeHookEvents: true,
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...executable.environment },
        canUseTool: answer('can_use_tool') as never, onElicitation: answer('elicitation') as never,
        onUserDialog: answer('user_dialog') as never,
        supportedDialogKinds: [...new Set(events.filter((event) => event.kind === 'user_dialog')
          .map((event) => (event.request as { dialogKind: string }).dialogKind))],
      },
    });
    const due = () => {
      while (controls.length && controls[0]!.after <= run.messages.length) {
        const control = controls.shift()!;
        void (q as unknown as Record<string, Callback>)[control.method]!(...ARGUMENTS[control.method]!(control.value)).catch(() => undefined);
      }
    };
    due();
    for await (const message of q) {
      run.messages.push(JSON.parse(JSON.stringify(message).split(directory).join('/workspace/project')));
      due();
    }
  } catch (error) {
    run.error = (error as Error).message;
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  return run;
}
