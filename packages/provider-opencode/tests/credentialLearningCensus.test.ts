import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { openCodeAmbientCredentials } from '../src/node/ambient/index.js';
import { openCodeReportedContext } from '../src/node/configurationContext.js';
import { openCodeLoadedDocuments } from '../src/node/configurationLearning.js';
import { createOpenCodeConfigurationReads } from '../src/node/configurationReads.js';
import { openCodeCredentialRoutes } from '../src/node/credentialRoutes.js';
import { OPENCODE_CREDENTIAL_SOURCES, type OpenCodeCredentialObservation } from '../src/node/credentialSources.js';
import { openCodeSavedAccountObservations } from '../src/node/savedAccounts.js';
import { openCodeTestTypes } from './support/compilerOptions.js';
import { credentialLiteralFileExpression, credentialPlant, credentialSourceContract, credentialSourceFixtures, sourceContract, type CredentialFixture } from './support/credentialSourceFixtures.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const credentialSet = join(root, 'src/node/credentialSet.ts');
const credentialSources = join(root, 'src/node/credentialSources.ts');

type Source = keyof typeof credentialSourceContract;
// Source assignments from the native API, configuration and library inventories, in reader encounter order.
const expectedReaders = {
  'src/node/ambient/aws.ts': [
    'awsProfile', 'configuredUrlQuery', 'rawUrlQuery', 'awsTokenFile', 'awsCache', 'awsCache',
  ],
  'src/node/ambient/environment.ts': [
    'otlpHeader', 'anthropicHeader', // Percent-encoded exporter header and Anthropic line header.
    'settingsVariable', 'handoffVariable', 'libraryVariable', 'libraryCredentialFile', 'hostCredential', 'hostEnvironment',
    'handoffToken', 'ptyHandoffEnvironment', 'configuredUrlQuery', 'rawUrlQuery',
    'inheritedProxy', 'serviceProxy', 'settingsProxy', 'handoffProxy',
  ],
  'src/node/ambient/google.ts': ['googlePrivateKeyFile'],
  'src/node/ambient/proxyAuthorization.ts': ['serviceProxy', 'inheritedProxy', 'proxyBasic'],
  'src/node/ambient/googleValues.ts': [
    'googleField', 'googleHeader', 'googleBasic', 'configuredUrlQuery', 'googleJsonToken', 'googleJsonToken', 'googleTokenFile',
  ],
  'src/node/ambient/npm.ts': [
    'npmSubstitution', 'npmExpandedField', 'npmEnvironment', 'npmConfiguration',
    'configuredUrlQuery', 'npmRawProxy', 'npmRawProxy', 'npmConfiguredProxy', 'npmBasic', 'npmKeyFile',
  ],
  'src/node/ambient/stores.ts': [
    'openCodeAuth', 'openCodeAuthMetadata', 'servicePassword', 'serviceBasic', 'serviceEnvironment', 'serviceUnknownField',
    'claudeCredential', 'claudeGatewayRefresh', 'claudeDeviceKey', 'claudePrimaryApiKey', 'claudeMcpHeader', 'claudeMcpEnvironment', 'claudeSettingsEnvironment',
    'servicePassword', 'serviceBasic', 'servicePtyTicket', 'tunnelCredential', 'ptyDaemonToken', 'machineIdentity', 'clusterToken',
  ],
  'src/node/configurationReads.ts': ['baseUrlExpansion'],
  'src/node/credentialRoutes.ts': [
    'credentialFileExpression', 'inferredFileExpression', 'credentialSubstitution', 'inferredSubstitution',
    'credentialSubstitution', 'inferredSubstitution',
    'resolvedConfigurationField', 'configurationField',
    'rawUrlQuery', 'configuredUrlQuery',
    'configurationHeader', 'configurationMap', 'configurationHeader', 'configurationMap',
    'resolvedConfigurationHeader', 'configurationHeader', 'resolvedConfigurationMap', 'configurationMap',
    'providerReport', 'resolvedProviderReport', 'providerReport', 'configuredUrlQuery',
  ],
  'src/node/credentialVariables.ts': [
    'configuredEnvironmentCredential', 'configuredEnvironmentValue', 'designatedVariable', 'documentedVariable',
  ],
  'src/node/credentialUrls.ts': ['rawUrlQuery'],
  'src/node/credentials.ts': ['serverPassword', 'providerEnvironment', 'application'],
  'src/node/mcpOAuthCredentials.ts': ['mcpOAuthForm', 'mcpOAuthBasic'],
  'src/node/savedAccounts.ts': ['savedAccountReport', 'savedAccountMetadata', 'savedAccountMetadata'],
} as const satisfies Readonly<Record<string, readonly Source[]>>;

