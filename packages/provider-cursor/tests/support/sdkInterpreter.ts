// ------------------------------------------------------------------------------------------------
//                sdkInterpreter.ts - Follow a few SDK functions through their syntax tree, never loading SDK code
// ------------------------------------------------------------------------------------------------

import ts from 'typescript';

// The SDK's code is read, never loaded: this walks one function's syntax tree over a closed set of
// statements, operators and built-ins (arrays, Set, URL, Object.entries and a few string methods),
// so a pin follows the function's real state. The entry function's `this` and the host functions it
// may call are the test's own stubs. Any other construct throws, so a rewritten function is re-read
// rather than passed.
class Unsupported extends Error {}
const unsupported = (node: ts.Node): never => {
  throw new Unsupported('unrecognized SDK code: ' + node.getText().slice(0, 160));
};

class Scope {
  readonly values = new Map<string, unknown>();
  // A function's own scope, with its `this` when the test supplies one.
  self?: { value: unknown };
  constructor(readonly parent?: Scope, readonly body = false) {}
  find(name: string): Scope | undefined {
    for (let scope: Scope | undefined = this; scope; scope = scope.parent) if (scope.values.has(name)) return scope;
    return undefined;
  }
}

type Signal = { kind: 'return'; value: unknown } | { kind: 'continue' } | undefined;
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const urlFields = new Set(['hash', 'host', 'hostname', 'href', 'origin', 'password', 'pathname', 'port', 'protocol', 'search', 'username']);
const stringMethods = new Set(['endsWith', 'includes', 'slice', 'startsWith', 'toLowerCase', 'toString', 'toUpperCase', 'trim']);
const entries = Symbol('Object.entries');

