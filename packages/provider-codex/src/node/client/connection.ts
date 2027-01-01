// ------------------------------------------------------------------------------------------------
//                connection.ts - Codex app-server JSON-RPC connection: requests, reads and routing - Dependencies: protocol, transport
// ------------------------------------------------------------------------------------------------

import { isAgentRuntimeSessionCloseReason } from '@agen-ai/agent-runtime';
import { ControlError } from '@agen-ai/provider-kit';

import { callCodexApplication } from '../applicationCallbacks.js';
import type { CodexControlRuntime } from '../controls/runtime.js';
import { admitControlWrite, assertControlFrame, immutableControlFrame } from '../controls/wire.js';
import {
  isCodexAppServerResponse, type CodexAppServerInboundMessage, type CodexAppServerResponse, type CodexJsonObject,
  type CodexJsonRpcId, type CodexJsonValue,
} from "../protocol.js";
import { CODEX_RAW_DISPLAY } from '../displayText.js';
import { CODEX_MESSAGE_BACKLOG_LIMIT, createCodexMessageBacklog } from '../messageBacklog.js';
import { codexDeclaredReceipt } from '../nativeFields.js';
import {
  CODEX_ENVIRONMENT_INVALIDATION_MAX_SUBSCRIBERS, codexEnvironmentInvalidationMethod, createCodexEnvironmentInvalidationSubscription,
  type CodexEnvironmentInvalidationSubscription, type CodexEnvironmentInvalidationSubscriptionInput,
  type EnvironmentInvalidationSubscriptionState,
} from "../environment/invalidations.js";
import {
  CODEX_CALL_ANSWERED_AFTER_WAIT, CODEX_CALL_REFUSED_AFTER_WAIT, CODEX_CALL_UNANSWERED_AT_EXIT, CodexAppServerRequestError,
  MAX_TRACKED_CODEX_REQUESTS, type CodexAppServerClientOptions, type CodexAppServerRequestOptions, type CodexCallOutcome,
  type CodexReplyOwner, type CodexFrameAdmission, type PendingCodexRequest, type QueuedMessageReader,
} from "./contracts.js";
import { codexNativeCallbackReply } from './nativeCallbacks.js';
import { createCodexNativeRequestLedger, type CodexReplyDelivery } from './nativeRequests.js';
import { createCodexSteeringEvidence } from './steeringEvidence.js';
import { codexRequestError } from './unoffered.js';

// ------------------------------------------------------------------------------------------------
//                Connection
// ------------------------------------------------------------------------------------------------

const VERIFIED_SESSION_METHODS = new Set([
  'thread/start', 'thread/resume', 'thread/fork', 'thread/read', 'turn/start', 'turn/steer', 'thread/compact/start',
]);

export class CodexAppServerConnection {
  get selectionWatch(): CodexAppServerClientOptions['transport']['selection'] {
    return this.options.transport.selection;
  }

  private sessionGuard?: (method: string, params?: CodexJsonObject) => void;
  private controls?: CodexControlRuntime;
  private reservingTurn?: { id: CodexJsonRpcId; signal?: AbortSignal };

  private protectsDiagnostic?: (value: string) => boolean;

  guardVerifiedSession(
    cwd: string, home: string, protects: (value: string) => boolean, check: (method: string, params?: CodexJsonObject) => void,
    controls?: CodexControlRuntime,
  ): void {
    const actual = this.options.transport.configuration;
    if (!actual || actual.cwd !== cwd || actual.codexHome !== home) throw new Error('codex_verification_refused');
    this.sessionGuard = check;
    this.controls = controls;
    this.protectsDiagnostic = protects;
  }

  private checkVerifiedSession(method: string, params?: CodexJsonObject): void {
    if (!VERIFIED_SESSION_METHODS.has(method) || (!this.controls && !this.options.transport.verifyAuthority)) return;
    if (!this.sessionGuard) throw new Error('codex_verification_refused');
    this.sessionGuard(method, params);
    if (this.controls) assertControlFrame(this.controls, method, params);
  }