function sourceKeys(type: ts.Type): Source[] | undefined {
  const branches = type.isUnion() ? type.types : [type];
  const keys: Source[] = [];
  for (const branch of branches) {
    if (!branch.isStringLiteral() || !Object.hasOwn(credentialSourceContract, branch.value)) return undefined;
    keys.push(branch.value as Source);
  }
  return keys;
}

/** Follow source choices through a local initializer. A helper's source parameter is checked at each caller. */
function selectedSources(checker: ts.TypeChecker, expression: ts.Expression, keys: readonly Source[], symbol?: ts.Symbol): Source[] {
  if (ts.isParenthesizedExpression(expression)) return selectedSources(checker, expression.expression, keys);
  if (ts.isConditionalExpression(expression)) {
    return [expression.whenTrue, expression.whenFalse].flatMap((branch) => selectedSources(checker, branch, keys));
  }
  if (ts.isStringLiteral(expression)) return keys.filter((key) => key === expression.text);
  if (ts.isIdentifier(expression)) {
    const declaration = (symbol ?? checker.getSymbolAtLocation(expression))?.valueDeclaration;
    if (declaration && ts.isParameter(declaration)) return [];
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
      return selectedSources(checker, declaration.initializer, keys);
    }
  }
  assert.fail(`Source choice has no reader binding: ${expression.getText()}`);
}

