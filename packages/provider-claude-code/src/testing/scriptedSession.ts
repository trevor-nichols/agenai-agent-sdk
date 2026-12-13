// ------------------------------------------------------------------------------------------------
//                scriptedSession.ts - One recorded Claude Code session replayed for the scripted SDK
// ------------------------------------------------------------------------------------------------

export interface ClaudeCodeFixtureEvent {
  readonly kind: string;
  readonly [key: string]: unknown;
}

export interface ClaudeCodeSdkFixture {
  readonly scenario: string;
  readonly events: readonly ClaudeCodeFixtureEvent[];
}

export interface ScriptedClaudeSdkReceived {
  readonly options: Record<string, unknown>[];
  /** Each `startup()` call's options: the real SDK's warm start launches Claude Code there. */
  readonly starts: Record<string, unknown>[];
  readonly userMessages: Record<string, unknown>[];
  readonly permissionReplies: unknown[];
  readonly elicitationReplies: unknown[];
  readonly dialogReplies: unknown[];
  readonly controls: { readonly action: string; readonly args: readonly unknown[] }[];
  /** Indexes of recorded events this SDK delivered or acted on, per session in creation order. */
  readonly delivered: Set<number>[];
  /** Messages the provider has pulled from each session's stream, per session in creation order. */
  readonly pulled: number[];
}

type Callback = (...args: unknown[]) => Promise<unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CONTROL_ACTIONS = new Set(['interrupt', 'setPermissionMode', 'setModel', 'applyFlagSettings', 'stopTask', 'cancelAsyncMessage']);
const RECORDED_WORKSPACE = '/workspace/project';
const PROMPTS = new Set(['can_use_tool', 'elicitation', 'user_dialog']);

function rewrite(value: unknown, map: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') {
    const mapped = map.get(value) ?? value;
    const cwd = map.get(RECORDED_WORKSPACE);
    return cwd && mapped.includes(RECORDED_WORKSPACE) ? mapped.split(RECORDED_WORKSPACE).join(cwd) : mapped;
  }
  if (Array.isArray(value)) return value.map((entry) => rewrite(entry, map));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, rewrite(entry, map)]));
  }
  return value;
}

export function visibleOptions(options: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options).map(([key, value]) => [key,
    typeof value === 'function' ? '[function]' : key === 'env' ? Object.keys(value as object).sort()
      : key === 'abortController' ? '[AbortController]' : value]));
}

function initializationFor(events: readonly ClaudeCodeFixtureEvent[]): Record<string, unknown> {
  const recorded = events.find((event) => event.kind === 'client_result' && event.action === 'initializationResult');
  if (recorded) return recorded.result as Record<string, unknown>;
  const init = events.find((event) => event.kind === 'message' && (event.message as { subtype?: string }).subtype === 'init')
    ?.message as Record<string, unknown> | undefined;
  return {
    commands: [], agents: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {},
    ...(init ? { claude_code_version: init.claude_code_version, current_permission_mode: init.permissionMode, capabilities: init.capabilities } : {}),
  };
}

const READ_DEFAULTS: Readonly<Record<string, (init: Record<string, unknown>) => unknown>> = {
  initializationResult: (init) => init,
  supportedModels: (init) => init.models ?? [],
  supportedCommands: (init) => init.commands ?? [],
  supportedAgents: (init) => init.agents ?? [],
  accountInfo: (init) => init.account ?? {},
  mcpServerStatus: () => [],
  getSettings: () => ({ effective: {}, sources: [] }),
};

