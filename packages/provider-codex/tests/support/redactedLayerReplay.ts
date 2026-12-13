// ------------------------------------------------------------------------------------------------
//                redactedLayerReplay.ts - Replays under a config/read whose values come from config.toml layers - Dependencies: credentialDifferential, displayScriptedTurns
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexProviderDiagnostic } from '../../src/node/options.js';
import { replay } from './credentialDifferential.js';
import type { PlantedAnswer, PlantingInstance } from './displayPlanting.js';
import { configRead as recordedRead, messageTurn, snapshots, streams } from './displayScriptedTurns.js';
import { playTurn } from './plantedTurns.js';
import { readProviderOutputs } from './providerExecutionReader.js';

export const MASK = '[redacted]';

/** `config/read` as Codex 0.167.2 answers it: `config` with every exporter header masked, and the layer of each in `origins`. */
export const configRead = (config: object, layered: Readonly<Record<string, object>> = {}): PlantedAnswer =>
  recordedRead(() => config, Object.fromEntries(Object.entries(layered).map(([path, name]) => [path, { name, version: 'sha256:0' }])));

export const exporter = (variant: string, headers: Readonly<Record<string, string>>) => ({ [variant]: { endpoint: 'https://otel.example.com/v1', headers } });
export const masked = (headers: Readonly<Record<string, string>>) => Object.fromEntries(Object.keys(headers).map((name) => [name, MASK]));

/**
 * Turns publishing each of `texts` in order under `config/read`'s answer, `between` running before each turn after the
 * first: what they streamed and published, what the application was handed, each reason given for partial protection,
 * and the code of each warning the turns published.
 */
export async function publishedTurns(answer: PlantedAnswer, texts: readonly string[], between?: (turn: number) => Promise<void>) {
  const diagnostics = new Set<string>();
  const prompts = texts.map((_, index) => `turn-${index}`);
  const run = await replay({
    policy: true, answers: { 'config/read': answer }, onDiagnostic: (diagnostic: CodexProviderDiagnostic) => { diagnostics.add(diagnostic.reasonCode); },
    turnsByPrompt: Object.fromEntries(texts.map((text, index) => [prompts[index], messageTurn([text.slice(0, text.length >> 1), text.slice(text.length >> 1)])])),
  }, async (codex: PlantingInstance) => {
    // Every later turn runs on the first turn's session, so one Codex process serves them all.
    const played = await playTurn(codex, prompts[0]!, undefined, undefined, async (session) => {
      const later: unknown[] = [];
      for (const [index, prompt] of prompts.entries()) {
        if (index === 0) continue;
        await between?.(index);
        later.push(...await Array.fromAsync(readProviderOutputs(session.startTurn({
          turnId: parseAgentTurnId(`codex-planting-turn-${index}`), interactionMode: 'default', parts: [{ type: 'text', text: prompt }],
        }).outputs)));
      }
      return later;
    });
    return played.published.flatMap((entry) => Array.isArray(entry) ? entry : [entry]);
  });
  return {
    streamed: Object.values(streams(run.published)), completed: texts.flatMap((text) => snapshots(run.published, text.slice(0, 12))),
    callbacks: JSON.stringify(run.callbacks), diagnostics: [...diagnostics],
    warnings: run.published.flatMap((output) => {
      const event = (output as { kind?: string; event?: { type?: string; payload?: { code?: string } } }).event;
      return event?.type === 'runtime.warning' ? [event.payload?.code] : [];
    }),
  };
}

/** One turn publishing `text`. */
export const published = (answer: PlantedAnswer, text: string) => publishedTurns(answer, [text]);

/** `files` written under a throwaway root, by path. */
export async function layers(t: TestContext, files: Readonly<Record<string, string>>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-redacted-layers-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}
