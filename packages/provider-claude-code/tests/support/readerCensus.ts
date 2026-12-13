// ------------------------------------------------------------------------------------------------
//                readerCensus.ts - The provider's credential readers, read from its source (checklist 6)
// ------------------------------------------------------------------------------------------------
// Compiles src/node with TypeScript and walks every call into it: each credential reader's source key, the JSON field it
// selects and the written spelling it passes, each call of an internal classifier, and each derivation of a learned value's
// spellings (tests/credentialReaderCensus.test.ts compares them with tests/support/credentialSourceContract.ts).

import assert from 'node:assert/strict';
import { dirname, join, relative } from 'node:path';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

import { CLAUDE_CODE_CREDENTIAL_SOURCES, type CredentialSource } from '../../src/node/credentialSources.js';
import { ambientKeys, documentedKeys, expectedCredentialSources, urlVariables } from './credentialSourceContract.js';
import { assertNodeTypes, nodeTypeRoots } from './nodeTypes.js';

export const project = fileURLToPath(new URL('../../tsconfig.json', import.meta.url));
export const typeRoots = nodeTypeRoots;

/** The fields whose consumer selects a name dynamically or uses a name different from the source label. */
const jsonFieldSelectors: Partial<Record<CredentialSource, readonly string[]>> = {
  'google.subjectToken.json': ['field'],
  'google.clientSecret': ["optionKey(json, 'client_secret')", "'client_secret'"],
  'google.refreshToken': ["'refresh_token'"],
  'google.privateKey': ["'passphrase'", 'member'],
  'claude.device.privateKeyPkcs8B64': ['name'],
};

function checkJsonSelection(name: string, call: ts.CallExpression): string | undefined {
  const source = call.arguments[0];
  if (name === 'ambientJsonSecrets') {
    const expected = source && ts.isStringLiteral(source)
      ? jsonFieldSelectors[source.text as CredentialSource] ?? [`'${source.text.split('.').at(-1)}'`]
      : ['key'];
    if (!expected.includes(call.arguments[2]?.getText() ?? '')) return `selects the wrong JSON field for ${source?.getText()}`;
  }
  if (name === 'ambientKeyFile' && source && ts.isStringLiteral(source)
    && expectedCredentialSources[source.text as CredentialSource]?.spellings.includes('json')) {
    const value = call.arguments[1];
    const spelling = call.arguments[4];
    if (!value || !ts.isPropertyAccessExpression(value) || !spelling || !ts.isCallExpression(spelling)
      || spelling.expression.getText() !== 'credentialFieldSpelling'
      || spelling.arguments[0]?.getText() !== value.expression.getText()
      || spelling.arguments[1]?.getText() !== `'${value.name.text}'`
      || !['private_key', 'key'].includes(value.name.text)) return `does not bind the selected key field and its spelling for ${source.getText()}`;
  }
  return undefined;
}

type SelectedField = Readonly<{ owner: string; key: string }>;

function fieldKey(key: ts.Expression): string {
  return ts.isStringLiteral(key) ? JSON.stringify(key.text) : key.getText();
}

/** The collection and key behind the value binding in an Object.entries callback. */
function entryField(binding: ts.BindingElement): SelectedField | undefined {
  const list = binding.parent;
  const callback = list.parent.parent;
  const map = callback.parent;
  if (!ts.isArrayBindingPattern(list) || list.elements[1] !== binding
    || !ts.isArrowFunction(callback) || !ts.isCallExpression(map) || !ts.isPropertyAccessExpression(map.expression)) return undefined;
  const collection = map.expression.expression;
  if (!ts.isCallExpression(collection) || collection.expression.getText() !== 'Object.entries') return undefined;
  const key = list.elements[0];
  const argument = collection.arguments[0];
  if (!key || !ts.isBindingElement(key) || !argument) return undefined;
  const owner = ts.isBinaryExpression(argument) && argument.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ? argument.left : argument;
  return { owner: owner.getText(), key: key.name.getText() };
}

/** The Google reader's two conversions of a non-string field keep the field they convert. */
const fieldConversions = new Set(['truthyString', 'presentString']);

