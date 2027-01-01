import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

import { assertNodeTypes, nodeTypeRoots } from './support/nodeTypes.js';

const root = resolve('src/node');
const sdk = dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
const aliasFixture = resolve('tests/cleanup-owner-alias-fixture.ts');
const options = { ...parsed.options, types: ['node'], typeRoots: nodeTypeRoots };
const host = ts.createCompilerHost(options);
const readFile = host.readFile.bind(host);
host.readFile = (path) => path === aliasFixture ? `
  import type { ClaudeCodeControl } from '../src/node/session/sent.js';
  declare const control: ClaudeCodeControl;
  const { interrupt: sdkInterrupt } = control;
  const alias = sdkInterrupt;
  const { interrupt: localInterrupt } = { interrupt: () => undefined };
  const bound = { run: control.interrupt.bind(control) };
  const unbound = { run: control.interrupt };
  const shorthand = { sdkInterrupt };
  const { run: storedBound } = bound;
  const { sdkInterrupt: storedShorthand } = shorthand;
  const local = { run: localInterrupt.bind(undefined) };
  sdkInterrupt();
  alias();
  localInterrupt();
  bound.run();
  unbound.run();
  shorthand.sdkInterrupt();
  local.run();
  storedBound();
  storedShorthand();
` : readFile(path);
const program = ts.createProgram([...parsed.fileNames, aliasFixture], options, host);
const checker = program.getTypeChecker();

function propertyName(key: ts.Expression): string | undefined {
  if (ts.isStringLiteralLike(key)) return key.text;
  if (ts.isBinaryExpression(key) && key.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = propertyName(key.left);
    const right = propertyName(key.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

function referencedSymbol(expression: ts.Expression): ts.Symbol | undefined {
  for (;;) {
    if (ts.isNonNullExpression(expression) || ts.isParenthesizedExpression(expression)) {
      expression = expression.expression;
    } else if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression)
      && expression.expression.name.text === 'bind') {
      expression = expression.expression.expression;
    } else {
      break;
    }
  }
  const reflected = ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression)
    && expression.expression.name.text === 'get'
    && checker.getSymbolAtLocation(expression.expression.expression)?.name === 'Reflect' ? expression : undefined;
  const receiver = ts.isElementAccessExpression(expression) ? expression.expression : reflected?.arguments[0];
  const key = ts.isElementAccessExpression(expression) ? expression.argumentExpression : reflected?.arguments[1];
  const name = key && propertyName(key);
  if (receiver && name !== undefined) return checker.getPropertyOfType(checker.getTypeAtLocation(receiver), name);
  return checker.getSymbolAtLocation(expression);
}

/** Resolve imported, re-exported and local aliases, including a method stored on an object. */
function target(expression: ts.Expression): ts.Symbol | undefined {
  const visited = new Set<ts.Symbol>();
  let symbol = referencedSymbol(expression);
  while (symbol && !visited.has(symbol)) {
    visited.add(symbol);
    if (symbol.flags & ts.SymbolFlags.Alias) { symbol = checker.getAliasedSymbol(symbol); continue; }
    const value = symbol.valueDeclaration;
    if (value && ts.isBindingElement(value) && ts.isObjectBindingPattern(value.parent)) {
      const key = value.propertyName ?? value.name;
      const name = ts.isComputedPropertyName(key) ? propertyName(key.expression)
        : ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
      const source = name === undefined ? undefined : checker.getPropertyOfType(checker.getTypeAtLocation(value.parent), name);
      if (source && source !== symbol) {
        symbol = source;
        continue;
      }
    }
    if (value && ts.isShorthandPropertyAssignment(value)) {
      symbol = checker.getShorthandAssignmentValueSymbol(value);
      continue;
    }
    if (value && (ts.isVariableDeclaration(value) || ts.isPropertyAssignment(value) || ts.isPropertyDeclaration(value)) && value.initializer) {
      const reference = referencedSymbol(value.initializer);
      if (reference) {
        symbol = reference;
        continue;
      }
    }
    break;
  }
  return symbol;
}

function callTarget(call: ts.CallExpression): ts.Symbol | undefined {
  return target(call.expression);
}

function enclosing(node: ts.Node): string {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at) || ts.isPropertyAssignment(at) || ts.isVariableDeclaration(at)) {
      if (at.name) return at.name.getText();
    }
  }
  return '';
}

