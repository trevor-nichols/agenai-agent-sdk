// ------------------------------------------------------------------------------------------------
//                provenance.ts - Where a wait's signal and a write's owner come from, traced back through the provider's sources - typescript
// ------------------------------------------------------------------------------------------------
// A value is followed through locals, destructuring, object literals and spreads, conditionals and `??`, a helper's parameters (at
// every call site that supplies one), the object a property is read from, and a property's initializers wherever the provider
// writes one. A public method is a function implementing a member of the Agent runtime's or protocol's API, or taking one of its
// inputs: its parameters, and their `signal`, are the caller's.

import ts from 'typescript';

type Body = ts.SignatureDeclaration & { readonly body: ts.ConciseBody };
/** Where a value comes from: an expression, a public input, an omitted argument, or an explicit `undefined` argument. */
export type Source = ts.Expression | 'public' | 'absent' | 'undefined';
const PUBLIC_API = /\/(agent-runtime|agent-protocol|provider-kit)\/dist\//u;
const DEPTH = 24;

const strip = (expression: ts.Expression): ts.Expression => ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)
  || ts.isNonNullExpression(expression) || ts.isSatisfiesExpression(expression) || ts.isTypeAssertionExpression(expression)
  || ts.isAwaitExpression(expression) ? strip(expression.expression) : expression;
const absent = (expression: ts.Expression | undefined): boolean => {
  const value = expression && strip(expression);
  return !value || (ts.isIdentifier(value) && value.text === 'undefined') || ts.isVoidExpression(value);
};
const hasBody = (node: ts.Node | undefined): node is Body => !!node && ts.isFunctionLike(node) && 'body' in node && node.body !== undefined;

