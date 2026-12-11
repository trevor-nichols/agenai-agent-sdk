// ------------------------------------------------------------------------------------------------
//                ownerProvenance.ts - Which joined write reaches each hand-off, through helpers and every branch - Dependencies: typescript, sentCensus
// ------------------------------------------------------------------------------------------------
// A hand-off is a call that passes a joined write where its callee declares one (`native.dispatch`'s owner, a
// port such as `run`, `reconfigure`, `start` or a disposal), `register`'s receiver, or a function that takes a
// write widened to a function type that cannot pass one. Each hand-off's write is traced inside the operation
// making the call: through locals and every assignment to them, destructuring, object members and spreads, both
// sides of conditionals, `??` and `||`, and helpers' returns with their parameters bound to the call's arguments.
// A helper is followed only when its callee can hold that one function: a function declaration, or a `const`
// bound to it, never assigned, whose type is no union. A value declared in a function outside that chain, or at
// module level, belongs to no operation. The origins are the operation's own creation (a direct call of the
// creator; any other reference to it counts as a creation where it appears), a write parameter it forwards (with
// the default it falls back to), or none.

import { relative, sep } from 'node:path';
import ts from 'typescript';
import { ancestors, assigning, type Body, enclosingFunction, isBody, strip, valuePosition } from './ownerSyntax.js';
import { cursorSourceProgram } from './sentCensus.js';

type Leaf =
  | { readonly kind: 'created'; readonly node: ts.CallExpression }
  | { readonly kind: 'forwarded'; readonly node: ts.ParameterDeclaration; readonly fallback?: ts.CallExpression }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unknown'; readonly reason: string };
