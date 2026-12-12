// ------------------------------------------------------------------------------------------------
//                sdkSurface.ts - The Claude Agent SDK surface read from its own types and source (checklist 13)
// ------------------------------------------------------------------------------------------------
// Schema (sdk.d.ts): every SDKMessage kind, Query method, Options key, canUseTool option, hook event,
// control request subtype (SDKControlRequestInner, both directions), StdoutMessage member and
// initialize response member. Vendor source (sdk.mjs): every reverse request the SDK's
// processControlRequest answers or deliberately leaves unanswered, every control request subtype it
// sends, and every frame kind its reader forwards to the consumer. Recorded: what Claude Code
// advertised in the recordings (init tools and capabilities, initialize fields and capabilities).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { claudeAgentSdkDirectory } from './schemaLiterals.js';

export type SurfaceKind = 'message' | 'query_method' | 'option' | 'permission_option' | 'hook_event' | 'tool' | 'capability'
  | 'reverse_request' | 'control_request' | 'stdout_frame' | 'initialize_field' | 'init_field';

/** The kinds the installed SDK's own files name, each of which its parse must read at least once. */
const SURFACE_KINDS: readonly SurfaceKind[] = ['message', 'query_method', 'option', 'permission_option', 'hook_event', 'control_request',
  'initialize_field', 'reverse_request', 'stdout_frame'];

export interface SurfaceName {
  readonly kind: SurfaceKind;
  readonly name: string;
}

export function readInstalledSdkTypes(): string {
  return readFileSync(join(claudeAgentSdkDirectory(), 'sdk.d.ts'), 'utf8');
}

export function readInstalledSdkSource(): string {
  return readFileSync(join(claudeAgentSdkDirectory(), 'sdk.mjs'), 'utf8');
}

function block(source: string, header: RegExp): string {
  const match = header.exec(source);
  if (!match) return '';
  let depth = 0;
  const start = source.indexOf('{', match.index);
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') { depth -= 1; if (depth === 0) return source.slice(start + 1, index); }
  }
  return '';
}

