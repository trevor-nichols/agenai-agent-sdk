// ------------------------------------------------------------------------------------------------
//                valueRules.test.ts - Item 6's value rules live in one module every learning path calls (checklist 6)
// ------------------------------------------------------------------------------------------------
// A value that is only reference syntax (after a genuine scheme's word, if any) learns nothing; every non-empty word inside a reference
// (a default, an alternate, a message, nested ones included) is a literal of its own; any other value keeps its whole protection. The
// raw store fields are learned whole at the floor. The typecheck enforces the census: the guard learns only a
// `ClaudeCodeLearnedValue`, which only credentialVariables.ts produces (its rules, a declared secret, an opened key, and the forms of
// values already judged), so no other module decides what is learned.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { ambientSecrets } from '../src/node/ambientReader.js';
import { claudeCodeLearnedText,
  claudeCodeDeclaredSecret, claudeCodeHeaderSecrets, claudeCodeStoredHeaderSecrets, claudeCodeValueRules, claudeCodeVariableSecret,
} from '../src/node/credentialVariables.js';
import { createClaudeCodeCredentialGuard } from '../src/node/credentials.js';
import { project, typeRoots } from './support/readerCensus.js';

const words = (text: string) => claudeCodeValueRules(text).words.map(({ name, fallback }) => `${name}=${fallback}`);

test('reference syntax, its words and nesting, read as item 6 says', () => {
  const nested = '${OUTER:-${INNER:-nested-secret-01}}';
  assert.equal(claudeCodeValueRules(nested).referenceOnly, true);
  assert.deepEqual(words(nested), ['OUTER=nested-secret-01', 'INNER=nested-secret-01']);
  assert.deepEqual(words('${SET:+alternate-secret-01}'), ['SET=alternate-secret-01']);
  assert.deepEqual(words('${NEEDED:?message-secret-01}'), ['NEEDED=message-secret-01']);
  assert.deepEqual(words('${OUTER:-pre-${INNER:-inner-secret-01}}'), ['OUTER=inner-secret-01', 'INNER=inner-secret-01', 'OUTER=pre-${INNER:-inner-secret-01}']);
  for (const only of ['$UPPER_NAME', '${env.NAME}', '${NAME-}', '${NAME:=}', 'Bearer ${TOKEN}', 'Negotiate ${TICKET:-}']) {
    assert.equal(claudeCodeValueRules(only).referenceOnly, true, only);
  }
  for (const literal of ['$ecretFakePassw0rd01', 'fake-pass-${UNSET_SUFFIX}', '${UNCLOSED:-fake-default-01', 'plain-literal-01']) {
    assert.equal(claudeCodeValueRules(literal).referenceOnly, false, literal);
  }
});

test('raw store entries are learned whole at the floor while configured references retain their expansion rules', () => {
  for (const value of ['${CLIENT_SECRET:-fake-store-default-01}', 'fake-${SUFFIX:-store-default-02}', '${OUTER:-${INNER:-fake-nested-store-01}}', '$UPPER_ONLY']) {
    assert.deepEqual(ambientSecrets('aws.sso.accessToken', value, 'short'), [value]);
  }
  assert.deepEqual(claudeCodeStoredHeaderSecrets('Authorization', 'Bearer ${TOKEN:-fake-stored-header-01}'), ['fake-stored-header-01']);
  assert.equal(claudeCodeVariableSecret('API_TOKEN', '${OUTER:-${INNER:-fake-nested-env-01}}'), 'fake-nested-env-01');
});

test('a stored header reads its scheme word as a filled one does: reference syntax after a genuine or short scheme learns only its words', () => {
  for (const value of ['Bot ${TOKEN_VALUE}', 'Bearer ${TOKEN_VALUE}']) {
    assert.deepEqual([claudeCodeStoredHeaderSecrets('Authorization', value), claudeCodeHeaderSecrets('Authorization', value)], [[], []], value);
  }
  // A first word of 8 or more that is no genuine scheme is no scheme (OpenCode's review 33 B): the header is protected whole.
  for (const [value, word] of [['SharedKey ${ACCOUNT_KEY}', 'SharedKey'], ['GenieKey $UPPER_ONLY', 'GenieKey']] as const) {
    assert.deepEqual(claudeCodeStoredHeaderSecrets('Authorization', value).map(claudeCodeLearnedText).sort(), [value, word].sort(), value);
  }
  assert.deepEqual(claudeCodeStoredHeaderSecrets('Authorization', 'Bot ${TOKEN:-fake-stored-bot-default-01}'), ['fake-stored-bot-default-01']);
  assert.deepEqual(claudeCodeStoredHeaderSecrets('Authorization', 'Bot fake-stored-bot-token-01').map(claudeCodeLearnedText), ['fake-stored-bot-token-01', 'Bot fake-stored-bot-token-01']);
});