type Value = Leaf | { readonly kind: 'object'; readonly entries: readonly Entry[] };
type Entry = { readonly name: string; readonly values: readonly Value[] } | { readonly spread: readonly Value[] };
interface Frame {
  readonly fn: Body;
  readonly parent: Frame | undefined;
  // A helper's parameters as one call binds them; `undefined` for an omitted argument.
  readonly bound?: ReadonlyMap<ts.ParameterDeclaration, readonly Value[] | undefined>;
}
export type OwnerOrigin =
  | { readonly kind: 'created'; readonly site: string }
  | { readonly kind: 'forwarded'; readonly site: string; readonly fallback?: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unknown'; readonly reason: string };

const DEPTH = 24;
const ABSENT: Leaf = { kind: 'absent' };
const unknown = (reason: string): Leaf => ({ kind: 'unknown', reason });
const nonNullish = (values: readonly Value[]) => values.filter(value => value.kind !== 'absent');

/** Every hand-off of a joined write in `src/node` with the origins its write has there, and every write created. */
export function cursorOwnerProvenance(patch?: ReadonlyMap<string, string>) {
  const { files, program, checker } = cursorSourceProgram([], patch);
  const root = files[0]!.slice(0, files[0]!.lastIndexOf(`${sep}src${sep}`));
  const joined = files.find(file => file.endsWith(`${sep}joinedWrite.ts`))!;
  const sources = files.filter(file => file !== joined).map(file => program.getSourceFile(file)!);
  const named = (node: ts.Node) => (isBody(node) || ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node) || ts.isParameter(node))
    && node.name !== undefined && !ts.isObjectBindingPattern(node.name) && !ts.isArrayBindingPattern(node.name) ? [node.name.getText()] : [];
  const site = (node: ts.Node) => {
    const path = named(node);
    for (let parent = node.parent; parent; parent = parent.parent) path.unshift(...named(parent));
    return `${relative(root, node.getSourceFile().fileName)} ${path.join('.')}`;
  };
  const isWrite = (type: ts.Type) => checker.getNonNullableType(type).getProperty('register')?.declarations
    ?.some(declaration => declaration.getSourceFile().fileName === joined) === true;
  const takesWrite = (type: ts.Type) => checker.getNonNullableType(type).getCallSignatures()
    .some(signature => signature.getParameters().some(parameter => isWrite(checker.getTypeOfSymbol(parameter))));
  const declarationOf = (identifier: ts.Identifier) => {
    const parent = identifier.parent;
    let symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === identifier
      ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(identifier);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  };
  const creator = program.getSourceFile(joined)!.statements.find(statement => ts.isFunctionDeclaration(statement)
    && statement.name?.text === 'createCursorJoinedWrite');
  const isCreator = (node: ts.Node) => ts.isIdentifier(node) && declarationOf(node) === creator;
  const creates = (call: ts.CallExpression) => isCreator(strip(call.expression));

  // Every assignment in the provider's sources to each local or parameter; `null` for one inside a destructuring target.
  const assignments = new Map<ts.Node, (ts.Expression | null)[]>();
  const all: ts.Node[] = [];
  for (const source of sources) {
    const visit = (node: ts.Node): void => {
      all.push(node);
      if (ts.isBinaryExpression(node) && assigning.has(node.operatorToken.kind)) {
        const target = strip(node.left);
        const record = (identifier: ts.Identifier, value: ts.Expression | null) => {
          const declaration = declarationOf(identifier);
          if (declaration) assignments.set(declaration, [...assignments.get(declaration) ?? [], value]);
        };
        if (ts.isIdentifier(target)) record(target, node.right);
        else if (ts.isObjectLiteralExpression(target) || ts.isArrayLiteralExpression(target)) {
          const inner = (child: ts.Node): void => { if (ts.isIdentifier(child)) record(child, null); ts.forEachChild(child, inner); };
          inner(target);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  const chain = (node: ts.Node) => ancestors(node).filter(isBody).reduceRight<Frame | undefined>((parent, fn) => ({ fn, parent }), undefined);
  const frameOf = (declaration: ts.Node, frame: Frame | undefined) => {
    const fn = enclosingFunction(declaration);
    for (let at = frame; at; at = at.parent) if (at.fn === fn) return at;
    return undefined;
  };

  function member(values: readonly Value[], name: string): Value[] {
    return values.flatMap((value): Value[] => {
      if (value.kind === 'absent' || value.kind === 'unknown') return [value];
      if (value.kind !== 'object') return [unknown(`member ${name} of a write`)];
      for (let index = value.entries.length - 1; index >= 0; index--) {
        const entry = value.entries[index]!;
        if ('name' in entry) { if (entry.name === name) return [...entry.values]; continue; }
        if (entry.spread.some(spread => spread.kind !== 'object')) return [unknown(`member ${name} of a spread`)];
        const found = member(entry.spread, name).filter(found => found.kind !== 'absent');
        if (found.length) return found;
      }
      return [ABSENT];
    });
  }

  function assigned(declaration: ts.Node, frame: Frame | undefined, seen: ReadonlySet<ts.Node>, depth: number): Value[] {
    return (assignments.get(declaration) ?? []).flatMap(value => value === null ? [unknown('destructuring assignment')]
      : evaluate(value, frame, seen, depth + 1));
  }

  function parameter(declaration: ts.ParameterDeclaration, owner: Frame, frame: Frame | undefined, seen: ReadonlySet<ts.Node>, depth: number): Value[] {
    const later = assigned(declaration, frame, seen, depth);
    if (owner.bound?.has(declaration)) {
      const supplied = owner.bound.get(declaration);
      const initial = supplied ?? (declaration.initializer ? evaluate(declaration.initializer, owner, seen, depth + 1) : [ABSENT]);
      return [...initial, ...later];
    }
    if (!isWrite(checker.getTypeAtLocation(declaration))) return [unknown(`parameter ${declaration.name.getText()}`), ...later];
    if (!declaration.initializer) return [{ kind: 'forwarded', node: declaration }, ...later];
    const fallback = evaluate(declaration.initializer, owner, seen, depth + 1);
    const [created] = fallback;
    return fallback.length === 1 && created?.kind === 'created'
      ? [{ kind: 'forwarded', node: declaration, fallback: created.node }, ...later]
      : [unknown(`default of ${declaration.name.getText()}`), ...later];
  }

  function identifier(node: ts.Identifier, frame: Frame | undefined, seen: ReadonlySet<ts.Node>, depth: number): Value[] {
    if (node.text === 'undefined') return [ABSENT];
    const declaration = declarationOf(node);
    if (!declaration) return [unknown(`unresolved ${node.text}`)];
    // A cycle through an assignment adds nothing the other paths do not.
    if (seen.has(declaration)) return [];
    const next = new Set(seen).add(declaration);
    const owner = frameOf(declaration, frame);
    if (!owner) return [unknown(`${node.text} belongs to no operation in this chain`)];
    if (ts.isParameter(declaration)) return parameter(declaration, owner, frame, next, depth);
    if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)) {
      if (!ts.isVariableDeclarationList(declaration.parent)) return [unknown(`binding ${node.text}`)];
      const initial = declaration.initializer ? evaluate(declaration.initializer, frame, next, depth + 1) : [ABSENT];
      return [...initial, ...assigned(declaration, frame, next, depth)];
    }
    if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent) && !declaration.dotDotDotToken) {
      const holder = declaration.parent.parent;
      const whole = ts.isVariableDeclaration(holder) && holder.initializer ? evaluate(holder.initializer, frame, next, depth + 1)
        : ts.isParameter(holder) && owner.bound?.has(holder) ? owner.bound.get(holder) ?? [ABSENT] : [unknown(`binding ${node.text}`)];
      const key = declaration.propertyName ?? declaration.name;
      const values = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? member(whole, key.text) : [unknown(`binding ${node.text}`)];
      const fallback = declaration.initializer && values.some(value => value.kind === 'absent')
        ? evaluate(declaration.initializer, frame, next, depth + 1) : [];
      return [...(fallback.length ? nonNullish(values) : values), ...fallback, ...assigned(declaration, frame, next, depth)];
    }
    return [unknown(`declaration of ${node.text}`)];
  }

  function returned(target: Body, frame: Frame, seen: ReadonlySet<ts.Node>, depth: number): Value[] {
    if (!ts.isBlock(target.body)) return evaluate(target.body, frame, seen, depth + 1);
    const values: Value[] = [];
    let returns = 0;
    const visit = (node: ts.Node): void => {
      if (node !== target.body && isBody(node)) return;
      if (ts.isReturnStatement(node)) { returns++; values.push(...node.expression ? evaluate(node.expression, frame, seen, depth + 1) : [ABSENT]); }
      ts.forEachChild(node, visit);
    };
    visit(target.body);
    return returns ? values : [ABSENT];
  }

  // The static signature names the function a callee was declared with; only these callees can hold no other.
  const holdsOnly = (node: ts.CallExpression, target: Body) => {
    const callee = strip(node.expression);
    const declaration = ts.isIdentifier(callee) && !checker.getTypeAtLocation(callee).isUnion() ? declarationOf(callee) : undefined;
    if (!declaration || assignments.has(declaration)) return false;
    return ts.isFunctionDeclaration(declaration) ? declaration === target : ts.isVariableDeclaration(declaration)
      && (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0 && declaration.initializer !== undefined
      && strip(declaration.initializer) === target;
  };

  function call(node: ts.CallExpression, frame: Frame | undefined, seen: ReadonlySet<ts.Node>, depth: number): Value[] {
    if (creates(node)) return [{ kind: 'created', node }];
    const target = checker.getResolvedSignature(node)?.getDeclaration();
    if (!target || !isBody(target) || !sources.includes(target.getSourceFile())) return [unknown(`call ${node.expression.getText()}`)];
    if (!holdsOnly(node, target)) return [unknown(`callee ${node.expression.getText()} can hold another function`)];
    const lexical = ancestors(target);
    let parent: Frame | undefined;
    for (let at = frame; at && !parent; at = at.parent) if (lexical.includes(at.fn)) parent = at;
    const bound = new Map(target.parameters.map((declaration, index): [ts.ParameterDeclaration, readonly Value[] | undefined] => {
      const argument = node.arguments[index];
      if (declaration.dotDotDotToken || (argument && ts.isSpreadElement(argument))) return [declaration, [unknown('spread argument')]];
      return [declaration, argument ? evaluate(argument, frame, seen, depth + 1) : undefined];
    }));
    return returned(target, { fn: target, parent, bound }, seen, depth);
  }

  function evaluate(expression: ts.Expression, frame: Frame | undefined, seen: ReadonlySet<ts.Node>, depth: number): Value[] {
    if (depth > DEPTH) return [unknown('too deep')];
    const value = strip(expression);
    const next = (inner: ts.Expression) => evaluate(inner, frame, seen, depth + 1);
    if (ts.isAwaitExpression(value)) return next(value.expression);
    if (ts.isVoidExpression(value)) return [ABSENT];
    if (ts.isIdentifier(value)) return identifier(value, frame, seen, depth);
    if (ts.isCallExpression(value)) return call(value, frame, seen, depth);
    if (ts.isConditionalExpression(value)) return [...next(value.whenTrue), ...next(value.whenFalse)];
    if (ts.isBinaryExpression(value)) {
      const operator = value.operatorToken.kind;
      if (operator === ts.SyntaxKind.EqualsToken || operator === ts.SyntaxKind.CommaToken) return next(value.right);
      if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
        ts.SyntaxKind.BarBarEqualsToken].includes(operator)) return [...nonNullish(next(value.left)), ...next(value.right)];
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return [ABSENT, ...next(value.right)];
    }
    if (ts.isPropertyAccessExpression(value)) return member(next(value.expression), value.name.text);
    if (ts.isElementAccessExpression(value) && ts.isStringLiteralLike(value.argumentExpression)) {
      return member(next(value.expression), value.argumentExpression.text);
    }
    if (ts.isObjectLiteralExpression(value)) {
      return [{ kind: 'object', entries: value.properties.map((property): Entry => {
        if (ts.isSpreadAssignment(property)) return { spread: next(property.expression) };
        const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) ? property.name.text : undefined;
        if (name === undefined) return { spread: [unknown('computed member')] };
        if (ts.isPropertyAssignment(property)) return { name, values: next(property.initializer) };
        if (ts.isShorthandPropertyAssignment(property)) return { name, values: identifier(property.name, frame, seen, depth + 1) };
        return { name, values: [unknown(`method ${name}`)] };
      }) }];
    }
    return [unknown(ts.SyntaxKind[value.kind])];
  }

  const origins = (values: readonly Value[]): OwnerOrigin[] => {
    const found = new Map<string, OwnerOrigin>();
    for (const value of values) {
      const origin: OwnerOrigin = value.kind === 'created' ? { kind: 'created', site: site(value.node) }
        : value.kind === 'forwarded' ? { kind: 'forwarded', site: site(value.node), ...(value.fallback ? { fallback: site(value.fallback) } : {}) }
        : value.kind === 'object' ? { kind: 'unknown', reason: 'an object, not a write' } : value;
      found.set(JSON.stringify(origin), origin);
    }
    return [...found.values()];
  };
  const handOffs: { readonly key: string; readonly origins: readonly OwnerOrigin[] }[] = [];
  const keys = new Map<string, number>();
  const handOff = (node: ts.Node, label: string, argument: ts.Expression | undefined) => {
    const key = `${site(node)} ${label}`;
    const seen = (keys.get(key) ?? 0) + 1;
    keys.set(key, seen);
    handOffs.push({ key: seen === 1 ? key : `${key} (${seen})`,
      origins: origins(argument ? evaluate(argument, chain(argument), new Set(), 0) : [ABSENT]) });
  };
  const created: string[] = [];
  const direct = new Set<ts.Node>();
  for (const node of all) {
    // A reference to the creator that no direct call makes (`.call`, `.bind`, a value) creates a write where it is.
    if (isCreator(node) && !direct.has(node) && !ts.isImportSpecifier(node.parent) && !ts.isExportSpecifier(node.parent)
      && !ancestors(node).some(ts.isTypeQueryNode)) created.push(site(node));
    if (ts.isCallExpression(node)) {
      if (creates(node)) { created.push(site(node)); direct.add(strip(node.expression)); }
      const callee = node.expression.getText().replace(/\s+/gu, '');
      const signature = checker.getResolvedSignature(node);
      const target = signature?.getDeclaration();
      // Only the provider's own callees take an owner; a container that holds a write is no hand-off.
      if (target && sources.includes(target.getSourceFile())) signature!.getParameters().forEach((parameter, index) => {
        const declaration = parameter.valueDeclaration;
        if (declaration && ts.isParameter(declaration) && declaration.dotDotDotToken) return;
        if (isWrite(checker.getTypeOfSymbolAtLocation(parameter, node))) handOff(node, `${callee}#${index}`, node.arguments[index]);
      });
      if (ts.isPropertyAccessExpression(node.expression) && target?.getSourceFile().fileName === joined && node.expression.name.text === 'register') {
        handOff(node, callee, node.expression.expression);
      }
    }
    // A function that takes a write, passed where its callers can no longer pass one.
    const types = valuePosition(checker, node);
    if (types && types[0].getCallSignatures().length && !takesWrite(types[0]) && takesWrite(types[1])) {
      handOff(node, `widened ${node.getText().replace(/\s+/gu, '')}`, undefined);
    }
  }
  return { handOffs, created: created.sort() };
}

/** One origin as a census line: the operation's own write, a forwarded parameter, no write, or an untraced value. */
export function ownerLabel(origin: OwnerOrigin) {
  if (origin.kind === 'created') return `owner ${origin.site}`;
  if (origin.kind === 'forwarded') return `forwards ${origin.site}${origin.fallback ? `, else its default ${origin.fallback}` : ''}`;
  return origin.kind === 'absent' ? 'no owner' : `untraced (${origin.reason})`;
}