export class ScriptedClaudeSession {
  readonly #received: ScriptedClaudeSdkReceived;
  readonly #options: Record<string, unknown>;
  readonly #input: AsyncIterator<Record<string, unknown>>;
  readonly #map = new Map<string, string>();
  readonly #queue: unknown[] = [];
  readonly #controlWaiters = new Map<string, () => void>();
  readonly #controlCalls = new Map<string, number>();
  readonly #reads = new Map<string, number>();
  readonly #signals = new Map<number, AbortController>();
  readonly #delivered = new Set<number>();
  readonly #onDelivered: ((index: number) => void) | undefined;
  readonly #recordedReads: readonly ClaudeCodeFixtureEvent[];
  readonly #holdReads: ((action: string) => Promise<void> | undefined) | undefined;
  #fixture: ClaudeCodeSdkFixture | undefined;
  #wake: (() => void) | undefined;
  #drained: (() => void) | undefined;
  #onClosed: (() => void) | undefined;
  #ended = false;
  #closed = false;
  #failure: Error | undefined;
  #pulledIndex = 0;
  #mode: string | undefined;
  #modeReports = 0;

  constructor(input: {
    readonly prompt: AsyncIterable<Record<string, unknown>>;
    readonly options: Record<string, unknown>;
    readonly received: ScriptedClaudeSdkReceived;
    readonly fixture: ClaudeCodeSdkFixture | undefined;
    readonly selectOnPrompt?: (first: Record<string, unknown>) => ClaudeCodeSdkFixture | undefined;
    /** Recorded read results answered when the chosen recording has none (or before one is chosen). */
    readonly reads?: readonly ClaudeCodeFixtureEvent[];
    /** Reads that wait until the promise returned for their action resolves. */
    readonly holdReads?: (action: string) => Promise<void> | undefined;
    /** Called as each recorded event is delivered, before the SDK's caller sees it. */
    readonly onDelivered?: (index: number) => void;
  }) {
    this.#onDelivered = input.onDelivered;
    this.#received = input.received;
    this.#recordedReads = input.reads ?? [];
    this.#holdReads = input.holdReads;
    this.#options = input.options;
    this.#fixture = input.fixture;
    this.#input = input.prompt[Symbol.asyncIterator]();
    input.received.options.push(visibleOptions(input.options));
    input.received.delivered.push(this.#delivered);
    this.#pulledIndex = input.received.pulled.push(0) - 1;
    if (typeof input.options.cwd === 'string') this.#map.set(RECORDED_WORKSPACE, input.options.cwd);
    void this.#script(input.selectOnPrompt);
  }

  #events(): readonly ClaudeCodeFixtureEvent[] { return this.#fixture?.events ?? []; }

  #deliver(value: unknown): void {
    const message = value as { type?: unknown; permissionMode?: unknown } | undefined;
    if (message?.type === 'system' && typeof message.permissionMode === 'string') this.#mode = message.permissionMode;
    this.#queue.push(value);
    this.#wake?.();
  }