  private nextRequestId = 1;
  private receiveLoop: Promise<void> | null = null;
  private receiveAbort: AbortController | null = null;
  private closed = false;
  private closing = false;
  /** Whether `close` was called: the provider began stopping the process, whoever asked. */
  private stopping = false;
  /** Closing has begun: no new request is sent, except by the step that runs before the seal. */
  private sealed = false;
  /** The step that runs before the seal is running: only requests it marks `beforeSeal` are admitted. */
  private sealing = false;
  /** The seal ended the application's reads; requests already sent still wait for Codex's answers until its process ends. */
  private readingEnded = false;
  private readonly unreadTaken = Promise.withResolvers<void>();
  private acceptedDrain: Promise<number> | null = null;
  private closeIngress: Promise<void> | null = null;
  private receiveFailure: unknown;
  private readonly pendingRequests = new Map<CodexJsonRpcId, PendingCodexRequest>();
  /** Fed as messages arrive, so a reply's eligibility, a turn's end and a steer's fate never wait for a reader. */
  protected readonly nativeRequests = createCodexNativeRequestLedger(() => this.selectionWatch?.verifiedThreadId());
  protected readonly steering = createCodexSteeringEvidence();
  private readonly pendingMessages = createCodexMessageBacklog();
  private readonly messageReaders: QueuedMessageReader[] = [];
  private readonly backpressureWaiters = new Set<() => void>();
  private readonly environmentInvalidationSubscriptions = new Set<EnvironmentInvalidationSubscriptionState>();
  private readonly idPrefix: string;
  /** The session's gate, for a session's process; other processes have none. */
  private admission?: CodexFrameAdmission;
  private disposalWaiters?: NonNullable<CodexFrameAdmission['waiters']>;

  /** The instance's disposal observes the native writes on the connection it is stopping. */
  joinDisposal(waiters: NonNullable<CodexFrameAdmission['waiters']>): void {
    this.disposalWaiters = waiters;
  }

  private cleanupWaiting(): boolean {
    return this.admission?.waiters?.state() === 'waiting' || this.disposalWaiters?.state() === 'waiting';
  }

  constructor(protected readonly options: CodexAppServerClientOptions) {
    // Before a verified connection has observed its account, native refusals have no safe private-value filter.
    if (options.transport.verifyAuthority) this.protectsDiagnostic = () => true;
    this.idPrefix = options.idPrefix ?? "agenai-codex";
  }

  /** From here every frame this client writes passes `admission` first, at the last moment before it leaves. */
  admitThrough(admission: CodexFrameAdmission): void {
    this.admission = admission;
  }

  subscribeEnvironmentInvalidations(
    input: CodexEnvironmentInvalidationSubscriptionInput = {},
  ): CodexEnvironmentInvalidationSubscription {
    if (this.closed || this.readingEnded) throw new Error("Codex app-server client is closed.");
    if (input.signal?.aborted) {
      return createCodexEnvironmentInvalidationSubscription(input.signal, () => undefined).iterable;
    }
    if (this.environmentInvalidationSubscriptions.size >= CODEX_ENVIRONMENT_INVALIDATION_MAX_SUBSCRIBERS) {
      throw new Error("Codex environment invalidation subscription capacity is exhausted.");
    }

    const subscription = createCodexEnvironmentInvalidationSubscription(input.signal, () => {
      if (!this.environmentInvalidationSubscriptions.delete(subscription)) return;
      this.stopReceiveLoopIfIdle();
    });
    this.environmentInvalidationSubscriptions.add(subscription);
    this.startReceiveLoop();
    return subscription.iterable;
  }

