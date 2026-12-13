// ------------------------------------------------------------------------------------------------
//                valueOrigins.ts - Where a census value comes from, across aliases, helper parameters and object members (item 7, review 45 A)
// ------------------------------------------------------------------------------------------------

import ts from 'typescript';

import { unwrap } from './invocationCensus.js';

/** A helper's parameters as one call supplies them; `null` where that call supplies none. */
export type Bindings = ReadonlyMap<ts.Symbol, ts.Expression | null>;
/**
 * A value's source: a root parameter the census accepts (with the member path read from it), a value the census
 * classifies itself, an absent value, or a path it cannot follow (no static caller, a reassignable variable, a cycle, a
 * call whose body it cannot read).
 */
export type Origin = Readonly<
  | { kind: 'root'; parameter: ts.ParameterDeclaration; path: readonly string[]; reference: ts.Node }
  | { kind: 'value'; node: ts.Expression; path: readonly string[] }
  | { kind: 'absent'; node: ts.Node }
  | { kind: 'unresolved'; node: ts.Node }>;

type Body = ts.SignatureDeclaration & { readonly body: ts.ConciseBody };
type Context = Readonly<{ bindings: Bindings; path: ReadonlySet<ts.Node>; depth: number }>;

const hasBody = (node: ts.Node | undefined): node is Body =>
  node !== undefined && ts.isFunctionLike(node) && 'body' in node && node.body !== undefined;
const isUndefined = (expression: ts.Expression) => (ts.isIdentifier(expression) && expression.text === 'undefined')
  || ts.isVoidExpression(expression) || expression.kind === ts.SyntaxKind.NullKeyword;
const NULLISH = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]);

/** The property a member access reads: `a.b`, `a?.b`, `a['b']` and `a[0]`. */
function access(expression: ts.Expression): { receiver: ts.Expression; name: string; optional: boolean } | undefined {
  if (ts.isPropertyAccessExpression(expression)) return { receiver: expression.expression, name: expression.name.text, optional: !!expression.questionDotToken };
  if (ts.isElementAccessExpression(expression) && (ts.isStringLiteral(expression.argumentExpression) || ts.isNumericLiteral(expression.argumentExpression))) {
    return { receiver: expression.expression, name: expression.argumentExpression.text, optional: !!expression.questionDotToken };
  }
  return undefined;
}

/** A destructured binding's declaring parameter or variable, and the member path to it. */
function bindingRoot(element: ts.BindingElement): { root: ts.ParameterDeclaration | ts.VariableDeclaration; path: string[] } | undefined {
  const path: string[] = [];
  let at: ts.Node = element;
  while (ts.isBindingElement(at)) {
    const pattern: ts.BindingPattern = at.parent;
    const key = ts.isObjectBindingPattern(pattern) ? (at.propertyName ?? at.name).getText() : String(pattern.elements.indexOf(at));
    if (at.dotDotDotToken) return undefined;
    path.unshift(key);
    at = pattern.parent;
  }
  return ts.isParameter(at) || ts.isVariableDeclaration(at) ? { root: at, path } : undefined;
}

