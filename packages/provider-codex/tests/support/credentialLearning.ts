// ------------------------------------------------------------------------------------------------
//                credentialLearning.ts - Every place Codex's provider learns a credential, read from source: the set's writes, each learning call and any reference parsing - Dependencies: typescript, closeCallGraph
// ------------------------------------------------------------------------------------------------

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { namePath } from './closeCallGraph.js';

const SOURCE = fileURLToPath(new URL('../../src/node/', import.meta.url));
/** A call that hands values to the set or to a store's learned list: any `learn` or `variable`, however it was passed in. */
const LEARNING_CALL = /^(?:(?:[\w?]+\.)*(?:learn|variable|substitutions)|codexHeaderSecrets|learnCodexHeader|learnCodexRedactedEntry|documented\.push)$/u;
/** What only a module that learns names: the sink, a header list's reading, a maker of learned values, or their brand. */
const LEARNS = /\bCodexCredentialSink\b|\bcodexHeaderSecrets\(|\b(?:codexReadScalar|codexFloored|codexReadStored|CodexLearnedValue)\b/u;

const unit = (file: string, source = SOURCE) => ts.createSourceFile(file, readFileSync(join(source, file), 'utf8'), ts.ScriptTarget.Latest, true);
const walk = (node: ts.Node, visit: (node: ts.Node) => void): void => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};
const enclosing = (node: ts.Node) => {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isFunctionLike(current)) return namePath(current);
  }
  return '(module)';
};

const sources = (dir: string, source = SOURCE): string[] => readdirSync(join(source, dir), { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? sources(join(dir, entry.name), source) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []);

/**
 * Every module that learns: each that names the credential sink, reads a header list's credentials, or names a maker of
 * learned values or their brand (a module taking a structural `learn` callback included), found by what it names, never
 * listed; the set itself and the value module that makes every learned value are the writer and the rules.
 */
export const learningFiles = (source = SOURCE) => sources('', source).filter((file) => !['credentials.ts', 'credentialValues.ts'].includes(file))
  .filter((file) => LEARNS.test(readFileSync(join(source, file), 'utf8'))).sort();

/** Each learning call in the learning modules, as `file within: callee(first argument)`. */
export function learningCalls(source = SOURCE): string[] {
  return learningFiles(source).flatMap((file) => {
    const found: string[] = [];
    walk(unit(file, source), (node) => {
      if (ts.isCallExpression(node) && LEARNING_CALL.test(node.expression.getText())) {
        found.push(`${file} ${enclosing(node)}: ${node.expression.getText()}(${node.arguments[0]?.getText().replace(/\s+/gu, ' ') ?? ''})`);
      }
    });
    return found;
  });
}

/** The value module's makers of learned values: how each reads a value. */
const PRODUCERS = /^(?:codexReadScalar|codexReadStored)$/u;

/**
 * Each write to the credential set's values, the type its writer takes, and each maker of learned values the set calls,
 * by the function it lies in.
 */
export function credentialSetWrites(source = SOURCE): Readonly<{ writers: readonly string[]; takes: readonly string[]; producers: readonly string[] }> {
  const writers: string[] = [];
  const takes: string[] = [];
  const producers: string[] = [];
  walk(unit('credentials.ts', source), (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && node.left.getText() === 'values') writers.push(enclosing(node));
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'add' && node.initializer && ts.isArrowFunction(node.initializer)) {
      takes.push(...node.initializer.parameters.map((parameter) => parameter.type?.getText() ?? '(untyped)'));
    }
    if (ts.isCallExpression(node) && PRODUCERS.test(node.expression.getText())) producers.push(`${enclosing(node)}: ${node.expression.getText()}`);
  });
  return { writers, takes, producers: [...new Set(producers)].sort() };
}

/**
 * Each assertion to the learned value's brand outside `credentialValues.ts`: only its makers may produce one, so a cast is
 * the one way a learned value could skip how its source is read.
 */
export function learnedValueCasts(source = SOURCE): string[] {
  return sources('', source).filter((file) => file !== 'credentialValues.ts').flatMap((file) => {
    const found: string[] = [];
    walk(unit(file, source), (node) => {
      if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && /\b(?:CodexLearnedValue|CodexStoredValue|CodexSpellingSource)\b/u.test(node.type.getText())) {
        found.push(`${file} ${enclosing(node)}: ${node.getText().replace(/\s+/gu, ' ')}`);
      }
    });
    return found;
  });
}

