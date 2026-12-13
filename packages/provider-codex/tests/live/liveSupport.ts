// ------------------------------------------------------------------------------------------------
//                liveSupport.ts - The installed Codex through the public driver for opt-in live smokes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';

import {
  parseAgentInstanceId,
  parseAgentProviderKey,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentEvent,
  type AgentTurnInputPart,
} from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderSession } from '@agen-ai/agent-runtime';
import type { LiveSmokeSettings } from '@agen-ai/provider-kit/testing';

import type { CodexInstanceConfiguration } from '../../src/index.js';
import { createCodexProviderDriver, type CodexProviderOptions } from '../../src/node/index.js';
import { assertLiveDependentOptions } from '../support/liveDependentOptions.js';
import { codexCatalogConfiguration } from '../support/testConfiguration.js';

export type EnabledLiveSmoke = Extract<LiveSmokeSettings, { enabled: true }>;

/** Only what Codex needs to run, so no other variable of the developer's environment reaches it. */
export function minimalEnvironment(): Record<string, string> {
  return Object.fromEntries(['PATH', 'HOME', 'CODEX_HOME', 'TMPDIR'].flatMap((name) => process.env[name] ? [[name, process.env[name]!]] : []));
}

/** Where Codex writes its session files: its own home's `sessions`. */
const sessionsRoot = () => join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
const FIRST_LINE_LIMIT = 4 * 1024 * 1024;

export async function sessionFiles(): Promise<Set<string>> {
  if (!existsSync(sessionsRoot())) return new Set();
  return new Set((await readdir(sessionsRoot(), { recursive: true })).filter((file) => file.endsWith('.jsonl')));
}

/** The working directory a Codex session file's first line (`session_meta`) records; nothing past that line is read. */
async function recordedDirectory(file: string): Promise<string | undefined> {
  const handle = await open(join(sessionsRoot(), file), 'r');
  try {
    const chunks: Buffer[] = [];
    for (let read = 0; read < FIRST_LINE_LIMIT;) {
      const chunk = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, read);
      if (bytesRead === 0) return undefined;
      const end = chunk.subarray(0, bytesRead).indexOf(10);
      chunks.push(chunk.subarray(0, end < 0 ? bytesRead : end));
      if (end >= 0) {
        const first = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { type?: unknown; payload?: { cwd?: unknown } };
        return first.type === 'session_meta' && typeof first.payload?.cwd === 'string' ? first.payload.cwd : undefined;
      }
      read += bytesRead;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/** Removes exactly the session files created since `before` that record `workingDirectory`, and no others. */
export async function removeOwnSessions(before: ReadonlySet<string>, workingDirectory: string): Promise<string[]> {
  const removed: string[] = [];
  for (const file of await sessionFiles()) {
    if (before.has(file) || await recordedDirectory(file) !== workingDirectory) continue;
    await rm(join(sessionsRoot(), file), { force: true });
    removed.push(file);
  }
  return removed;
}

export async function liveDirectory(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

export async function liveInstance(settings: EnabledLiveSmoke, configuration: CodexInstanceConfiguration, name: string,
  options: CodexProviderOptions = {}) {
  const instanceId = parseAgentInstanceId(name);
  const registry = await createAgentProviderRegistry({
    drivers: [createCodexProviderDriver(options)],
    definitions: [{
      providerKey: parseAgentProviderKey('codex'), instanceId,
      driverConfiguration: { env: minimalEnvironment(), ...(settings.binaryPath ? { binaryPath: settings.binaryPath } : {}), ...configuration },
    }],
  });
  return { registry, instance: registry.requireInstance(instanceId) };
}

/** Removes `paths` once every registry passed to the returned function has stopped, so no Codex still writes to them. */
export function removeAfterDispose(t: TestContext, paths: readonly string[]) {
  type Registry = Awaited<ReturnType<typeof liveInstance>>['registry'];
  const registries: { registry: Registry; after?: () => Promise<void> }[] = [];
  t.after(async () => {
    const receipts = await Promise.all(registries.map(({ registry }) => registry.dispose()));
    await Promise.all(paths.map((path) => rm(path, { recursive: true, force: true })));
    for (const { after } of registries) await after?.();
    assert.ok(receipts.every((receipt) => receipt === undefined), 'Codex instance cleanup completed.');
  });
  return (registry: Registry, after?: () => Promise<void>) => { registries.push({ registry, ...(after ? { after } : {}) }); };
}

export async function openLiveSession(
  t: TestContext,
  instance: Awaited<ReturnType<typeof liveInstance>>['instance'],
  workingDirectory: string,
  choices: Readonly<Record<string, string>>,
  sessionId: string,
): Promise<AgentProviderSession> {
  const catalog = await instance.configuration!.listConfiguration();
  assertLiveDependentOptions(t, catalog);
  return instance.adapter.createSession({
    sessionId: parseAgentSessionId(sessionId), workingDirectory,
    configuration: codexCatalogConfiguration(catalog, `${sessionId}-configuration`, choices),
    onBindingCreated() {},
  });
}

/** Runs one turn to its end; an approval, which `approval_policy` never should not raise, is declined. */
export async function runLiveTurn(session: AgentProviderSession, turnId: string, parts: readonly AgentTurnInputPart[]) {
  const execution = session.startTurn({ turnId: parseAgentTurnId(turnId), interactionMode: 'default', parts: [...parts] });
  const events: AgentEvent[] = [];
  for await (const output of execution.outputs) {
    if (output.kind !== 'event') continue;
    events.push(output.event);
    if (output.event.type === 'request.opened') {
      await execution.resolveRequest({ resolution: { requestKind: output.event.payload.request.requestKind, requestId: output.event.payload.request.requestId, disposition: 'canceled' } as never });
    }
  }
  return events;
}

export function turnSummary(events: readonly AgentEvent[]) {
  const terminal = events.at(-1);
  const items = events.flatMap((event) => event.type === 'item.completed' ? [event.payload.itemKind] : []);
  const usage = events.filter((event) => event.type === 'usage.observed').length;
  const assistant = new Set(events.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'assistant_message'
    ? [event.payload.itemId] : []));
  const deltas = events.flatMap((event) => event.type === 'content.delta' && assistant.has(event.payload.itemId) ? [event.payload.delta] : []);
  const answer = deltas.length > 0 ? deltas.join('') : undefined;
  return {
    outcome: terminal?.type === 'turn.completed' ? terminal.payload.outcome : 'unterminated',
    items: [...new Set(items)].sort(),
    usageObservations: usage,
    ...(answer === undefined ? {} : { answer: answer.slice(0, 200) }),
  };
}

/** An 8 by 8 pure red PNG, written without an image library. */
export async function writeRedPng(path: string): Promise<void> {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(8, 0); header.writeUInt32BE(8, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.concat(Array.from({ length: 8 }, () => Buffer.from([0, ...Array.from({ length: 8 }, () => [255, 0, 0]).flat()])));
  await writeFile(path, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]));
}
