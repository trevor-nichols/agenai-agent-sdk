// ------------------------------------------------------------------------------------------------
//                contracts.ts - One request to an `opencode serve` and the client that sends it - Node
// ------------------------------------------------------------------------------------------------

import type { OpenCodeWriteOwner } from '../joinedCalls.js';
import type { OpenCodeNative } from '../raw.js';

import type { OpenCodeWriteSettlement } from './unawaited.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface OpenCodeRequest {
  readonly operation: string;
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly located?: boolean;
  /** A read's own deadline; a write has none, its answer or its server's exit settling it. */
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  /** `false`: the caller holds output for its whole read (retries included), so this attempt does not hold it again. */
  readonly holdsOutput?: false;
  /** For `GET /api/config`: once its answer is learned, whether every file it names was read. */
  readonly learned?: (complete: boolean) => void;
  /** Identical configuration reads during this opening share one observation. */
  readonly openingReport?: true;
  /** Called as the request is handed to `fetch`: from then on OpenCode may have received it, whatever the answer. */
  readonly dispatched?: () => void;
  /** A write's settlement, told as it is handed to `fetch` (`settled` below), whoever waits for its answer. */
  readonly exchanged?: (settlement: Promise<OpenCodeWriteSettlement>) => void;
  /** A write's exchange ending, by OpenCode's answer or a transport error, told as it is handed to `fetch`: no settlement. */
  readonly answered?: (exchange: Promise<void>) => void;
  /**
   * For a write: settles once its caller holds OpenCode's evidence of its effect (a read-back showing it, OpenCode's own
   * events showing the work ran), which answers it as surely as OpenCode's reply. Evidence of no effect never settles it.
   */
  readonly decided?: Promise<unknown>;
  /** The application operation or background work that owns this write. */
  readonly owner?: OpenCodeWriteOwner;
}

export interface OpenCodeOwedWrites {
  readonly operations: readonly string[];
  readonly settled: Promise<void>;
}

export interface OpenCodeHttpClient {
  readonly origin: string;
  readonly requestTimeoutMs?: number;
  readonly directory: string;
  readonly request: <T = OpenCodeNative>(input: OpenCodeRequest) => Promise<T | undefined>;
  readonly finishOpeningReports: () => void;
  /** The `/api/event` body; the caller owns reading and cancelling it, past the client's disposal too. */
  readonly openEvents: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
  /** The writes it sent that are still owed, by operation, and what settles once each of them, and each sent meanwhile, has. */
  readonly owed: () => OpenCodeOwedWrites;
  readonly dispose: () => void;
}
