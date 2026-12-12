// ------------------------------------------------------------------------------------------------
//                mcpReferenceDefaults.test.ts - Authored defaults classify like the same literal in MCP maps
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { CursorProviderOptions } from '../src/node/index.js';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';
import { sources, header, env, configurationFixture } from './support/mcpReferenceFixture.js';

const mapEntries = [
  { name: 'Authorization', configure: (value: string) => header('Authorization', value), credential: true },
  { name: 'Proxy-Authorization', configure: (value: string) => header('Proxy-Authorization', value), credential: true },
  { name: 'X-Auth-Mode', configure: (value: string) => header('X-Auth-Mode', value), credential: true },
  { name: 'X-Note', configure: (value: string) => header('X-Note', value), credential: false },
  { name: 'API_AUTH', configure: (value: string) => env('API_AUTH', value), credential: true },
  { name: 'LABEL', configure: (value: string) => env('LABEL', value), credential: false },
];
const matrixLiterals = [
  'Negotiate',
  'Signature ab/cdefg',
  'Bearer fixture/abcdefghijk',
  'Token fixture/A23456==',
  'Digest summarizer-for-release-notes',
  'fixture/A23456==',
  'fixture/A23456== fixture-second fx-third',
  '$MS010_FIXTURE_LABEL',
];
const written = (value: string) => value.replaceAll('fixture/', String.raw`fixture\u002f`)
  .replaceAll('ab/', String.raw`ab\u002f`).replaceAll('Negotiate', String.raw`N\u0065gotiate`)
  .replaceAll('Signature', String.raw`Signa\u0074ure`).replaceAll('$MS010_FIXTURE_LABEL', String.raw`\u0024MS010_FIXTURE_LABEL`);

function matrixProbes(value: string) {
  const words = value.split(' ');
  const token = words.at(-1)!;
  const start = value.length - token.length;
  return [
    value + ' today.', token + ' today.', words[0] + ' today.', value.slice(0, start),
    ...[-1, 0, 1].flatMap((step) => [
      value.slice(0, Math.ceil(value.length / 2) + step),
      value.slice(0, start + Math.ceil(token.length / 2) + step),
    ]),
  ].map((probe) => 'Use ' + probe);
}

async function publishedCommands(probes: readonly string[], workspace: string, options: CursorProviderOptions) {
  const rows = probes.map((command, index): CursorSdkFixtureRow => ({
    source: 'delta',
    payload: { type: 'tool-call-completed', callId: 'matrix-' + index, modelCallId: 'matrix-model',
      toolCall: { type: 'shell', args: { command }, result: { status: 'error', error: { message: 'fixture result' } } } },
  }));
  const sdk = createScriptedCursorSdk({ ...compatibility, rows });
  const { registry, instance } = await open({ ...options, sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
    const output = events(await collect(session.startTurn(turn).outputs));
    assert.equal(output.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
    const commands = output.flatMap((event) => {
      if (event.type !== 'item.completed' || event.payload.itemKind !== 'command_execution') return [];
      if (event.payload.details?.commandSummary !== undefined) return [event.payload.details.commandSummary];
      // The command goes in the summary when canonical command details would strip a cut's space.
      const prefix = 'fixture result\n';
      const summary = event.payload.summary;
      assert(typeof summary === 'string' && summary.startsWith(prefix));
      return [summary.slice(prefix.length)];
    });
    assert.equal(commands.length, probes.length);
    assert(commands.every((command) => command === 'Use' || command.startsWith('Use ')));
    return commands;
  } finally { await registry.dispose(); }
}

for (const source of sources) test(`authored defaults classify like the same literal in ${source} MCP maps`, async (t) => {
  const { workspace, configure } = await configurationFixture(t, source);
  let cases = 0;
  let mismatches = 0;
  const differences: string[] = [];
  for (const entry of mapEntries) for (const credentialVariable of [false, true]) for (const padded of [false, true]) {
    for (const literal of matrixLiterals) {
      const value = padded ? '  ' + literal + '  ' : literal;
      const variable = credentialVariable ? 'MS010_MATRIX_UNSET_TOKEN' : 'MS010_MATRIX_UNSET';
      // Both default operators occur in configured text. Use the pass-through form when selecting
      // a credential variable would add an independent route to an ordinary entry.
      const operator = credentialVariable && !entry.credential ? '-' : ':-';
      const fallback = '${' + variable + operator + value + '}';
      const probes = [...new Set([literal, ...(source === 'inline' ? [] : [written(literal)])].flatMap(matrixProbes))];
      const write = (config: unknown) => written(JSON.stringify(config));
      const directOutput = await publishedCommands(probes, workspace, await configure(entry.configure(value), write));
      const templateOutput = await publishedCommands(probes, workspace, await configure(entry.configure(fallback), write));
      for (const [index, probe] of probes.entries()) {
        cases++;
        if (directOutput[index] === templateOutput[index]) continue;
        mismatches++;
        if (differences.length < 10) differences.push(JSON.stringify({ entry: entry.name, fallback, probe,
          direct: directOutput[index], template: templateOutput[index] }));
      }
    }
  }
  t.diagnostic(`${cases} literal/default comparisons with ${mismatches} differences`);
  assert.equal(cases, source === 'inline' ? 1_536 : 2_616);
  assert.deepEqual(differences, []);
});
