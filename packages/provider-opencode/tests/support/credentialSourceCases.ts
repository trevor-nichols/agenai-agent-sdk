import { credentialPlant, credentialSourceContract, sourceContract, type CredentialPlant, type Source } from './credentialSourceFixtures.js';
import type { D56Claim } from './d56Oracle.js';

type Spelling = CredentialPlant['spelling'];

const word = 'test-value-0000-default';
const token = 'test-value-0000-token/path';
const namedDefault = 'test-value-0000-x';
const shapes = {
  reference: '${MATRIX_NAME_0000}',
  schemeReference: 'Bearer ${MATRIX_NAME_0000}',
  default: '${MATRIX_NAME_0000:-' + word + '}',
  schemeWord: 'Negotiate',
  genuineScheme: `Bearer ${token}`,
  shortScheme: 'Signature abc',
  singleTokenScheme: `Token ${token}`,
  padded: '  test-value-0000-padded  ',
  escaped: 'test-value-0000-escaped/path',
  mixed: 'test-value-0000-inner',
  encodedScheme: 'Signature Signatur',
  namedDefault: `prefix-\${API_KEY:-${namedDefault}}`,
} as const;

type Shape = keyof typeof shapes;

const HEADER_BRANCHES = ['Authorization', 'Proxy-Authorization', 'X-Auth-Token', 'X-Note', 'X-Release-Version'];
const MAP_BRANCHES = ['apiToKen', 'tokenDirectory', 'PWD'];
const NON_ENVIRONMENT_MAPS = new Set<Source>(['openCodeAuthMetadata', 'savedAccountMetadata', 'configuredUrlQuery', 'rawUrlQuery']);
const ENCODED_QUERY = new Set<Source>(['configuredUrlQuery', 'rawUrlQuery']);
const PROXY_SOURCES = new Set<Source>(['inheritedProxy', 'serviceProxy', 'settingsProxy', 'handoffProxy', 'npmRawProxy', 'npmConfiguredProxy']);
const RESOLVED = new Set<Source>(['resolvedConfigurationField', 'resolvedConfigurationHeader', 'resolvedConfigurationMap', 'resolvedProviderReport']);
const SUBSTITUTIONS = new Set<Source>(['credentialSubstitution', 'inferredSubstitution', 'credentialFileExpression', 'inferredFileExpression']);
const ASSEMBLED = new Set<Source>(['npmExpandedField', 'npmSubstitution']);
const TRIMMING = new Set<Source>(['npmEnvironment', 'npmConfiguration', 'awsProfile', 'anthropicHeader', 'tunnelCredential', 'clusterToken',
  'credentialSubstitution', 'inferredSubstitution']);
