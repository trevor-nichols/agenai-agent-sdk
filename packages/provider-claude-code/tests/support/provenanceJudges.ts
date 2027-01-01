// ------------------------------------------------------------------------------------------------
//                provenanceJudges.ts - Whether a wait's signal is its caller's, and whose owner reaches each write - typescript
// ------------------------------------------------------------------------------------------------
// A signal is the caller's when it is a public input's (provenance.ts), reaches the wait through `AbortSignal.any` with at least one
// caller's signal, `??` (its fallback runs only for a caller that supplied none), a conditional whose every branch is the caller's
// or absent, or is a controller the caller ends: one aborted by a listener on a caller's signal, or by the caller's own reader
// leaving (an iterator's `return` or `throw`). An owner is a `createClaudeCodeWriteOwner()` call: the operation's own when someone
// enters it per call, a cleanup owner when it is the session's close owner or the instance's disposal owner, the background owner
// when nobody ever waits on it. Each write's owner tuple is judged per alternative (a conditional, `??`, or a helper's call sites).

import ts from 'typescript';

import type { Provenance, Source } from './provenance.js';

export function createSignalJudge(p: Provenance, log?: (line: string) => void) {
  const { strip, absent, declarationsOf, sources, members, nodes, sites, bodies, checker } = p;
  const isSignal = (expression: ts.Expression) => {
    const type = checker.getTypeAtLocation(expression);
    return (type.isUnion() ? type.types : [type]).some((part) => part.getSymbol()?.name === 'AbortSignal');
  };
  /** The declaration of a local `new AbortController()`, `const c = …` or one element of `const [a, b] = [new …, new …]`. */
  const controllerOf = (expression: ts.Expression, depth = 0): ts.Node | undefined => {
    const value = strip(expression);
    // A controller kept in an object (`pending.controller`): the variable each of its writers stores.
    if (ts.isPropertyAccessExpression(value) && depth < 4) {
      return members(value.expression, value.name.text).map((source) => typeof source === 'string' ? undefined : controllerOf(source, depth + 1))
        .find((found) => found !== undefined);
    }
    const declaration = ts.isIdentifier(value) ? declarationsOf(value)[0] : undefined;
    let initializer: ts.Expression | undefined;
    if (declaration && ts.isVariableDeclaration(declaration)) initializer = declaration.initializer;
    else if (declaration && ts.isBindingElement(declaration) && ts.isArrayBindingPattern(declaration.parent)
      && ts.isVariableDeclaration(declaration.parent.parent) && declaration.parent.parent.initializer
      && ts.isArrayLiteralExpression(declaration.parent.parent.initializer)) {
      initializer = declaration.parent.parent.initializer.elements[declaration.parent.elements.indexOf(declaration)];
    }
    return initializer && ts.isNewExpression(initializer) && initializer.expression.getText() === 'AbortController' ? declaration : undefined;
  };
  const receivers = (expression: ts.Expression): ts.Expression[] => {
    const value = strip(expression);
    return ts.isConditionalExpression(value) ? [...receivers(value.whenTrue), ...receivers(value.whenFalse)] : [value];
  };
  const enclosing = (node: ts.Node): ts.SignatureDeclaration | undefined => {
    for (let at = node.parent; at; at = at.parent) if (ts.isFunctionLike(at)) return at;
    return undefined;
  };
  /** Functions that run `node`: its own, and each function calling one that does. */
  const runners = (node: ts.Node) => {
    const found = new Set<ts.Node>();
    const queue = [enclosing(node)];
    while (queue.length > 0) {
      const fn = queue.pop();
      if (!fn || found.has(fn)) continue;
      found.add(fn);
      for (const call of sites.get(fn as never) ?? []) queue.push(enclosing(call));
    }
    return found;
  };
  const released = (fn: ts.Node) => (ts.isMethodDeclaration(fn) || ts.isPropertyAssignment(fn.parent))
    && ['return', 'throw'].includes((ts.isMethodDeclaration(fn) ? fn.name : (fn.parent as ts.PropertyAssignment).name).getText());

  const listeners = nodes.filter((node): node is ts.CallExpression => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === 'addEventListener' && !!node.arguments[0] && ts.isStringLiteral(node.arguments[0])
    && node.arguments[0].text === 'abort');
  const abortCalls = nodes.filter((node): node is ts.CallExpression => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === 'abort');
  const controllers = new Map<ts.Node, boolean>();

  function callerController(controller: ts.Node, seen: Set<ts.Node>): boolean {
    if (controllers.has(controller)) return controllers.get(controller)!;
    if (seen.has(controller)) return false;
    const next = new Set(seen).add(controller);
    const running = new Set(abortCalls.filter((call) => receivers((call.expression as ts.PropertyAccessExpression).expression)
      .some((receiver) => controllerOf(receiver) === controller)).flatMap((call) => [...runners(call)]));
    const verdict = [...running].some(released) || listeners.some((listener) => bodies(listener.arguments[1]).some((fn) => running.has(fn))
      && caller((listener.expression as ts.PropertyAccessExpression).expression, next));
    // A refusal reached through a cycle is not final, so only an admission is kept.
    if (verdict) controllers.set(controller, verdict);
    return verdict;
  }

  function fromSources(found: Source[], seen: Set<ts.Node>): boolean {
    const supplied = found.filter((source) => source !== 'absent');
    return supplied.length > 0 && supplied.every((source) => source === 'public' || (source !== 'undefined' && caller(source, seen)));
  }

  /** Only the kit's abort scope joins the supplied caller to its own deadline. An optional scope requires proof on both paths. */
  function scopeSignal(expression: ts.Expression, seen: Set<ts.Node>, fallback?: ts.Expression): boolean | undefined {
    const access = strip(expression);
    if (!ts.isPropertyAccessExpression(access) || access.name.text !== 'signal' || !ts.isIdentifier(access.expression)) return;
    const declaration = declarationsOf(access.expression)[0];
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer
      || !ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const)) return;
    const init = strip(declaration.initializer);
    const conditional = ts.isBinaryExpression(init) && init.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
    const call = conditional ? strip(init.right) : init;
    if (!ts.isCallExpression(call)) return;
    const factory = p.symbolOf(call.expression);
    if (factory?.name !== 'createAbortScope' || !factory.declarations?.some(d =>
      d.getSourceFile().fileName.endsWith('/provider-kit/dist/lifecycle/abortScope.d.ts'))) return;
    if (conditional && (!access.questionDotToken || !fallback || !caller(fallback, seen))) return false;
    return !!call.arguments[0] && fromSources(members(call.arguments[0], 'callerSignal'), seen);
  }

  function caller(expression: ts.Expression, seen = new Set<ts.Node>()): boolean {
    const verdict = judgeCaller(expression, seen);
    log?.(`${' '.repeat(seen.size)}${verdict ? 'yes' : 'NO '} ${expression.getSourceFile().fileName.split('/').slice(-2).join('/')}:${expression.getText().slice(0, 90).replace(/\s+/gu, ' ')}`);
    return verdict;
  }

  function judgeCaller(expression: ts.Expression, seen: Set<ts.Node>): boolean {
    const value = strip(expression);
    if (seen.has(value)) return false;
    const next = new Set(seen).add(value);
    if (ts.isConditionalExpression(value)) {
      // `signal ? …signal… : fallback`: the fallback runs only for a caller that supplied no signal.
      const unsupplied = isSignal(value.condition);
      return [value.whenTrue, ...(unsupplied ? [] : [value.whenFalse])].every((branch) => absent(branch) || caller(branch, next));
    }
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      return scopeSignal(value.left, next, value.right) ?? caller(value.left, next);
    }
    if (ts.isCallExpression(value) && value.expression.getText() === 'AbortSignal.any' && value.arguments[0]
      && ts.isArrayLiteralExpression(value.arguments[0])) {
      return value.arguments[0].elements.some((element) => ts.isSpreadElement(element)
        ? spreadElements(element.expression).some((inner) => caller(inner, next)) : caller(element, next));
    }
    if (ts.isPropertyAccessExpression(value)) {
      const scope = scopeSignal(value, next);
      if (scope !== undefined) return scope;
      const controller = value.name.text === 'signal' ? controllerOf(value.expression) : undefined;
      if (controller) return callerController(controller, next);
      return fromSources(members(value.expression, value.name.text), next);
    }
    if (ts.isIdentifier(value)) return declarationsOf(value).some((declaration) => fromSources(sources(declaration), next));
    return false;
  }

  /** The signals a spread `...(condition ? [signal] : [])` contributes. */
  function spreadElements(expression: ts.Expression): ts.Expression[] {
    const value = strip(expression);
    if (ts.isConditionalExpression(value)) return [...spreadElements(value.whenTrue), ...spreadElements(value.whenFalse)];
    return ts.isArrayLiteralExpression(value) ? value.elements.filter((element) => !ts.isSpreadElement(element)) : [];
  }

  return { caller: (expression: ts.Expression) => caller(expression) };
}

