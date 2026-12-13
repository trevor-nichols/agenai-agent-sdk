// ------------------------------------------------------------------------------------------------
//                ingress.ts - What Codex's messages settle as they arrive, whether or not a turn reads them - Dependencies: connection
// ------------------------------------------------------------------------------------------------

import { CodexAppServerProcessTransportError } from '../processTransport/contracts.js';
import type { CodexAppServerResponse, CodexJsonRpcId, CodexJsonValue } from '../protocol.js';
import { CodexAppServerConnection } from './connection.js';
import type { CodexReplyOwner } from './contracts.js';
import type { CodexReplyDelivery } from './nativeRequests.js';
import type { CodexSteerTarget, CodexSteerWatch } from './steeringEvidence.js';

export class CodexAppServerIngress extends CodexAppServerConnection {
  /** The application's answer to Codex request `id`, written only while Codex holds it and its execution lasts. */
  respond(id: CodexJsonRpcId, result: CodexJsonValue, owner?: CodexReplyOwner): Promise<CodexReplyDelivery> {
    return this.reply({ id, result }, true, owner);
  }

  /** The execution of native turn `turnId` surfaced request `id`; that turn's end writes `cancel` if Codex still holds it. */
  claimRequest(id: CodexJsonRpcId, turnId: string, cancel: CodexAppServerResponse): void {
    this.nativeRequests.claim(id, turnId, cancel);
  }

  holdsRequest(id: CodexJsonRpcId): boolean {
    return this.nativeRequests.holds(id);
  }

  /** Codex resolved request `id`, or its turn or its execution ended, before anything read it. */
  requestRetiredAtIngress(id: CodexJsonRpcId): boolean {
    return this.nativeRequests.retiredAtIngress(id);
  }

  /** Resolves once Codex's `turn/completed` for `turnId` arrived; rejects when `signal` aborts first. */
  nativeTurnEnd(turnId: string, signal?: AbortSignal): Promise<void> {
    return this.receiving(this.nativeRequests.turnEnd(turnId, signal));
  }

  /** The next native turn Codex starts on `threadId` from now, from its `turn/started` as it arrives, read or not. */
  watchTurnStart(threadId: string): { readonly turn: Promise<string | null>; readonly cancel: () => void } {
    const watch = this.nativeRequests.watchTurnStart(threadId);
    void this.receiving(watch.turn);
    return watch;
  }

  /** Whether Codex's `turn/completed` for `turnId` arrived, read or not; reads nothing itself. */
  nativeTurnEnded(turnId: string): boolean {
    return this.nativeRequests.turnEnded(turnId);
  }

  /** Whether Codex's running turn records the steer `target` names; null while an earlier steer awaits a record that only order can confirm. */
  watchSteer(target: CodexSteerTarget): CodexSteerWatch | null {
    if (!this.steering.admits()) return null;
    const watch = this.steering.watch(target);
    void this.receiving(watch.evidence);
    return watch;
  }

  /** A turn waits for Codex to end an earlier turn it still runs; `onDiagnostic` hears it once per waiting turn. */
  turnWaitingForPrevious(): void {
    this.options.transport.turnWaitingForPrevious?.();
  }

  /** Codex did not answer work after its handshake in time; `onDiagnostic` hears it once per process. */
  requestTimedOut(): void {
    this.options.transport.requestTimedOut?.();
  }

  /**
   * Work after the handshake, which the start deadline does not cover: Codex answers it within `timeoutMs`, else
   * the work ends with `codex_app_server_request_timeout` and `onDiagnostic` hears it once per process.
   */
  async withinRequestTimeout<T>(timeoutMs: number, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    try {
      return await work(signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal);
    } catch (error) {
      if (!timeout.signal.aborted || signal?.aborted) throw error;
      this.requestTimedOut();
      throw new CodexAppServerProcessTransportError('codex_app_server_request_timeout',
        'Codex app-server did not answer within its request timeout.', { requestTimeoutMs: timeoutMs });
    } finally {
      clearTimeout(timer);
    }
  }

  private receiving<T>(waiting: Promise<T>): Promise<T> {
    this.startReceiveLoop();
    return waiting.finally(() => this.stopReceiveLoopIfIdle());
  }
}
