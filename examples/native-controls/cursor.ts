// ------------------------------------------------------------------------------------------------
//                cursor.ts - Send a plan with an exact Cursor Local variant
// ------------------------------------------------------------------------------------------------

import type { CursorControlField, CursorControlMenu, CursorControlModelRow, CursorControlSelection } from '@agen-ai/provider-cursor';
import type { ControlledProvider, ControlOptions } from '@agen-ai/provider-kit';
import { runApproved, type HostExample } from './host.js';

const runFields = ['maxSteps', 'maxOutputTokens', 'abortOnCancel', 'toolApproval', 'mcpElicitation'] as const;

/**
 * Load Cursor's optional Node peer in your application. In @cursor/sdk 1.4.2 and 1.7.0,
 * UnimplementedRun.result is undefined while Run expects string. TypeScript reports
 * TS2420 with exactOptionalPropertyTypes enabled and skipLibCheck disabled.
 * Keeping the peer at the call site lets other examples compile independently.
 *
 * import { createCursorControlledProvider } from '@agen-ai/provider-cursor/node';
 * await runCursorExample({
 *   ...session, model, chooseVariant,
 *   create: readApproval => createCursorControlledProvider({ version: 1, credentials, cursorTeamId, readAuthority, readApproval }),
 * });
 *
 * Register private onToolApproval and onMcpElicitation handlers in the factory before selecting
 * either host option. Bind each decision to its requestId and honor cancellation. Child scope
 * can be unknown. Supply output only for a separately reviewed structured turn.
 */
export function runCursorExample(input: HostExample<'cursor_sdk', CursorControlSelection, CursorControlField> & {
  create: (readApproval: ControlOptions<'cursor_sdk'>['readApproval']) =>
    ControlledProvider<'cursor_sdk', CursorControlMenu, CursorControlSelection, CursorControlField>;
  model: string;
  chooseVariant: (row: CursorControlModelRow) => CursorControlModelRow['variants'][number] | undefined;
  /** For example, { maxSteps: 8, maxOutputTokens: 4096, abortOnCancel: true }. Limits can overshoot. */
  runOptions?: Pick<CursorControlSelection, typeof runFields[number]>;
}) {
  const requested = { ...input.runOptions };
  return runApproved(input, input.create, menu => {
    const row = menu.models.find(item => item.id === input.model);
    const variant = row && input.chooseVariant(row);
    if (!row || !variant || !row.variants.includes(variant) || !menu.modes.includes('plan')) {
      throw new Error('Requested variant or plan mode unavailable');
    }
    for (const key of Object.keys(requested)) {
      const field = runFields.find(item => item === key);
      if (!field || !menu.runOptions?.[field]) throw new Error('Requested run option unavailable');
    }
    if (input.output && !menu.runOptions?.structuredOutputModels.includes(row.id)) {
      throw new Error('Structured output unavailable for this model');
    }
    // Copy a complete tuple. Combining independently advertised values can produce an invalid variant.
    const model = { id: row.id, params: variant.params, maxMode: variant.isMaxMode === true };
    return { selection: { ...requested, model, mode: 'plan' } satisfies CursorControlSelection, requireBeforeInput: ['model'] };
  });
}