test('census: the provider\'s sources typecheck, so every value the guard learns is one credentialVariables.ts made', () => {
  // The census is the typecheck; run here, a value handed to the guard any other way fails this test as it fails the build.
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc, '-p', project, '--noEmit', '--incremental', 'false', '--composite', 'false',
    '--types', 'node', '--typeRoots', ...typeRoots], { stdio: 'pipe' });
});

/**
 * The four places a value reaches the guard, called as the provider's modules call them, compiled and never run: each takes learned
 * values, and a string the value rules did not judge is no learned value, so the guard cannot learn it, nor be built from one, nor can a
 * learning read hand one over, nor the key unlocker.
 */
const LEARNING_CALLS = [
  "import { claudeCodeDeclaredSecret, type ClaudeCodeLearnedValue } from '../src/node/credentialVariables.js';",
  "import { createClaudeCodeCredentialGuard } from '../src/node/credentials.js';",
  "import { createClaudeCodeKeyUnlocker } from '../src/node/keyUnlocking.js';",
  "import type { ClaudeCodeLearningRead } from '../src/node/learning.js';",
  'declare const learned: readonly ClaudeCodeLearnedValue[];',
  "const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret('fake-declared-census-01')])!;",
  "const learn: Parameters<typeof createClaudeCodeKeyUnlocker>[0]['learn'] = () => undefined;",
  'guard.learn(learned); createClaudeCodeCredentialGuard(learned); learn(learned);',
  'export const reads: ClaudeCodeLearningRead = async () => learned;',
  "guard.learn(['fake-unjudged-census-01']);",
  "createClaudeCodeCredentialGuard(['fake-unjudged-census-02']);",
  "export const read: ClaudeCodeLearningRead = async () => ['fake-unjudged-census-03'];",
  "learn(['fake-unjudged-census-04']);",
];

/** The diagnostics of `source` compiled as a test file beside the provider's sources: each one's file, line and message. */
function compiled(source: string): { file?: string; line: number; text: string }[] {
  const directory = dirname(project);
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(join(directory, 'tsconfig.test.json'), ts.sys.readFile).config, ts.sys, directory);
  const options = { ...parsed.options, noEmit: true, types: ['node'], typeRoots };
  const file = join(directory, 'tests', 'learningCalls.census.ts');
  const canonical = (path: string) => (ts.sys.useCaseSensitiveFileNames ? path : path.toLowerCase());
  const host = ts.createCompilerHost(options);
  const [exists, read, sourceFile] = [host.fileExists.bind(host), host.readFile.bind(host), host.getSourceFile.bind(host)];
  host.fileExists = (path) => canonical(path) === canonical(file) || exists(path);
  host.readFile = (path) => (canonical(path) === canonical(file) ? source : read(path));
  host.getSourceFile = (path, language, ...rest) => (canonical(path) === canonical(file)
    ? ts.createSourceFile(path, source, language, true) : sourceFile(path, language, ...rest));
  return ts.getPreEmitDiagnostics(ts.createProgram([file], options, host)).map((diagnostic) => ({ file: diagnostic.file?.fileName,
    line: diagnostic.file ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start!).line + 1 : 0,
    text: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n') }));
}

test('census: the guard learns only values item 6\'s rules produced, a type only credentialVariables.ts makes, so the typecheck is the census', () => {
  const diagnostics = compiled(LEARNING_CALLS.join('\n'));
  const refused = LEARNING_CALLS.flatMap((line, index) => (line.includes('fake-unjudged') ? [index + 1] : []));
  assert.deepEqual([...new Set(diagnostics.map(({ line }) => line))], refused, JSON.stringify(diagnostics));
  assert.ok(diagnostics.every(({ file, text }) => file?.endsWith('learningCalls.census.ts') && /\bClaudeCodeLearnedValue\b/u.test(text)),
    JSON.stringify(diagnostics));
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret('fake-declared-census-01')])!;
  assert.ok(guard.protects('fake-declared-census-01'));
  // Making one elsewhere would take a cast to the type, which no other module has; the producers beyond the rules have their callers.
  const root = fileURLToPath(new URL('../src/node/', import.meta.url));
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts')).map((file) => relative(root, join(root, file)));
  const calling = (pattern: RegExp) => files.filter((file) => pattern.test(readFileSync(join(root, file), 'utf8'))).sort();
  assert.deepEqual(calling(/\bas (?:readonly )?ClaudeCode(?:LearnedValue|OpaqueValue)\b/u), ['credentialVariables.ts']);
  assert.deepEqual(calling(/\bclaudeCodeDeclaredSecret\(/u), ['credentialVariables.ts']);
  assert.deepEqual(calling(/\bclaudeCodeDeclaredValue\(/u), ['ambientReader.ts', 'credentialVariables.ts', 'environment.ts']);
  assert.deepEqual(calling(/\bclaudeCodeOpenedKey\(/u), ['credentialVariables.ts', 'keyUnlocking.ts']);
});