export function createValueOrigins(input: {
  readonly checker: ts.TypeChecker;
  readonly sourceFiles: readonly ts.SourceFile[];
  /** Whether a parameter, read at `reference`, is a source the census accepts as it is. */
  readonly root?: (parameter: ts.ParameterDeclaration, reference: ts.Node) => boolean;
  /** An expression the census classifies itself, never followed further. */
  readonly stop?: (expression: ts.Expression) => boolean;
  /**
   * For a caller's signal: a condition or nullish left side that reads only accepted roots decides alone when the
   * other arm runs, which is when the caller supplied none. `AbortSignal.any` with an accepted member aborts with it.
   */
  readonly signals?: boolean;
}) {
  const { checker } = input;
  /** A function written in place, or the function or constant function a name refers to. */
  function named(expression: ts.Expression): ts.Node | undefined {
    if (hasBody(expression) || !ts.isIdentifier(expression)) return expression;
    let symbol = checker.getSymbolAtLocation(expression);
    if (symbol?.valueDeclaration && ts.isShorthandPropertyAssignment(symbol.valueDeclaration)) {
      symbol = checker.getShorthandAssignmentValueSymbol(symbol.valueDeclaration);
    }
    const declaration = symbol?.valueDeclaration;
    if (hasBody(declaration)) return declaration;
    return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? unwrap(declaration.initializer) : undefined;
  }
  // An object literal's member implements a declared type's member: a call through that type reaches it.
  const members = new Map<string, { body: Body; literal: ts.ObjectLiteralExpression }[]>();
  const contextual = new Map<ts.Node, Body[]>();
  for (const source of input.sourceFiles) {
    const visit = (node: ts.Node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const expected = checker.getContextualType(node);
        for (const property of node.properties) {
          const value = ts.isMethodDeclaration(property) ? property
            : ts.isPropertyAssignment(property) ? named(unwrap(property.initializer))
              : ts.isShorthandPropertyAssignment(property) ? named(property.name) : undefined;
          if (!property.name || !hasBody(value)) continue;
          const name = property.name.getText();
          members.set(name, [...members.get(name) ?? [], { body: value, literal: node }]);
          for (const declared of expected?.getProperty(name)?.declarations ?? []) contextual.set(declared, [...contextual.get(declared) ?? [], value]);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const implemented = new Map<ts.Node, readonly Body[]>();
  function implementations(declaration: ts.Declaration): readonly Body[] {
    const member = ts.isFunctionTypeNode(declaration) ? declaration.parent : declaration;
    const container = member.parent;
    if (!(ts.isPropertySignature(member) || ts.isMethodSignature(member)) || !(ts.isInterfaceDeclaration(container) || ts.isTypeLiteralNode(container))) return [];
    if (!implemented.has(member)) {
      const type = checker.getTypeAtLocation(container);
      // Widened, so a literal with members beyond the port's still implements it (a fresh literal fails on excess members).
      const assignable = (members.get(member.name.getText()) ?? [])
        .filter(({ literal }) => checker.isTypeAssignableTo(checker.getWidenedType(checker.getTypeAtLocation(literal)), type)).map(({ body }) => body);
      implemented.set(member, [...new Set([...assignable, ...contextual.get(member) ?? []])]);
    }
    return implemented.get(member)!;
  }
  /** The bodies a call can run: its signature's own, and the literals implementing the declared member it calls through. */
  function targets(call: ts.CallExpression): readonly Body[] {
    const declaration = checker.getResolvedSignature(call)?.getDeclaration();
    if (!declaration || declaration.getSourceFile().hasNoDefaultLib) return [];
    const callee = unwrap(call.expression);
    const through = ts.isPropertyAccessExpression(callee) ? checker.getSymbolAtLocation(callee.name)?.declarations ?? [] : [];
    return [...new Set([...hasBody(declaration) ? [declaration] : implementations(declaration), ...through.flatMap(implementations)])];
  }
  const callers = new Map<ts.Node, ts.CallExpression[]>();
  /** Where a function is handed to a call as an argument, inline or by name. */
  const handed = new Map<ts.Node, { call: ts.CallExpression; index: number }[]>();
  /** Every value assigned to a reassignable variable after its declaration. */
  const assigned = new Map<ts.Symbol, ts.Expression[]>();
  for (const source of input.sourceFiles) {
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        for (const body of targets(node)) callers.set(body, [...callers.get(body) ?? [], node]);
        node.arguments.forEach((argument, index) => {
          const body = named(unwrap(argument));
          if (hasBody(body)) handed.set(body, [...handed.get(body) ?? [], { call: node, index }]);
        });
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
        const symbol = checker.getSymbolAtLocation(node.left);
        if (symbol) assigned.set(symbol, [...assigned.get(symbol) ?? [], node.right]);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const rooted = (origins: readonly Origin[]) => origins.length > 0 && origins.every(({ kind }) => kind === 'root');
  /** Whether a condition reads an accepted root (`signal`, `signal.aborted`, `signal instanceof AbortSignal`). */
  function readsRoot(condition: ts.Expression, context: Context): boolean {
    const read = (node: ts.Node): boolean => {
      if (hasBody(node)) return false;
      if ((ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && rooted(origins(node, [], context))) return true;
      return !!ts.forEachChild(node, read);
    };
    return read(condition);
  }

  function origins(candidate: ts.Expression, path: readonly string[], outer: Context): Origin[] {
    const expression = unwrap(candidate);
    // A recursive helper passes the same value round its cycle; only its other callers add sources.
    if (outer.path.has(expression)) return [];
    if (outer.depth > 64) return [{ kind: 'unresolved', node: expression }];
    const context: Context = { ...outer, path: new Set([...outer.path, expression]), depth: outer.depth + 1 };
    if (input.stop?.(expression)) return [{ kind: 'value', node: expression, path }];
    if (isUndefined(expression)) return path.length === 0 ? [{ kind: 'absent', node: expression }] : [];
    if (ts.isConditionalExpression(expression)) {
      const arms = [origins(expression.whenTrue, path, context), origins(expression.whenFalse, path, context)];
      const own = arms.find(rooted);
      return input.signals && own && readsRoot(expression.condition, context) ? own : arms.flat();
    }
    if (ts.isBinaryExpression(expression) && NULLISH.has(expression.operatorToken.kind)) {
      const left = origins(expression.left, path, context);
      return input.signals && rooted(left) ? left : [...left, ...origins(expression.right, path, context)];
    }
    if (ts.isIdentifier(expression)) return identifier(expression, path, context);
    const member = access(expression);
    if (member) {
      // Reading a member of an absent value throws, so that path yields nothing, unless an optional chain makes it absent.
      const found = origins(member.receiver, [member.name, ...path], context);
      const absent = member.optional && origins(member.receiver, [], context).some(({ kind }) => kind === 'absent');
      return absent ? [...found, { kind: 'absent', node: expression }] : found;
    }
    if (ts.isObjectLiteralExpression(expression) && path.length > 0) return literal(expression, path, context);
    if (ts.isArrayLiteralExpression(expression) && path.length > 0 && /^\d+$/u.test(path[0]!)) {
      const element = expression.elements[Number(path[0])];
      return element && !ts.isSpreadElement(element) ? origins(element, path.slice(1), context) : [{ kind: 'unresolved', node: expression }];
    }
    if (ts.isCallExpression(expression)) return call(expression, path, context);
    return [{ kind: 'value', node: expression, path }];
  }

  function identifier(expression: ts.Identifier, path: readonly string[], context: Context): Origin[] {
    let symbol = checker.getSymbolAtLocation(expression);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    if (symbol?.valueDeclaration && ts.isShorthandPropertyAssignment(symbol.valueDeclaration)) {
      symbol = checker.getShorthandAssignmentValueSymbol(symbol.valueDeclaration);
    }
    if (!symbol) return [{ kind: 'unresolved', node: expression }];
    if (context.bindings.has(symbol)) {
      const bound = context.bindings.get(symbol);
      return bound ? origins(bound, path, context) : path.length === 0 ? [{ kind: 'absent', node: expression }] : [];
    }
    const declaration = symbol.valueDeclaration;
    if (declaration && ts.isParameter(declaration)) return parameter(declaration, path, expression, context);
    if (declaration && ts.isBindingElement(declaration)) {
      const found = bindingRoot(declaration);
      if (!found) return [{ kind: 'unresolved', node: expression }];
      if (ts.isParameter(found.root)) return parameter(found.root, [...found.path, ...path], expression, context);
      if (found.root.initializer && ts.getCombinedNodeFlags(found.root) & ts.NodeFlags.Const) return origins(found.root.initializer, [...found.path, ...path], context);
      return [{ kind: 'unresolved', node: expression }];
    }
    if (declaration && ts.isVariableDeclaration(declaration)) {
      if (ts.isForOfStatement(declaration.parent.parent) || ts.isForInStatement(declaration.parent.parent)) return [{ kind: 'unresolved', node: expression }];
      const values = [...declaration.initializer ? [declaration.initializer] : [], ...assigned.get(symbol) ?? []];
      return values.length > 0 ? values.flatMap((value) => origins(value, path, context)) : [{ kind: 'unresolved', node: expression }];
    }
    return [{ kind: 'value', node: expression, path }];
  }

  /** A function passed as an argument runs where the receiving function calls that parameter. */
  function callbackSites(body: Body): ts.CallExpression[] {
    return (handed.get(body) ?? []).flatMap(({ call, index }) => targets(call).flatMap((target) => {
      const parameter = target.parameters[index];
      const symbol = parameter && checker.getSymbolAtLocation(parameter.name);
      const found: ts.CallExpression[] = [];
      const visit = (node: ts.Node) => {
        const callee = ts.isCallExpression(node) ? unwrap(node.expression) : undefined;
        if (callee && ts.isIdentifier(callee) && symbol && checker.getSymbolAtLocation(callee) === symbol) found.push(node as ts.CallExpression);
        ts.forEachChild(node, visit);
      };
      visit(target.body);
      return found;
    }));
  }

  /** A parameter is a root, or what its caller passes: the bound call's argument, else every static call's. */
  function parameter(declaration: ts.ParameterDeclaration, path: readonly string[], reference: ts.Node, context: Context): Origin[] {
    if (input.root?.(declaration, reference)) return [{ kind: 'root', parameter: declaration, path, reference }];
    const body = declaration.parent;
    const sites = hasBody(body) ? callers.get(body) ?? callbackSites(body) : [];
    if (sites.length === 0 || declaration.dotDotDotToken) return [{ kind: 'unresolved', node: reference }];
    const index = body.parameters.indexOf(declaration);
    return sites.flatMap((site) => {
      const supplied = site.arguments[index] ?? declaration.initializer;
      if (supplied) return origins(supplied, path, context);
      // A caller omitting an optional parameter supplies nothing on that path; a wait reached only so has no source.
      return path.length > 0 || declaration.questionToken ? [] : [{ kind: 'absent', node: site }];
    });
  }

  /** The member of an object literal: the last property that writes it, or a spread that may carry it. */
  function literal(expression: ts.ObjectLiteralExpression, path: readonly string[], context: Context): Origin[] {
    const [name, ...rest] = path;
    const found: Origin[] = [];
    for (const property of [...expression.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) {
        const spread = unwrap(property.expression);
        const branches = ts.isConditionalExpression(spread) ? [spread.whenTrue, spread.whenFalse] : [spread];
        for (const branch of branches) {
          const carried = checker.getTypeAtLocation(branch).getProperty(name!);
          if (!carried) continue;
          found.push(...origins(branch, path, context));
          if (branches.length === 1 && !(carried.flags & ts.SymbolFlags.Optional)) return found;
        }
        continue;
      }
      if (property.name?.getText() !== name) continue;
      if (ts.isPropertyAssignment(property)) return [...found, ...origins(property.initializer, rest, context)];
      if (ts.isShorthandPropertyAssignment(property)) return [...found, ...origins(property.name, rest, context)];
      return [...found, { kind: 'unresolved', node: property }];
    }
    return found;
  }

  function call(expression: ts.CallExpression, path: readonly string[], context: Context): Origin[] {
    const callee = unwrap(expression.expression);
    const declaration = checker.getResolvedSignature(expression)?.getDeclaration();
    const standard = declaration?.getSourceFile().hasNoDefaultLib;
    const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
    const receiver = ts.isPropertyAccessExpression(callee) ? checker.getSymbolAtLocation(callee.expression)?.getName() : undefined;
    if (standard && receiver === 'Object' && method === 'freeze' && expression.arguments[0]) return origins(expression.arguments[0], path, context);
    if (input.signals && standard && receiver === 'AbortSignal' && method === 'any' && path.length === 0) {
      const list = expression.arguments[0] && unwrap(expression.arguments[0]);
      const members = list && ts.isArrayLiteralExpression(list) ? list.elements.map((element) => origins(element, [], context)) : [];
      return members.find(rooted) ?? (members.length > 0 ? members.flat() : [{ kind: 'value', node: expression, path }]);
    }
    // A call whose body the census cannot read (the standard library's `Map#get`, a package's function) returns an untraced value.
    const bodies = targets(expression);
    if (bodies.length === 0) return [{ kind: 'unresolved', node: expression }];
    return bodies.flatMap((body) => returns(body, expression, path, context));
  }

  /** What a call of `body` returns, its parameters bound to the call's arguments. */
  function returns(body: Body, expression: ts.CallExpression, path: readonly string[], context: Context): Origin[] {
    const bindings = new Map(context.bindings);
    body.parameters.forEach((parameter, index) => {
      const symbol = checker.getSymbolAtLocation(parameter.name);
      if (symbol) bindings.set(symbol, expression.arguments[index] ?? parameter.initializer ?? null);
    });
    const inner = { ...context, bindings };
    if (!ts.isBlock(body.body)) return origins(body.body, path, inner);
    const returned: Origin[] = [];
    const visit = (node: ts.Node) => {
      if (hasBody(node)) return;
      if (ts.isReturnStatement(node) && node.expression) returned.push(...origins(node.expression, path, inner));
      ts.forEachChild(node, visit);
    };
    visit(body.body);
    return returned.length > 0 ? returned : [{ kind: 'unresolved', node: expression }];
  }

  return {
    /** What `expression` (or its member at `path`) can be, as a call with `bindings` evaluates it. */
    origins: (expression: ts.Expression, bindings: Bindings = new Map(), path: readonly string[] = []) =>
      origins(expression, path, { bindings, path: new Set(), depth: 0 }),
    rooted,
  };
}
