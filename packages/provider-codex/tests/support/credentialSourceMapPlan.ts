import { expectedSpans, type Publication, type Shape, shapes } from './credentialSourceCases.js';
import { EXPECTED_CREDENTIAL_SOURCES } from './credentialSourceExpectations.js';
import { CREDENTIAL_MATRIX_ROUTES } from './credentialSourceFixtures.js';
import { d56ReferenceSpans } from './d56Reference.js';

const branches = [
  ['S stdio MCP env', 'processEnvironment', 'mcp_servers.fixture.env', true],
  ['X shell_environment_policy.set', 'processEnvironment', 'shell_environment_policy.set', true],
  ['M MCP http_headers', 'mcpLiteral', 'mcp_servers.fixture.http_headers', false],
  ['P provider http_headers', 'redactedMap', 'model_providers.fixture.http_headers', false],
  ['Q provider query_params', 'modelQueryParameter', 'model_providers.fixture.query_params', false],
  ['G Agent Plugins stdio env', 'pluginEnvironment', 'Agent plugin env', true],
  ['H Agent Plugins headers', 'pluginLiteral', 'Agent plugin headers', false],
  ['E environments.toml env', 'environmentsMap', 'environments.env table', true],
  ['U Google external account headers', 'googleHeader', 'external-account headers', false],
] as const;

function distinctShape(shape: Shape, index: number): Shape {
  const number = String(index + 101);
  const different = (text: string) => text.replaceAll('test-value-0000', 'test-value-0' + number)
    .replace(/\b(?:abc|7xy|inventory)\b/gu, (value) => value[0] + number.padStart(value.length - 1, 'q').slice(1));
  return {
    ...shape,
    value: different(shape.value),
    ...(shape.fallback === undefined ? {} : { fallback: different(shape.fallback) }),
    ...(shape.token === undefined ? {} : { token: different(shape.token) }),
    ...(shape.constituent === undefined ? {} : { constituent: different(shape.constituent) }),
  };
}

export function sourceMapBatchPlans() {
  return branches.map(([id, key, label, variables]) => {
    const route = CREDENTIAL_MATRIX_ROUTES.find((route) => route.key === key && route.label === label)!;
    const policy = EXPECTED_CREDENTIAL_SOURCES[key];
    const cases = shapes.flatMap((original, index) => {
      if (original.headerName !== undefined && !policy.httpHeader) return [];
      const shape = distinctShape(original, index);
      const type: 'authorization' | 'metadata' | 'credential' = shape.headerName !== undefined ? 'authorization' : shape.namedDefault || shape.constituent !== undefined ? 'metadata' : 'credential';
      const name = shape.headerName ?? (variables ? `FIXTURE_${type === 'metadata' ? 'REGION' : 'TOKEN'}_${index}`
        : `X-Fixture-${type === 'metadata' ? 'Trace' : 'Token'}-${index}`);
      return [{ shape, type, name }];
    });
    const spellings = cases.flatMap(({ shape, type }) => expectedSpans(route, shape, shape.value, type).map(({ text, token, exact }) => ({
      text,
      ...(token === undefined ? {} : { token: [text.lastIndexOf(token), text.lastIndexOf(token) + token.length] as const }),
      ...(token === undefined && exact !== undefined ? { exactLength: exact.length } : {}),
    })));
    const entries: [string, string][] = cases.map(({ shape, name }) => [name, shape.value]);
    const observations = shapes.map(({ label: shapeLabel }) => {
      const cell = [key, label, 'batched shapes', shapeLabel];
      const shaped = cases.find(({ shape }) => shape.label === shapeLabel);
      if (!shaped) return { cell, skipped: true, publications: [] };
      const { shape } = shaped;
      const publications = [...new Set([shape.value, shape.token, shape.fallback, shape.reference, shape.constituent])]
        .flatMap((value): Publication[] => {
          if (value === undefined) return [];
          const text = `Probe: ${value}.`;
          return [[text, d56ReferenceSpans([{ value: 0, text }], spellings).stream]];
        });
      return { cell, publications };
    });
    return { id, entries, observations };
  });
}
