import assert from 'node:assert/strict';

import { codexRecord, type CodexJsonObject } from '../../src/node/protocol.js';
import { d56Reference } from './d56Reference.js';
import { baselineDifferences, type DifferentialRun } from './credentialDifferential.js';
import { carriedText, withPlantingInstance } from './displayPlanting.js';
import { playTurn } from './plantedTurns.js';
import { piece, scriptedTurn } from './displayScriptedTurns.js';

export const ITEM = 'item-shape';
export const reasoning = (summary: readonly string[] = []): CodexJsonObject => ({ type: 'reasoning', id: ITEM, summary: [...summary], content: [] });
export const summaryDelta = (summaryIndex: number, delta: string) => piece('item/reasoning/summaryTextDelta', { itemId: ITEM, summaryIndex, delta });

export const patch = (diff: string, includeReadme = false) => piece('item/fileChange/patchUpdated', {
  itemId: ITEM, changes: [
    ...(includeReadme ? [{ path: 'README.md', kind: { type: 'add' }, diff: '# Readme\n' }] : []),
    { path: 'token.env', kind: { type: 'add' }, diff },
  ],
});

type NativePiece = { value: number; text: string };
export const native = (value: number, text: string): NativePiece => ({ value, text });

export type ShapeCase = {
  prompt: string;
  pieces: readonly NativePiece[];
  evidence?: 'summary' | 'content';
};

export async function checkShapes(
  cases: readonly ShapeCase[],
  turnsByPrompt: Record<string, ReturnType<typeof scriptedTurn>>,
  env: Readonly<Record<string, string>>,
  values = Object.values(env),
  schemeTokens?: ReadonlyMap<string, string>,
): Promise<void> {
  const replay = (enabled: boolean) => withPlantingInstance({
    withoutCredentials: true, ...(enabled ? { env } : {}), turnsByPrompt, now: () => new Date(0),
  }, async (codex) => {
    const results: DifferentialRun[] = [];
    for (const { prompt, evidence, pieces } of cases) {
      const callbackStart = codex.callbacks.length;
      const stderrStart = codex.stderr.length;
      const before = codex.processes.length;
      const result = await playTurn(codex, prompt);
      assert.equal(result.failure, undefined, prompt);
      assert.equal(result.events.at(-1)?.type, 'turn.completed', prompt);
      const observed = { published: result.published, callbacks: codex.callbacks.slice(callbackStart), stderr: codex.stderr.slice(stderrStart),
        sent: codex.processes.slice(before).map((process) => process.sentMessages), workingDirectory: codex.workingDirectory };
      const expected = d56Reference(pieces, enabled ? values : [], schemeTokens).stream;
      const texts = carriedText([observed.published, observed.callbacks, observed.stderr]);
      if (enabled) for (const value of values) assert.ok(!texts.includes(value), `${prompt}: a protected value reached a public field`);
      assert.equal(result.events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''), expected, prompt);
      if (evidence) {
        const snapshot = result.published.map((entry) => entry as { event?: { type?: string }; evidence?: { data?: unknown } })
          .find((entry) => entry?.event?.type === 'item.completed' && entry.evidence !== undefined);
        const parts = codexRecord(codexRecord(snapshot?.evidence?.data).item)[evidence];
        assert.ok(Array.isArray(parts), `${prompt}: missing ${evidence} snapshot`);
        assert.equal(parts.join(''), expected, prompt);
      }
      results.push(observed);
    }
    return results;
  });
  const [baseline, guarded] = await Promise.all([replay(false), replay(true)]);
  for (const [index, entry] of cases.entries()) {
    if (entry.prompt.startsWith('ordinary-')) {
      assert.deepEqual(baselineDifferences(baseline[index]!, guarded[index]!), { problems: [], refused: [] }, entry.prompt);
    }
  }
}