  /**
   * Every reply is written only while Codex holds the request; a failed write throws. Once the session's close began,
   * the application's answer is not written; Codex's own withdrawal of its requests needs no answer from it.
   */
  async reply(response: CodexAppServerResponse, application = false, owner?: CodexReplyOwner): Promise<CodexReplyDelivery> {
    if (application && this.admission && !this.admission.admitsReply()) return 'closed';
    let sent = false;
    try {
      const delivery = await this.nativeRequests.reply(response.id, () => {
        const write = this.options.transport.send(response);
        sent = true;
        return write;
      }, application).catch(() => 'failed' as const);
      if (sent && owner?.waiters.state() === 'departed') {
        const report = () => {
          if (this.cleanupWaiting() && !owner.waiters.departedOnItsOwn()) return;
          this.options.transport.callSettledAfterWait?.(owner.method,
            delivery === 'delivered' ? CODEX_CALL_ANSWERED_AFTER_WAIT : 'codex_reply_delivery_unconfirmed');
        };
        const exited = delivery === 'failed' ? this.options.transport.exited?.() : undefined;
        if (exited) void exited.then(report);
        else report();
      }
      return delivery;
    } finally {
      this.stopReceiveLoopIfIdle();
    }
  }

  async notify(method: string, params: CodexJsonObject): Promise<void> {
    if (this.closingBegun()) throw new Error("Codex app-server client is closed.");
    this.admission?.admit(method, params);
    await this.options.transport.send({ method, params });
  }

  /** The provider began closing this client: from here only its close's own step writes. */
  closeBegun(): boolean {
    return this.sealed;
  }

  /** The provider began stopping this client's process, whoever asked: nothing a close still writes there will be answered. */
  stopBegun(): boolean {
    return this.stopping;
  }

  /** Settles once the close stopped Codex's process, before the rest of the transport's close; none for a transport that cannot tell. */
  processClosed(): Promise<void> | undefined {
    return this.options.transport.processClosed?.();
  }

  /**
   * Codex's process failed, whoever began its stop: its output stream lost or its exit observed. What is on the wire
   * stays open until the exit, and a reopen opens another process only once that exit is observed.
   */
  processEnded(): boolean {
    return (this.options.transport.failure?.() ?? null) !== null;
  }

  /** Closing has begun: nothing but the step before the seal is written, and nothing new is opened. */
  protected closingBegun(): boolean {
    return this.closed || this.closing || this.sealed;
  }

  /** Takes only messages already received, even when the connection failed before an RPC receipt. */
  takePendingMessage(): CodexAppServerInboundMessage | undefined {
    const pending = this.pendingMessages.shift();
    if (this.shouldReceive()) this.startReceiveLoop();
    this.checkUnreadTaken();
    return pending;
  }

  /**
   * Settles once the seal ended the application's reading and every frame left for it was taken: from then a reader
   * ends at its next read, and only an answer to a request already sent, or its process's end, can move anything on.
   */
  untilUnreadTaken(): Promise<void> {
    return this.unreadTaken.promise;
  }

  private checkUnreadTaken(): void {
    if (this.readingEnded && this.pendingMessages.size() === 0) this.unreadTaken.resolve();
  }

  pendingMessageCount(): number { return this.pendingMessages.size(); }

  findPendingMessage(matches: (message: CodexAppServerInboundMessage) => boolean, skip = 0): CodexAppServerInboundMessage | undefined {
    return this.pendingMessages.find(matches, skip);
  }

  /** Joins the one in-flight receive, then routes what stdout had already accepted at the cutoff. */
  drainAcceptedMessages(): Promise<number> {
    this.acceptedDrain ??= this.drainOutput().finally(() => {
      this.acceptedDrain = null;
      if (this.shouldReceive()) this.startReceiveLoop();
    });
    return this.acceptedDrain;
  }

  async drainTeardownMessages(abortSnapshot?: Promise<number>): Promise<number> {
    const count = await (abortSnapshot ?? this.drainAcceptedMessages());
    if (!this.closeIngress) return count;
    // Close includes complete frames from the delivered stdout chunk beyond an earlier read-abort cutoff.
    await this.closeIngress;
    return this.pendingMessages.size();
  }

