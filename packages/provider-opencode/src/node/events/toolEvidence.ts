// ------------------------------------------------------------------------------------------------
//                toolEvidence.ts - What OpenCode reported about each tool call beyond its own events, per turn
// ------------------------------------------------------------------------------------------------

import type { AgentContentStreamKind } from '@agen-ai/agent-protocol';

import { createOpenCodeHeldStream, type OpenCodeHeldStream } from '../credentialStream.js';
import type { OpenCodeShellEvidence } from '../eventSessions.js';
import type { OpenCodeNative } from '../raw.js';
import type { OpenCodeShownDiffs } from './fileChanges.js';
import type { OpenCodeEvent } from './stream.js';
import { nativeId, nativeRecord, type OpenCodeToolState, type OpenCodeTurnState } from './types.js';

export function openCodeToolKey(sessionId: string, callId: string): string {
  return `${sessionId}\u0000${callId}`;
}

/** A call's evidence from other events: a permission's preview, its progress, its shell, and what it already showed. */
export interface OpenCodeToolDetails {
  preview?: Readonly<Record<string, OpenCodeNative | undefined>>;
  progress?: Readonly<Record<string, OpenCodeNative | undefined>>;
  shell?: OpenCodeShellEvidence;
  unsettledEvent?: OpenCodeEvent;
  continuation?: true;
  rejected?: true;
  readonly diffs: OpenCodeShownDiffs;
  /**
   * The call's public streams by kind (a permission's preview and its result text, its diffs), each fed every value
   * published on it, whose holds and released text carry across its items.
   */
  readonly streams: Map<AgentContentStreamKind, OpenCodeHeldStream>;
}

const details = new WeakMap<OpenCodeToolState, OpenCodeToolDetails>();

export function openCodeToolDetails(tool: OpenCodeToolState): OpenCodeToolDetails {
  const evidence = details.get(tool) ?? { diffs: new Map(), streams: new Map() };
  details.set(tool, evidence);
  return evidence;
}

/** A carried call's evidence moves to its continuation in a later turn. */
export function continueOpenCodeToolDetails(from: OpenCodeToolState, to: OpenCodeToolState): void {
  const evidence = openCodeToolDetails(from);
  evidence.continuation = true;
  details.set(to, evidence);
}

export function openCodeToolStream(tool: OpenCodeToolState, streamKind: AgentContentStreamKind): OpenCodeHeldStream {
  const { streams } = openCodeToolDetails(tool);
  const stream = streams.get(streamKind) ?? createOpenCodeHeldStream();
  streams.set(streamKind, stream);
  return stream;
}

/**
 * `providerRefs.itemId` of a call's item: its OpenCode call ID, in a later turn's item that continues it too, so the
 * application correlates the call; each item's own `itemId` is its turn's, never shared.
 */
export function openCodeToolReference(tool: OpenCodeToolState): string {
  return tool.callId;
}

const permissions = new WeakMap<OpenCodeTurnState, Map<string, OpenCodeEvent>>();
/** Per turn, the call each permission OpenCode asked names, and the calls whose permission OpenCode rejected. */
const permissionCalls = new WeakMap<OpenCodeTurnState, Map<string, string>>();
const rejectedCalls = new WeakMap<OpenCodeTurnState, Set<string>>();
/** Per turn, by id, each shell OpenCode created for one of its session's calls: where it runs and how it exited. */
const shells = new WeakMap<OpenCodeTurnState, Map<string, OpenCodeShellEvidence>>();

function recordForTurn<V>(map: WeakMap<OpenCodeTurnState, Map<string, V>>, state: OpenCodeTurnState, key: string, value: V): void {
  const entries = map.get(state) ?? new Map<string, V>();
  entries.set(key, value);
  map.set(state, entries);
}

/** A permission can name an existing call or have its own synthetic subject. */
export function observeOpenCodePermission(state: OpenCodeTurnState, event: OpenCodeEvent): void {
  const sessionId = nativeId(event.data.sessionID);
  const callId = nativeId(nativeRecord(event.data.source)?.id);
  const requestId = nativeId(event.data.id);
  if (event.type !== 'permission.asked' || !sessionId || !requestId) return;
  const key = openCodeToolKey(sessionId, callId ?? `request:${requestId}`);
  recordForTurn(permissionCalls, state, requestId, key);
  recordForTurn(permissions, state, requestId, event);
}

/** OpenCode's reject of a permission it asked for a call is failure evidence for that call, whatever it reports after. */
export function observeOpenCodePermissionReply(state: OpenCodeTurnState, event: OpenCodeEvent): void {
  const requestId = nativeId(event.data.requestID);
  const key = requestId ? permissionCalls.get(state)?.get(requestId) : undefined;
  if (event.type !== 'permission.replied' || event.data.reply !== 'reject' || key === undefined) return;
  const rejected = rejectedCalls.get(state) ?? new Set<string>();
  rejected.add(key);
  rejectedCalls.set(state, rejected);
}

export function openCodePermissionAsked(state: OpenCodeTurnState, requestId: string): OpenCodeEvent | undefined {
  return permissions.get(state)?.get(requestId);
}

export function openCodeToolRejected(state: OpenCodeTurnState, key: string): boolean {
  return rejectedCalls.get(state)?.has(key) === true;
}

export function openCodeTurnShell(state: OpenCodeTurnState, shellId: string): OpenCodeShellEvidence | undefined {
  return shells.get(state)?.get(shellId);
}

export function recordOpenCodeShell(state: OpenCodeTurnState, shellId: string, evidence: OpenCodeShellEvidence): void {
  recordForTurn(shells, state, shellId, evidence);
}

/** The shell evidence a call has: its turn's record of the shell it ran in, or what it carried from an earlier turn. */
export function openCodeToolShell(state: OpenCodeTurnState, tool: OpenCodeToolState): OpenCodeShellEvidence | undefined {
  return (tool.shellId ? openCodeTurnShell(state, tool.shellId) : undefined) ?? openCodeToolDetails(tool).shell;
}
