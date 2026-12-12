// ------------------------------------------------------------------------------------------------
//                unawaited.ts - A write its caller stopped waiting for, reported once as it settles (item 7, Cursor's review 42 C) - Dependencies: diagnostics
// ------------------------------------------------------------------------------------------------

import { reasonDiagnostic, type OpenCodeFailureReporter } from '../diagnostics.js';

export const OPENCODE_WRITE_SETTLED_UNAWAITED = 'opencode_write_settled_unawaited';

/** How a sent write settled: OpenCode's answer and its status, evidence of its effect (`decided`), or its process's verified exit, its output read (none). */
export type OpenCodeWriteSettlement = Readonly<{ status: number }> | 'decided' | undefined;

/**
 * A write whose caller's abort ended its wait stays on the wire; once it settles (`client.ts`), it is reported once,
 * content-free: its operation's name and how it ended (`answered` with its status, `decided` by evidence of its effect,
 * or `unanswered` once its process's exit was verified, its output read to its end). A session OpenCode created that way holds no binding, so the host
 * learns of it here.
 */
export function reportUnawaitedWrite(failures: OpenCodeFailureReporter | undefined, operation: string,
  settled: Promise<OpenCodeWriteSettlement>): void {
  if (!failures) return;
  void settled.then((answer) => {
    const outcome = answer === 'decided' ? { outcome: 'decided' as const }
      : answer ? { outcome: 'answered' as const, status: answer.status } : { outcome: 'unanswered' as const };
    failures.report({ reasonCode: OPENCODE_WRITE_SETTLED_UNAWAITED,
      diagnostics: async () => Object.freeze({ ...reasonDiagnostic(OPENCODE_WRITE_SETTLED_UNAWAITED), operation, ...outcome }) });
  });
}