  private async drainOutput(): Promise<number> {
    const take = this.options.transport.takeAcceptedMessage;
    if (this.closed || !take) return this.pendingMessages.size();
    const accepted: CodexAppServerInboundMessage[] = [];
    for (let message = take(); message; message = take()) accepted.push(message);
    this.receiveAbort?.abort('codex_client_draining');
    await this.receiveLoop;
    for (const message of accepted) this.routeMessage(message);
    return this.pendingMessages.size();
  }

  async readMessage(signal?: AbortSignal): Promise<CodexAppServerInboundMessage> {
    if (signal?.aborted) throw new Error("Codex app-server message read aborted.");
    const pending = this.takePendingMessage();
    if (pending) return pending;
    if (this.closed || this.readingEnded) throw this.receiveFailure ?? new Error("Codex app-server client is closed.");

    const message = new Promise<CodexAppServerInboundMessage>((resolve, reject) => {
      const abort = () => {
        const index = this.messageReaders.findIndex((reader) => reader.abort === abort);
        if (index >= 0) this.messageReaders.splice(index, 1);
        this.stopReceiveLoopIfIdle();
        reject(new Error("Codex app-server message read aborted."));
      };
      this.messageReaders.push({ resolve, reject, signal, abort });
      signal?.addEventListener("abort", abort, { once: true });
    });
    this.startReceiveLoop();

    return message;
  }

  /** Puts messages a reader took and left for a later reader back ahead of everything still unread. */
  restoreMessages(messages: readonly CodexAppServerInboundMessage[]): void {
    const restored = [...messages];
    while (restored.length > 0 && this.messageReaders.length > 0) this.enqueueMessage(restored.shift()!);
    this.pendingMessages.unshift(restored);
  }

  /** Finish routing accepted stdout while the native process is still owned. */
  sealForClose(beforeSeal?: () => Promise<void>): Promise<void> {
    if (!this.closeIngress) {
      this.beforeClose();
      this.sealed = true;
      // From the close's start every frame Codex writes is read, past whatever the application left unread, so the
      // close's own answers and Codex's turn starts and ends reach the ledger behind a full queue.
      this.options.transport.readPastBacklog?.();
      if (this.shouldReceive()) this.startReceiveLoop();
    }
    this.closeIngress ??= Promise.resolve()
      .then(() => {
        if (!beforeSeal) return undefined;
        this.sealing = true;
        return beforeSeal().finally(() => { this.sealing = false; });
      })
      .finally(() => this.sealAcceptedOutput());
    return this.closeIngress;
  }

  private async sealAcceptedOutput(): Promise<void> {
    this.closing = true;
    // A read abort may already be draining a cutoff earlier than this close.
    await this.acceptedDrain;
    await this.drainAcceptedMessages();
    this.endReading(new Error('Codex app-server client is closed.'));
  }

  /** Codex's answers to requests already sent still settle them while its process shuts down, until it is gone. */
  async close(): Promise<void> {
    this.stopping = true;
    try {
      await this.sealForClose();
    } finally {
      // Only the process's observed exit ends what Codex was asked: one that survived its stop still answers a request
      // already sent, and the next close stops it again.
      try {
        await this.options.transport.close();
      } finally {
        // A final receipt can stop the receive loop before the notification behind it. On a failed stop
        // take only frames already accepted, leaving the live process and unresolved calls owned.
        await this.acceptedDrain;
        await this.drainAcceptedMessages();
      }
      // A successful stop has also ended ingress.
      await this.receiveLoop;
      this.endConnection(new Error('Codex app-server client is closed.'));
      await this.receiveLoop;
    }
  }

  private readsPaused(): boolean {
    if (this.sealed) return false;
    return this.pendingMessages.size() >= CODEX_MESSAGE_BACKLOG_LIMIT || this.options.transport.outputBackpressured?.() === true;
  }

  /** A control whose receipt arrived can still be waiting on its native evidence. */
  async untilOutputBackpressure<Value>(result: Promise<Value>, provisional: Value): Promise<Value> {
    if (this.readsPaused()) return provisional;
    const paused = Promise.withResolvers<Value>();
    const onPause = () => paused.resolve(provisional);
    this.backpressureWaiters.add(onPause);
    try {
      return await Promise.race([result, paused.promise]);
    } finally {
      this.backpressureWaiters.delete(onPause);
    }
  }

