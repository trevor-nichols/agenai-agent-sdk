// ------------------------------------------------------------------------------------------------
//                ownerProvenance.ts - Which owner reaches each write to Codex inside an owner-carrying method: its own input's, or another - Dependencies: typescript
// ------------------------------------------------------------------------------------------------

import ts from 'typescript';

import { hasBody, placeOf, type createCloseCallGraph } from './closeCallGraph.js';

type Graph = ReturnType<typeof createCloseCallGraph>;
type Body = ts.FunctionLikeDeclaration;

/**
 * What a value derives from inside one method's call: `input` is the method's own input or a part of it, `absent` no
 * value, `object` a literal's members in order. `undefined` is anything else, such as an owner the code creates itself.
 */
type Provenance =
  | { readonly kind: 'input' | 'absent' }
  | { readonly kind: 'object'; readonly entries: readonly Entry[] };
type Entry = { readonly name: string; readonly value: Provenance | undefined }
  | { readonly spread: Provenance | undefined; readonly optional: boolean };
/** One function's parameters as one call binds them, inside the frame of the function that encloses it. */
interface Frame {
  readonly fn: Body;
  readonly parent: Frame | undefined;
  readonly params: ReadonlyMap<ts.Node, Provenance | undefined>;
}

const INPUT: Provenance = { kind: 'input' };
const ABSENT: Provenance = { kind: 'absent' };
/** How far one evaluation follows values through declarations, members and helpers' returns. */
const DEPTH = 16;

const stripped = (expression: ts.Expression): ts.Expression => ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression)
  || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression) || ts.isTypeAssertionExpression(expression)
  ? stripped(expression.expression) : expression;
const within = (outer: ts.Node, inner: ts.Node) => {
  for (let at: ts.Node | undefined = inner; at; at = at.parent) if (at === outer) return true;
  return false;
};

