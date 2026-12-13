// ------------------------------------------------------------------------------------------------
//                nativeBoundary.test.ts - Exclusive entry points for native Grok behavior
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../src/node/', import.meta.url));
const OWNERS: Readonly<Record<string, readonly string[]>> = {
  probeGrokBuildAccount: ['authentication/ownership.ts'],
  startAuthenticationCommand: ['authentication/ownership.ts', 'authentication/state.ts', 'processProbe.ts'],
  startGrokBuildProcess: ['diagnostics.ts'],
  emitGrokBuildDiagnostic: ['diagnostics.ts', 'unknownMessages.ts'],
  createAcpClient: ['unknownMessages.ts'],
  publishGrokBuildOutput: ['turnPublication.ts', 'effortOmissions.ts'],
};
const DISPLAY_SLOTS = new Set(['actionSummary', 'commandSummary', 'delta', 'description', 'label', 'message', 'name',
  'objective', 'prompt', 'querySummary', 'shown', 'shownDescription', 'serverName', 'summary', 'text', 'title', 'toolName']);
const RAW_TEXT = /^(?:block\.text|content\.text|entry\.content|error\.remoteMessage|input\.(?:command|skill|plugin|server)\.(?:description|name|version)|kept|meta\.label|model\.(?:description|name)|option\.(?:description|label|name|nativeLabel)|permission\.toolCall\.title|update\.(?:title|description|subagent_type)|nativeMarkdown)$/u;
const DISPLAY_MAPPERS = /^(?:mapper[^/]*|turnErrors|collaboration|effectiveSettings|configurationCatalog|sessionSettings|effortOmissions|environment\/(?:mapping|catalogs))\.ts$/u;
const DISPLAY_PROJECTIONS = new Set(['displayText', 'safeText', 'memberText', 'grokBuildEnvironmentText']);