function selectedField(value: ts.Expression | undefined, checker: ts.TypeChecker): SelectedField | undefined {
  if (!value) return undefined;
  if (ts.isCallExpression(value) && fieldConversions.has(value.expression.getText())) return selectedField(value.arguments[0], checker);
  if (ts.isPropertyAccessExpression(value)) return { owner: value.expression.getText(), key: JSON.stringify(value.name.text) };
  if (ts.isElementAccessExpression(value)) return { owner: value.expression.getText(), key: fieldKey(value.argumentExpression) };
  if (!ts.isIdentifier(value)) return undefined;
  const binding = checker.getSymbolAtLocation(value)?.valueDeclaration;
  if (!binding) return undefined;
  if (ts.isVariableDeclaration(binding)) return selectedField(binding.initializer, checker);
  return ts.isBindingElement(binding) ? entryField(binding) : undefined;
}

export function censusReaders(program: ts.Program, root: string) {
  const checker = program.getTypeChecker();
  const sourceArgument = new Map([
    ['ambientSecrets', 0], ['ambientJsonSecrets', 0], ['leafSecrets', 0], ['ambientKeyFile', 0], ['claudeCodeCredentialEntry', 0], ['claudeCodeCredentialSubstitution', 0],
    ['claudeCodeDeclaredValue', 0], ['claudeCodeOpaqueSecrets', 0], ['claudeCodeUrlCredential', 0], ['claudeCodeUrlSecrets', 3],
    ['token', 0], ['shown', 0], ['readEnvironment', 0], ['claudeCodeCredentialSyntax', 0],
  ]);
  const writtenArgument = new Map([['claudeCodeCredentialEntry', 3], ['claudeCodeUrlSecrets', 4], ['claudeCodeCredentialSubstitution', 2]]);
  const internal = new Set(['protectCredentialRanges', 'classifiedRange', 'classifyCredentialEntry', 'classifySubstitutions', 'entrySecrets', 'writtenValue',
    'credentialRangeSpellings', 'learnedProtection', 'qualifiesCredential', 'variableMatches', 'schemeParts', 'atFloor', 'claudeCodeValueRules', 'unexpanded','claudeCodeDeclaredSecret', 'claudeCodeEntrySecrets', 'claudeCodeHeaderSecrets', 'claudeCodeStoredHeaderSecrets',
    'claudeCodeStoredValueSecrets', 'claudeCodeVariableSecret', 'claudeCodeHeaderMapSecrets', 'claudeCodeOtelHeaderSecrets']);
  const registered = (key: string): key is CredentialSource => Object.hasOwn(expectedCredentialSources, key);
  const actualReaders: Record<string, string[]> = {};
  const derivations: Record<string, string[]> = {};
  const failures: string[] = [];
  const classificationOwners = new Set(['credentialVariables.ts', 'credentialClassification.ts', 'credentialGrammar.ts',
    'credentialReferences.ts', 'credentialProvenance.ts']);
  const dynamicNames: Record<string, readonly CredentialSource[]> = {
    'credentialVariables.ts/claudeCodeOpaqueSecrets': documentedKeys,
    'credentialUrls.ts/claudeCodeOpaqueSecrets': ambientKeys,
    'credentialUrls.ts/claudeCodeUrlSecrets': urlVariables,
  };
  for (const source of program.getSourceFiles()) {
    if (!source.fileName.startsWith(root + '/')) continue;
    const path = relative(root, source.fileName);
    const calls: string[] = [];
    const inspect = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const declaration = checker.getResolvedSignature(node)?.declaration;
        if (declaration && declaration.getSourceFile().fileName.startsWith(root + '/')) {
          const owner = declaration.getSourceFile().fileName;
          const name = (ts.isFunctionDeclaration(declaration) ? declaration.name?.text
            : ts.isArrowFunction(declaration) && ts.isVariableDeclaration(declaration.parent) ? declaration.parent.name.getText() : undefined) ?? '';
          if (internal.has(name) && !classificationOwners.has(path)) {
            failures.push(`${path} calls internal classifier ${name}`);
          }
          const selection = checkJsonSelection(name, node);
          if (selection) failures.push(`${path} ${selection}`);
          const written = writtenArgument.get(name);
          const reportOnly = node.arguments[0]?.getText() === "'mcp.report.header'";
          if (written !== undefined && !reportOnly) {
            const argument = node.arguments[written];
            const properties: readonly ts.ObjectLiteralElementLike[] = argument && ts.isObjectLiteralExpression(argument) ? argument.properties : [];
            const sources = properties.some((member) => ts.isShorthandPropertyAssignment(member) && member.name.text === 'origins'
              || ts.isPropertyAssignment(member) && member.name.getText() === 'origins' && ts.isPropertyAccessExpression(member.initializer));
            const property = properties.find((member): member is ts.PropertyAssignment =>
              ts.isPropertyAssignment(member) && member.name.getText() === 'written');
            const spelling = property?.initializer;
            const lookup = spelling && ts.isCallExpression(spelling) && spelling.expression.getText() === 'credentialFieldSpelling' ? spelling : undefined;
            if (lookup) {
              const [owner, key] = lookup.arguments;
              const field = selectedField(node.arguments[name === 'claudeCodeUrlSecrets' ? 0 : 2], checker);
              if (!field || !key || owner?.getText() !== field.owner || fieldKey(key) !== field.key) {
                failures.push(`${path} calls ${name} with another field's spelling`);
              }
            } else if (!sources && !(argument && ts.isIdentifier(argument)
              && checker.getPropertyOfType(checker.getNonNullableType(checker.getTypeAtLocation(argument)), 'origins'))) {
              failures.push(`${path} calls ${name} without field provenance`);
            }
          }
          if (['claudeCodeLearnedForms', 'claudeCodeJsonCredentialForms', 'claudeCodeFormCredentialForms'].includes(name)) {
            (derivations[path] ??= []).push(node.getText().replace(/\s+/gu, ' '));
          }
          const index = sourceArgument.get(name);
          const unrelated = name === 'shown' && !owner.endsWith('/ambientGoogle.ts');
          if (index !== undefined && !unrelated) {
            const expression = node.arguments[index];
            const text = expression?.getText() ?? '<missing>';
            calls.push(`${name}: ${text}`);
            const type = expression && checker.getTypeAtLocation(expression);
            const members = type?.isUnion() ? type.types : type ? [type] : [];
            const literals = members.flatMap((member) => member.isStringLiteral() ? [member.value] : []);
            if (name === 'claudeCodeCredentialSyntax') {
              if (path !== 'expansion.ts' && (literals.length !== 1 || literals[0] !== 'raw')) failures.push(`${path} syntax origin is not raw`);
            } else {
              if (members.length === 0 || literals.length !== members.length || literals.some((key) => !registered(key))) {
                failures.push(`${path} calls ${name} without a declared source key`);
              }
              for (const key of literals.filter(registered)) {
                if (CLAUDE_CODE_CREDENTIAL_SOURCES[key].origin !== expectedCredentialSources[key].origin) {
                  failures.push(`${path} calls ${name} with the wrong origin for ${key}`);
                }
              }
              const expected = text === 'name' ? dynamicNames[`${path}/${name}`] : undefined;
              if (expected && [...expected].sort().join(',') !== literals.sort().join(',')) {
                failures.push(`${path} dispatches an unexpected source through ${name}`);
              }
            }
          }
        }
      }
      ts.forEachChild(node, inspect);
    };
    inspect(source);
    if (calls.length > 0) actualReaders[path] = calls;
  }
  return { actualReaders, derivations, failures };
}

export function readerProgram(edits: Readonly<Partial<Record<string, (source: string) => string>>> = {}) {
  const directory = dirname(project);
  const root = join(directory, 'src/node');
  const read = ts.readConfigFile(project, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, directory);
  const options = { ...parsed.options, types: ['node'], typeRoots };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  host.readFile = (path) => {
    const source = readFile(path);
    const edit = edits[relative(root, path)];
    if (!edit || source === undefined) return source;
    const changed = edit(source);
    assert.notEqual(changed, source);
    return changed;
  };
  const program = ts.createProgram(parsed.fileNames, options, host);
  assertNodeTypes(program);
  return { root, program };
}
