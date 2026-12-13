// ------------------------------------------------------------------------------------------------
//                inbox.ts - Every frame Claude Code wrote, read as soon as the SDK decodes it (checklist 4)
// ------------------------------------------------------------------------------------------------
// Ingress never waits for the application's reader: the reader stage pulls each frame the SDK decoded
// into this queue, one slot per frame, up to a safety ceiling that fails the session visibly. The
// router takes frames from it in order and pauses only for output capacity (flow.ts), so a frame that
// resolves a pending prompt's subject, or one a close must publish, is always already here.

import { ClaudeCodeProviderError } from '../errors.js';
import { nativeArray, nativeRecord, type NativeRecord } from '../sdk/contracts.js';

/** Frames read and not yet routed past which the session fails visibly. */
export const CLAUDE_CODE_INGRESS_CEILING = 1_000_000;

export function createClaudeCodeInbox() {
  let frames: (NativeRecord | undefined)[] = [];
  let head = 0;
  let routing: NativeRecord | undefined;
  /** Tool-use ids started by frames read and not yet routed, with how many such frames start each. */
  const arriving = new Map<string, number>();
  const toolUses = (frame: NativeRecord): string[] => frame.type !== 'assistant' ? []
    : nativeArray(nativeRecord(frame.message).content).flatMap((part) => {
      const id = nativeRecord(part).id;
      return typeof id === 'string' ? [id] : [];
    });
  let pulled = 0;
  let routed = 0;
  let ended: Readonly<{ error?: unknown }> | undefined;
  let wake: (() => void) | undefined;
  const waiters = new Set<Readonly<{ target: number; resolve: () => void }>>();

  const size = () => frames.length - head;
  function release(): void {
    for (const waiter of [...waiters]) {
      if (routed >= waiter.target || (ended && size() === 0)) {
        waiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  return Object.freeze({
    /** Frames read so far. */
    get pulled(): number { return pulled; },
    /** How the reader stopped, once it has. */
    get ended(): Readonly<{ error?: unknown }> | undefined { return ended; },
    push(frame: NativeRecord): void {
      if (size() >= CLAUDE_CODE_INGRESS_CEILING) {
        throw new ClaudeCodeProviderError('claude_code_ingress_ceiling', 'Claude Code wrote more frames than the provider holds unread.');
      }
      frames.push(frame);
      for (const id of toolUses(frame)) arriving.set(id, (arriving.get(id) ?? 0) + 1);
      pulled += 1;
      wake?.();
    },
    end(error?: unknown): void {
      ended ??= error === undefined ? {} : { error };
      wake?.();
      release();
    },
    /** The next frame to route in order, or undefined once the reader ended and every frame was taken. */
    async take(): Promise<NativeRecord | undefined> {
      for (;;) {
        if (head < frames.length) {
          const frame = frames[head]!;
          routing = frame;
          frames[head] = undefined;
          head += 1;
          if (head >= 1_024 && head * 2 >= frames.length) {
            frames = frames.slice(head);
            head = 0;
          }
          return frame;
        }
        if (ended) return undefined;
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
      }
    },
    /** The router finished the frame it took last. */
    routedOne(): void {
      for (const id of routing ? toolUses(routing) : []) {
        const left = (arriving.get(id) ?? 1) - 1;
        if (left > 0) arriving.set(id, left);
        else arriving.delete(id);
      }
      routing = undefined;
      routed += 1;
      release();
    },
    /** Whether a frame read and not yet routed starts the tool use `toolUseId` (a prompt's subject on its way). */
    holdsToolUse(toolUseId: string): boolean {
      return arriving.has(toolUseId);
    },
    /** Resolves once every frame the SDK had already decoded is read: a turn of the event loop passes with none new. */
    caughtUp(): Promise<void> {
      return new Promise<void>((resolve) => {
        const check = (seen: number) => setImmediate(() => (ended || pulled === seen ? resolve() : check(pulled)));
        check(pulled);
      });
    },
    /** Resolves once every frame read by now has been routed, or the router stopped. */
    routedThrough(target = pulled): Promise<void> {
      if (routed >= target || (ended && size() === 0)) return Promise.resolve();
      return new Promise<void>((resolve) => waiters.add({ target, resolve }));
    },
    /** The router stopped: nothing read will be routed any more. */
    stop(): void {
      ended ??= {};
      routing = undefined;
      arriving.clear();
      frames = [];
      head = 0;
      release();
    },
  });
}

export type ClaudeCodeInbox = ReturnType<typeof createClaudeCodeInbox>;