/** Stored decoded and sent by Google in a URLSearchParams body: the written percent spelling is that body's. */
const FORM_BODIES = new Set<Source>(['googleField', 'googleTokenFile', 'googleJsonToken', 'mcpOAuthForm', 'claudeGatewayRefresh']);
const prefixed = (value: string) => `prefix-${value}-suffix`;
const form = (value: string) => encodeURIComponent(value).replaceAll('%20', '+')
  .replace(/[!'()~]/gu, (unit) => '%' + unit.charCodeAt(0).toString(16).toUpperCase());
const base64 = (value: string) => Buffer.from(value).toString('base64');

/** Values used after the reader's native decoding or derivation. The fixture starts with the pre-transform value. */
function learnedValue(source: Source, plant: CredentialPlant): string {
  const trim = TRIMMING.has(source) && !((source === 'credentialSubstitution' || source === 'inferredSubstitution') && plant.spelling === 'json');
  const value = trim ? plant.value.trim() : plant.value;
  if (source === 'machineIdentity') return Buffer.from(value.padEnd(32, '-').slice(0, 32)).toString('hex');
  if (source === 'npmBasic' || source === 'googleBasic' || source === 'proxyBasic') return base64(`fixture:${value}`);
  if (source === 'mcpOAuthBasic') return Buffer.from(`fixture:${value}`, 'latin1').toString('base64');
  if (source === 'serviceBasic') return base64(`opencode:${value}`);
  if (source === 'credentialFileExpression' || source === 'inferredFileExpression') return `{file:./${value}}-suffix`;
  if (source === 'npmExpandedField' || (plant.mixed && RESOLVED.has(source))) return prefixed(value);
  return value;
}

function forms(source: Source, text: string, plant: CredentialPlant): readonly string[] {
  const canonical = JSON.stringify(text).slice(1, -1);
  if (plant.spelling === 'json' && (source === 'credentialFileExpression' || source === 'inferredFileExpression')) {
    return [...new Set([text, canonical, `{file:./${plant.json}}-suffix`])];
  }
  if (text !== plant.value) return [...new Set([text, canonical])];
  let sourceSpelling: string;
  if (plant.spelling === 'json' && (source === 'otlpHeader' || PROXY_SOURCES.has(source) || ENCODED_QUERY.has(source))) {
    sourceSpelling = credentialPlant(plant.percent, plant.header, false, 'json').json;
  } else if (plant.spelling === 'json') sourceSpelling = plant.json;
  else if (plant.spelling === 'percent') sourceSpelling = FORM_BODIES.has(source) ? form(text) : plant.percent;
  else if (plant.spelling === 'ini') sourceSpelling = (source === 'npmConfiguredProxy' || ENCODED_QUERY.has(source)) && !plant.ini.includes('\\;') ? plant.percent : plant.ini;
  else sourceSpelling = text;
  return [...new Set([text, canonical, sourceSpelling])];
}

/** Item 6 independently decides which decoded spans the source admits. Every spelling inherits those spans. */
export function expectations(source: Source, shape: Shape, plant: CredentialPlant) {
  const policy = sourceContract(source);
  const value = learnedValue(source, plant);
  if (source === 'credentialFileExpression' || source === 'inferredFileExpression') {
    // The file is absent, so OpenCode inserts nothing up to the expression's first closing brace.
    const survivingText = value.slice(value.indexOf('}') + 1);
    const probes = new Set(forms(source, value, plant));
    if (shape === 'default') probes.add(word);
    if (shape === 'namedDefault') {
      probes.add(namedDefault);
      probes.add('${API_KEY}');
    }
    return { probes, claims: survivingText.length >= policy.minimum ? [{ text: survivingText }] : [] };
  }
  const writtenHeader = policy.grammar === 'header' && !RESOLVED.has(source) && !SUBSTITUTIONS.has(source);
  const literalHeader = writtenHeader && (plant.header === 'X-Note' || plant.header === 'X-Release-Version');
  const namedMap = policy.grammar === 'map' && !RESOLVED.has(source);
  const literalMap = namedMap && (plant.header === 'tokenDirectory' || (plant.header === 'PWD' && !NON_ENVIRONMENT_MAPS.has(source)));
  // The proxy fixture percent-encodes braces before npm sees them, so they reach the URL parser as literal bytes.
  const configuredReference = policy.origin === 'configured' && policy.references !== 'npm'
    && !(source === 'configuredUrlQuery' && plant.spelling === 'ini');
  // npm treats the shell default syntax as part of the variable name. The named-default fixture adds seven literal bytes.
  const npmReference = policy.references === 'npm' && !PROXY_SOURCES.has(source) && source !== 'npmExpandedField'
    && (shape === 'reference' || shape === 'schemeReference' || shape === 'default' || shape === 'namedDefault');
  const ordinary = npmReference
    || ((shape === 'reference' || shape === 'schemeReference') && configuredReference && value === plant.value)
    || (source === 'proxyBasic' && shape === 'schemeWord')
    || value === 'Negotiate';
  const schemeShape = shape === 'genuineScheme' || shape === 'encodedScheme' || shape === 'shortScheme'
    || shape === 'singleTokenScheme' || (shape === 'schemeReference' && !ordinary);
  const scalarScheme = schemeShape && !ordinary && !literalHeader && !literalMap && value === plant.value;
  const mapScheme = (writtenHeader || namedMap) && (shape === 'genuineScheme' || shape === 'singleTokenScheme'
    || (shape === 'schemeReference' && !ordinary) || (shape === 'encodedScheme' && !literalHeader && !literalMap));
  const schemeValue = scalarScheme || mapScheme;
  const claims: D56Claim[] = [];
  const probes = new Set(forms(source, value, plant));
  if (schemeValue) {
    for (const spelling of forms(source, value, plant)) {
      // The first encoded or literal space is the written token boundary.
      const at = spelling.includes('%20') ? spelling.indexOf('%20') + 3
        : FORM_BODIES.has(source) && spelling.includes('+') ? spelling.indexOf('+') + 1 : spelling.indexOf(' ') + 1;
      const tokenSpelling = spelling.slice(at);
      // The resolved provider fixture also passes through the spawned configuration field's documented minimum.
      if (shape !== 'shortScheme' || (policy.minimum === 1 && policy.grammar === 'scalar') || source === 'resolvedProviderReport') {
        claims.push({ text: tokenSpelling });
      }
      if (!literalHeader && !literalMap) claims.push({ text: spelling, token: [at, spelling.length] });
      probes.add(tokenSpelling);
    }
  } else if (!ordinary && !literalHeader && !literalMap) {
    for (const text of probes) {
      claims.push({ text });
      const body = text.trim().replace(/^(?:%20)+|(?:%20)+$/g, '');
      if (body !== text) claims.push({ text: body, wholeOnly: true });
    }
  }
  // These scalar fixtures also fill a named environment-map entry, which independently claims the scheme token.
  if ((source === 'settingsVariable' || source === 'handoffVariable' || source === 'hostCredential' || source === 'configuredEnvironmentCredential')
    && (shape === 'genuineScheme' || shape === 'singleTokenScheme' || shape === 'encodedScheme'
      || (shape === 'schemeReference' && policy.origin === 'raw'))) {
    for (const spelling of forms(source, value, plant)) {
      const tokenSpelling = spelling.slice(spelling.indexOf(' ') + 1);
      claims.push({ text: tokenSpelling });
      probes.add(tokenSpelling);
    }
  }
  // The service's catalog-designated input also reaches a neutral env entry, which admits the registered single-token schemes.
  if (source === 'configuredEnvironmentValue' && (shape === 'genuineScheme' || shape === 'singleTokenScheme')) {
    const tokenSpelling = forms(source, value, plant).map((spelling) => spelling.slice(spelling.indexOf(' ') + 1));
    for (const text of tokenSpelling) {
      claims.push({ text });
      probes.add(text);
    }
  }
  if (shape === 'default' && configuredReference && !literalHeader && !literalMap) {
    probes.add(word);
    if (!ordinary && value.includes(word)) claims.push({ text: word });
  } else if (shape === 'default') {
    probes.add(word);
  }
  if (shape === 'namedDefault') {
    probes.add(namedDefault);
    probes.add('${API_KEY}');
    if (!ordinary && configuredReference && value.includes(namedDefault)) claims.push({ text: namedDefault });
  }
  if (plant.mixed && (RESOLVED.has(source) || ASSEMBLED.has(source))) {
    probes.add(prefixed(plant.value));
    claims.push({ text: prefixed(plant.value) }, { text: plant.value });
  }
  if (source === 'npmExpandedField' && shape !== 'schemeWord') {
    // This npm field always carries both the assembled value and the raw environment substitution.
    probes.add(plant.value);
    const at = plant.value.indexOf(' ') + 1;
    if (schemeShape && at > 0) {
      const token = plant.value.slice(at);
      probes.add(token);
      claims.push({ text: plant.value, token: [at, plant.value.length] });
      if (shape !== 'shortScheme') claims.push({ text: token });
    } else {
      claims.push({ text: plant.value });
    }
  }
  return { probes, claims };
}

function outputCases(source: Source, shape: Shape, plant: CredentialPlant): readonly string[] {
  const { probes, claims } = expectations(source, shape, plant);
  const texts = new Set<string>();
  if (source === 'otlpHeader' && shape === 'encodedScheme' && plant.spelling === 'percent') texts.add('Spell %53ignatur here.');
  for (const probe of probes) {
    texts.add(`Show ${probe} today.`);
    const schemeCuts = claims.flatMap(({ text, token }) => text === probe && token
      ? [token[0] + Math.ceil((token[1] - token[0]) / 2)] : []);
    for (const half of [Math.ceil(probe.length / 2), ...schemeCuts]) {
      for (const shift of [-1, 0, 1]) {
        if (half + shift <= 0 || half + shift >= probe.length) continue;
        const cut = probe.slice(0, half + shift);
        texts.add(`Show ${cut}`);
        texts.add(`Show ${cut}! diverged`);
      }
    }
  }
  return [...texts];
}

export const sourceKeys = Object.keys(credentialSourceContract) as Source[];
export const cases = sourceKeys.flatMap((source) => {
  const policy = sourceContract(source);
  const headers = policy.grammar === 'header' && !RESOLVED.has(source) && !SUBSTITUTIONS.has(source) ? HEADER_BRANCHES
    : policy.grammar === 'map' && !RESOLVED.has(source) ? MAP_BRANCHES : ['Authorization'];
  return Object.entries(shapes).flatMap(([name, value]) => (name === 'namedDefault' && policy.grammar === 'header' && !RESOLVED.has(source) && !SUBSTITUTIONS.has(source) ? ['X-Release-Version'] : headers).flatMap((header) =>
    (['decoded', ...policy.written] satisfies Spelling[]).map((spelling) => {
      const shape = name as Shape;
      const input = spelling === 'ini' && shape === 'escaped' ? value.replace('/', ';') : value;
      const fixture = credentialPlant(input, header, shape === 'mixed', spelling);
      const plant = source === 'otlpHeader' && shape === 'encodedScheme' && spelling === 'percent'
        ? { ...fixture, percent: '%53ignature%20Signatur' } : fixture;
      return { source, shape, header, spelling, plant, texts: outputCases(source, shape, plant) };
    })));
});

export type CredentialSourceCase = (typeof cases)[number];

export const sourceRowName = ({ source, shape, header, spelling }: CredentialSourceCase) => [source, shape, header, spelling].join(' / ');

export function isPublicSourceRepresentative({ source, shape, header, spelling }: CredentialSourceCase) {
  if (shape === 'escaped') return ['Authorization', 'apiToKen'].includes(header);
  if (spelling !== 'decoded') return false;
  const schemeSource = sourceContract(source).grammar === 'header' || ['application', 'inheritedProxy', 'savedAccountReport'].includes(source);
  return (schemeSource && shape === 'genuineScheme' && ['Authorization', 'X-Note'].includes(header))
    || (shape === 'singleTokenScheme' && header === 'X-Release-Version')
    || (shape === 'padded' && ['X-Auth-Token', 'Proxy-Authorization', 'tokenDirectory', 'PWD'].includes(header));
}
