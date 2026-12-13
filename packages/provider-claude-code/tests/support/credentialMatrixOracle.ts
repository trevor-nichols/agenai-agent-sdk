// ------------------------------------------------------------------------------------------------
//                credentialMatrixOracle.ts - The source matrix's shapes and what each source protects of them (checklist 6)
// ------------------------------------------------------------------------------------------------
// The independent oracle of tests/credentialSourceMatrix*.test.ts: from the native input contract
// (credentialSourceContract.ts), each source's grammar, origin and written spellings, and the reader-specific trims and
// derived spellings named below, it computes what a shape planted at a source protects. `matrixRule` names a source's rule
// by exactly what the oracle branches on, so two sources with one rule protect any shape alike.

import { expectedCredentialSources, type TestCredentialSource } from './credentialSourceContract.js';
import { expectedValue } from './credentialOracle.js';
import { pem, runnerProof, type CredentialMatrixField } from './credentialSources.js';
import { escaped, loopback } from './credentialMatrixHarness.js';

const first = 'test-value-0000';
const second = 'test-value-0001/part';
const fallback = 'test-default-0002/part';
const reference = '${MATRIX_UNSET}';
export type Protection = Parameters<typeof expectedValue>[0][number];

export type Shape = {
  readonly name: string;
  readonly value: string;
  readonly token?: string;
  readonly scheme?: 'genuine' | 'single15' | 'single16';
  readonly word?: string;
  readonly referenceOnly?: boolean;
  readonly substitute?: boolean;
};
export const shapes: readonly Shape[] = [
  { name: 'reference-shaped', value: reference, referenceOnly: true },
  { name: 'embedded default', value: 'prefix-${MATRIX_UNSET:+' + fallback + '}-tail', word: fallback },
  { name: 'credential-named default', value: 'prefix-${MATRIX_API_KEY:+' + fallback + '}-tail', word: fallback },
  { name: 'scheme word', value: 'Negotiate' },
  { name: 'genuine scheme and token', value: 'Signature ' + first, token: first, scheme: 'genuine' },
  ...['Token', 'ApiKey', 'Api-Key', 'Api-Token'].flatMap((scheme): Shape[] => [
    { name: scheme + ' and 15 characters', value: `${scheme} ${first}`, token: first, scheme: 'single15' },
    { name: scheme + ' and 16 characters', value: `${scheme} ${first}x`, token: first + 'x', scheme: 'single16' },
  ]),
  { name: 'padded', value: '  ' + second + '  ' },
  { name: 'escaped token', value: 'Signature ' + second, token: second, scheme: 'genuine' },
  { name: 'mixed substituted value', value: second, substitute: true },
];

export const expandedMap = new Set<TestCredentialSource>(['mcp.header', 'mcp.env', 'hook.header', 'lsp.env']);
const urlGrammar = new Set(['url', 'documented-url']);
export const mapGrammar = new Set(['header', 'filled-header', 'header-map', 'otlp-map', 'environment']);
/** Token files whose reader trims what it reads. */
const TRIMMED_FILES = new Set(['claude.remoteTokenFile', 'anthropic.identityTokenFile', 'claude.ingressTokenFile', 'claude.runnerKeyFile']);
/** Google's fields its token requests send form-encoded. */
const FORM_ENCODED = new Set(['google.refreshToken', 'google.clientSecret', 'google.subjectToken.text', 'google.subjectToken.json',
  'google.cachedResponse.id_token', 'google.cachedResponse.saml_response']);
/** msal-node writes every token-request body value with encodeURIComponent (ms001-lead-evidence.md C3). */
const AZURE_BODY = new Set(['AZURE_CLIENT_SECRET', 'AZURE_PASSWORD']);
/** Sources with a reading or a derived spelling of their own. */
const SINGULAR = new Set(['mcp.connection.header', 'mcp.query', 'mcp.pluginOption', 'claude.mtlsKey', 'claude.runnerProof', 'lsp.env']);

const trims = (source: TestCredentialSource) => {
  const { grammar } = expectedCredentialSources[source];
  return (grammar === 'header' && source !== 'mcp.connection.header') || grammar === 'filled-header' || grammar === 'header-map'
    || TRIMMED_FILES.has(source) || source.startsWith('aws.profile.');
};

/** A source's rule, as everything the oracle branches on: two sources with one rule protect every shape alike. */
export function matrixRule(source: TestCredentialSource): string {
  const { grammar, origin, spellings } = expectedCredentialSources[source];
  return JSON.stringify([grammar, origin, spellings, expandedMap.has(source), trims(source), FORM_ENCODED.has(source), AZURE_BODY.has(source),
    SINGULAR.has(source) ? source : '']);
}

/** The name kinds a source's key is planted under: a map entry under a credential term and under a category name. */
export function nameKinds(source: TestCredentialSource): readonly string[] {
  return mapGrammar.has(expectedCredentialSources[source].grammar) && source !== 'lsp.env' && source !== 'mcp.query' ? ['credential-term', 'category'] : ['credential-term'];
}

export function matrixSpellings(source: TestCredentialSource, field: CredentialMatrixField, text: string, start: number): string[] {
  const policy = expectedCredentialSources[source];
  const forms = [text, JSON.stringify(text).slice(1, -1)];
  if (urlGrammar.has(policy.grammar) || policy.grammar === 'otlp-map') forms.push(encodeURIComponent(text));
  if (field.form === 'configuration-json' && start >= 0) {
    if (field.encodedJson) forms.push(encodeURIComponent(text).replaceAll('%', '\\u0025'));
    else forms.push(escaped(text));
  }
  return [...new Set(forms)];
}