test('production readers choose the expected credential sources, origins and allowed spellings', () => {
  const configPath = join(root, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  assert.equal(config.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath));
  const program = ts.createProgram(parsed.fileNames, { ...parsed.options, ...openCodeTestTypes, noEmit: true });
  const checker = program.getTypeChecker();
  const producers = new Map<string, Source[]>();
  const constructors = new Set<string>();
  const spellingsOutsideTheTable: string[] = [];
  const file = program.getSourceFile(credentialSources);
  assert.ok(file);
  const sourceModule = checker.getSymbolAtLocation(file);
  assert.ok(sourceModule);
  const symbol = checker.getExportsOfModule(sourceModule).find((item) => item.name === 'OpenCodeCredentialObservation');
  assert.ok(symbol);
  const observationType = checker.getDeclaredTypeOfSymbol(symbol);

  for (const source of program.getSourceFiles()) {
    if (!source.fileName.startsWith(join(root, 'src'))) continue;
    const path = relative(root, source.fileName);
    const remember = (keys: readonly Source[]) => {
      if (keys.length) producers.set(path, [...producers.get(path) ?? [], ...keys]);
    };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const signature = checker.getResolvedSignature(node);
        const declaration = signature?.getDeclaration();
        if (declaration?.getSourceFile().fileName === credentialSet && ts.isFunctionDeclaration(declaration)
          && declaration.name?.text === 'createOpenCodeCredentialSet') constructors.add(path);
        const index = signature?.parameters.findIndex((parameter) => parameter.name === 'source') ?? -1;
        const parameter = declaration?.parameters[index];
        const argument = node.arguments[index];
        if (parameter && argument && sourceKeys(checker.getTypeAtLocation(parameter))) {
          const keys = sourceKeys(checker.getTypeAtLocation(argument));
          assert.ok(keys, path);
          remember(selectedSources(checker, argument, keys));
        }
      }
      if (ts.isObjectLiteralExpression(node)) {
        const context = checker.getContextualType(node);
        const origin = node.properties.find((property) => property.name?.getText(source) === 'source');
        if (context && origin && context.getProperty('source') && checker.isTypeAssignableTo(context, observationType)) {
          assert.ok(ts.isPropertyAssignment(origin) || ts.isShorthandPropertyAssignment(origin), path);
          const expression = ts.isPropertyAssignment(origin) ? origin.initializer : origin.name;
          const keys = sourceKeys(checker.getTypeAtLocation(expression));
          assert.ok(keys, path);
          remember(selectedSources(checker, expression, keys, ts.isShorthandPropertyAssignment(origin)
            ? checker.getShorthandAssignmentValueSymbol(origin) : undefined));
          const typed = checker.getTypeAtLocation(node);
          if (!checker.isTypeAssignableTo(typed, observationType)) spellingsOutsideTheTable.push(`${path}: ${node.getText(source)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual([...constructors], ['src/node/credentials.ts']);
  assert.deepEqual(spellingsOutsideTheTable, []);
  assert.deepEqual([...new Set(Object.values(expectedReaders).flat())].sort(), Object.keys(credentialSourceContract).sort());
  for (const [source, policy] of Object.entries(OPENCODE_CREDENTIAL_SOURCES)) {
    const expected = sourceContract(source as Source);
    assert.deepEqual([...policy.written].sort(), expected.written, source);
  }
  assert.deepEqual(Object.fromEntries([...producers].map(([path, keys]) =>
    [path, keys.map((key) => [key, OPENCODE_CREDENTIAL_SOURCES[key].origin])])),
  Object.fromEntries(Object.entries(expectedReaders).map(([path, keys]) =>
    [path, keys.map((key) => [key, sourceContract(key).origin])])));
});

type Encoding = 'ini' | 'json' | 'percent';
const nestedUrlSpellings = new Set<Source>(['otlpHeader', 'serviceProxy', 'settingsProxy', 'handoffProxy', 'npmConfiguredProxy', 'configuredUrlQuery', 'rawUrlQuery']);
/** Google stores these decoded and sends them in a URLSearchParams body, which leaves letters unescaped. */
const formBodies = new Set<Source>(['googleField', 'googleTokenFile', 'googleJsonToken', 'mcpOAuthForm', 'claudeGatewayRefresh']);

/** The ASCII probes have explicit authored units, including two escapes when JSON wraps a percent-encoded URL. */
function expectedSpelling(source: Source, encoding: Encoding) {
  const [prefix, suffix] = source === 'credentialFileExpression' || source === 'inferredFileExpression'
    ? ['{file:./', '}-suffix'] : ['', ''];
  const punct = encoding === 'ini' ? ';' : '/';
  const value = `test-value-0000${punct}example`;
  const letter = encoding === 'json' ? '\\u0065' : encoding === 'percent' && !formBodies.has(source) ? '%65' : 'e';
  const separator = encoding === 'ini' ? '\\;'
    : encoding === 'percent' || (encoding === 'json' && nestedUrlSpellings.has(source)) ? '%2F' : '/';
  const units = [...prefix, 't', letter, ...'st-value-0000', separator, ...'example', ...suffix];
  if (prefix) units[0] = '\\u007b';
  const offsets = [0];
  for (const unit of units) offsets.push(offsets.at(-1)! + unit.length);
  return { value, decoded: prefix + value + suffix, spelling: { text: units.join(''), encoding, offsets } };
}

test('each reader supplies the source spellings required by the independent contract', async (context) => {
  const readers = Object.entries(expectedReaders);
  let checked = 0;
  for (const source of Object.keys(credentialSourceContract) as Source[]) {
    const path = readers.find(([, keys]) => (keys as readonly Source[]).includes(source))?.[0];
    for (const encoding of sourceContract(source).written) {
      const { value, decoded, spelling } = expectedSpelling(source, encoding);
      const plant = credentialPlant(value, 'Authorization', false, encoding);
      const fixture: CredentialFixture = source === 'credentialFileExpression' || source === 'inferredFileExpression'
        ? credentialLiteralFileExpression(source, plant) : credentialSourceFixtures[source](plant);
      const directory = mkdtempSync(join(tmpdir(), 'opencode-source-spelling-'));
      const cwd = join(directory, 'work');
      const home = join(directory, 'home');
      try {
        mkdirSync(cwd);
        for (const [name, text] of Object.entries(fixture.files ?? {})) {
          const file = join(directory, name);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, text);
        }
        const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...fixture.env };
        const launch = { cwd, env };
        const context = { directory: cwd, launched: launch };
        let observations: readonly OpenCodeCredentialObservation[];
        if (path === 'src/node/credentialVariables.ts') {
          const found: OpenCodeCredentialObservation[] = [];
          const observe = (observation: OpenCodeCredentialObservation) => found.push(observation);
          await createOpenCodeConfigurationReads({ observe }).observeReports({ configuration: undefined }, context);
          observations = found;
        } else if (source === 'mcpOAuthForm') {
          observations = openCodeSavedAccountObservations({ data: fixture.scenario?.savedCredentials });
        } else if (path?.startsWith('src/node/ambient/') && (source !== 'configuredUrlQuery' || encoding === 'ini')) {
          observations = (await openCodeAmbientCredentials(openCodeReportedContext(context, []))).observations;
        } else {
          observations = openCodeCredentialRoutes(openCodeReportedContext(context, await openCodeLoadedDocuments(fixture.scenario?.config, context))).observations;
        }
        const forms = observations.flatMap((observation) => observation.source === source && observation.value === decoded
          ? observation.spellings?.filter((candidate) => candidate.encoding === encoding && candidate.text === spelling.text) ?? [] : []);
        assert.ok(forms.length > 0, `${path}: ${source} did not supply its ${encoding} spelling`);
        for (const { offsets } of forms) assert.deepEqual(offsets, spelling.offsets, `${source} / ${encoding}: decoded-to-written boundaries`);
        checked += 1;
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }
  context.diagnostic(`${checked} reader spelling obligations`);
});

test('an expanded URL reader maps each component to its own origin and retains authored JSON offsets', async () => {
  const mcp = (url: string) => ({ mcp: { servers: { fixture: { type: 'remote', url } } } });
  const ref = '${CONFIG_QUERY_0000}';
  const raw = '$RAW_QUERY_0000';
  const expected = expectedSpelling('rawUrlQuery', 'json');
  const query = '?sig=' + ref + '&secret=test-value-0000%2Fexample&token=';
  const hosts: readonly { template: string; env: Readonly<Record<string, string>>; untraced: number }[] = [
    { template: '{env:MATRIX_HOST}', env: { MATRIX_HOST: '127.0.0.1' }, untraced: 0 },
    { template: '{env:HOST_PREFIX}{env:HOST_SUFFIX}', env: { HOST_PREFIX: '127.', HOST_SUFFIX: '0.0.1' }, untraced: 1 },
  ];
  const directory = mkdtempSync(join(tmpdir(), 'opencode-query-origin-'));
  try {
    const path = join(directory, 'opencode.json');
    for (const host of hosts) {
      const authored = JSON.stringify(mcp('http://' + host.template + ':1/' + query + '{env:QUERY_VALUE_PATH}'))
        .replace('test-value-0000%2Fexample', expected.spelling.text);
      const env = { OPENCODE_CONFIG_CONTENT: authored, ...host.env, QUERY_VALUE_PATH: '%24RAW_QUERY_0000' };
      writeFileSync(path, authored);
      const report = [{ type: 'document', path, info: mcp('http://127.0.0.1:1/' + query + env.QUERY_VALUE_PATH) }];
      for (const launched of [{ cwd: directory, env }, undefined]) {
        const documents = await openCodeLoadedDocuments(report, { directory, launched });
        const routes = openCodeCredentialRoutes(openCodeReportedContext({ directory, launched }, documents));
        const values = routes.observations.filter((value) => value.source === 'rawUrlQuery');
        assert.equal(routes.untraced, launched ? 0 : host.untraced, host.template);
        assert.deepEqual(values.map(({ entry, value, origin }) => [entry.name, value, origin]), [
          ['sig', ref, []],
          ['secret', expected.value, []],
          ['token', raw, [[0, raw.length]]],
        ]);
        assert.deepEqual(values[1]?.spellings?.filter(({ encoding }) => encoding === 'json'), [expected.spelling]);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('credential readers supply the consumer value before output readings are added', async () => {
  const body = 'test-value-0000x';
  const exact = '  ' + body + ' \r\n';
  const aws = credentialSourceFixtures.awsTokenFile(credentialPlant(exact, 'X-Api-Key', false, 'decoded'));
  const google = credentialSourceFixtures.googleTokenFile(credentialPlant(exact, 'X-Api-Key', false, 'decoded'));
  const saved = credentialSourceFixtures.openCodeAuth(credentialPlant(exact, 'X-Api-Key', false, 'json'));
  const npm = credentialSourceFixtures.npmEnvironment(credentialPlant(exact, 'X-Api-Key', false, 'decoded'));
  const directory = mkdtempSync(join(tmpdir(), 'opencode-consumer-value-'));
  try {
    const cwd = join(directory, 'work');
    const home = join(directory, 'home');
    for (const [name, text] of Object.entries({ ...aws.files, ...google.files, ...saved.files })) {
      const file = join(directory, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...aws.env, ...npm.env, AWS_EC2_METADATA_DISABLED: 'true' };
    const { observations } = await openCodeAmbientCredentials(openCodeReportedContext({ directory: cwd, launched: { cwd, env } }, []));
    assert.deepEqual(observations.filter(({ source }) =>
      source === 'awsTokenFile' || source === 'googleTokenFile' || source === 'openCodeAuth' || source === 'npmEnvironment')
      .map(({ source, value }) => [source, value]).sort(), [
      ['awsTokenFile', exact], ['googleTokenFile', exact], ['npmEnvironment', body], ['openCodeAuth', exact],
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