type Context = { readonly self?: unknown; readonly stubs?: ReadonlySet<unknown> };
export function sdkFunction(fn: ts.FunctionLikeDeclaration, functions: (name: string) => ts.FunctionDeclaration | undefined,
  { self, stubs = new Set() }: Context = {}) {
  function call(target: ts.FunctionLikeDeclaration, args: readonly unknown[], outer?: Scope, bound?: { value: unknown }) {
    const scope = new Scope(outer, true);
    scope.self = bound;
    target.parameters.forEach((parameter, index) => {
      if (!ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken) unsupported(parameter);
      scope.values.set((parameter.name as ts.Identifier).text, args[index]);
    });
    if (!target.body || !ts.isBlock(target.body)) return unsupported(target);
    const signal = block(target.body.statements, scope);
    return signal?.kind === 'return' ? signal.value : undefined;
  }
  function block(statements: readonly ts.Statement[], outer: Scope): Signal {
    const scope = new Scope(outer);
    for (const node of statements) {
      const signal = statement(node, scope);
      if (signal) return signal;
    }
    return undefined;
  }
  function declare(name: ts.BindingName, value: unknown, scope: Scope) {
    if (ts.isIdentifier(name)) scope.values.set(name.text, value);
    else if (ts.isArrayBindingPattern(name) && Array.isArray(value)) name.elements.forEach((element, index) => {
      if (!ts.isBindingElement(element) || element.dotDotDotToken || element.initializer) unsupported(element);
      declare((element as ts.BindingElement).name, value[index], scope);
    });
    else unsupported(name);
  }
  function statement(node: ts.Statement, scope: Scope): Signal {
    if (ts.isBlock(node)) return block(node.statements, scope);
    if (ts.isVariableStatement(node)) {
      for (const { name, initializer } of node.declarationList.declarations) declare(name, initializer && expression(initializer, scope), scope);
      return undefined;
    }
    if (ts.isExpressionStatement(node)) return void expression(node.expression, scope);
    if (ts.isIfStatement(node)) {
      if (expression(node.expression, scope)) return statement(node.thenStatement, new Scope(scope));
      return node.elseStatement ? statement(node.elseStatement, new Scope(scope)) : undefined;
    }
    if (ts.isReturnStatement(node)) return { kind: 'return', value: node.expression && expression(node.expression, scope) };
    if (ts.isContinueStatement(node) && !node.label) return { kind: 'continue' };
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer) && node.initializer.declarations.length === 1) {
      const items = expression(node.expression, scope);
      if (!Array.isArray(items)) return unsupported(node.expression);
      for (const item of items) {
        const iteration = new Scope(scope);
        declare(node.initializer.declarations[0]!.name, item, iteration);
        const signal = statement(node.statement, iteration);
        if (signal?.kind === 'return') return signal;
      }
      return undefined;
    }
    if (ts.isTryStatement(node) && node.catchClause && !node.finallyBlock) {
      try { return block(node.tryBlock.statements, scope); } catch (error) {
        if (error instanceof Unsupported) throw error;
        const caught = new Scope(scope);
        if (node.catchClause.variableDeclaration) declare(node.catchClause.variableDeclaration.name, error, caught);
        return block(node.catchClause.block.statements, caught);
      }
    }
    return unsupported(node);
  }
  function property(target: unknown, name: string, node: ts.Node) {
    if ((typeof target === 'string' || Array.isArray(target)) && name === 'length') return target.length;
    if (target instanceof URL && urlFields.has(name)) return target[name as keyof URL];
    if (plain(target)) return Object.hasOwn(target, name) ? target[name] : undefined;
    return unsupported(node);
  }
  function method(target: unknown, name: string, args: unknown[], node: ts.Node): unknown {
    if (target === entries && name === 'entries' && plain(args[0])) return Object.entries(args[0]);
    if (typeof target === 'string' && stringMethods.has(name)) {
      return (String.prototype[name as 'slice'] as (...values: unknown[]) => unknown).apply(target, args);
    }
    if (Array.isArray(target) && name === 'push') return target.push(...args);
    if (target instanceof Set && (name === 'has' || name === 'add')) return target[name](args[0]);
    if (target instanceof URL && name === 'toString') return target.toString();
    if (plain(target) && Object.hasOwn(target, name) && stubs.has(target[name])) return (target[name] as (...values: unknown[]) => unknown)(...args);
    return unsupported(node);
  }
  function expression(node: ts.Expression, scope: Scope): unknown {
    if (ts.isParenthesizedExpression(node)) return expression(node.expression, scope);
    if (ts.isIdentifier(node)) {
      if (node.text === 'undefined') return undefined;
      const owner = scope.find(node.text);
      return owner ? owner.values.get(node.text) : node.text === 'Object' ? entries : unsupported(node);
    }
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      let owner: Scope | undefined = scope;
      while (owner && !owner.body) owner = owner.parent;
      return owner?.self ? owner.self.value : unsupported(node);
    }
    if (ts.isAwaitExpression(node)) {
      const value = expression(node.expression, scope);
      return value instanceof Promise ? unsupported(node) : value;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isTemplateExpression(node)) return node.templateSpans.reduce((text, span) =>
      text + String(expression(span.expression, scope)) + span.literal.text, node.head.text);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return !expression(node.operand, scope);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) return -Number(node.operand.text);
    if (ts.isVoidExpression(node)) return void expression(node.expression, scope);
    if (ts.isArrayLiteralExpression(node)) return node.elements.map((element) => ts.isSpreadElement(element) ? unsupported(element) : expression(element, scope));
    if (ts.isObjectLiteralExpression(node)) return Object.fromEntries(node.properties.flatMap((entry) => {
      // The HTTP plugin builder conditionally includes connectFrom. Evaluate its guard,
      // but never enumerate an arbitrary SDK value or accept unreviewed spread fields.
      if (ts.isSpreadAssignment(entry)) {
        const conditional = entry.expression;
        if (!ts.isConditionalExpression(conditional) || !ts.isObjectLiteralExpression(conditional.whenTrue)
          || !ts.isObjectLiteralExpression(conditional.whenFalse) || conditional.whenFalse.properties.length
          || conditional.whenTrue.properties.length !== 1) return unsupported(entry);
        const field = conditional.whenTrue.properties[0]!;
        if (!ts.isPropertyAssignment(field) || !ts.isIdentifier(field.name) || field.name.text !== 'connectFrom') return unsupported(entry);
        return expression(conditional.condition, scope) ? [[field.name.text, expression(field.initializer, scope)]] : [];
      }
      if (!ts.isPropertyAssignment(entry) || !(ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)) || entry.name.text === '__proto__') return unsupported(entry);
      return [[entry.name.text, expression(entry.initializer, scope)]];
    }));
    if (ts.isConditionalExpression(node)) return expression(node.condition, scope) ? expression(node.whenTrue, scope) : expression(node.whenFalse, scope);
    if (ts.isBinaryExpression(node)) return binary(node, scope);
    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) return property(expression(node.expression, scope), node.name.text, node);
    if (ts.isCallExpression(node) && !node.questionDotToken) {
      const args = node.arguments.flatMap((argument) => {
        if (!ts.isSpreadElement(argument)) return [expression(argument, scope)];
        const spread = expression(argument.expression, scope);
        return Array.isArray(spread) ? spread : unsupported(argument);
      });
      if (ts.isPropertyAccessExpression(node.expression) && !node.expression.questionDotToken) {
        return method(expression(node.expression.expression, scope), node.expression.name.text, args, node);
      }
      const inline = ts.isParenthesizedExpression(node.expression) ? node.expression.expression : node.expression;
      if (ts.isFunctionExpression(inline)) return call(inline, args, scope);
      const target = ts.isIdentifier(node.expression) && !scope.find(node.expression.text) ? functions(node.expression.text) : undefined;
      return target ? call(target, args) : unsupported(node);
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && !scope.find(node.expression.text)) {
      const args = (node.arguments ?? []).map((argument) => expression(argument, scope));
      if (node.expression.text === 'URL' && args.every((value) => typeof value === 'string')) return new URL(...(args as [string, string?]));
      if (node.expression.text === 'Set' && !args.length) return new Set();
    }
    return unsupported(node);
  }
  function binary(node: ts.BinaryExpression, scope: Scope): unknown {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.EqualsToken) {
      const value = expression(node.right, scope);
      if (ts.isIdentifier(node.left) && scope.find(node.left.text)) scope.find(node.left.text)!.values.set(node.left.text, value);
      else if (ts.isPropertyAccessExpression(node.left)) {
        const target = expression(node.left.expression, scope);
        if (target instanceof URL && ['hash', 'pathname', 'search'].includes(node.left.name.text) && typeof value === 'string') {
          (target as unknown as Record<string, string>)[node.left.name.text] = value;
        } else return unsupported(node);
      } else return unsupported(node);
      return value;
    }
    const left = expression(node.left, scope);
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return left ? expression(node.right, scope) : left;
    if (operator === ts.SyntaxKind.BarBarToken) return left ? left : expression(node.right, scope);
    if (operator === ts.SyntaxKind.QuestionQuestionToken) return left ?? expression(node.right, scope);
    const right = expression(node.right, scope);
    if (operator === ts.SyntaxKind.CommaToken) return right;
    if (operator === ts.SyntaxKind.EqualsEqualsEqualsToken) return left === right;
    if (operator === ts.SyntaxKind.ExclamationEqualsEqualsToken) return left !== right;
    if (operator === ts.SyntaxKind.InKeyword && typeof left === 'string' && plain(right)) return Object.hasOwn(right, left);
    const comparable = (typeof left === 'number' && typeof right === 'number') || (typeof left === 'string' && typeof right === 'string');
    if (comparable && operator === ts.SyntaxKind.GreaterThanToken) return (left as number) > (right as number);
    if (comparable && operator === ts.SyntaxKind.LessThanToken) return (left as number) < (right as number);
    if (comparable && operator === ts.SyntaxKind.PlusToken) return (left as number) + (right as number);
    return unsupported(node);
  }
  return (...args: unknown[]) => call(fn, args, undefined, self === undefined ? undefined : { value: self });
}
