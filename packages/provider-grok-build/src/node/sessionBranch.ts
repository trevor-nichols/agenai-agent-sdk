// ------------------------------------------------------------------------------------------------
//                sessionBranch.ts - Grok's native indexed fork and runtime history anchor
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { AcpRemoteError, type AcpClient, type AcpRequestOptions } from '@agen-ai/acp-transport';
import {
  AGENT_PROTOCOL_PROVIDER_REFERENCE_MAX_LENGTH, parseAgentProviderHistoryAnchor,
  type AgentProviderHistoryAnchor, type AgentSessionBranchSource,
} from '@agen-ai/agent-protocol';
import { findGrokBuildStoredWorkspace } from './sessionStorage.js';
import { grokBuildReferenceId, verifyGrokBuildCredentialPublication } from './credentials.js';

export const GROK_BUILD_FORK_METHOD = '_x.ai/session/fork';
export const GROK_BUILD_SESSION_INFO_METHOD = '_x.ai/session/info';
export const GROK_BUILD_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;

export class GrokBuildForkError extends Error {
  constructor(readonly reasonCode: string) {
    super('Grok Build could not open the requested session fork.');
    this.name = 'GrokBuildForkError';
  }
}

interface BranchPosition {
  readonly index: number;
  readonly cwd: string;
}

export function grokBuildBranchRecord(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function nativePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4_096 && isAbsolute(value) && !value.includes('\0');
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function anchorScope(sessionId: string, turnId: string, index: number, workspaceRef: string): string {
  return digest(JSON.stringify([sessionId, turnId, index, workspaceRef]));
}

/** Grok reports the next prompt index. A single checked increment proves this turn's inclusive fork boundary. */
export function grokBuildBranchAnchor(input: {
  readonly before?: BranchPosition;
  readonly after?: BranchPosition;
  readonly providerThreadId: string;
  readonly turnId: string;
}): AgentProviderHistoryAnchor | undefined {
  const { before, after } = input;
  if (!before || !after || after.index !== before.index + 1 || before.cwd !== after.cwd) return undefined;
  const workspaceRef = grokBuildReferenceId('workspace', before.cwd);
  const scope = anchorScope(input.providerThreadId, input.turnId, before.index, workspaceRef);
  const prefix = `grok-fork-v1:${before.index}:${scope}`;
  if (workspaceRef !== before.cwd) return parseAgentProviderHistoryAnchor(prefix);
  const expanded = `${prefix}:${Buffer.from(before.cwd).toString('base64url')}`;
  // A digest proves the original workspace if the full path does not fit the public reference.
  return parseAgentProviderHistoryAnchor(expanded.length <= AGENT_PROTOCOL_PROVIDER_REFERENCE_MAX_LENGTH ? expanded : prefix);
}

export function createGrokBuildBranchPositionReader(input: {
  readonly client: AcpClient;
  readonly sessionId: string;
  readonly requestOptions: AcpRequestOptions;
  readonly reportTimeout: () => void;
}) {
  let unavailable = false;
  return async (signal?: AbortSignal): Promise<BranchPosition | undefined> => {
    if (unavailable || signal?.aborted) return undefined;
    try {
      const response = grokBuildBranchRecord(await input.client.request(GROK_BUILD_SESSION_INFO_METHOD,
        { sessionId: input.sessionId }, { ...input.requestOptions, signal }));
      const info = grokBuildBranchRecord(response.result ?? response);
      const index = info.turnIndex;
      if (info.sessionId === input.sessionId && typeof index === 'number' && Number.isSafeInteger(index)
        && index >= 0 && nativePath(info.cwd)) return { index, cwd: info.cwd };
    } catch (error) {
      if (error instanceof AcpRemoteError && error.code === -32601) unavailable = true;
      if (error && typeof error === 'object' && 'reasonCode' in error
        && error.reasonCode === 'acp_request_deadline_exceeded') input.reportTimeout();
    }
    return undefined;
  };
}

export async function forkGrokBuildSession(input: {
  readonly client: AcpClient;
  readonly source: AgentSessionBranchSource;
  readonly newCwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly options: AcpRequestOptions;
}): Promise<string> {
  const sourceSessionId = verifyGrokBuildCredentialPublication(input.source.binding.conversationId);
  const { turnId, historyAnchor } = input.source.throughTurn;
  const match = /^grok-fork-v1:(0|[1-9][0-9]*):([\w-]{43})(?::([\w-]+))?$/u.exec(historyAnchor);
  const targetPromptIndex = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(targetPromptIndex) || !GROK_BUILD_SESSION_ID_PATTERN.test(sourceSessionId)) {
    throw new GrokBuildForkError('grok_build_fork_anchor_invalid');
  }
  const matches = (value: unknown): value is string => nativePath(value)
    && match[2] === anchorScope(sourceSessionId, turnId, targetPromptIndex, grokBuildReferenceId('workspace', value));
  const candidate = match[3] ? Buffer.from(match[3], 'base64url').toString() : input.newCwd;
  const sourceCwd = matches(candidate) ? candidate : match[3] ? undefined : await findGrokBuildStoredWorkspace({
    env: input.env, cwd: input.newCwd, sessionId: sourceSessionId, matches, signal: input.options.signal,
  });
  if (!sourceCwd) throw new GrokBuildForkError('grok_build_fork_anchor_invalid');

  let result;
  try {
    result = grokBuildBranchRecord(await input.client.request(GROK_BUILD_FORK_METHOD,
      { sourceSessionId, sourceCwd, newCwd: input.newCwd, targetPromptIndex }, input.options));
  } catch (error) {
    // Grok 1.0.89 does not advertise this extension. A correlated method-not-found is definitive.
    if (error instanceof AcpRemoteError && error.code === -32601) throw new GrokBuildForkError('grok_build_fork_unsupported');
    throw error;
  }
  if (typeof result.newSessionId !== 'string' || !GROK_BUILD_SESSION_ID_PATTERN.test(result.newSessionId)
    || result.newSessionId === sourceSessionId || result.parentSessionId !== sourceSessionId || result.newCwd !== input.newCwd) {
    throw new GrokBuildForkError('grok_build_fork_binding_invalid');
  }
  return verifyGrokBuildCredentialPublication(result.newSessionId);
}