// Use the actual method signatures exported by each factory, including forwarded runtime ports.
function methodDeclarations(file: string, factory: string, methods: string[]) {
  const source = program.getSourceFile(resolve(root, file))!;
  const definition = source.statements.filter(ts.isFunctionDeclaration).find((node) => node.name?.text === factory)!;
  const api = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(definition)!);
  return methods.flatMap((name) => {
    const member = checker.getPropertyOfType(api, name)!;
    return checker.getTypeOfSymbolAtLocation(member, definition).getCallSignatures().map((signature) => signature.declaration);
  });
}
const dispatchMethods = new Set([
  ...methodDeclarations('session/sent.ts', 'createClaudeCodeSender', ['send', 'input', 'stop']),
  ...methodDeclarations('session/runtime.ts', 'createClaudeCodeRuntime', ['owned']),
]);

const senderDispatchMethods = new Set(methodDeclarations('session/sent.ts', 'createClaudeCodeSender', ['send', 'stop', 'input', 'retry']));
const forwardedStopMethods = new Set(methodDeclarations('session/runtime.ts', 'createClaudeCodeRuntime', ['stop']));
const writeOwner = program.getSourceFile(resolve(root, 'session/callerWait.ts'))!.statements
  .filter(ts.isTypeAliasDeclaration).find((node) => node.name.text === 'ClaudeCodeWriteOwner')!;
const ownerType = checker.getTypeAtLocation(writeOwner);

function hasWriteOwner(expression: ts.Expression | undefined): boolean {
  if (!expression || expression.kind === ts.SyntaxKind.NullKeyword) return false;
  const type = checker.getTypeAtLocation(expression);
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never | ts.TypeFlags.Unknown)) return false;
  const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
  return element !== undefined && (element.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never)) === 0 && checker.isTypeAssignableTo(element, ownerType);
}

/** An SDK mutation's own promise must be the callback's return, including either arm of an optional native overload. */
function returnsMutation(call: ts.CallExpression): boolean {
  let expression: ts.Node = call;
  while (ts.isParenthesizedExpression(expression.parent) || ts.isAsExpression(expression.parent) || ts.isConditionalExpression(expression.parent)) {
    expression = expression.parent;
  }
  const arrow = expression.parent;
  if (!ts.isArrowFunction(arrow) || arrow.body !== expression || !ts.isCallExpression(arrow.parent)) return false;
  const declaration = checker.getResolvedSignature(arrow.parent)?.declaration;
  return declaration !== undefined && dispatchMethods.has(declaration);
}

test('the sender census identifies SDK controls called through destructuring and object properties', () => {
  const source = program.getSourceFile(aliasFixture);
  assert.ok(source);
  const calls = source.statements.filter(ts.isExpressionStatement).map(({ expression }) => expression).filter(ts.isCallExpression);
  assert.deepEqual(calls.map((call) => {
    const symbol = callTarget(call);
    const declaration = symbol?.valueDeclaration ?? checker.getResolvedSignature(call)?.declaration;
    const origin = declaration?.getSourceFile().fileName ?? '';
    return [symbol?.name, origin.startsWith(sdk + '/') || origin.endsWith('/sdk/contracts.ts'), returnsMutation(call)];
  }), [
    ['interrupt', true, false], ['interrupt', true, false], ['interrupt', false, false],
    ['interrupt', true, false], ['interrupt', true, false], ['interrupt', true, false], ['interrupt', false, false],
    ['interrupt', true, false], ['interrupt', true, false],
  ]);
});