export type OwnerKind = 'operation' | 'cleanup' | 'background' | 'none' | 'untraced';

export function createOwnerJudge(p: Provenance, created: (call: ts.CallExpression) => boolean, cleanupNames: readonly string[]) {
  const { strip, absent, declarationsOf, sources, members, memberInitializers, nodes, bodies, returns } = p;
  const UNTRACED = Symbol('untraced');

  /** The alternatives one owner expression takes: a conditional's branches, `??`'s value and (when it can be absent) its fallback. */
  function variants(expression: ts.Expression, seen: Set<ts.Node>): ts.Expression[] {
    const value = strip(expression);
    if (seen.has(value)) return [];
    const next = new Set(seen).add(value);
    if (ts.isConditionalExpression(value)) {
      return [...variants(value.whenTrue, next), ...(supplied(value, next) ? [] : variants(value.whenFalse, next))];
    }
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      return [...variants(value.left, next), ...(mayBeAbsent(value.left, next) ? variants(value.right, next) : [])];
    }
    if (ts.isIdentifier(value) && value.text !== 'undefined') {
      const found = declarationsOf(value).flatMap((d) => sources(d));
      if (found.includes('public')) return [value];
      return found.flatMap((source) => typeof source === 'string' ? [] : variants(source, next));
    }
    if (ts.isPropertyAccessExpression(value)) {
      const found = [...members(value.expression, value.name.text),
        ...memberInitializers(value.name).flatMap((member): Source[] => ts.isPropertyAssignment(member) ? [member.initializer]
          : ts.isShorthandPropertyAssignment(member) ? [member.name] : [])];
      return found.length === 0 ? [value] : found.flatMap((source) => typeof source === 'string' ? [] : variants(source, next));
    }
    // A helper's result: whatever it returns.
    if (ts.isCallExpression(value) && !created(value)) {
      const results = bodies(value.expression).flatMap((fn) => returns(fn));
      if (results.length > 0) return results.flatMap((result) => variants(result, next));
    }
    return [value];
  }
  /**
   * `owner ? [owner] : …`: the other branch runs only for a caller that supplied no owner, so it is unreachable when every caller
   * supplies one it created (a signal, or any other value that may be undefined, keeps both branches).
   */
  function supplied(conditional: ts.ConditionalExpression, seen: Set<ts.Node>): boolean {
    return definite(conditional.condition, seen);
  }
  /** Whether `expression` holds a created owner on every path: no caller along the way omits it or passes `undefined`. */
  function definite(expression: ts.Expression, seen: Set<ts.Node>): boolean {
    const value = strip(expression);
    if (seen.has(value)) return true;
    const next = new Set(seen).add(value);
    if (ts.isCallExpression(value)) return created(value);
    if (ts.isConditionalExpression(value)) return definite(value.whenTrue, next) && definite(value.whenFalse, next);
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return definite(value.right, next);
    if (ts.isIdentifier(value)) {
      const found = declarationsOf(value).flatMap((d) => sources(d));
      return found.length > 0 && found.every((source) => typeof source !== 'string' && definite(source, next));
    }
    if (ts.isPropertyAccessExpression(value) && !value.questionDotToken) {
      const found = [...members(value.expression, value.name.text), ...memberInitializers(value.name).flatMap((member): Source[] =>
        ts.isPropertyAssignment(member) ? [member.initializer] : ts.isShorthandPropertyAssignment(member) ? [member.name] : [])];
      return found.length > 0 && found.every((source) => typeof source !== 'string' && definite(source, next));
    }
    return false;
  }
  const mayBeAbsent = (expression: ts.Expression, seen: Set<ts.Node>): boolean => {
    const value = strip(expression);
    if (ts.isPropertyAccessExpression(value) && value.questionDotToken) return true;
    if (ts.isPropertyAccessExpression(value) || ts.isIdentifier(value)) {
      return variants(value, seen).length === 0 || variants(value, seen).some((variant) => absent(variant))
        || (ts.isIdentifier(value) && declarationsOf(value).some((d) => sources(d).some((source) => source === 'absent' || source === 'undefined')));
    }
    return absent(value);
  };

  /** The owner creations an owner expression evaluates to. */
  function origins(expression: ts.Expression): Set<ts.Node | typeof UNTRACED> {
    const found = new Set<ts.Node | typeof UNTRACED>();
    for (const variant of variants(expression, new Set())) {
      if (ts.isCallExpression(variant) && created(variant)) found.add(variant);
      else if (!absent(variant)) found.add(UNTRACED);
    }
    if (found.size === 0) found.add(UNTRACED);
    return found;
  }

  const entered = new Set<ts.Node>();
  for (const node of nodes) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'enter') {
      for (const origin of origins(node.expression.expression)) if (origin !== UNTRACED) entered.add(origin);
    }
  }
  const createdBy = (name: string) => nodes.filter((node) => ts.isVariableDeclaration(node) && node.name.getText() === name
    && node.initializer && ts.isCallExpression(node.initializer) && created(node.initializer)).map((node) => (node as ts.VariableDeclaration).initializer!);
  const cleanup = new Set<ts.Node>(cleanupNames.flatMap(createdBy));
  const background = new Set<ts.Node>(createdBy('claudeCodeBackgroundWrite'));

  /** A further owner in a tuple (a cleanup owner beside the write's own): traced, and someone waits on it unless it is the background's. */
  const traced = (expression: ts.Expression) => [...origins(expression)].every((origin) => origin !== UNTRACED
    && (entered.has(origin) || background.has(origin)));
  const kindOf = (expression: ts.Expression): OwnerKind => {
    const found = [...origins(expression)];
    if (found.includes(UNTRACED)) return 'untraced';
    const made = found.filter((origin): origin is ts.Node => origin !== UNTRACED);
    if (made.every((origin) => background.has(origin))) return 'background';
    if (made.every((origin) => cleanup.has(origin))) return 'cleanup';
    return made.every((origin) => entered.has(origin) && !cleanup.has(origin)) ? 'operation' : 'untraced';
  };

  /** Each alternative owner tuple a write can receive, as the elements it lists; `undefined` where no tuple is passed at all. */
  function tuples(expression: ts.Expression, seen: Set<ts.Node>): (ts.Expression[] | undefined)[] {
    const value = strip(expression);
    if (seen.has(value)) return [];
    const next = new Set(seen).add(value);
    if (absent(value)) return [undefined];
    if (ts.isArrayLiteralExpression(value)) {
      let found: ts.Expression[][] = [[]];
      for (const element of value.elements) {
        // Each value an owner can take (a `??` fallback, a conditional's branch, each caller's argument) is an alternative of its own.
        // An element is listed only where it holds an owner (`joining ? [owner, joining] : [owner]`), so its `undefined` values drop
        // out unless it has no other.
        const values = ts.isSpreadElement(element) ? [] : variants(element, new Set());
        const present = values.filter((variant) => !absent(variant));
        const parts = ts.isSpreadElement(element) ? tuples(element.expression, next).map((tuple) => tuple ?? [])
          : (present.length > 0 ? present : values).map((variant) => [variant]);
        found = found.flatMap((head) => parts.map((part) => [...head, ...part]));
      }
      return found;
    }
    if (ts.isConditionalExpression(value)) return [...tuples(value.whenTrue, next), ...(supplied(value, next) ? [] : tuples(value.whenFalse, next))];
    const declaration = ts.isIdentifier(value) ? declarationsOf(value)[0] : undefined;
    if (declaration && (ts.isParameter(declaration) || ts.isVariableDeclaration(declaration))) {
      const found = sources(declaration).flatMap((source) => source === 'public' ? [[value]]
        : typeof source === 'string' ? [undefined] : tuples(source, next));
      // A tuple passed as `undefined` takes the parameter's default.
      const fallback = ts.isParameter(declaration) ? declaration.initializer : undefined;
      return fallback ? found.flatMap((tuple) => (tuple === undefined ? tuples(fallback, next) : [tuple])) : found;
    }
    return variants(value, seen).flatMap((variant) => variant === value ? [[value]] : tuples(variant, next));
  }

  /** How each alternative tuple's first owner, the write's own, is owned: `none` for no tuple, `untraced` if any owner in it cannot be traced or nobody enters it. */
  function judge(owners: ts.Expression): Set<OwnerKind> {
    return new Set(tuples(owners, new Set()).map((tuple): OwnerKind => {
      if (tuple === undefined) return 'none';
      if (tuple.length === 0) return 'untraced';
      return tuple.slice(1).every(traced) ? kindOf(tuple[0]!) : 'untraced';
    }));
  }

  /** For a report: each alternative tuple's owners and the creations each evaluates to. */
  const explain = (owners: ts.Expression) => tuples(owners, new Set()).map((tuple) => (tuple ?? []).map((element) => `${element.getText()} -> ${
    [...origins(element)].map((origin) => origin === UNTRACED ? 'UNTRACED' : `${origin.getSourceFile().fileName.split('/').pop()}:${
      origin.getSourceFile().getLineAndCharacterOfPosition(origin.getStart()).line + 1}${entered.has(origin) ? '+entered' : ''}`).join('|')}`));
  return { judge, kindOf, explain };
}