export function createOwnerProvenance(graph: Graph) {
  const { checker } = graph;
  const provider = (node: ts.Node): node is Body => hasBody(node)
    && placeOf(node.getSourceFile().fileName)?.name === 'provider-codex' && placeOf(node.getSourceFile().fileName)?.part === 'src';
  /** The innermost frame in `chain` whose function strictly encloses `node`: a function is never its own scope. */
  const enclosing = (node: ts.Node, chain: Frame | undefined) => {
    for (let at = chain; at; at = at.parent) if (node.parent && within(at.fn, node.parent)) return at;
    return undefined;
  };
  // A missing owner is never neutral: a branch that drops it is another owner than the input's.
  const meet = (left: Provenance | undefined, right: Provenance | undefined): Provenance | undefined => {
    if (!left || !right) return undefined;
    if (left.kind === 'object' && right.kind === 'object') return { kind: 'object', entries: [{ spread: left, optional: true }, { spread: right, optional: true }] };
    return left.kind === right.kind ? left : undefined;
  };
  /** `partial`: the member is there only if the input has it, so an earlier member stands in where it has none. */
  type Found = { readonly present: false } | { readonly present: true; readonly value: Provenance | undefined; readonly partial: boolean };
  const lookup = (value: Provenance | undefined, name: string): Found => {
    if (value?.kind !== 'object') {
      return { present: true, value: value?.kind === 'input' ? INPUT : value?.kind === 'absent' ? ABSENT : undefined, partial: value?.kind === 'input' };
    }
    const scan = (end: number): Found => {
      for (let index = end; index >= 0; index--) {
        const entry = value.entries[index]!;
        if ('name' in entry) {
          if (entry.name === name) return { present: true, value: entry.value, partial: false };
          continue;
        }
        const inner = lookup(entry.spread, name);
        if (!inner.present) continue;
        if (!entry.optional && !inner.partial) return inner;
        const earlier = scan(index - 1);
        // A spread the input may lack the member in leaves the input's own missing owner when nothing earlier names one.
        if (!entry.optional && !earlier.present) return inner;
        return { present: true, value: meet(inner.value, earlier.present ? earlier.value : ABSENT), partial: earlier.present && earlier.partial };
      }
      return { present: false };
    };
    return scan(value.entries.length - 1);
  };
  const member = (value: Provenance | undefined, name: string) => {
    const found = lookup(value, name);
    return found.present ? found.value : ABSENT;
  };

  /**
   * A parameter's default stands in whenever its argument is undefined: always for no argument, never for a literal,
   * and for the input only where it is undefined, when the default's own member, or none, is what the write carries.
   */
  const defaulted = (argument: Provenance | undefined, parameter: ts.ParameterDeclaration, frame: Frame, depth: number): Provenance | undefined => {
    if (!parameter.initializer || argument?.kind === 'object') return argument;
    const fallback = value(parameter.initializer, frame, depth + 1);
    if (argument?.kind === 'absent') return fallback;
    return argument?.kind === 'input' ? { kind: 'object', entries: [{ spread: INPUT, optional: false }, { spread: fallback, optional: true }] } : undefined;
  };
  /** One call's frame for `target`, its parameters bound in order, so a default can read an earlier one. */
  const frameOf = (target: Body, parent: Frame | undefined, argumentOf: (parameter: ts.ParameterDeclaration, index: number) => Provenance | undefined, depth: number): Frame => {
    const params = new Map<ts.Node, Provenance | undefined>();
    const frame: Frame = { fn: target, parent, params };
    target.parameters.forEach((parameter, index) => params.set(parameter, defaulted(argumentOf(parameter, index), parameter, frame, depth)));
    return frame;
  };
  const bind = (call: ts.CallExpression | ts.NewExpression, target: Body, chain: Frame | undefined, depth: number): Frame =>
    frameOf(target, enclosing(target, chain), (parameter, index) => {
      const argument = call.arguments?.[index];
      return parameter.dotDotDotToken || argument && ts.isSpreadElement(argument) ? undefined
        : argument === undefined ? ABSENT : value(argument, chain, depth + 1);
    }, depth);

  function declared(declaration: ts.Node, chain: Frame | undefined, depth: number): Provenance | undefined {
    for (let at = chain; at; at = at.parent) if (at.params.has(declaration)) return at.params.get(declaration);
    if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
      const holder = declaration.parent.parent;
      const whole = ts.isVariableDeclaration(holder)
        ? holder.initializer && enclosing(holder, chain) ? value(holder.initializer, chain, depth + 1) : undefined
        : declared(holder, chain, depth + 1);
      if (declaration.dotDotDotToken) return whole;
      const name = declaration.propertyName ?? declaration.name;
      const bound = ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? member(whole, name.text) : undefined;
      // A default stands in whenever the member is undefined, so it is another value the binding may hold.
      return declaration.initializer ? meet(bound, value(declaration.initializer, chain, depth + 1)) : bound;
    }
    // Only a constant declared inside this call's frames: anything else is the instance's own.
    if (ts.isVariableDeclaration(declaration) && declaration.initializer && declaration.parent.flags & ts.NodeFlags.Const && enclosing(declaration, chain)) {
      return value(declaration.initializer, chain, depth + 1);
    }
    return undefined;
  }

  function object(literal: ts.ObjectLiteralExpression, chain: Frame | undefined, depth: number): Provenance {
    const entries: Entry[] = literal.properties.flatMap((property): Entry[] => {
      if (ts.isSpreadAssignment(property)) {
        const spread = stripped(property.expression);
        if (ts.isConditionalExpression(spread)) {
          return [{ spread: value(spread.whenTrue, chain, depth + 1), optional: true }, { spread: value(spread.whenFalse, chain, depth + 1), optional: true }];
        }
        return [{ spread: value(spread, chain, depth + 1), optional: false }];
      }
      const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) ? property.name.text : undefined;
      if (name === undefined) return [{ spread: undefined, optional: false }];
      if (ts.isPropertyAssignment(property)) return [{ name, value: value(property.initializer, chain, depth + 1) }];
      if (ts.isShorthandPropertyAssignment(property)) {
        const symbol = checker.getShorthandAssignmentValueSymbol(property);
        const target = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
        return [{ name, value: target ? declared(target, chain, depth + 1) : undefined }];
      }
      return [{ name, value: undefined }];
    });
    return { kind: 'object', entries };
  }

  function returned(target: Body, inner: Frame, depth: number): Provenance | undefined {
    if (target.body && !ts.isBlock(target.body)) return value(target.body, inner, depth + 1);
    const results: (Provenance | undefined)[] = [];
    const visit = (node: ts.Node): void => {
      if (node !== target && hasBody(node)) return;
      if (ts.isReturnStatement(node)) results.push(node.expression ? value(node.expression, inner, depth + 1) : ABSENT);
      ts.forEachChild(node, visit);
    };
    if (target.body) visit(target.body);
    return results.length === 0 ? ABSENT : results.reduce((left, right) => meet(left, right));
  }

  function value(expression: ts.Expression, chain: Frame | undefined, depth = 0): Provenance | undefined {
    if (depth > DEPTH) return undefined;
    const plain = stripped(expression);
    const next = (inner: ts.Expression) => value(inner, chain, depth + 1);
    if (ts.isAwaitExpression(plain)) return next(plain.expression);
    if (ts.isVoidExpression(plain) || ts.isIdentifier(plain) && plain.text === 'undefined') return ABSENT;
    if (ts.isIdentifier(plain)) {
      let symbol = checker.getSymbolAtLocation(plain);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      return declaration ? declared(declaration, chain, depth) : undefined;
    }
    if (ts.isPropertyAccessExpression(plain)) return member(next(plain.expression), plain.name.text);
    if (ts.isElementAccessExpression(plain)) return ts.isStringLiteralLike(plain.argumentExpression) ? member(next(plain.expression), plain.argumentExpression.text) : undefined;
    if (ts.isConditionalExpression(plain)) return meet(next(plain.whenTrue), next(plain.whenFalse));
    if (ts.isBinaryExpression(plain)) {
      const operator = plain.operatorToken.kind;
      return operator === ts.SyntaxKind.QuestionQuestionToken || operator === ts.SyntaxKind.BarBarToken ? meet(next(plain.left), next(plain.right)) : undefined;
    }
    if (ts.isObjectLiteralExpression(plain)) return object(plain, chain, depth);
    if (ts.isCallExpression(plain)) {
      const targets = graph.resolveExpression(plain.expression, new Set()).flatMap((target) => target.kind === 'function' && provider(target.node) ? [target.node] : []);
      const results = targets.map((target) => returned(target, bind(plain, target, chain, depth), depth));
      return results.length === 0 ? undefined : results.reduce((left, right) => meet(left, right));
    }
    return undefined;
  }

  /**
   * From `method`, called with its own input, through every provider function it calls, each write `ownerOf` names (the
   * expression that carries its owner) with whether that owner's `waiters` is the method's own input's.
   */
  function writes(method: Body, ownerOf: (call: ts.CallExpression) => ts.Expression | null | undefined) {
    const found: { readonly call: ts.CallExpression; readonly forwarded: boolean }[] = [];
    // Each call site binds its own frame, so a helper reached twice is judged with each caller's arguments.
    const queue: { readonly frame: Frame; readonly origin: ts.Node }[] = [{ frame: frameOf(method, undefined, () => INPUT, 0), origin: method }];
    const seen = new Set<ts.Node>();
    while (queue.length > 0) {
      const { frame, origin } = queue.pop()!;
      if (seen.has(origin) || !provider(frame.fn)) continue;
      seen.add(origin);
      const visit = (node: ts.Node): void => {
        if (node !== frame.fn && hasBody(node)) {
          // A callback's own parameters are not known here, so a write inside one cannot show the input's owner.
          queue.push({ frame: { fn: node, parent: frame, params: new Map(node.parameters.map((parameter) => [parameter, undefined] as const)) }, origin: node });
          return;
        }
        if (ts.isCallExpression(node)) {
          const owner = ownerOf(node);
          if (owner !== undefined) {
            found.push({ call: node, forwarded: owner !== null && member(value(owner, frame), 'waiters')?.kind === 'input' });
          } else {
            for (const target of graph.resolveExpression(node.expression, new Set())) {
              if (target.kind === 'function' && provider(target.node)) queue.push({ frame: bind(node, target.node, frame, 0), origin: node });
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(frame.fn);
    }
    return found;
  }

  return { writes };
}
