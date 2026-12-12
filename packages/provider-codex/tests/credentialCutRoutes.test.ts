// ------------------------------------------------------------------------------------------------
//                credentialCutRoutes.test.ts - Public driver credential differential at process and session close
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

import { type CodexRecordedTurn } from '../src/testing/index.js';
import { cutScript, playCut } from './support/cutPointPlay.js';
import { piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { PLANTED_CREDENTIALS, PLANTED_ENV, withRawPlantingInstance } from './support/displayPlanting.js';

const CONTENT = 'credential-cut-message';

function recording(chunks: readonly string[]): CodexRecordedTurn {
  return scriptedTurn([
    piece('item/started', { item: { id: CONTENT, type: 'agentMessage', text: '' } }),
    ...chunks.map((delta) => piece('item/agentMessage/delta', { itemId: CONTENT, delta })),
  ], false);
}

async function replay(turn: CodexRecordedTurn, cut: number, exit: 'crash' | 'close', input: Parameters<typeof withRawPlantingInstance>[0]) {
  const script = cutScript(turn, cut, exit);
  return withRawPlantingInstance({ ...input, react: script.react, policy: true }, async (instance) => {
    const result = await playCut(instance, script, turn, cut, exit, 1);
    return {
      text: result.outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'content.delta'
        && output.event.providerRefs?.itemId === CONTENT ? [output.event.payload.delta] : []).join(''),
      settlements: result.outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'item.completed'
        && output.event.providerRefs?.itemId === CONTENT ? [output.event.payload.status] : []),
    };
  });
}

for (const [name, credential] of Object.entries(PLANTED_CREDENTIALS)) {
  test(`cut native output for the ${name} credential route matches its no-credential replay`, async () => {
    let cases = 0;
    const harnessLogin = name === 'openAiEnvironment';
    for (const exit of ['crash', 'close'] as const) {
      const half = Math.ceil(credential.length / 2);
      const lengths = [5, half - 1, half, half + 1, credential.length - 1, credential.length];
      const positions = [...new Set(lengths)].sort((a, b) => a - b);
      const turn = recording(['before ', ...positions.map((length, index) => credential.slice(positions[index - 1] ?? 0, length)), ' after\n']);
      for (const [index, length] of positions.entries()) {
        const cut = index + 4;
        const [baseline, planted] = await Promise.all([
          replay(turn, cut, exit, { withoutCredentials: true }),
          replay(turn, cut, exit, { harnessLogin }),
        ]);
        const prefix = credential.slice(0, length);
        assert.equal(baseline.text, `before ${prefix}`, `${exit} after ${length} characters`);
        assert.equal(planted.text, length < half ? baseline.text : 'before [REDACTED]', `${exit} after ${length} characters`);
        assert.deepEqual(planted.settlements, baseline.settlements);
        assert.equal(planted.settlements.length, 1);
        cases += 1;
      }
    }
    assert.equal(cases, 12);
  });

  test(`cut native output that starts inside the ${name} credential is replaced from half of it, whatever follows, and matches its no-credential replay otherwise`, async () => {
    const harnessLogin = name === 'openAiEnvironment';
    const half = Math.ceil(credential.length / 2);
    let cases = 0;
    for (const exit of ['crash', 'close'] as const) {
      for (const [from, to] of [[1, half], [1, half + 1], [2, credential.length - 1]] as const) {
        const run = credential.slice(from, to);
        // The item's own output starts with the run, and the cut comes before the credential's end arrives; or the run
        // is followed by another line in the same piece.
        for (const after of ['', '\nnext line\n']) {
          const turn = recording(after ? [run + after, 'after\n'] : [run, `${credential.slice(to)} after\n`]);
          const [baseline, planted] = await Promise.all([
            replay(turn, 3, exit, { withoutCredentials: true }),
            replay(turn, 3, exit, { harnessLogin }),
          ]);
          const where = `${exit} after ${from}..${to}${after ? ' then a line' : ''}`;
          assert.equal(baseline.text, run + after, where);
          assert.equal(planted.text, `${run.length < half ? run : '[REDACTED]'}${after}`, where);
          assert.deepEqual(planted.settlements, baseline.settlements);
          cases += 1;
        }
      }
    }
    assert.equal(cases, 12);
  });
}

test('public crash and close cuts use token positions for a scheme value and every position for an opaque value', async () => {
  const token = 'tv0000abcdefghij';
  const value = `Bearer ${token}`;
  const opaqueValue = `Xearer ${token}`;
  for (const exit of ['crash', 'close'] as const) {
    for (const covered of [7, 8]) {
      const run = 'arer ' + token.slice(0, covered);
      for (const after of ['', '\nnext line']) {
        const turn = recording([run + after, 'done']);
        const header = await replay(turn, 3, exit, { env: { OTEL_EXPORTER_OTLP_HEADERS: `authorization=${encodeURIComponent(value)}` } });
        const opaque = await replay(turn, 3, exit, { extraSecretValues: [opaqueValue] });
        assert.equal(header.text, (covered === 8 ? '[REDACTED]' : run) + after);
        assert.equal(opaque.text, '[REDACTED]' + after);
      }
    }
  }
});

// Auth manager, Bedrock authentication and the exec-server HTTP header substitution denylist at rust-v0.167.2.
const DOCUMENTED = [
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
  'CODEX_CONNECTORS_TOKEN', 'CODEX_GUARDIAN_DECISIONS_API_KEY', 'AZURE_CLIENT_SECRET', 'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN', 'NODE_REPL_AUTH_TOKEN',
] as const;
/** The planted environment plants its access token under a variable that is no login; this test sets it under its own name. */
const DOCUMENTED_ENV: Readonly<Record<(typeof DOCUMENTED)[number], string>> = { ...PLANTED_ENV, CODEX_ACCESS_TOKEN: PLANTED_CREDENTIALS.accessToken };

test('the inherited harness-login environment redacts each documented credential value', async () => {
  const saved = DOCUMENTED.map((name) => [name, process.env[name]] as const);
  for (const name of DOCUMENTED) process.env[name] = DOCUMENTED_ENV[name];
  try {
    for (const name of DOCUMENTED) {
      const secret = DOCUMENTED_ENV[name];
      const turn = recording(['ordinary ', secret.slice(0, 13), secret.slice(13), ' end\n']);
      const inherited = await replay(turn, 6, 'crash', { harnessLogin: true, inheritEnvironment: true });
      assert.equal(inherited.text, 'ordinary [REDACTED] end\n', name);
    }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});


test('the installed Codex binary contains the credential variable census (AGEN_AI_CODEX_SCHEMA=1)', async (t) => {
  if (process.env.AGEN_AI_CODEX_SCHEMA !== '1') return t.skip('Set AGEN_AI_CODEX_SCHEMA=1 to compare with the installed Codex.');
  const run = promisify(execFile);
  const { stdout } = await run('which', ['codex']);
  const binary = await readFile(stdout.trim());
  const embedded = DOCUMENTED.filter((variable) => binary.includes(Buffer.from(variable, 'ascii')));
  assert.deepEqual(embedded, DOCUMENTED, 'Reconcile the installed binary with the documented sign-in and protected-variable sources.');
});
