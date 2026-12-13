// ------------------------------------------------------------------------------------------------
//                config.ts - Closed configuration and native SDK spawn admission
// ------------------------------------------------------------------------------------------------

import type { Options, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { parseSandboxGuestPath } from '@agen-ai/sandbox';
import type { ClaudeSandboxCredential, ClaudeSandboxRequest, ClaudeSandboxTool } from './types.js';
import { claudeFields as plain, invalidClaudeInput as invalid } from './fields.js';
import { claudeCredentialEnvironment, parseClaudeCredential } from './credentials.js';

const keys = new Set(['credential', 'guestExecutable', 'model', 'tools', 'maxTurns', 'prompt', 'signal']);
const tools = new Set<ClaudeSandboxTool>(['Read', 'Write', 'Edit', 'Bash']);

export const guestEnvironment = Object.freeze({
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/home/sandbox', TMPDIR: '/tmp',
  LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', CLAUDE_CONFIG_DIR: '/home/sandbox/.claude',
});
const credentialVariables = Object.freeze(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']);

function toolList(input: unknown): readonly ClaudeSandboxTool[] {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype || input.length > 4) invalid();
  if (Reflect.ownKeys(input).length !== input.length + 1) invalid();
  const result: ClaudeSandboxTool[] = [];
  for (let index = 0; index < input.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(input, index);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) invalid();
    const value: unknown = descriptor.value;
    if (value !== 'Read' && value !== 'Write' && value !== 'Edit' && value !== 'Bash') invalid();
    if (!tools.has(value) || result.includes(value)) invalid();
    result.push(value);
  }
  return Object.freeze(result);
}

export function parseClaudeSandboxRequest(input: unknown): ClaudeSandboxRequest<ClaudeSandboxCredential> {
  const data = plain(input, keys);
  const credential = parseClaudeCredential(data.credential);
  if (typeof data.guestExecutable !== 'string' || data.guestExecutable === '/' || /\.(?:[cm]?js|[jt]sx?)$/iu.test(data.guestExecutable)) invalid();
  const guestExecutable = parseSandboxGuestPath(data.guestExecutable);
  if (typeof data.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(data.model)) invalid();
  if (typeof data.prompt !== 'string' || !data.prompt.isWellFormed() || Buffer.byteLength(JSON.stringify(data.prompt)) > 32 * 1024) invalid();
  if (typeof data.maxTurns !== 'number' || !Number.isSafeInteger(data.maxTurns) || data.maxTurns < 1 || data.maxTurns > 32) invalid();
  if (data.signal !== undefined && !(data.signal instanceof AbortSignal)) invalid();
  return Object.freeze({ credential,
    guestExecutable, model: data.model, prompt: data.prompt, maxTurns: data.maxTurns,
    tools: toolList(data.tools), ...(data.signal === undefined ? {} : { signal: data.signal }) });
}

export function claudeOptions(request: ClaudeSandboxRequest<ClaudeSandboxCredential>, cwd: string, abortController: AbortController,
  egress: Readonly<Record<string, string>>): Options {
  return { abortController, pathToClaudeCodeExecutable: request.guestExecutable, cwd,
    env: { ...guestEnvironment, ...egress, ...claudeCredentialEnvironment(request.credential) },
    model: request.model, maxTurns: request.maxTurns, allowedTools: [...request.tools] };
}

/**
 * The installed SDK chooses its own arguments and adds its own variables; both pass to the guest unchanged.
 * Admission checks only what this example owns: the guest command, the workspace, the variables it
 * supplied and that no competing credential variable appears.
 */
export function admitSpawn(options: SpawnOptions, request: ClaudeSandboxRequest<ClaudeSandboxCredential>, cwd: string,
  egress: Readonly<Record<string, string>>): SpawnOptions {
  if (options.command !== request.guestExecutable || options.cwd !== cwd || !options.args.every((value) => typeof value === 'string')) {
    throw new TypeError('Claude SDK spawn command or working directory changed.');
  }
  const supplied: Readonly<Record<string, string>> = { ...guestEnvironment, ...egress, ...claudeCredentialEnvironment(request.credential) };
  const environment: Record<string, string> = {};
  for (const key of Reflect.ownKeys(options.env)) {
    const descriptor = typeof key === 'string' ? Object.getOwnPropertyDescriptor(options.env, key) : undefined;
    if (typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor)
      || (descriptor.value !== undefined && typeof descriptor.value !== 'string')) {
      throw new TypeError('Claude SDK spawn environment changed; values are not logged.');
    }
    if (descriptor.value === undefined) continue;
    if (credentialVariables.includes(key) && !Object.hasOwn(supplied, key)) {
      throw new TypeError('Claude SDK spawn environment changed; values are not logged.');
    }
    environment[key] = descriptor.value;
  }
  if (Object.entries(supplied).some(([key, value]) => environment[key] !== value)) {
    throw new TypeError('Claude SDK spawn environment changed; values are not logged.');
  }
  return { command: request.guestExecutable, cwd, args: [...options.args], env: environment, signal: options.signal };
}