  /** Checked as a request begins and again right before it is written, after everything that ran in between. */
  private assertWritable(method: string, options: CodexAppServerRequestOptions): void {
    // A process that ended under the connection says so itself, ahead of the closed client it left.
    const failure = this.options.transport.failure?.();
    if (failure) throw failure;
    if (this.closed || this.closing || (this.sealed && !(this.sealing && options.beforeSeal === true))) {
      throw new Error("Codex app-server client is closed.");
    }
    if (options.signal?.aborted) throw new Error(`Codex app-server request ${method} aborted.`);
  }

  /** Ids only grow, so a reply to an id this connection issued that no longer waits is a late one. */
  private issued(id: CodexJsonRpcId): boolean {
    const prefix = `${this.idPrefix}-`;
    if (typeof id !== 'string' || !id.startsWith(prefix)) return false;
    const count = Number(id.slice(prefix.length));
    return Number.isSafeInteger(count) && count >= 1 && count < this.nextRequestId && `${prefix}${count}` === id;
  }

  /**
   * A caller's abort ends its own wait at once. Except for optional selection reads, a call that left
   * for Codex is never withdrawn and stays in the ledger until Codex's answer or the process's observed exit settles it
   * (a lost stream settles nothing), and if its caller stopped waiting, it reports its method and outcome once.
   */
  protected async request(
    method: string,
    params: CodexJsonObject | undefined,
    options: CodexAppServerRequestOptions = {},
  ): Promise<CodexJsonValue> {
    this.assertWritable(method, options);
    if ([...this.pendingRequests.values()].filter((pending) => pending.waitState() === 'waiting').length >= MAX_TRACKED_CODEX_REQUESTS) {
      throw new Error("Codex app-server request capacity is exhausted.");
    }

    const id = `${this.idPrefix}-${this.nextRequestId}`;
    this.nextRequestId += 1;
    const deferred = options.onReceiptDeferred === undefined ? undefined : Promise.withResolvers<CodexJsonValue>();
    // A joined caller bounds its observation of the operation separately from the native receipt.
    const keepOnceSent = options.waiters !== undefined || options.keepOnceSent;
    let written = false;
    let onWire = false;
    let rpcWaiting = true;
    let departedOnItsOwn = false;
    let settled = false;
    let receiptDeferred = false;
    const deferReceipt = () => {
      const pending = this.pendingRequests.get(id);
      if (!deferred || !pending || !written || receiptDeferred) return;
      receiptDeferred = true;
      // The caller has its provisional result, so it waits no more and holds no capacity; the live connection still owns
      // the native receipt, whose outcome is reported once it arrives.
      rpcWaiting = false;
      pending.cleanup();
      options.onReceiptDeferred?.();
      deferred.resolve(null);
    };
    const result = new Promise<CodexJsonValue>((resolve, reject) => {
      const abort = () => {
        if (settled || !rpcWaiting) return;
        options.signal?.removeEventListener("abort", abort);
        if (!onWire || (method === 'thread/read' && options.selectionProbe)) {
          this.withdraw(id, new Error(`Codex app-server request ${method} aborted.`));
          return;
        }
        rpcWaiting = false;
        departedOnItsOwn = !isAgentRuntimeSessionCloseReason(options.signal?.reason);
        if (!keepOnceSent) reject(new Error(`Codex app-server request ${method} aborted.`));
      };
      this.pendingRequests.set(id, {
        method,
        resolve: (value) => { settled = true; resolve(value); },
        reject: (error) => { settled = true; reject(error); },
        cleanup: () => options.signal?.removeEventListener("abort", abort),
        signal: keepOnceSent ? undefined : options.signal,
        ...(deferred ? { deferReceipt } : {}),
        sent: () => onWire,
        // A joined operation can still be reconciling the receipt after its RPC deadline.
        onSettledAfterWait: options.onSettledAfterWait,
        onSettledDuringWait: options.onSettledDuringWait,
        waitState: options.waiters?.state ?? (() => rpcWaiting ? 'waiting' : 'departed'),
        departedOnItsOwn: options.waiters?.departedOnItsOwn ?? (() => departedOnItsOwn),
      });
      options.signal?.addEventListener("abort", abort, { once: true });
    });

    let sent: Promise<void>;
    try {
      if (options.onProviderExecutionStarted) this.checkVerifiedSession(method, params);
      callCodexApplication(() => options.onProviderExecutionStarted?.());
      const controls = this.controls;
      const controlled = controls && (method === 'thread/start' || method === 'turn/start');
      const request = { id, method, ...(params === undefined ? {} : { params }) };
      const frame = controlled ? immutableControlFrame(request) : request;
      this.checkVerifiedSession(method, frame.params);
      if (method === 'account/login/start' && params?.type === 'apiKey') {
        this.options.transport.verifyAuthority?.();
        this.options.transport.assertAccountCurrent?.();
      }
      this.assertWritable(method, options);
      this.admission?.admit(method, frame.params, options);
      if (controlled) {
        if (this.reservingTurn) throw new ControlError('reused', 'send');
        if (method === 'turn/start') this.reservingTurn = { id, signal: options.signal };
        try {
          this.assertControlAdmissionCurrent();
          admitControlWrite(controls, method);
        } finally {
          this.reservingTurn = undefined;
        }
      }
      options.onAdmitted?.(id);
      onWire = true;
      sent = this.options.transport.send(frame);
    } catch (error) {
      // Before anything can be read: no answer to an id this call never sent may settle it.
      onWire = false;
      this.withdraw(id, error);
      return result;
    }
    // A write error is evidence of nothing: Codex may have read the frame. The call stays in the ledger until Codex
    // answers or its process's exit is observed, and its caller's abort still ends the caller's wait.
    void sent.then(() => {
      written = true;
      if (deferred && this.readsPaused()) deferReceipt();
    }, () => undefined);
    this.startReceiveLoop();

    if (!deferred) return result;
    void result.then(
      (value) => { if (receiptDeferred) options.onDeferredReceipt?.(value); },
      (error: unknown) => {
        if (!receiptDeferred) return;
        if (!(error instanceof CodexAppServerRequestError)) {
          options.onDeferredLoss?.();
          return;
        }
        if (method === 'turn/interrupt') this.reportDeferredControl('codex_turn_interrupt_rejected');
        if (method === 'turn/steer') this.reportDeferredControl('codex_turn_steer_rejected');
        options.onDeferredRefusal?.();
      },
    );
    return Promise.race([result, deferred.promise]);
  }