export function createProvenance(program: ts.Program, root: string) {
  const checker = program.getTypeChecker();
  const nodes: ts.Node[] = [];
  for (const file of program.getSourceFiles()) {
    if (!file.fileName.startsWith(root + '/')) continue;
    const visit = (node: ts.Node): void => { nodes.push(node); ts.forEachChild(node, visit); };
    visit(file);
  }
  const symbolOf = (node: ts.Node): ts.Symbol | undefined => {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };
  /** A member's own symbols: `Readonly<T>` (an `Object.freeze`d literal) and other mapped types give each property a new one. */
  const roots = (symbol: ts.Symbol | undefined): ts.Symbol[] => (symbol ? [symbol, ...checker.getRootSymbols(symbol)] : []);
  /** What a name refers to; a shorthand property's name refers to the variable it is written from. */
  const declarationsOf = (node: ts.Node) => (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
    ? checker.getShorthandAssignmentValueSymbol(node.parent)?.declarations : symbolOf(node)?.declarations) ?? [];
  const publicType = (type: ts.Type): boolean => (type.isUnionOrIntersection() ? type.types.some(publicType)
    : [type.aliasSymbol, type.getSymbol()].some((symbol) => symbol?.declarations?.some((d) => PUBLIC_API.test(d.getSourceFile().fileName)) ?? false));

  /** Function bodies an expression or declaration names: a literal, a function or method, or a constant holding one. */
  function bodies(node: ts.Node | undefined, seen = new Set<ts.Node>()): Body[] {
    if (!node || seen.has(node)) return [];
    seen.add(node);
    if (hasBody(node)) return [node];
    if (ts.isShorthandPropertyAssignment(node)) return (checker.getShorthandAssignmentValueSymbol(node)?.declarations ?? []).flatMap((d) => bodies(d, seen));
    if (ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) return node.initializer ? bodies(node.initializer, seen) : [];
    if (ts.isExpression(node)) {
      const value = strip(node);
      if (hasBody(value)) return [value];
      if (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) return declarationsOf(ts.isIdentifier(value) ? value : value.name).flatMap((d) => bodies(d, seen));
      if (ts.isConditionalExpression(value)) return [...bodies(value.whenTrue, seen), ...bodies(value.whenFalse, seen)];
    }
    return [];
  }

  // Each object-literal member's value, under the member symbols it implements: its own, and its contextual type's. A member
  // implementing the public API is a public method: every parameter of it is the caller's.
  const initializers = new Map<ts.Symbol, ts.Node[]>();
  const publicMethods = new Set<Body>();
  for (const node of nodes) {
    if (!ts.isObjectLiteralExpression(node)) continue;
    // `Object.freeze({ … })` takes its type from where the frozen object goes: a return type or a declared variable.
    const frozen = ts.isCallExpression(node.parent) && node.parent.expression.getText() === 'Object.freeze' ? node.parent : undefined;
    const contextual = [checker.getContextualType(node), frozen && checker.getContextualType(frozen)].filter((type) => type !== undefined);
    for (const member of node.properties) {
      if (!member.name || ts.isComputedPropertyName(member.name)) continue;
      const implemented = contextual.flatMap((type) => (type.isUnion() ? type.types : [type]))
        .flatMap((type) => roots(type.getProperty(member.name!.getText())));
      for (const symbol of [...roots(symbolOf(member.name)), ...implemented]) initializers.set(symbol, [...initializers.get(symbol) ?? [], member]);
      if (implemented.some((symbol) => symbol.declarations?.some((d) => PUBLIC_API.test(d.getSourceFile().fileName)))) {
        for (const body of bodies(member)) publicMethods.add(body);
      }
    }
  }
  const memberInitializers = (name: ts.Node) => {
    const symbols = roots(symbolOf(name));
    // A destructured method call names a local binding. Follow the original member on the typed receiver, too.
    for (const declaration of declarationsOf(name)) {
      if (!ts.isBindingElement(declaration) || !ts.isObjectBindingPattern(declaration.parent)) continue;
      const holder = declaration.parent.parent;
      if (!ts.isVariableDeclaration(holder) || !holder.initializer) continue;
      const key = declaration.propertyName ?? declaration.name;
      if (ts.isIdentifier(key)) symbols.push(...roots(checker.getTypeAtLocation(holder.initializer).getProperty(key.text)));
    }
    return [...new Set(symbols.flatMap((symbol) => initializers.get(symbol) ?? []))];
  };
  /**
   * A public method's parameter, or a parameter of a public input type on a function the provider never calls itself (one it hands
   * the runtime): its value is the caller's. A function the provider calls is judged at its call sites instead.
   */
  const publicParameter = (parameter: ts.ParameterDeclaration) => publicMethods.has(parameter.parent as Body)
    || (publicType(checker.getTypeAtLocation(parameter)) && !sites.has(parameter.parent as Body));

  // Every call site of each provider function, a property's function included (`input.write(…)` reaches the literal's member).
  const sites = new Map<Body, ts.CallExpression[]>();
  for (const node of nodes) {
    if (!ts.isCallExpression(node)) continue;
    const callee = strip(node.expression);
    const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
    const targets = new Set([...bodies(callee), ...memberInitializers(name).flatMap((member) => bodies(member))]);
    for (const target of targets) sites.set(target, [...sites.get(target) ?? [], node]);
    // A function handed to a helper is called wherever the helper calls the parameter that receives it.
    node.arguments.forEach((argument, index) => {
      for (const callback of bodies(argument)) for (const helper of targets) {
        const parameter = helper.parameters[index];
        const symbol = parameter && ts.isIdentifier(parameter.name) ? symbolOf(parameter.name) : undefined;
        if (!symbol) continue;
        const visit = (child: ts.Node): void => {
          if (ts.isCallExpression(child) && ts.isIdentifier(strip(child.expression)) && symbolOf(strip(child.expression)) === symbol) {
            sites.set(callback, [...sites.get(callback) ?? [], child]);
          }
          ts.forEachChild(child, visit);
        };
        visit(helper.body);
      }
    });
  }

  /** The expressions a declaration's value comes from. */
  function sources(declaration: ts.Node): Source[] {
    if (ts.isParameter(declaration)) {
      const fn = declaration.parent as Body;
      if (publicParameter(declaration)) return ['public'];
      const index = fn.parameters.indexOf(declaration);
      // An omitted argument supplies nothing; an explicit `undefined` is a value the call chose (a substitution where one is owed).
      return (sites.get(fn) ?? []).map((call) => {
        const argument = call.arguments[index];
        if (!absent(argument)) return argument!;
        return declaration.initializer ?? (argument === undefined ? 'absent' : 'undefined');
      });
    }
    if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
      const key = (declaration.propertyName ?? declaration.name).getText();
      const holder = declaration.parent.parent;
      const whole = ts.isParameter(holder) ? sources(holder) : ts.isVariableDeclaration(holder) && holder.initializer ? [holder.initializer] : [];
      return whole.flatMap((source) => typeof source === 'string' ? [source] : members(source, key));
    }
    if (ts.isVariableDeclaration(declaration)) return declaration.initializer ? [declaration.initializer] : [];
    if (ts.isPropertyAssignment(declaration)) return [declaration.initializer];
    if (ts.isShorthandPropertyAssignment(declaration)) return [declaration.name];
    return [];
  }

  /** The values `key` takes on objects `expression` evaluates to. */
  function members(expression: ts.Expression, key: string, depth = 0): Source[] {
    const value = strip(expression);
    if (depth > DEPTH) return [];
    if (ts.isConditionalExpression(value)) return [...members(value.whenTrue, key, depth + 1), ...members(value.whenFalse, key, depth + 1)];
    if (ts.isObjectLiteralExpression(value)) {
      for (const property of [...value.properties].reverse()) {
        if (ts.isSpreadAssignment(property)) {
          const spread = members(property.expression, key, depth + 1);
          if (spread.length > 0) return spread;
        } else if (property.name?.getText() === key) {
          return ts.isPropertyAssignment(property) ? [property.initializer] : ts.isShorthandPropertyAssignment(property) ? [property.name] : [];
        }
      }
      return [];
    }
    if (ts.isIdentifier(value)) return declarationsOf(value).flatMap((d) => sources(d)).flatMap((source) =>
      typeof source === 'string' ? [source] : members(source, key, depth + 1));
    // `pending ??= discover()`: the value kept, or the one assigned.
    if (ts.isBinaryExpression(value) && [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]
      .includes(value.operatorToken.kind)) return [...members(value.right, key, depth + 1), ...members(value.left, key, depth + 1)];
    if (ts.isPropertyAccessExpression(value)) return members(value.expression, value.name.text, depth + 1).flatMap((source) =>
      typeof source === 'string' ? [source] : members(source, key, depth + 1));
    // A helper's result: the objects it returns.
    if (ts.isCallExpression(value)) return bodies(value.expression).flatMap((fn) => returns(fn)).flatMap((result) => members(result, key, depth + 1));
    return [];
  }

  /** The expressions a function returns (its own returns, never a nested function's). */
  function returns(fn: Body): ts.Expression[] {
    if (!ts.isBlock(fn.body)) return [fn.body as ts.Expression];
    const found: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
      else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
    };
    ts.forEachChild(fn.body, visit);
    return found;
  }

  return { checker, nodes, symbolOf, declarationsOf, bodies, sources, members, returns, memberInitializers, publicMethods, sites, strip, absent };
}

export type Provenance = ReturnType<typeof createProvenance>;