test('census resolves cleanup owners, listener invocations, platform calls and Claude SDK writes by symbol', () => {
  assertNodeTypes(program);
  const owners: string[] = [];
  const listeners: string[] = [];
  const deadlines: string[] = [];
  const mutations = new Set<string>();
  const controls = new Set(['setModel', 'applyFlagSettings', 'setPermissionMode', 'interrupt', 'stopTask', 'cancelAsyncMessage']);
  for (const file of program.getSourceFiles()) {
    if (!file.fileName.startsWith(root + '/')) continue;
    const path = relative(root, file.fileName);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const symbol = callTarget(node);
        const declaration = checker.getResolvedSignature(node)?.declaration;
        const origin = (symbol?.valueDeclaration ?? declaration)?.getSourceFile().fileName ?? '';
        const name = symbol?.name;
        const site = path + ' ' + enclosing(node);
        if (origin.startsWith(sdk + '/') && (name === 'query' || name === 'startup')) {
          assert.equal(path, 'session/native.ts', site + ' acquires a native Claude query outside the connection');
        }
        if (name === 'push' && origin.endsWith('/sdk/inputQueue.ts')) {
          assert.ok(returnsMutation(node), site + ' must hand its input to the sender');
        }
        if (name === 'createClaudeCodeCleanupOwner') owners.push(path);
        if (name === 'armClaudeCodeCleanupDeadline') deadlines.push(site);
        if (name === 'signalClosing' || (['begin', 'began'].includes(name ?? '') && ['/session/cleanup.ts', '/session/closeCycle.ts', '/session/disposal.ts'].some((suffix) => origin.endsWith(suffix)))) listeners.push(site);
        if (['session/closeCycle.ts', 'session/disposal.ts', 'session/cleanup.ts'].includes(path)
          && ['setTimeout', 'setInterval', 'abort', 'fetch', 'timeout', 'dispatchEvent', 'addEventListener'].includes(name ?? '')) {
          assert.equal(path + '/' + name, 'session/cleanup.ts/setTimeout', site);
          deadlines.push(site);
        }
        if (name && controls.has(name) && (origin.startsWith(sdk + '/') || origin.endsWith('/sdk/contracts.ts'))) {
          assert.ok(returnsMutation(node), site + ' must return Claude’s ' + name + ' promise to the sender');
          mutations.add(name);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  assert.deepEqual(owners.sort(), ['session/closeCycle.ts', 'session/disposal.ts']);
  assert.deepEqual(listeners.sort(), ['session/cleanup.ts enter', 'session/disposal.ts begin', 'session/runtime.ts began']);
  assert.deepEqual(deadlines.sort(), ['session/cleanup.ts timer', 'session/cleanup.ts wait']);
  assert.deepEqual([...mutations].sort(), [...controls].sort());
});

test('each sender returns the tracked promise registered with the ledger', () => {
  const file = program.getSourceFile(resolve(root, 'session/sent.ts'))!;
  const receipts: string[] = [];
  function inspect(node: ts.Node): void {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && node.body) {
      const name = node.name.getText();
      const returned = node.body.statements.findLast(ts.isReturnStatement)?.expression;
      if (name === 'sendClaudeCodeWrite') {
        let registered: ts.Expression | undefined;
        function ledgerCall(child: ts.Node): void {
          if (ts.isCallExpression(child) && target(child.expression)?.name === 'owe') registered = child.arguments[1];
          ts.forEachChild(child, ledgerCall);
        }
        ledgerCall(node.body);
        assert.ok(registered && returned && ts.isPropertyAccessExpression(registered) && ts.isPropertyAccessExpression(returned)
          && registered.name.text === 'promise' && returned.name.text === 'promise'
          && target(registered.expression) === target(returned.expression));
        receipts.push(name);
      } else if (name === 'track') {
        const tracked = returned && target(returned)?.valueDeclaration;
        assert.ok(tracked && ts.isVariableDeclaration(tracked) && tracked.initializer
          && ts.isCallExpression(tracked.initializer) && target(tracked.initializer.expression)?.name === 'sendClaudeCodeWrite');
        receipts.push(name);
      } else if (name === 'send' || name === 'input') {
        assert.ok(returned && ts.isCallExpression(returned) && target(returned.expression)?.name === 'track', name);
        receipts.push(name);
      } else if (name === 'stop') {
        const declaration = returned && target(returned)?.valueDeclaration;
        assert.ok(declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
          && ts.isCallExpression(declaration.initializer) && target(declaration.initializer.expression)?.name === 'send');
        receipts.push(name);
      }
    }
    ts.forEachChild(node, inspect);
  }
  inspect(file);
  assert.deepEqual(receipts.sort(), ['input', 'send', 'sendClaudeCodeWrite', 'stop', 'track']);
});

test('each native sender registers with its operation and each CLI command registers before dispatch', () => {
  const found = new Map<string, number>();
  for (const file of program.getSourceFiles().filter((entry) => entry.fileName.startsWith(root + '/'))) {
    const path = relative(root, file.fileName);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const signature = checker.getResolvedSignature(node)?.declaration;
        if (signature && (senderDispatchMethods.has(signature) || forwardedStopMethods.has(signature))) {
          assert.ok(hasWriteOwner(node.arguments[0]), path + ' has a sender without application ownership');
          const operation = node.arguments[1];
          if (operation && ts.isStringLiteral(operation)) {
            found.set(operation.text, (found.get(operation.text) ?? 0) + 1);
            if (operation.text === 'interrupt') {
              const owners = node.arguments[0];
              const dispatch = node.parent;
              assert.ok(owners && ts.isArrayLiteralExpression(owners) && ts.isArrowFunction(dispatch)
                && owners.elements.some((owner) => dispatch.parameters.some((parameter) => target(owner)?.valueDeclaration === parameter)),
              path + ' must pass the interrupt caller owner to the sender');
            }
          }
        }
        if (target(node.expression)?.name === 'sendClaudeCodeWrite') {
          const callback = node.arguments[1];
          assert.ok(callback && ts.isArrowFunction(callback) && ts.isBlock(callback.body));
          const first = callback.body.statements[0];
          assert.ok(first && ts.isExpressionStatement(first) && ts.isCallExpression(first.expression));
          assert.equal(target(first.expression.expression)?.name, 'ownClaudeCodeReceipt', path);
          assert.ok(hasWriteOwner(first.expression.arguments[0]), path + ' has a CLI or SDK write without an owner');
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  assert.deepEqual([...found.entries()].sort(), [['interrupt', 1], ['stop_task', 1], ['withdraw', 1]]);
});

function enclosingFunction(node: ts.Node): string | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) return current.name?.getText();
    if (ts.isArrowFunction(current) && (ts.isPropertyAssignment(current.parent) || ts.isVariableDeclaration(current.parent))) {
      return current.parent.name.getText();
    }
  }
  return undefined;
}