  /** Withdraw an unsent call or a canceled selection probe. A late reply to an issued ID is discarded. */
  private withdraw(id: CodexJsonRpcId, error: unknown): void {
    const pending = this.pendingRequests.get(id);
    if (!pending) return;
    this.pendingRequests.delete(id);
    pending.cleanup();
    pending.reject(error);
    this.stopReceiveLoopIfIdle();
  }

  /**
   * Settles a sent call, reporting its outcome once if its caller stopped waiting. Any other settlement hands that
   * report to its operation, which makes it if no caller receives the receipt. A close or disposal still waiting
   * observes the settlement of a call the runtime's close took from its callers, or of a close's own, never of one
   * whose callers had all left on their own.
   */
  private settleCall(pending: PendingCodexRequest, outcome: CodexCallOutcome, settle: () => void): void {
    pending.cleanup();
    const report = () => this.options.transport.callSettledAfterWait?.(pending.method, outcome);
    if (pending.departedOnItsOwn() || pending.waitState() === 'departed' && !this.cleanupWaiting()) {
      if (pending.onSettledAfterWait?.(outcome) !== true) report();
    } else pending.onSettledDuringWait?.(report);
    settle();
  }

  /** Codex never named the turn, or the close's seal refused it, so the pending interrupt was never written. */
  reportUnsentInterrupt(): void {
    this.options.transport.callSettledAfterWait?.('turn/interrupt', 'codex_call_not_sent_after_wait');
  }

