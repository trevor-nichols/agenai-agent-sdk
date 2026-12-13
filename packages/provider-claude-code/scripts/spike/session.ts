// ------------------------------------------------------------------------------------------------
//                session.ts - Recording session over the real Claude Agent SDK - Dependencies: Claude Agent SDK
// ------------------------------------------------------------------------------------------------
// Drives one real query and records every SDK message, canUseTool and onElicitation call, reply and
// client action. Environment values are never recorded; only variable names are.

import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import {
  startup,
  type CanUseTool,
  type ElicitationRequest,
  type ElicitationResult,
  type Options,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';

export type PermissionCall = Readonly<{
  toolName: string;
  input: Record<string, unknown>;
  options: Record<string, unknown>;
  signal: AbortSignal;
  index: number;
}>;

export type PermissionPolicy = (call: PermissionCall) => Promise<PermissionResult | 'hold'> | PermissionResult | 'hold';
export type ElicitationPolicy = (request: ElicitationRequest) => ElicitationResult;

class InputQueue implements AsyncIterable<SDKUserMessage> {
  readonly #items: SDKUserMessage[] = [];
  #waiter: ((value: IteratorResult<SDKUserMessage>) => void) | undefined;
  #closed = false;
  push(message: SDKUserMessage): void {
    if (this.#waiter) {
      const waiter = this.#waiter;
      this.#waiter = undefined;
      waiter({ value: message, done: false });
    } else this.#items.push(message);
  }
  close(): void {
    this.#closed = true;
    this.#waiter?.({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.#waiter = resolve; });
      },
    };
  }
}

export class RecordingSession {
  readonly events: Record<string, unknown>[] = [];
  readonly messages: SDKMessage[] = [];
  readonly #started = Date.now();
  readonly #queue = new InputQueue();
  readonly #listeners = new Set<() => void>();
  #query: Query | undefined;
  #pump: Promise<void> | undefined;
  #permissionIndex = 0;
  permission: PermissionPolicy = () => ({ behavior: 'deny', message: 'spike default deny' });
  elicitation: ElicitationPolicy = () => ({ action: 'decline' });
  readonly held: { call: PermissionCall; resolve: (reply: PermissionResult) => void }[] = [];

  constructor(readonly name: string) {}

  record(kind: string, body: Record<string, unknown>): void {
    this.events.push({ t: Date.now() - this.#started, kind, ...body });
    for (const listener of this.#listeners) listener();
  }

  get query(): Query {
    if (!this.#query) throw new Error('not started');
    return this.#query;
  }

  async start(options: Options): Promise<void> {
    const { env, ...rest } = options;
    this.record('options', {
      options: JSON.parse(JSON.stringify(rest, (_key, value) => typeof value === 'function' ? '[function]' : value)),
      envNames: Object.keys(env ?? process.env).sort(),
    });
    const canUseTool: CanUseTool = async (toolName, input, callOptions) => {
      const { signal, ...visible } = callOptions;
      const index = this.#permissionIndex++;
      this.record('can_use_tool', { index, toolName, input, options: visible });
      signal.addEventListener('abort', () => this.record('can_use_tool_abort', { index }), { once: true });
      const decision = await this.permission({ toolName, input, options: visible, signal, index });
      const reply = decision === 'hold'
        ? await new Promise<PermissionResult>((resolve) => this.held.push({ call: { toolName, input, options: visible, signal, index }, resolve }))
        : decision;
      this.record('can_use_tool_reply', { index, reply });
      return reply;
    };
    const onElicitation = async (request: ElicitationRequest, elicitOptions: { signal: AbortSignal; requestId: string }) => {
      this.record('elicitation', { request, requestId: elicitOptions.requestId });
      const reply = this.elicitation(request);
      this.record('elicitation_reply', { requestId: elicitOptions.requestId, reply });
      return reply;
    };
    const began = Date.now();
    const warm = await startup({ options: { ...options, canUseTool, onElicitation } });
    this.record('client', { action: 'startup', ms: Date.now() - began });
    this.#query = warm.query(this.#queue);
    this.#pump = (async () => {
      try {
        for await (const message of this.#query!) {
          this.messages.push(message);
          this.record('message', { message });
        }
        this.record('end', {});
      } catch (error) {
        this.record('error', { name: (error as Error).name, message: String((error as Error).message).slice(0, 2000) });
      }
    })();
  }

  send(content: string | unknown[], extra: Partial<SDKUserMessage> = {}): string {
    const uuid = randomUUID();
    const message = {
      type: 'user', uuid, session_id: '', parent_tool_use_id: null,
      message: { role: 'user', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content },
      ...extra,
    } as SDKUserMessage;
    this.record('client', { action: 'push_user', message });
    this.#queue.push(message);
    return uuid;
  }

  async call<T>(action: string, run: (query: Query) => Promise<T>): Promise<T | undefined> {
    const began = Date.now();
    this.record('client', { action });
    try {
      const result = await run(this.query);
      this.record('client_result', { action, ms: Date.now() - began, result: result === undefined ? null : result });
      return result;
    } catch (error) {
      this.record('client_result', { action, ms: Date.now() - began, error: { name: (error as Error).name, message: String((error as Error).message).slice(0, 2000) } });
      return undefined;
    }
  }

  waitFor(predicate: (message: SDKMessage) => boolean, timeoutMs = 240_000, from = 0): Promise<SDKMessage> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = this.messages.slice(from).find(predicate);
        if (found) { this.#listeners.delete(check); clearTimeout(timer); resolve(found); return true; }
        return false;
      };
      const timer = setTimeout(() => { this.#listeners.delete(check); reject(new Error(`${this.name}: wait timed out`)); }, timeoutMs);
      if (!check()) this.#listeners.add(check);
    });
  }

  waitForEvent(predicate: (event: Record<string, unknown>) => boolean, timeoutMs = 240_000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = this.events.find(predicate);
        if (found) { this.#listeners.delete(check); clearTimeout(timer); resolve(found); return true; }
        return false;
      };
      const timer = setTimeout(() => { this.#listeners.delete(check); reject(new Error(`${this.name}: event wait timed out`)); }, timeoutMs);
      if (!check()) this.#listeners.add(check);
    });
  }

  waitResult(timeoutMs?: number): Promise<SDKMessage> {
    const from = this.messages.length;
    return this.waitFor((message) => message.type === 'result', timeoutMs, from);
  }

  async close(): Promise<void> {
    this.#queue.close();
    this.record('client', { action: 'close' });
    this.#query?.close();
    await Promise.race([this.#pump, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  }

  write(directory: string, extra: Record<string, unknown> = {}): string {
    const file = `${directory}/${this.name}.json`;
    writeFileSync(file, `${JSON.stringify({ scenario: this.name, ...extra, events: this.events }, null, 2)}\n`);
    return file;
  }
}