/** Each regular expression or string in the source that reads `${…}` or `$NAME` syntax, by file, outside `credentialValues.ts`. */
export function referenceParsing(): string[] {
  return sources('').filter((file) => file !== 'credentialValues.ts').flatMap((file) => {
    const found: string[] = [];
    walk(unit(file), (node) => {
      const text = ts.isRegularExpressionLiteral(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.getText() : '';
      if (/\\\$\\\{|\\\$\[A-Z|'\$\{'|"\$\{"/u.test(text)) found.push(`${file}: ${text}`);
    });
    return found;
  });
}


const CAPTURE = /^(?:codexNativeText|codexGoogleSubjectText|codexQuotedText|codexDotenvText|codexCredentialEnvironment|codexPercentComponent|codexStoreSpelling|codexFieldSpelling|codexRecordStoreLiteral|codexParseStoreJson|parsePythonJson|readCodexPythonJsonFile|codexJsonValues|sink\.environment|namedVariable|headerMap)$/u;
const DERIVE = /^(?:codexEscapedForm|codexSpellingForms|codexValueSpellings|measuredSpans\.set)$/u;
const UNPACK = /^(?:values|documented|inferred|configured|headerText|schemes)\.push$/u;
const STORES = new Set(['ambientCredentials.ts', 'awsProfiles.ts', 'environmentsToml.ts', 'googleCredentials.ts']);

/** The data crossing each reader boundary. The test manifest owns the allowed key and written argument. */
export function sourceCaptureCalls(source = SOURCE): string[] {
  return sources('', source).flatMap((file) => {
    const found: string[] = [];
    walk(unit(file, source), (node) => {
      if (file === 'awsProfiles.ts' && ts.isArrayLiteralExpression(node)
        && node.elements.some((element) => ts.isCallExpression(element) && element.expression.getText() === 'codexStorePath')) {
        found.push(`${file} ${enclosing(node)}: ${node.getText().replace(/\s+/gu, ' ')}`);
      }
      if (file === 'ambientCredentials.ts' && ts.isObjectLiteralExpression(node)
        && node.properties.some((property) => ts.isPropertyAssignment(property) && property.name.getText() === 'key')) {
        found.push(`${file} ${enclosing(node)}: ${node.getText().replace(/\s+/gu, ' ')}`);
      }
      if (!ts.isCallExpression(node)) return;
      const call = node.expression.getText();
      const storeReader = STORES.has(file) && (UNPACK.test(call) || call === 'readCodexJsonFile');
      const configReader = file === 'redactedSites.ts' && /^(?:scalar|map|sites\.push)$/u.test(call);
      if (CAPTURE.test(call) || storeReader || configReader) {
        const args = node.arguments.map((arg) => arg.getText().replace(/\s+/gu, ' '));
        found.push(`${file} ${enclosing(node)}: ${call}(${args.join(', ')})`);
      }
    });
    return found;
  }).sort();
}

/** A store can return partial results, but cannot project paired values to decoded strings. */
export function storeValueReturns(source = SOURCE): string[] {
  return [...STORES].flatMap((file) => {
    const found: string[] = [];
    walk(unit(file, source), (node) => {
      if (!ts.isReturnStatement(node) || node.expression === undefined) return;
      const text = node.expression.getText().replace(/\s+/gu, ' ');
      if (/\b(?:values|configured|documented|inferred|whole|authValues|codexJsonValues|codexStoredValue|codexIdentityClaimValues)\b/u.test(text)) {
        found.push(`${file} ${enclosing(node)}: ${text}`);
      }
    });
    return found;
  }).sort();
}

/** Places that derive or directly register written spellings. Readers may index their file text and pass it on. */
export function spellingCalls(source = SOURCE): string[] {
  return sources('', source).flatMap((file) => {
    const found: string[] = [];
    walk(unit(file, source), (node) => {
      if (ts.isCallExpression(node) && DERIVE.test(node.expression.getText())) {
        found.push(`${file} ${enclosing(node)}: ${node.expression.getText()}`);
      }
    });
    return [...new Set(found)];
  }).sort();
}
