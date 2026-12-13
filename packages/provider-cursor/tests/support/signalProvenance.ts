// ------------------------------------------------------------------------------------------------
//                signalProvenance.ts - Whether a wait's signal is the public caller's own - Dependencies: typescript
// ------------------------------------------------------------------------------------------------
// A signal is the caller's when it is a public method's input (its `signal`, or the parameter itself), or
// reaches a wait from one through locals, destructuring, object literals and spreads, helper parameters,
// callbacks a helper invokes, `createAbortScope({ callerSignal })`, `AbortSignal.any` and `?? fallback`.
// A helper parameter is judged at every call site that supplies a value, and at least one must; a site that
// passes nothing supplies no caller signal. A callback's call inside a helper is judged with the helper's
// parameters bound to that call's arguments, and a branch that runs only when that caller supplied no signal
// (`if (!callerSignal) ...`) is skipped, so a lifetime fallback for a caller without one is no substitution.

import ts from 'typescript';

type Body = ts.SignatureDeclaration & { readonly body: ts.ConciseBody };
type Site = { readonly call: ts.CallExpression; readonly outer?: ts.CallExpression; readonly helper?: Body };
type Path = { readonly seen: ReadonlySet<ts.Node>; readonly bound: ReadonlyMap<ts.ParameterDeclaration, ts.Expression> };

export interface SignalProvenanceInput {
  readonly checker: ts.TypeChecker;
  readonly nodes: readonly ts.Node[];
  readonly publicBodies: ReadonlySet<Body>;
  readonly bodies: (node: ts.Node | undefined) => Body[];
  readonly declarations: (expression: ts.Expression) => readonly ts.Declaration[];
  readonly implementations: ReadonlyMap<ts.Declaration, ReadonlySet<Body>>;
  readonly isScope: (call: ts.CallExpression) => boolean;
}

/** Public method bodies, with the members of an object literal one returns, frozen or not, and theirs in turn. */
export function collectPublicBodies(roots: Iterable<Body>, bodies: (node: ts.Node | undefined) => Body[]): ReadonlySet<Body> {
  const found = new Set(roots);
  const returned = (fn: Body): ts.Expression[] => {
    if (!ts.isBlock(fn.body)) return [fn.body];
    const values: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isReturnStatement(node) && node.expression) values.push(node.expression);
      else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
    };
    ts.forEachChild(fn.body, visit);
    return values;
  };
  for (const fn of found) for (let value of returned(fn)) {
    while (ts.isParenthesizedExpression(value) || ts.isAwaitExpression(value)
      || (ts.isCallExpression(value) && value.expression.getText() === 'Object.freeze' && value.arguments.length === 1)) {
      value = ts.isCallExpression(value) ? value.arguments[0]! : value.expression;
    }
    if (ts.isObjectLiteralExpression(value)) for (const member of value.properties) for (const body of bodies(member)) found.add(body);
  }
  return found;
}

