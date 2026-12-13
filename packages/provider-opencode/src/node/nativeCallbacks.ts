// ------------------------------------------------------------------------------------------------
//                nativeCallbacks.ts - OpenCode's permission and question requests, each answerable by its identity
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEvent } from './events/stream.js';
import { openCodeAskedRequest } from './requestLedger.js';
import { parseOpenCodePermissionAsk, type OpenCodePermissionAsk } from './requests/permissions.js';
import { parseOpenCodeFormAsk, type OpenCodeFormAsk } from './requests/questions.js';

export type OpenCodeNativeCallback =
  | Readonly<{ kind: 'permission'; ask: OpenCodePermissionAsk }>
  | Readonly<{ kind: 'question'; ask: OpenCodeFormAsk }>;

/** Every request OpenCode names by session and id, with any readable display and answer fields. */
export function openCodeNativeCallback(event: OpenCodeEvent): OpenCodeNativeCallback | undefined {
  const identity = openCodeAskedRequest(event);
  if (!identity) return undefined;
  return identity.kind === 'permission'
    ? { kind: 'permission', ask: parseOpenCodePermissionAsk(event, identity) }
    : { kind: 'question', ask: parseOpenCodeFormAsk(event, identity) };
}
