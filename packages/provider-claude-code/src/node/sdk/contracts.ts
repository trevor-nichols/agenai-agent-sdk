// ------------------------------------------------------------------------------------------------
//                contracts.ts - The Claude Agent SDK surface the provider uses - Dependencies: SDK types
// ------------------------------------------------------------------------------------------------
// Types come from the installed peer; messages are parsed at the boundary with narrow readers (nativeRecords.ts),
// so a newer SDK's additive fields and message kinds never reach the mappers unchecked (D36).

import type * as ClaudeAgentSdk from '@anthropic-ai/claude-agent-sdk';

import { nativeString, nativeStrings, type NativeRecord } from '../nativeRecords.js';

/** Internal view of the SDK module; the public ClaudeAgentSdkModule (publicTypes.ts) is structural. */
export type ClaudeAgentSdkModule = Pick<typeof ClaudeAgentSdk, 'query'> & Partial<Pick<typeof ClaudeAgentSdk, 'startup'>>;
export type ClaudeCodeQueryOptions = ClaudeAgentSdk.Options;
export type ClaudeCodeQuery = ClaudeAgentSdk.Query;
export type ClaudeCodePermissionResult = ClaudeAgentSdk.PermissionResult;
export type ClaudeCodeCanUseTool = ClaudeAgentSdk.CanUseTool;
export type ClaudeCodeOnElicitation = ClaudeAgentSdk.OnElicitation;
export type ClaudeCodeSpawnOptions = ClaudeAgentSdk.SpawnOptions;
export type ClaudeCodeSpawnedProcess = ClaudeAgentSdk.SpawnedProcess;
export type ClaudeCodeOnUserDialog = NonNullable<ClaudeAgentSdk.Options['onUserDialog']>;

/** The prompt callbacks a session hands Claude Code; dialogs are offered only with the kinds they render. */
export interface ClaudeCodePromptCallbacks {
  readonly canUseTool: ClaudeCodeCanUseTool;
  readonly onElicitation: ClaudeCodeOnElicitation;
  readonly onUserDialog?: ClaudeCodeOnUserDialog;
  readonly supportedDialogKinds?: readonly string[];
}
export type ClaudeCodeElicitationRequest = ClaudeAgentSdk.ElicitationRequest;
export type ClaudeCodeElicitationResult = ClaudeAgentSdk.ElicitationResult;
export type ClaudeCodeUserMessage = ClaudeAgentSdk.SDKUserMessage;
export type ClaudeCodePermissionUpdate = ClaudeAgentSdk.PermissionUpdate;

/** Run-time methods the CLI implements beyond the published types, detected before use. */
export interface ClaudeCodeQueryExtensions {
  readonly cancelAsyncMessage?: (uuid: string) => Promise<boolean>;
  readonly interrupt: (options?: { readonly cancelQueued?: boolean }) => Promise<unknown>;
}

export { isNativeRecord, nativeArray, nativeCount, nativeRecord, nativeString, nativeStrings, type NativeRecord } from '../nativeRecords.js';

/** Message identity for routing: `type` plus `subtype` when Claude sends one. */
export function claudeCodeMessageKind(message: NativeRecord): string {
  const type = nativeString(message.type) ?? '';
  const subtype = nativeString(message.subtype);
  return subtype === undefined ? type : `${type}/${subtype}`;
}

/** The user-message uuids a frame is attributed to, accepting the plural and the older singular field. */
export function claudeCodeUserMessageIds(message: NativeRecord): readonly string[] {
  const plural = nativeStrings(message.user_message_uuids);
  if (plural.length > 0) return plural;
  const single = nativeString(message.user_message_uuid);
  return single ? [single] : [];
}