export function createSignalProvenance(input: SignalProvenanceInput) {
  const { checker, bodies, declarations, implementations, publicBodies } = input;
  const strip = (expression: ts.Expression): ts.Expression => {
    let current = expression;
    while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)
      || ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current)) current = current.expression;
    return current;
  };
  const sites = new Map<Body, Site[]>();
  const add = (target: Body, site: Site) => { sites.set(target, [...sites.get(target) ?? [], site]); };
  const symbolOf = (name: ts.Node) => checker.getSymbolAtLocation(name);
  for (const node of input.nodes) {
    if (!ts.isCallExpression(node)) continue;
    const targets = new Set([...bodies(node.expression),
      ...declarations(node.expression).flatMap(source => [...implementations.get(source) ?? []])]);
    for (const target of targets) add(target, { call: node });
    node.arguments.forEach((argument, index) => {
      for (const callback of bodies(argument)) for (const helper of targets) {
        const parameter = helper.parameters[index];
        const symbol = parameter && ts.isIdentifier(parameter.name) ? symbolOf(parameter.name) : undefined;
        if (!symbol) continue;
        const visit = (child: ts.Node): void => {
          if (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && symbolOf(child.expression) === symbol) {
            add(callback, { call: child, outer: node, helper });
          }
          ts.forEachChild(child, visit);
        };
        visit(helper.body);
      }
    });
  }
  // A function a caller passes as an input property, called through `const { key } = input`.
  const members = (expression: ts.Expression | undefined, key: string): ts.Node[] => {
    if (!expression) return [];
    const value = strip(expression);
    if (ts.isConditionalExpression(value)) return [...members(value.whenTrue, key), ...members(value.whenFalse, key)];
    if (!ts.isObjectLiteralExpression(value)) return [];
    return value.properties.flatMap(property => ts.isSpreadAssignment(property) ? members(property.expression, key)
      : property.name?.getText() === key ? [property] : []);
  };
  for (const node of input.nodes) {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) continue;
    const element = declarations(node.expression).find(ts.isBindingElement);
    if (!element || !ts.isObjectBindingPattern(element.parent) || !ts.isVariableDeclaration(element.parent.parent)) continue;
    const source = element.parent.parent.initializer;
    const holder = source && ts.isIdentifier(source) ? declarations(source).find(ts.isParameter) : undefined;
    if (!holder) continue;
    const key = (element.propertyName ?? element.name).getText();
    const fn = holder.parent as Body;
    for (const { call } of sites.get(fn) ?? []) {
      for (const member of members(call.arguments[fn.parameters.indexOf(holder)], key)) {
        for (const target of bodies(member)) add(target, { call: node });
      }
    }
  }

  const absent = (expression: ts.Expression | undefined) => {
    const value = expression && strip(expression);
    return !value || (ts.isIdentifier(value) && value.text === 'undefined') || ts.isVoidExpression(value);
  };
  const unbound = (seen: ReadonlySet<ts.Node>): Path => ({ seen, bound: new Map() });
  const bindings = ({ outer, helper }: Site) => new Map(outer && helper
    ? helper.parameters.flatMap((parameter, index) => outer.arguments[index] ? [[parameter, outer.arguments[index]!] as const] : []) : []);

  // The call runs only in a branch for a caller that supplied no signal.
  function withoutCallerSignal(site: Site, path: Path) {
    const { call, outer, helper } = site;
    if (!outer || !helper) return false;
    for (let current: ts.Node = call; current.parent && current !== helper; current = current.parent) {
      const branch = current.parent;
      if (!ts.isIfStatement(branch) || branch.thenStatement !== current) continue;
      const test = branch.expression;
      if (!ts.isPrefixUnaryExpression(test) || test.operator !== ts.SyntaxKind.ExclamationToken || !ts.isIdentifier(test.operand)) continue;
      const parameter = declarations(test.operand).find(ts.isParameter);
      const argument = parameter ? bindings(site).get(parameter) : undefined;
      return !absent(argument) && signal(argument!, unbound(path.seen));
    }
    return false;
  }

  function parameter(declaration: ts.ParameterDeclaration, as: 'signal' | 'input', path: Path): boolean {
    const judge = (value: ts.Expression, next: Path) => as === 'signal' ? signal(value, next) : callerInput(value, next);
    const fn = declaration.parent as Body;
    if (publicBodies.has(fn)) return true;
    const bound = path.bound.get(declaration);
    if (bound) return !absent(bound) && judge(bound, unbound(path.seen));
    // Cycle detection follows one path; sibling call sites never see each other's visits.
    if (path.seen.has(declaration)) return false;
    const seen = new Set(path.seen).add(declaration);
    const index = fn.parameters.indexOf(declaration);
    const supplied = (sites.get(fn) ?? []).filter(site => !absent(site.call.arguments[index]) && !withoutCallerSignal(site, unbound(seen)));
    return supplied.length > 0 && supplied.every(site => judge(site.call.arguments[index]!, { seen, bound: bindings(site) }));
  }

  function binding(declaration: ts.BindingElement, path: Path) {
    const key = declaration.propertyName ?? declaration.name;
    if (!ts.isIdentifier(key) || key.text !== 'signal' || !ts.isObjectBindingPattern(declaration.parent)) return false;
    const holder = declaration.parent.parent;
    if (ts.isParameter(holder)) return parameter(holder, 'input', path);
    return ts.isVariableDeclaration(holder) && holder.initializer !== undefined && callerInput(holder.initializer, path);
  }

  /** Whether `expression` is an object whose `signal` is the caller's. */
  function callerInput(expression: ts.Expression, path: Path): boolean {
    const value = strip(expression);
    if (ts.isConditionalExpression(value)) {
      return [value.whenTrue, value.whenFalse].every(branch => absent(branch) || callerInput(branch, path));
    }
    if (ts.isIdentifier(value)) return declarations(value).some(declaration =>
      ts.isParameter(declaration) ? parameter(declaration, 'input', path)
        : ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined && callerInput(declaration.initializer, path));
    if (ts.isCallExpression(value) && input.isScope(value)) {
      const options = value.arguments[0];
      const member = options && ts.isObjectLiteralExpression(options)
        ? options.properties.find(property => property.name?.getText() === 'callerSignal') : undefined;
      if (member && ts.isPropertyAssignment(member)) return signal(member.initializer, path);
      return member !== undefined && ts.isShorthandPropertyAssignment(member) && signal(member.name, path);
    }
    if (!ts.isObjectLiteralExpression(value)) return false;
    for (const property of [...value.properties].reverse()) {
      if (ts.isPropertyAssignment(property) && property.name.getText() === 'signal') return signal(property.initializer, path);
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'signal') return signal(property.name, path);
      if (ts.isSpreadAssignment(property) && callerInput(property.expression, path)) return true;
    }
    return false;
  }

  /** Whether `expression` is the public caller's own signal. */
  function signal(expression: ts.Expression, path: Path = unbound(new Set())): boolean {
    const value = strip(expression);
    if (ts.isConditionalExpression(value)) {
      return [value.whenTrue, value.whenFalse].every(branch => absent(branch) || signal(branch, path));
    }
    // `callerSignal ?? owner` falls back only when the caller supplied none.
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return signal(value.left, path);
    if (ts.isPropertyAccessExpression(value) && value.name.text === 'signal') return callerInput(value.expression, path);
    if (ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === 'any'
      && value.expression.expression.getText() === 'AbortSignal') {
      const list = value.arguments[0];
      return list !== undefined && ts.isArrayLiteralExpression(list)
        && list.elements.some(element => !ts.isSpreadElement(element) && signal(element, path));
    }
    if (!ts.isIdentifier(value)) return false;
    return declarations(value).some(declaration => {
      if (ts.isParameter(declaration)) return parameter(declaration, 'signal', path);
      if (ts.isBindingElement(declaration)) return binding(declaration, path);
      return ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined && signal(declaration.initializer, path);
    });
  }

  return { signal: (expression: ts.Expression) => signal(expression) };
}