  #untilDrained(): Promise<void> {
    return this.#queue.length === 0 ? Promise.resolve() : new Promise<void>((resolve) => { this.#drained = resolve; });
  }

  /** Like Claude Code, the stream stays open after the last turn until the provider closes it. */
  #untilClosed(): Promise<void> {
    return this.#closed ? Promise.resolve() : new Promise<void>((resolve) => { this.#onClosed = resolve; });
  }

  #untilControl(action: string): Promise<void> {
    const made = this.#controlCalls.get(action) ?? 0;
    if (made > 0) { this.#controlCalls.set(action, made - 1); return Promise.resolve(); }
    return new Promise<void>((resolve) => this.#controlWaiters.set(action, resolve));
  }

  async #script(selectOnPrompt: ((first: Record<string, unknown>) => ClaudeCodeSdkFixture | undefined) | undefined): Promise<void> {
    let firstPrompt: IteratorResult<Record<string, unknown>> | undefined;
    if (selectOnPrompt) {
      firstPrompt = await this.#input.next();
      if (firstPrompt.done) { this.#ended = true; this.#wake?.(); return; }
      this.#fixture = selectOnPrompt(firstPrompt.value);
      if (!this.#fixture) throw new Error('The scripted Claude Agent SDK selector chose no session.');
    }
    const live = (this.#options.sessionId ?? this.#options.resume) as string | undefined;
    const events = this.#events();
    /** Recorded mode reports delivered ahead of the client call recorded before them (see the control step below). */
    const early = new Set<number>();
    for (let index = 0; index < events.length && !this.#closed; index += 1) {
      if (early.has(index)) continue;
      const event = events[index]!;
      this.#delivered.add(index);
      this.#onDelivered?.(index);
      if (event.kind === 'message') {
        const message = event.message as Record<string, unknown>;
        if (live && typeof message.session_id === 'string' && UUID.test(message.session_id) && !this.#map.has(message.session_id)) {
          this.#map.set(message.session_id, live);
        }
        this.#deliver(rewrite(message, this.#map));
      } else if (event.kind === 'client' && event.action === 'push_user') {
        const next = firstPrompt ?? await this.#input.next();
        firstPrompt = undefined;
        if (next.done) break;
        this.#received.userMessages.push(next.value);
        const recorded = (event.message as { uuid?: string }).uuid;
        if (recorded && typeof next.value.uuid === 'string') this.#map.set(recorded, next.value.uuid);
      } else if (event.kind === 'client' && event.action === 'close') {
        await this.#untilClosed();
      } else if (event.kind === 'client' && CONTROL_ACTIONS.has(String(event.action).split(':')[0]!)) {
        // Claude reports a mode change right after its answer, whatever the client asks next: a recorded report the SDK delivered after
        // this call reports an earlier write, so it is not held for this one. One naming this call's own mode may be its report, and is.
        const [action, argument] = String(event.action).split(':');
        const own = action === 'setPermissionMode' && argument ? (argument === 'manual' ? 'default' : argument) : undefined;
        for (let next = index + 1; next < events.length; next += 1) {
          const message = events[next]!.message as Record<string, unknown> | undefined;
          if (events[next]!.kind !== 'message' || message?.type !== 'system' || message.subtype !== 'status' || typeof message.permissionMode !== 'string'
            || message.permissionMode === own) break;
          early.add(next);
          this.#delivered.add(next);
          this.#onDelivered?.(next);
          this.#deliver(rewrite(message, this.#map));
        }
        await this.#untilControl(action!);
      } else if (PROMPTS.has(event.kind)) {
        await this.#untilDrained();
        const call = this.#prompt(event);
        if (events[index + 1]?.kind === `${event.kind}_reply`) await call;
      } else if (event.kind === 'can_use_tool_abort') {
        this.#signals.get(event.index as number)?.abort();
      } else if (event.kind === 'error') {
        this.#failure = new Error(String(event.message));
        break;
      } else if (event.kind === 'end') {
        break;
      }
    }
    this.#ended = true;
    this.#wake?.();
  }

  #prompt(event: ClaudeCodeFixtureEvent): Promise<void> {
    const controller = new AbortController();
    this.#signals.set(event.index as number, controller);
    const signal = controller.signal;
    if (event.kind === 'can_use_tool') {
      return (this.#options.canUseTool as Callback)(event.toolName, rewrite(event.input, this.#map),
        { ...(rewrite(event.options, this.#map) as object), signal }).then((reply) => {
        this.#received.permissionReplies.push(reply);
        this.#reportReply(reply);
      });
    }
    if (event.kind === 'elicitation') {
      return (this.#options.onElicitation as Callback)(rewrite(event.request, this.#map), { signal, requestId: event.requestId })
        .then((reply) => { this.#received.elicitationReplies.push(reply); });
    }
    return (this.#options.onUserDialog as Callback)(rewrite(event.request, this.#map), { signal, requestId: event.requestId })
      .then((reply) => { this.#received.dialogReplies.push(reply); });
  }

  async next(): Promise<IteratorResult<unknown>> {
    while (this.#queue.length === 0) {
      this.#drained?.();
      if (this.#ended || this.#closed) {
        if (this.#failure) { const error = this.#failure; this.#failure = undefined; throw error; }
        return { value: undefined, done: true };
      }
      await new Promise<void>((resolve) => { this.#wake = resolve; });
    }
    const value = this.#queue.shift();
    if (this.#queue.length === 0) this.#drained?.();
    this.#received.pulled[this.#pulledIndex]! += 1;
    return { value, done: false };
  }

  /** A recorded read result for `action` (in call order), else what the initialization reports. */
  async read(action: string, args: readonly unknown[] = []): Promise<unknown> {
    if (action !== 'initializationResult') this.#received.controls.push({ action, args });
    const gate = this.#holdReads?.(action);
    if (gate) await gate;
    const matching = (events: readonly ClaudeCodeFixtureEvent[]) =>
      events.filter((event) => event.kind === 'client_result' && String(event.action).split(':')[0] === action);
    const own = matching(this.#events());
    const recorded = own.length > 0 ? own : matching(this.#recordedReads);
    const call = this.#reads.get(action) ?? 0;
    this.#reads.set(action, call + 1);
    const entry = recorded[Math.min(call, recorded.length - 1)];
    if (entry && 'result' in entry) return rewrite(entry.result, this.#map);
    const fallback = READ_DEFAULTS[action];
    if (fallback) return fallback(initializationFor(this.#events()));
    throw new Error(`The recorded session has no ${action} result.`);
  }

  async control(action: string, args: readonly unknown[], result: unknown = undefined): Promise<unknown> {
    this.#received.controls.push({ action, args });
    const gate = this.#holdReads?.(action);
    if (gate) await gate;
    const waiter = this.#controlWaiters.get(action);
    this.#controlWaiters.delete(action);
    if (waiter) waiter(); else this.#controlCalls.set(action, (this.#controlCalls.get(action) ?? 0) + 1);
    const recorded = this.#events().find((event) => event.kind === 'client_result' && String(event.action).split(':')[0] === action);
    if (action === 'setPermissionMode') this.#reportMode(args[0]);
    return recorded && 'result' in recorded ? recorded.result ?? result : result;
  }

  /**
   * As Claude Code 2.1.328 does, a mode write that changes the mode is reported in a `system/status` frame (`manual` applies as `default`),
   * unless the recording made mode writes itself, whose reports it carries (a recorded report of no write is a change Claude made itself).
   */
  #reportMode(requested: unknown): void {
    if (typeof requested !== 'string') return;
    if (this.#events().some((event) => event.kind === 'client' && String(event.action).startsWith('setPermissionMode'))) return;
    this.#report(requested);
  }

  /**
   * Claude reports every change of its mode, a permission reply's `setMode` update included, unless the recording's own replies made such
   * updates, whose reports it carries.
   */
  #reportReply(reply: unknown): void {
    const set = (reply: unknown) => ((reply as { updatedPermissions?: unknown } | undefined)?.updatedPermissions as { type?: unknown; mode?: unknown }[] | undefined ?? [])
      .filter((update) => update?.type === 'setMode' && typeof update.mode === 'string').at(-1)?.mode as string | undefined;
    if (this.#events().some((event) => event.kind === 'can_use_tool_reply' && set(event.reply) !== undefined)) return;
    const mode = set(reply);
    if (mode !== undefined) this.#report(mode);
  }

  #report(requested: string): void {
    const applied = requested === 'manual' ? 'default' : requested;
    this.#mode ??= initializationFor(this.#events()).current_permission_mode as string | undefined;
    if (applied === this.#mode) return;
    this.#modeReports += 1;
    const live = (this.#options.sessionId ?? this.#options.resume) as string | undefined;
    this.#deliver({ type: 'system', subtype: 'status', status: null, permissionMode: applied, ...(live ? { session_id: live } : {}),
      uuid: `00000000-0000-4000-8000-${String(40_000 + this.#modeReports).padStart(12, '0')}` });
  }

  stop(): void { this.#closed = true; this.#onClosed?.(); }

  close(): void {
    this.#closed = true;
    this.#received.controls.push({ action: 'close', args: [] });
    this.#wake?.();
    this.#onClosed?.();
  }
}
