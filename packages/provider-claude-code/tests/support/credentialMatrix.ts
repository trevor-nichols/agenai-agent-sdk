// ------------------------------------------------------------------------------------------------
//                credentialMatrix.ts - The credential source matrix: every source through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// Each case plants one shape at one source's native position (credentialSources.ts), runs a fresh turn whose text echoes
// the shape's spellings and cuts of each protected form, and compares every echo with the oracle (credentialMatrixOracle.ts).
// The exhaustive lane runs every shape on every source under each of its name kinds. The default lane runs every shape on
// the first source of each rule, and on every other source the shapes that carry its spellings: padded (its trimmed
// readings), the escaped token (its JSON, percent and derived spellings, and the noncanonical escape its file writes) and,
// where Claude expands references, the substituted value. Independence: what a shape protects is a function of its source's
// rule (`matrixRule`, everything the oracle branches on), while a source's path from its fixture to its reader, and its
// spellings, are proven on that source by its spelling-bearing shapes.

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';

import { logCase } from './caseLog.js';
import { publish, escaped } from './credentialMatrixHarness.js';
import { expandedMap, matrixProbes, matrixRule, nameKinds, oracle, shapes, type Shape } from './credentialMatrixOracle.js';
import { expectedValue } from './credentialOracle.js';
import { expectedCredentialSources, jsonStores, type TestCredentialSource } from './credentialSourceContract.js';
import { credentialMatrixFixture, type CredentialMatrixField } from './credentialSources.js';

export type MatrixLane = 'default' | 'exhaustive';
export type MatrixFamily = 'environment' | 'configuration' | 'stores';

// A decrypted key is emitted only as structured PEM. keyUnlocking.test.ts exercises that source with an encrypted fixture.
const fixedShape = new Set<TestCredentialSource>(['key.unlocked']);
export const matrixSources = (Object.keys(expectedCredentialSources) as TestCredentialSource[]).filter((source) => !fixedShape.has(source));
const SPELLING_SHAPES = new Set(['padded', 'escaped token']);

/** Where a source's value comes from: a variable, the application's options and Claude Code's configuration, or a store. */
export function familyOf(source: TestCredentialSource): MatrixFamily {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(source)) return 'environment';
  return /^(?:option|settings|global\.env|mcp|hook|lsp|monitor|google\.source)\./u.test(source) ? 'configuration' : 'stores';
}

/** The first source of each rule, which runs every shape in the default lane. */
export const ruleRepresentatives: ReadonlyMap<string, TestCredentialSource> = matrixSources.reduce((first, source) =>
  (first.has(matrixRule(source)) ? first : first.set(matrixRule(source), source)), new Map<string, TestCredentialSource>());

export interface MatrixPlan {
  readonly source: TestCredentialSource;
  readonly policy: typeof expectedCredentialSources[TestCredentialSource];
  readonly shape: Shape;
  readonly nameKind: string;
}

/** `lane`'s cases, those of `family` alone when it is given. */
export function matrixPlans(lane: MatrixLane, family?: MatrixFamily): readonly MatrixPlan[] {
  return matrixSources.filter((source) => family === undefined || familyOf(source) === family).flatMap((source) => {
    const every = lane === 'exhaustive' || ruleRepresentatives.get(matrixRule(source)) === source;
    return shapes.filter((shape) => every || SPELLING_SHAPES.has(shape.name) || (shape.substitute === true && expandedMap.has(source)))
      .flatMap((shape) => nameKinds(source).map((nameKind) => ({ source, policy: expectedCredentialSources[source], shape, nameKind })));
  });
}

function registerMatrixCase({ source, policy, shape, nameKind }: MatrixPlan): void {
  test(`table matrix / ${source} / ${nameKind} / ${shape.name}`, async (t) => {
    const named = nameKind === 'credential-term';
    const key = policy.grammar === 'environment' ? (named ? 'SERVICE_PASSWORD' : 'RELEASE_VERSION')
      : named ? 'X-Auth-Token' : 'X-Release-Version';
    const value = shape.value;
    const percent = encodeURIComponent(value);
    const percentEncoded = policy.spellings.includes('percent');
    const fieldInput = { key, value, percent,
      submitted: shape.substitute && expandedMap.has(source) ? 'prefix-${MATRIX_AUTH_TOKEN}-tail' : value };
    const canonical: CredentialMatrixField = {
      ...fieldInput, json: JSON.stringify(value).slice(1, -1), form: percentEncoded ? 'percent' : 'decoded',
    };
    const jsonField: CredentialMatrixField = {
      ...fieldInput, form: 'configuration-json', json: percentEncoded ? canonical.json : escaped(value),
      encodedJson: percentEncoded ? percent.replaceAll('%', '\\u0025') : undefined,
    };
    // Generate the noncanonical spelling wherever the native fixture actually has a JSON position.
    const spelling = jsonField.encodedJson ?? jsonField.json;
    const readsJson = (setup: ReturnType<typeof credentialMatrixFixture>) =>
      [...Object.values(setup?.homeFiles ?? {}), ...Object.values(setup?.projectFiles ?? {})]
        .some((text) => typeof text === 'string' && text.includes(spelling));
    const escape = shape.name === 'escaped token';
    const fixtureUsesJson = escape && readsJson(credentialMatrixFixture(source, jsonField, '/matrix-fixture'));
    if (escape && jsonStores.has(source)) assert.ok(fixtureUsesJson, `Missing JSON spelling in ${source}`);
    const field = fixtureUsesJson ? jsonField : canonical;
    const protections = oracle(source, field, shape, named);
    const probes = matrixProbes(field, shape, protections);
    const actual = await publish(t, probes, (home) => {
      const setup = credentialMatrixFixture(source, field, home);
      assert.ok(setup, `Missing public fixture for ${source}`);
      if (fixtureUsesJson) assert.ok(readsJson(setup), `Missing JSON spelling in ${source}`);
      return setup;
    });
    for (const [index, probe] of probes.entries()) {
      assert.equal(actual[index], expectedValue(protections, probe), JSON.stringify(probe));
    }
    logCase('matrix', { source, nameKind, shape: shape.name });
  });
}

/** `lane`'s cases of `family` (every family when it is omitted), four at a time; the remote token file's alone, as it mocks a read. */
export function registerMatrix(lane: MatrixLane, family?: MatrixFamily): void {
  const plans = matrixPlans(lane, family);
  describe(`credential source matrix${family ? `: ${family}` : ''}`, { concurrency: 4 }, () => {
    for (const plan of plans) if (plan.source !== 'claude.remoteTokenFile') registerMatrixCase(plan);
  });
  for (const plan of plans) if (plan.source === 'claude.remoteTokenFile') registerMatrixCase(plan);
}