test('the lifecycle entry points use the common public waiter and callback invoker', () => {
  const waits: string[] = [];
  const callbacks = new Set<string>();
  const loginSource = program.getSourceFile(resolve(root, 'authentication/loginFlow.ts'))!;
  const startLogin = loginSource.statements.filter(ts.isFunctionDeclaration).find((fn) => fn.name?.text === 'startClaudeCodeLogin')!;
  const loginChanged = checker.getPropertyOfType(checker.getTypeAtLocation(startLogin.parameters[0]!), 'onChanged');
  assert.ok(loginChanged);
  const loginCallers: string[] = [];
  const stderrSource = program.getSourceFile(resolve(root, 'diagnostics.ts'))!;
  const reporter = stderrSource.statements.filter(ts.isFunctionDeclaration)
    .find((entry) => entry.name?.text === 'createClaudeCodeProcessReporter')!;
  const stderr = checker.getPropertyOfType(checker.getTypeAtLocation(reporter.parameters[0]!), 'stderr');
  assert.ok(stderr);
  const stderrCallbacks: string[] = [];
  for (const file of program.getSourceFiles().filter((entry) => entry.fileName.startsWith(root + '/'))) {
    const path = relative(root, file.fileName);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && target(node.expression)?.name === 'waitForClaudeCodeCaller') {
        const promise = node.arguments[0]!;
        const source = ts.isCallExpression(promise) ? promise.expression : promise;
        waits.push(`${path} ${enclosingFunction(node)}: ${source.getText()}`);
      }
      // The login flow receives a guarded notifier. Check its wiring separately from the raw callback.
      if (ts.isCallExpression(node) && callTarget(node)?.valueDeclaration === startLogin) {
        const options = node.arguments[0]!;
        const field = checker.getPropertyOfType(checker.getTypeAtLocation(options), 'onChanged')?.valueDeclaration;
        assert.ok(field && ts.isPropertyAssignment(field));
        const wrapper = target(field.initializer)?.valueDeclaration;
        assert.ok(wrapper && ts.isVariableDeclaration(wrapper) && wrapper.initializer && ts.isArrowFunction(wrapper.initializer));
        const call = wrapper.initializer.body;
        assert.ok(ts.isCallExpression(call) && callTarget(call)?.name === 'invokeClaudeCodeCallback', path);
        const callback = call.arguments[1];
        assert.ok(callback && ts.isPropertyAccessExpression(callback) && callback.name.text === 'onChanged', path);
        loginCallers.push(path);
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'onChanged' && target(node) === loginChanged) {
        assert.ok(ts.isCallExpression(node.parent) && node.parent.expression === node && enclosingFunction(node) === 'startClaudeCodeLogin', path);
        callbacks.add(path + ' ' + node.name.text);
      } else if (ts.isPropertyAccessExpression(node) && ['onBindingCreated', 'onProviderExecutionStarted', 'onOutput', 'onChanged'].includes(node.name.text)) {
        assert.ok(ts.isCallExpression(node.parent) && node.parent.arguments.some((argument) => argument === node), path);
        assert.ok(['invokeClaudeCodeCallback', 'observe'].includes(target(node.parent.expression)?.name ?? ''), path);
        callbacks.add(path + ' ' + node.name.text);
      }
      if (file === stderrSource && (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && target(node) === stderr) {
        const parent = node.parent;
        // The original alias and its type/sentinel checks do not pass the callback anywhere.
        if (ts.isVariableDeclaration(parent) && (parent.name === node || ts.isPropertyAccessExpression(node))) return;
        if ((ts.isPropertyAccessExpression(parent) || ts.isPropertySignature(parent)) && parent.name === node) return;
        if (ts.isTypeOfExpression(parent) || (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
          && ts.isStringLiteral(parent.right) && parent.right.text === 'inherit')) return;
        assert.ok(ts.isCallExpression(parent) && parent.arguments[1] === node
          && target(parent.expression)?.name === 'invokeClaudeCodeCallback', `${path}: stderr bypasses the callback invoker`);
        stderrCallbacks.push(enclosingFunction(node) ?? '');
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  assert.deepEqual(waits.sort(), [
    'authentication/index.ts listMethods: pending',
    'authentication/index.ts readStatus: receipt',
    'authentication/loginDelivery.ts cancel: finished.promise',
    'authentication/loginDelivery.ts cancelEndedClaudeCodeLogin: Promise.resolve',
    'authentication/loginDelivery.ts next: finished.promise',
    'authentication/loginDelivery.ts next: ready.promise',
    'authentication/signOut.ts run: existing.receipt',
    'authentication/signOut.ts run: receipt',
    'driver.ts dispose: dispose',
    'driver.ts listConfiguration: pending',
    'driver.ts open: opened',
    'driver.ts probe: pending.promise',
    'ports/compaction.ts invokeOperation: settle',
    'ports/compaction.ts listOperations: sessionCommands',
    'ports/compaction.ts output: handing',
    'ports/contextUsage.ts next: reader.next',
    'ports/contextUsage.ts next: sampler.outputs',
    'ports/nativeQuery.ts run: input.loadSdk',
    'ports/nativeQuery.ts run: read',
    'readiness.ts createClaudeCodeReadinessCheck: Promise.all',
    'session/cleanup.ts call: work',
    'session/native.ts abortable: promise',
    'session/runtime.ts enter: Promise.resolve',
    'session/runtime.ts enter: claudeCodeUserMessage',
    'session/runtime.ts enter: planned',
    'session/runtime.ts enter: withinClose',
    'session/runtime.ts interrupt: wait',
    'session/runtime.ts next: entered.then',
    'session/runtime.ts owned: wait',
    'session/runtime.ts resolveRequest: Promise.resolve',
    'session/runtime.ts selectMode: applied',
    'session/runtime.ts steer: claudeCodeUserMessage',
    'session/runtime.ts steer: confirmed',
    'session/runtime.ts confirmPlan: core.modes.confirmed',
    'session/subagentStop.ts stopClaudeCodeSubagent: Promise.resolve',
    'session/subagentStop.ts stopClaudeCodeSubagent: wait',
  ].sort());
  assert.deepEqual(loginCallers, ['authentication/index.ts']);
  assert.deepEqual(stderrCallbacks.sort(), ['createClaudeCodeProcessReporter', 'onStderr']);
  assert.deepEqual([...callbacks].sort(), [
    'authentication/index.ts onChanged',
    'authentication/loginFlow.ts onChanged',
    'ports/compaction.ts onOutput',
    'ports/compaction.ts onProviderExecutionStarted',
    'session/open.ts onBindingCreated',
    'session/ports.ts onProviderExecutionStarted',
    'session/runtime.ts onProviderExecutionStarted',
  ]);
});

test('the status and sign-out commands resolve their own ledger receipts', () => {
  const senderFile = program.getSourceFile(resolve(root, 'session/sent.ts'))!;
  const sender = senderFile.statements.filter(ts.isFunctionDeclaration).find((fn) => fn.name?.text === 'sendClaudeCodeWrite')!;
  for (const [file, name, action] of [
    ['authentication/index.ts', 'auth_status', 'observeClaudeCodeAccount'],
    ['authentication/signOut.ts', 'sign_out', 'dispatch'],
  ]) {
    const source = program.getSourceFile(resolve(root, file!))!;
    let count = 0;
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && target(node.expression)?.name === action) {
        count++;
        const resolveReceipt = node.parent;
        assert.ok(ts.isCallExpression(resolveReceipt) && resolveReceipt.arguments[0] === node);
        const callback = resolveReceipt.parent.parent.parent;
        assert.ok(ts.isArrowFunction(callback) && ts.isBlock(callback.body));
        const parameter = callback.parameters[0]?.name;
        assert.ok(parameter && ts.isObjectBindingPattern(parameter));
        const resolver = parameter.elements.find((element) => (element.propertyName ?? element.name).getText() === 'resolve');
        assert.ok(resolver && referencedSymbol(resolveReceipt.expression)?.valueDeclaration === resolver);
        const write = callback.parent;
        assert.ok(ts.isCallExpression(write) && write.arguments[1] === callback
          && checker.getResolvedSignature(write)?.declaration === sender && write.arguments[0]?.getText() === `'${name}'`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    assert.equal(count, 1, name);
  }
});