  reportDeferredControl(reason: 'codex_turn_interrupt_rejected' | 'codex_turn_steer_rejected' | 'codex_turn_steer_receipt_mismatch'): void {
    this.options.transport.controlReceiptProblem?.(reason);
  }

  protected startReceiveLoop(): void {
    if (this.closed || this.acceptedDrain || this.receiveLoop) return;
    this.receiveLoop = this.receiveMessages()
      .catch((error: unknown) => this.endConnection(error))
      .finally(() => {
        this.receiveLoop = null;
        this.receiveAbort = null;
        if (this.shouldReceive()) this.startReceiveLoop();
      });
  }

  private async receiveMessages(): Promise<void> {
    while (this.shouldReceive()) {
      const controller = new AbortController();
      this.receiveAbort = controller;
      let message: CodexAppServerInboundMessage;
      try {
        message = await this.options.transport.receive(controller.signal);
      } catch (error) {
        if (controller.signal.reason === "codex_client_idle" && this.shouldReceive()) continue;
        if (!this.shouldReceive()) return;
        throw error;
      } finally {
        if (this.receiveAbort === controller) this.receiveAbort = null;
      }
      this.routeMessage(message);
    }
  }

  /** Waits before Codex's error text is built; the client waits for its process's configuration read. */
  protected beforeCodexError(_method: string): Promise<void> | undefined {
    return undefined;
  }

  /** The provider starts closing this client: work it started for itself ends now. */
  protected beforeClose(): void {}

  /** The provider is closing this client, as opposed to Codex's process having ended under it. */
  protected providerClosing(): boolean {
    return this.closing;
  }

  private shouldReceive(): boolean {
    if (this.closed || this.acceptedDrain) return false;
    // Past the seal only Codex's answers are read: a request already sent settles from its answer until the process ends.
    if (this.readingEnded) return this.pendingRequests.size > 0;
    if (this.closing) return false;
    // Once a close began, its own answers and Codex's turn ends come through whatever the application left unread.
    return (this.sealed || this.pendingMessages.size() < CODEX_MESSAGE_BACKLOG_LIMIT) && (
      this.pendingRequests.size > 0
      || this.messageReaders.length > 0
      || this.environmentInvalidationSubscriptions.size > 0
      || this.nativeRequests.hasOpen()
      || this.steering.hasOpen()
    );
  }

  protected stopReceiveLoopIfIdle(): void {
    if (!this.shouldReceive()) this.receiveAbort?.abort("codex_client_idle");
  }

  /** A paginated read on this connection can no longer prove the original approval. */
  assertControlCatalogCurrent(): void {
    const assertCurrent = this.options.transport.assertAccountCurrent;
    if (!assertCurrent) throw new Error('route_unverified');
    assertCurrent('controls');
  }

  /** The host can interrupt preparation during the kit's final consent read.
   * That withdraws this RPC before the turn has a start receipt to interrupt. */
  assertControlAdmissionCurrent(): void {
    this.assertControlCatalogCurrent();
    const turn = this.reservingTurn;
    if (turn && (turn.signal?.aborted || !this.pendingRequests.has(turn.id) || this.closingBegun())) {
      throw new ControlError('canceled', 'send');
    }
  }