/** A derived spelling of `whole`, with its token's place in it. */
function derived(whole: string, wholeToken: string | undefined, encode: (value: string) => string): Protection | undefined {
  const encoded = encode(whole);
  if (encoded === whole) return undefined;
  const tokenStart = wholeToken ? encode(whole.slice(0, whole.lastIndexOf(wholeToken))).length : 0;
  return wholeToken ? { text: encoded, tokenStart, tokenEnd: tokenStart + encode(wholeToken).length } : encoded;
}

export function oracle(source: TestCredentialSource, field: CredentialMatrixField, shape: Shape, named: boolean): Protection[] {
  const { grammar, origin } = expectedCredentialSources[source];
  const literal = shape.value;
  const expanded = shape.substitute && expandedMap.has(source);
  const raw = origin === 'raw' || grammar === 'substitution' || source === 'mcp.connection.header' || source === 'mcp.query';
  const mapped = mapGrammar.has(grammar);
  const willProtect = literal.trim() !== 'Negotiate' && (grammar === 'declared' || raw || !shape.referenceOnly);
  const token = shape.scheme === 'single16' || (named && shape.scheme === 'genuine') ? shape.token : undefined;
  const byGrammar = mapped && !expanded && source !== 'mcp.query';
  const protectsWhole = willProtect && (!byGrammar || named || source === 'mcp.connection.header');
  const whole = source === 'claude.mtlsKey' ? pem(literal) : trims(source) ? literal.trim() : literal;
  const forms: Protection[] = [];
  const wholeToken = source === 'claude.mtlsKey' ? undefined : shape.scheme === 'genuine' ? shape.token : byGrammar ? token : undefined;
  function protection(text: string, suffix = wholeToken) {
    if (!suffix) return text;
    const escapes = [encodeURIComponent(suffix), escaped(suffix), encodeURIComponent(suffix).replaceAll('%', '\\u0025'), suffix];
    const tokenText = escapes.find((spelling) => text.includes(spelling))!;
    const tokenStart = text.lastIndexOf(tokenText);
    return { text, tokenStart, tokenEnd: tokenStart + tokenText.length };
  }
  if (protectsWhole) {
    const exactForms = matrixSpellings(source, field, whole, 0);
    for (const text of exactForms) forms.push(protection(text));
    if (whole.trim() !== whole) {
      const reading = whole.trim();
      const exact = protection(whole);
      const [start, end] = typeof exact === 'string' ? [0, whole.length] as const : [exact.tokenStart, exact.tokenEnd] as const;
      // The HTTP connection uses the trimmed value in addition to the exact substituted environment value.
      if (source === 'mcp.connection.header' && named) forms.push(protection(reading));
      forms.push({ text: reading, prefixMinimum: Math.max(0, start - whole.indexOf(reading)) + Math.ceil((end - start) / 2) });
    }
  }
  const encoders = [...FORM_ENCODED.has(source) ? [(value: string) => new URLSearchParams([['v', value]]).toString().slice(2)] : [],
    ...AZURE_BODY.has(source) ? [encodeURIComponent] : []];
  if (willProtect && whole.length >= 8) for (const encode of encoders) forms.push(...[derived(whole, wholeToken, encode)].filter((form) => form !== undefined));
  if (source === 'claude.runnerProof') forms.push(runnerProof(literal));
  if (source === 'mcp.query') {
    const parameter = new URL(`${loopback}/?access_token=prefix-${literal}-tail`).search.slice('?access_token='.length);
    forms.push(parameter);
    if (willProtect) forms.push(protection(parameter.slice('prefix-'.length, -'-tail'.length)));
  }
  if (source === 'mcp.pluginOption' || source === 'mcp.query' || (expanded && named)) forms.push('prefix-' + literal + '-tail');
  if (byGrammar && token && willProtect) forms.push(...matrixSpellings(source, field, token, 0));
  if (!raw && shape.word && (named || shape.name === 'credential-named default')) {
    forms.push(...matrixSpellings(source, field, shape.word, 0));
  }
  return forms;
}

export function matrixProbes(field: CredentialMatrixField, shape: Shape, protections: readonly Protection[]): string[] {
  const printed = [shape.value, shape.token, shape.word, shape.substitute ? 'prefix-' + shape.value + '-tail' : undefined]
    .flatMap((text) => text === undefined ? [] : [text, encodeURIComponent(text), escaped(text)]);
  const probes = printed.map((text) => `Echo ${text} here.`);
  for (const entry of protections) {
    const text = typeof entry === 'string' ? entry : entry.text;
    const threshold = typeof entry === 'string' ? Math.ceil(text.length / 2) : 'prefixMinimum' in entry ? entry.prefixMinimum
      : entry.tokenStart + Math.ceil((entry.tokenEnd - entry.tokenStart) / 2);
    for (const pivot of [Math.ceil(text.length / 2), threshold]) {
      for (const cut of [pivot - 1, pivot, pivot + 1].filter((position) => position > 0 && position < text.length)) {
        probes.push('Cut ' + text.slice(0, cut), text.slice(cut) + ' here.', 'Diverge ' + text.slice(0, cut) + '!');
      }
    }
    probes.push(`Echo ${text} here.`);
  }
  if (field.submitted !== field.value) probes.push(`Echo ${field.submitted} here.`);
  return [...new Set(probes)];
}