function boundaryViolations(path: string, code: string): string[] {
  const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const violations = new Set<string>();
  const identifiers = new Map<string, ts.VariableDeclaration[]>();
  const acpOperations = new Set<string>();
  const nativeTextBindings = new Map<string, ts.BindingElement>();
  const standardFactories = new Set(['createAcpStandardSessionOperations']);
  const add = (rule: string, node: ts.Node) => violations.add(`${rule}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
  function visit(node: ts.Node, apply: (node: ts.Node) => void) {
    apply(node);
    ts.forEachChild(node, (child) => visit(child, apply));
  }
  visit(file, (node) => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'createAcpStandardSessionOperations') {
      standardFactories.add(node.name.text);
    }
  });
  const inspectStandard = (node: ts.Expression): boolean => ts.isCallExpression(node)
    ? standardFactories.has(node.expression.getText(file)) : acpOperations.has(node.getText(file));
  visit(file, (node) => {
    if (!ts.isVariableDeclaration(node) || !node.initializer) return;
    if (ts.isIdentifier(node.name)) {
      const declarations = identifiers.get(node.name.text) ?? [];
      declarations.push(node);
      identifiers.set(node.name.text, declarations);
      if (inspectStandard(node.initializer)) acpOperations.add(node.name.text);
      return;
    }
    if (!ts.isObjectBindingPattern(node.name)) return;
    for (const binding of node.name.elements) {
      const name = (binding.propertyName ?? binding.name).getText(file).replaceAll(/['"]/gu, '');
      if (name === 'abort' && node.initializer.getText(file) === 'attempt') add('unownedLoginCancel', binding);
      if (name === 'onOutput' && path === 'interactionOperations.ts') add('unpublishedOperation', binding);
    }
    if (inspectStandard(node.initializer)) {
      for (const binding of node.name.elements) {
        const member = (binding.propertyName ?? binding.name).getText(file).replaceAll(/['"]/gu, '');
        if (member === 'cancel' && path !== 'turnTeardown.ts') add('nativeCancel', binding);
        if (member === 'prompt' && path !== 'nativeRuntime.ts') add('unreportedPrompt', binding);
      }
    }
    if (/^record\(option\)$/u.test(node.initializer.getText(file))) {
      for (const binding of node.name.elements) {
        if (['description', 'label'].includes((binding.propertyName ?? binding.name).getText(file))) {
          nativeTextBindings.set(binding.name.getText(file), binding);
        }
      }
    }
  });
  function rawAt(node: ts.Node, seen = new Set<string>()): boolean {
    if (ts.isCallExpression(node) && DISPLAY_PROJECTIONS.has(node.expression.getText(file))) return false;
    if (RAW_TEXT.test(node.getText(file))) return true;
    if (ts.isPropertyAccessExpression(node) && ['shown', 'shownDescription'].includes(node.name.text)) return false;
    if (ts.isPropertyAccessExpression(node)) return rawAt(node.expression, seen);
    if (ts.isIdentifier(node)) {
      const binding = nativeTextBindings.get(node.text);
      if (binding) {
        let scope: ts.Node = binding;
        while (scope.parent && !ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
        if (scope.pos <= node.pos && scope.end >= node.end) return true;
      }
    }
    if (ts.isConditionalExpression(node)) return rawAt(node.whenTrue, seen) || rawAt(node.whenFalse, seen);
    if (ts.isIdentifier(node)) {
      const name = node.text;
      const declaration = identifiers.get(name)?.filter((candidate) => {
        let scope: ts.Node = candidate.parent;
        while (scope.parent && !ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
        return scope.pos <= node.pos && scope.end >= node.end && candidate.pos < node.pos;
      }).at(-1);
      if (declaration?.initializer && !seen.has(name)) return rawAt(declaration.initializer, new Set([...seen, name]));
    }
    return ts.forEachChild(node, (child) => rawAt(child, seen) || undefined) === true;
  }
  visit(file, (node) => {
    if (ts.isImportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly) {
      const imported = (node.propertyName ?? node.name).text;
      if (OWNERS[imported] && !OWNERS[imported].includes(path)) add(imported, node);
    }
    if (ts.isExportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly) {
      const exported = (node.propertyName ?? node.name).text;
      if (OWNERS[exported] && !OWNERS[exported].includes(path)) add(exported, node);
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      const from = node.moduleSpecifier.text;
      if (from === 'node:child_process' && !['nativeProcess.ts', 'processGroup.ts'].includes(path)) add('unownedProcess', node);
      if (node.importClause?.namedBindings && ts.isNamespaceImport(node.importClause.namedBindings)
        && (from === '@agen-ai/acp-transport' || /\/(?:nativeProcess|publication|diagnostics|state|command)\.js$/u.test(from))) {
        add('uncheckedNativeNamespace', node);
      }
    }
    if (ts.isStringLiteralLike(node) && node.text === 'session/cancel' && path !== 'turnTeardown.ts') add('nativeCancel', node);
    if (ts.isStringLiteralLike(node) && node.text === 'session/prompt' && path !== 'nativeRuntime.ts') add('unreportedPrompt', node);
    if (ts.isStringLiteralLike(node) && node.text === 'session/set_mode' && path !== 'nativeRuntime.ts') add('unownedModeSetter', node);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = ts.isPropertyAccessExpression(node) ? node.name.text : node.argumentExpression.getText(file).replaceAll(/['"]/gu, '');
      if (inspectStandard(node.expression)) {
        if (name === 'cancel' && path !== 'turnTeardown.ts') add('nativeCancel', node);
        if (name === 'prompt' && path !== 'nativeRuntime.ts') add('unreportedPrompt', node);
      }
      if (name === 'abort' && node.expression.getText(file) === 'attempt') add('unownedLoginCancel', node);
      if (name === 'onDiagnostic' && ts.isCallExpression(node.parent) && node.parent.expression === node
        && path !== 'diagnostics.ts') add('unprotectedDiagnostic', node);
      if (name === 'onOutput' && path === 'interactionOperations.ts') {
        const call = node.parent;
        if (!ts.isCallExpression(call) || call.arguments[0] !== node || !ts.isPropertyAccessExpression(call.expression)
          || call.expression.name.text !== 'observe' || !ts.isIdentifier(call.expression.expression)
          || !identifiers.get(call.expression.expression.text)?.some(({ initializer }) =>
            initializer && ts.isCallExpression(initializer) && initializer.expression.getText(file) === 'createGrokBuildTurnPublication')) {
          add('unpublishedOperation', node);
        }
      }
    }
    if (path === 'turnRunner.ts' && ts.isReturnStatement(node)) {
      let owner: ts.Node = node;
      while (owner.parent && !ts.isFunctionLike(owner)) owner = owner.parent;
      if (!ts.isFunctionDeclaration(owner) || owner.name?.text !== 'runGrokBuildTurn') return;
      const output = node.expression;
      if (!output || !ts.isCallExpression(output) || !ts.isPropertyAccessExpression(output.expression)
        || output.expression.name.text !== 'stream' || !ts.isIdentifier(output.expression.expression)
        || !identifiers.get(output.expression.expression.text)?.some(({ initializer }) =>
          initializer && ts.isCallExpression(initializer) && initializer.expression.getText(file) === 'createGrokBuildTurnPublication')) {
        add('unpublishedTurn', node);
      }
    }
    if (path !== 'authentication/ownership.ts' && ts.isArrayLiteralExpression(node)
      && node.elements.some((argument) => ts.isStringLiteralLike(argument) && ['login', 'logout'].includes(argument.text))) {
      add('accountCommand', node);
    }
    if (!DISPLAY_MAPPERS.test(path)) return;
    if (ts.isPropertyAssignment(node) && DISPLAY_SLOTS.has(node.name.getText(file)) && rawAt(node.initializer)) add('rawDisplay', node);
    if (ts.isShorthandPropertyAssignment(node) && DISPLAY_SLOTS.has(node.name.text) && rawAt(node.name)) add('rawDisplay', node);
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'displayText' && node.arguments[0]
      && /\.(?:normalize|trim|trimEnd|trimStart|replace|toLowerCase|toUpperCase)\(/u.test(node.arguments[0].getText(file))) add('normalizedDisplay', node);
  });
  return [...violations];
}

test('Grok native effect and text publishers stay behind their owner modules', () => {
  const files = readdirSync(root, { recursive: true, withFileTypes: true });
  const violations = files.filter((entry) => entry.isFile() && entry.name.endsWith('.ts')).flatMap((entry) => {
    const path = join(entry.parentPath, entry.name);
    const name = relative(root, path);
    return boundaryViolations(name, readFileSync(path, 'utf8')).map((violation) => `${name}:${violation}`);
  });
  assert.deepEqual(violations, []);
});

const BYPASS = [
  ['unknownMessages.ts', 'options.onDiagnostic?.({ harnessLogs: paths });', 'unprotectedDiagnostic'],
  ['authentication/index.ts', "import { probeGrokBuildAccount as read } from './state.js';", 'probeGrokBuildAccount'],
  ['authentication/index.ts', "startAuthenticationCommand(options, ['logout'], signal);", 'accountCommand'],
  ['sessionPorts.ts', "const standard = createAcpStandardSessionOperations(client); await standard['cancel'](params);", 'nativeCancel'],
  ['sessionPorts.ts', "import { publishGrokBuildOutput as send } from './publication.js';", 'publishGrokBuildOutput'],
  ['mapperInteractions.ts', 'const { label: rawLabel } = record(option); return { label: rawLabel };', 'rawDisplay'],
  ['turnRunner.ts', 'export function runGrokBuildTurn() { return runTurn(command, dependencies); }', 'unpublishedTurn'],
  ['turnRunner.ts', 'function runGrokBuildTurn() { const q = createGrokBuildTurnPublication(); if (fast) return runTurn(cmd); return q.stream(runTurn(cmd)); }', 'unpublishedTurn'],
  ['sessionPorts.ts', 'const wire = createAcpStandardSessionOperations(client); const { cancel: stop } = wire;', 'nativeCancel'],
  ['turnInitialization.ts', 'const wire = createAcpStandardSessionOperations(client); return wire.prompt(command);', 'unreportedPrompt'],
  ['turnInitialization.ts', "return client.request('session/prompt', params);", 'unreportedPrompt'],
  ['turnInitialization.ts', "return client.request('session/set_mode', params);", 'unownedModeSetter'],
  ['authentication/index.ts', 'attempt.abort(reason);', 'unownedLoginCancel'],
  ['authentication/index.ts', 'const stop = attempt.abort; stop(reason);', 'unownedLoginCancel'],
  ['authentication/index.ts', 'const { abort: stop } = attempt; stop(reason);', 'unownedLoginCancel'],
  ['interactionOperations.ts', 'await input.onOutput?.(output);', 'unpublishedOperation'],
  ['interactionOperations.ts', 'const { onOutput: emit } = input; await emit?.(output);', 'unpublishedOperation'],
  ['mapperFuture.ts', 'const shown = block.text; publish({ delta: shown });', 'rawDisplay'],
  ['mapperTools.ts', "publish({ title: displayText(update.title.trim(), 'title') });", 'normalizedDisplay'],
  ['connection.ts', "import { startGrokBuildProcess } from './nativeProcess.js';", 'startGrokBuildProcess'],
  ['connection.ts', "import { createAcpClient } from '@agen-ai/acp-transport';", 'createAcpClient'],
  ['connection.ts', "import * as wire from '@agen-ai/acp-transport';", 'uncheckedNativeNamespace'],
  ['connection.ts', "import { spawn } from 'node:child_process';", 'unownedProcess'],
  ['connection.ts', "export { createAcpClient } from '@agen-ai/acp-transport';", 'createAcpClient'],
] as const;

for (const [path, source, rule] of BYPASS) {
  test(`the Grok native census detects a ${rule} bypass in ${path}`, () => {
    assert.deepEqual(boundaryViolations(path, source), [`${rule}:1`]);
  });
}