  private routeMessage(message: CodexAppServerInboundMessage): void {
    const cancels = this.nativeRequests.observe(message);
    this.steering.observe(message);
    if (isCodexAppServerResponse(message)) {
      const pending = this.pendingRequests.get(message.id);
      if (!pending) {
        if (!this.issued(message.id)) this.enqueueMessage(message);
        return;
      }

      this.pendingRequests.delete(message.id);
      this.settleCall(pending, "error" in message ? CODEX_CALL_REFUSED_AFTER_WAIT : CODEX_CALL_ANSWERED_AFTER_WAIT, () => undefined);
      if ("error" in message) {
        // Codex's text is guarded when the error is built, so it waits for the process's configuration read.
        const reject = () => pending.reject(codexRequestError(
          pending.method, message.error, this.options.display ?? CODEX_RAW_DISPLAY, this.protectsDiagnostic,
        ));
        const settled = this.beforeCodexError(pending.method);
        if (!settled) {
          reject();
          return;
        }
        // The caller's abort still ends its wait, with the provider's text and none of Codex's.
        const { signal } = pending;
        const aborted = () => pending.reject(new Error(`Codex app-server request ${pending.method} aborted.`));
        if (signal?.aborted) aborted();
        else signal?.addEventListener('abort', aborted, { once: true });
        void settled.then(reject, reject).finally(() => signal?.removeEventListener('abort', aborted));
        return;
      }
      const result = codexDeclaredReceipt(pending.method, message.result, (path) => this.options.transport.additiveFieldIgnored?.(path));
      if (pending.method === 'turn/start') this.nativeRequests.started(result);
      pending.resolve(result);
      return;
    }

    const invalidationMethod = codexEnvironmentInvalidationMethod(message);
    if (invalidationMethod !== undefined) {
      for (const subscription of this.environmentInvalidationSubscriptions) subscription.enqueue(invalidationMethod);
    }

    if (!('id' in message) && message.method === 'account/rateLimits/updated'
      && this.options.onAccountQuotaNotification) {
      this.options.onAccountQuotaNotification(message.params);
      return;
    }

    this.enqueueMessage(message);
    for (const cancel of cancels) this.sendNativeResponse(cancel);
    const callback = codexNativeCallbackReply(message, this.options.now?.() ?? new Date());
    if (callback) this.sendNativeResponse(callback);
  }

  /** Ingress and publication never depend on a best-effort native reply's write completing. */
  sendNativeResponse(response: CodexAppServerResponse): void {
    void this.reply(response).catch(() => undefined);
  }

  private enqueueMessage(message: CodexAppServerInboundMessage): void {
    const reader = this.messageReaders.shift();
    if (reader) {
      reader.signal?.removeEventListener("abort", reader.abort);
      reader.resolve(message);
      return;
    }

    this.pendingMessages.push(message);
    if (!this.sealed && this.pendingMessages.size() === CODEX_MESSAGE_BACKLOG_LIMIT) {
      for (const pending of this.pendingRequests.values()) pending.deferReceipt?.();
      for (const notify of this.backpressureWaiters) notify();
    }
  }

  private closeEnvironmentInvalidationSubscriptions(): void {
    for (const subscription of this.environmentInvalidationSubscriptions) subscription.close();
    this.environmentInvalidationSubscriptions.clear();
  }

  private endConnection(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.receiveFailure ??= error;
    this.endReading(error);
    // A call on the wire Codex may still answer settles only by that answer or the process's observed exit: losing the
    // stream alone settles nothing. Its caller's abort still ends its own wait meanwhile.
    const exited = this.options.transport.exited?.();
    for (const pending of this.pendingRequests.values()) {
      const settle = () => this.settleCall(pending, CODEX_CALL_UNANSWERED_AT_EXIT, () => pending.reject(error));
      if (exited && pending.sent()) void exited.then(settle);
      else settle();
    }
    this.pendingRequests.clear();
  }

  /** The application's reads, Codex's requests to it and its subscriptions end; requests the provider sent may still settle. */
  private endReading(error: unknown): void {
    if (this.readingEnded) return;
    this.readingEnded = true;
    this.receiveFailure ??= error;
    this.nativeRequests.end();
    this.steering.end();
    while (this.messageReaders.length > 0) {
      const reader = this.messageReaders.shift()!;
      reader.signal?.removeEventListener("abort", reader.abort);
      reader.reject(error);
    }
    this.closeEnvironmentInvalidationSubscriptions();
    if (this.shouldReceive()) this.startReceiveLoop();
    else this.stopReceiveLoopIfIdle();
    this.checkUnreadTaken();
  }
}