/** Top-level members of a type literal: lines at the first nesting level only. */
function members(body: string): string[] {
  const names: string[] = [];
  let depth = 0;
  for (const line of body.split('\n')) {
    if (depth === 0) {
      const name = /^\s{4}([A-Za-z_][A-Za-z0-9_]*)\??\s*[:(<]/u.exec(line)?.[1];
      if (name) names.push(name);
    }
    for (const character of line) {
      if (character === '{' || character === '(') depth += 1;
      else if (character === '}' || character === ')') depth -= 1;
    }
  }
  return names;
}

function literals(body: string, key: 'type' | 'subtype'): string[] {
  const first = new RegExp(`^\\s{4}${key}:\\s*([^;]+);`, 'mu').exec(body)?.[1] ?? '';
  return [...first.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
}

const union = (source: string, name: string) => (new RegExp(`declare type ${name} = ([^;]+);`, 'u').exec(source)?.[1] ?? '')
  .split('|').map((part) => part.trim().replace(/^coreTypes\./u, '')).filter(Boolean);

/** Message kinds of union members, expanding aliases of unions: `type`, or `type/subtype`. */
function kinds(source: string, members: readonly string[]): string[] {
  const expand = (member: string): string[] => {
    const alias = new RegExp(`declare type ${member} = ([A-Za-z0-9_ |]+);`, 'u').exec(source)?.[1];
    return alias ? alias.split('|').map((part) => part.trim()).flatMap(expand) : [member];
  };
  return members.flatMap(expand).flatMap((member) => {
    const body = block(source, new RegExp(`declare type ${member} =`, 'u'));
    const subtypes = literals(body, 'subtype');
    return literals(body, 'type').flatMap((type) => (subtypes.length === 0 ? [type] : subtypes.map((subtype) => `${type}/${subtype}`)));
  });
}

export function sdkSurface(source = readInstalledSdkTypes(), runtime = readInstalledSdkSource()): SurfaceName[] {
  const names: SurfaceName[] = [];
  const add = (kind: SurfaceKind, list: Iterable<string>) => { for (const name of list) names.push({ kind, name }); };
  const messages = kinds(source, union(source, 'SDKMessage'));
  add('message', messages);
  add('query_method', members(block(source, /export declare interface Query extends/u)));
  add('option', members(block(source, /export declare type Options =/u)));
  add('permission_option', members(block(source, /export declare type CanUseTool = \(toolName: string, input: Record<string, unknown>, options:/u)));
  add('hook_event', [...(/export declare type HookEvent = ([^;]+);/u.exec(source)?.[1] ?? '').matchAll(/'([^']+)'/gu)].map((match) => match[1]!));
  add('control_request', union(source, 'SDKControlRequestInner').flatMap((member) => literals(block(source, new RegExp(`declare type ${member} =`, 'u')), 'subtype')));
  add('control_request', [...runtime.matchAll(/this\.request\(\{subtype:"([a-z_]+)"/gu)].map((match) => match[1]!));
  add('initialize_field', members(block(source, /declare type SDKControlInitializeResponse =/u)));
  // The reverse requests the SDK's processControlRequest answers, and those it leaves for the machine serving tools.
  const handler = runtime.slice(runtime.indexOf('async processControlRequest('), runtime.indexOf('async*readSdkMessages'));
  add('reverse_request', [...handler.matchAll(/subtype==="([a-z_]+)"/gu)].map((match) => match[1]!));
  const unanswered = /if\((\w+)\.some\(\(\w+\)=>\w+===e\.request\.subtype\)\)/u.exec(handler)?.[1];
  add('reverse_request', [...(new RegExp(`${unanswered}=\\[([^\\]]*)\\]`, 'u').exec(runtime)?.[1] ?? '').matchAll(/"([a-z_]+)"/gu)].map((match) => match[1]!));
  // Stdout frames beyond SDKMessage: the StdoutMessage union and every frame kind the SDK's reader forwards or consumes.
  const known = new Set(messages);
  add('stdout_frame', kinds(source, union(source, 'StdoutMessage').filter((member) => member !== 'SDKMessage')).filter((name) => !known.has(name)));
  const reader = runtime.slice(runtime.indexOf('async readMessages(){'), runtime.indexOf('async*readSdkMessages'));
  add('stdout_frame', [...reader.matchAll(/e\.type==="([a-z_]+)"/gu)].map((match) => match[1]!).filter((name) => name !== 'system' && !known.has(name)
    && ![...known].some((message) => message.startsWith(`${name}/`))));
  for (const group of reader.matchAll(/e\.type==="system"&&\(?((?:e\.subtype==="[a-z_]+"(?:\|\|)?)+)/gu)) {
    add('stdout_frame', [...group[1]!.matchAll(/"([a-z_]+)"/gu)].map((match) => `system/${match[1]!}`).filter((name) => !known.has(name)));
  }
  const unique = new Map(names.map((entry) => [`${entry.kind}:${entry.name}`, entry]));
  // A parse that reads nothing of a kind fails rather than passing empty.
  const read = new Set(names.map((entry) => entry.kind));
  const missing = SURFACE_KINDS.filter((kind) => !read.has(kind));
  if (missing.length > 0) throw new Error(`the SDK surface parse read no ${missing.join(', ')}`);
  return [...unique.values()];
}

interface RecordedEvent { readonly kind: string; readonly action?: unknown; readonly result?: unknown; readonly message?: unknown }

/** Every field a value defines, nested definitions included, as dotted paths (`models[].value`). */
export function fieldPaths(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((entry) => fieldPaths(entry, `${path}[]`)))];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, entry]) => {
    const name = path ? `${path}.${key}` : key;
    return [name, ...fieldPaths(entry, name)];
  });
}

/** What the installed Claude Code advertised in the recordings: frame kinds, init frames and initialize responses, nested fields included. */
export function recordedAdvertisement(fixtures: readonly { events: readonly RecordedEvent[] }[],
  cliResponses: readonly Record<string, unknown>[]): SurfaceName[] {
  const names = new Map<string, SurfaceName>();
  const add = (kind: SurfaceKind, name: string) => names.set(`${kind}:${name}`, { kind, name });
  const initialize = (response: Record<string, unknown>) => {
    for (const field of fieldPaths(response)) add('initialize_field', field);
    for (const capability of (response.capabilities as string[] | undefined) ?? []) add('capability', capability);
  };
  for (const fixture of fixtures) {
    for (const event of fixture.events) {
      if (event.kind === 'client_result' && event.action === 'initializationResult') initialize(event.result as Record<string, unknown>);
      const message = event.message as { type?: string; subtype?: string; tools?: string[]; capabilities?: string[] } | undefined;
      if (event.kind === 'message' && message?.type) add('message', message.subtype === undefined ? message.type : `${message.type}/${message.subtype}`);
      if (event.kind !== 'message' || message?.subtype !== 'init') continue;
      for (const field of fieldPaths(message)) add('init_field', field);
      for (const tool of message.tools ?? []) if (!tool.startsWith('mcp__')) add('tool', tool);
      for (const capability of message.capabilities ?? []) add('capability', capability);
    }
  }
  for (const response of cliResponses) initialize(response);
  return [...names.values()];
}
