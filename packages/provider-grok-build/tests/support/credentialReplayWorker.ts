// ------------------------------------------------------------------------------------------------
//                credentialReplayWorker.ts - Replay a recorded credential corpus in an isolated heap
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import { credentialReplayCases, corpusFixtures, leafAt, object, replaceCorpusValue, type CorpusPath } from './nativeCorpus.js';
import { credentialProjection, firstDifference, ordinaryValue, policies, privateKey, safe } from './credentialAssertions.js';
import { replayPublicGrokRecording } from './publicRecording.js';

const [file, policy, scope = 'all', start = '0', end] = process.argv.slice(2);
const recording = corpusFixtures().find((entry) => entry.file === file);
assert.ok(recording && policies.some((entry) => entry === policy), 'Unknown credential corpus or policy.');
assert.equal(ordinaryValue.length, privateKey.length);
const { fixture } = recording;
const interactionMode = file!.endsWith('plan-mode.json') ? 'plan' as const : undefined;

const cases = credentialReplayCases(fixture)
  .filter(({ path }) => scope !== 'request-ids' || path[2] === 'request' && [
    'sessionId', 'toolCallId', 'optionId', 'x.ai/requestingSessionId',
  ].includes(String(path.at(-1))))
  .filter(({ path }) => scope === 'all' || scope === 'request-ids' || path.join('.') === scope)
  .slice(Number(start), end === undefined ? undefined : Number(end));
assert.ok(cases.length > 0, 'The selected credential replay has no placements.');

function isRoundTripModelChoice(path: CorpusPath): boolean {
  return path[0] === 'initialize' && path.includes('modelState') && (
    path.at(-1) === 'modelId' || path.at(-1) === 'currentModelId'
    || path.includes('reasoningEfforts') && (path.at(-1) === 'id' || path.at(-1) === 'value')
  );
}

function explicitCredentialRefusal(value: unknown): boolean {
  return value instanceof Error && value.name === 'GrokBuildPrivateCredentialError'
    && value.message === 'A Grok result contained a private credential.';
}

async function replay(path: CorpusPath, marker: string, placement: 'glued' | 'spaced') {
  let inputLeak = false;
  const diagnostics: ProviderDiagnostic[] = [];
  const original = String(leafAt(fixture, path));
  const payload = replaceCorpusValue(fixture, path, placement === 'glued' ? original + marker : `${original} ${marker} tail`);
  const preferredOption = path[2] === 'request' && path.at(-1) === 'optionId' && typeof path.at(-2) === 'number'
    ? { request: fixture.turn!.slice(0, Number(path[1])).filter((step) => 'request' in step).length, option: Number(path.at(-2)) }
    : undefined;
  const result = await replayPublicGrokRecording(payload, {
    // Recorded paths expand to the replay workspace. Keep the prefix short enough that temporary
    // platform directory names cannot clip the planted value at an unrelated protocol text bound.
    temporaryDirectory: '/tmp',
    observationTimeoutMs: 15_000,
    fragmentCredential: marker,
    catalogReadOnly: isRoundTripModelChoice(path),
    checkInstance: path[0] === 'initialize' || path[0] === 'sessionNew',
    interactionMode,
    preferredOption,
    provider: {
      env: { PATH: '/usr/bin:/bin', MODEL_AUTH: privateKey, GROK_LOG_FILE: `/fixture/${marker}/native.log` },
      credentialEnvKeys: ['MODEL_AUTH'],
      // Exhaustive parallel replays check data equality, with headroom for shared-runner scheduling.
      limits: { cancelGraceMs: 50, requestTimeoutMs: 5_000 },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      ...(policy === 'default' ? {} : { displayPolicy(value, input) {
        inputLeak ||= value.includes(privateKey);
        return policy === 'non-idempotent' && input.kind === 'display' ? `[${value}]` : value;
      } }),
    },
  });
  const context = `${policy} ${path.join('.')}`;
  assert.equal(inputLeak, false, `credential reached the policy for ${context}`);
  const publicResult = [result.output, result.publicReads, result.failures, diagnostics] as const;
  safe(publicResult, context);
  return { result, publicResult };
}

const differences: string[] = [];
const compareWire = (ordinary: unknown, protectedValue: unknown) =>
  JSON.stringify(ordinary).replaceAll(ordinaryValue, privateKey) === JSON.stringify(protectedValue);
for (let index = 0; index < cases.length; index += 5) {
  await Promise.all(cases.slice(index, index + 5).map(async ({ path, placement }) => {
    const [ordinary, protectedReplay] = await Promise.all([replay(path, ordinaryValue, placement), replay(path, privateKey, placement)]);
    const bindingRefusedAtOpening = placement === 'glued' && path[0] === 'sessionNew';
    const expectedReplies = bindingRefusedAtOpening ? [] : ordinary.result.reverse;
    const expectedEffects = bindingRefusedAtOpening ? [] : ordinary.result.effects;
    const wireDifference = !compareWire(expectedReplies, protectedReplay.result.reverse) ? 'native reply'
      : !compareWire(expectedEffects, protectedReplay.result.effects) ? 'native mutation write' : undefined;
    if (placement === 'glued') {
      assert.deepEqual(ordinary.result.failures, [], 'The ordinary identifier must be accepted by the public runtime.');
      assert.equal(protectedReplay.result.failures.length, 1, 'The credential-bearing binding must be refused visibly.');
      assert.ok(explicitCredentialRefusal(protectedReplay.result.failures[0]), 'The binding refusal must be credential-specific.');
      const protectedReads = protectedReplay.result.publicReads;
      const publishedPrefix = ordinary.result.publicReads.slice(0, protectedReads.length);
      const ordinaryOutput = path[0] === 'fork' ? ordinary.result.output : [];
      const difference = wireDifference ?? firstDifference(
        credentialProjection([ordinaryOutput, publishedPrefix], ordinary.result.cwd, ordinaryValue),
        credentialProjection([protectedReplay.result.output, protectedReads], protectedReplay.result.cwd, privateKey));
      if (difference) differences.push(`${path.join('.')} (glued): ${difference}`);
      return;
    }
    const catalogRefused = isRoundTripModelChoice(path) && protectedReplay.result.failures.some(explicitCredentialRefusal);
    const comparable = ({ publicResult: [outputs, reads, errors, diagnostics] }: typeof ordinary) => [
      outputs, catalogRefused ? reads.filter((entry) => !Array.isArray(object(entry).fields)) : reads,
      catalogRefused ? errors.filter((entry) => !explicitCredentialRefusal(entry)) : errors, diagnostics,
    ];
    const difference = wireDifference ?? firstDifference(credentialProjection(comparable(ordinary), ordinary.result.cwd, ordinaryValue),
        credentialProjection(comparable(protectedReplay), protectedReplay.result.cwd, privateKey));
    if (difference) differences.push(`${path.join('.')}: ${difference}`);
  }));
}
assert.equal(differences.length, 0, `${differences.length} differential mismatches\n${differences.slice(0, 30).join('\n')}`);
process.stdout.write(`${cases.length}\n`);
