// ------------------------------------------------------------------------------------------------
//                closeCallGraph.ts - The close census's call graph: the runtime, provider-kit and Codex read from source, and what a call or a value can reach - Dependencies: typescript
// ------------------------------------------------------------------------------------------------

import { readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { evidenceOf } from './closeJoins.js';

/** Codex's package, where this copy of the tests runs. */
const CODEX = `${realpathSync(fileURLToPath(new URL('../../', import.meta.url)))}/`;
/** The type root holding the Node declarations this package resolves, so no `@types` above its checkout is read. */
export const NODE_TYPES = dirname(dirname(fileURLToPath(import.meta.resolve('@types/node/package.json'))));
/**
 * Read from source: the runtime's wrappers above Codex's adapter, provider-kit's lifecycle beneath it, and Codex, each
 * where Codex's own dependency links lead, as the compiler resolves them. Paths are `<package>/<path in it>`.
 */
const PACKAGES = {
  'agent-runtime': `${realpathSync(join(CODEX, 'node_modules/@agen-ai/agent-runtime'))}/`,
  'provider-kit': `${realpathSync(join(CODEX, 'node_modules/@agen-ai/provider-kit'))}/`,
  'provider-codex': CODEX,
} as const;
type PackageName = keyof typeof PACKAGES;
export type CloseCallTarget = { readonly kind: 'function'; readonly node: ts.FunctionLikeDeclaration } | { readonly kind: 'outside' | 'unresolved'; readonly label: string };
/** How far a receiver is followed back to the objects it can be. */
const FLOW_DEPTH = 8;
/** A tracking call, by name, and the join that waits for the work it tracks. */
const JOINS = new Map([['trackOperation', 'joinOperations'], ['joinClose', 'disposeClients']]);


export const hasBody = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)
    || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node)) && node.body !== undefined;

export function declaredName(node: ts.Node): string | undefined {
  if (ts.isVariableDeclaration(node)) return ts.isIdentifier(node.name) ? node.name.text : undefined;
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
    || ts.isMethodDeclaration(node) || ts.isMethodSignature(node) || ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)
    || ts.isGetAccessorDeclaration(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) return node.name?.getText();
  return undefined;
}

export function namePath(node: ts.Node): string {
  const names: string[] = [];
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    const name = declaredName(current);
    if (name !== undefined) names.unshift(name);
  }
  return names.join('.') || '(module)';
}

/** The package, and whether `file` is its source, its testing source or its compiled declarations; outside them, undefined. */
export function placeOf(file: string): { readonly name: PackageName; readonly part: 'src' | 'testing' | 'dist' } | undefined {
  const found = (Object.entries(PACKAGES) as [PackageName, string][]).find(([, root]) => file.startsWith(root));
  if (found === undefined) return undefined;
  const [part, sub] = file.slice(found[1].length).split('/');
  if (part !== 'src' && part !== 'dist') return undefined;
  return { name: found[0], part: part === 'dist' ? 'dist' : sub === 'testing' ? 'testing' : 'src' };
}
/** `file` as the census names it: its package and its path there. */
export const named = (file: string) => {
  const name = placeOf(file)?.name;
  return name === undefined ? file : `${name}/${file.slice(PACKAGES[name].length)}`;
};

const sourceFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
});

/** The program over the three packages' sources, each contract member's implementations, and the call resolvers. */
export function createCloseCallGraph(sourceOverrides?: ReadonlyMap<string, string>) {
  const config = ts.getParsedCommandLineOfConfigFile(join(CODEX, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
  const options = { ...config?.options, noEmit: true, composite: false, declaration: false, declarationMap: false, rootDir: '/', skipLibCheck: true,
    types: ['node'], typeRoots: [NODE_TYPES] };
  const host = ts.createCompilerHost(options);
  if (sourceOverrides) {
    const readFile = host.readFile;
    host.readFile = (path) => sourceOverrides.get(named(path)) ?? readFile(path);
  }
  const program = ts.createProgram(Object.values(PACKAGES).flatMap((root) => sourceFiles(join(root, 'src'))), options, host);
  const checker = program.getTypeChecker();
  const keyOf = (node: ts.Node) => `${placeOf(node.getSourceFile().fileName)?.name ?? '?'}:${namePath(node)}`;

  /** Source declarations by package and name path, so a compiled declaration finds the code it was built from. */
  const declarations = new Map<string, ts.Node[]>();
  /** Each contract member's implementations in source, by the member's package and name path. */
  const implementations = new Map<string, ts.Node[]>();
  /**
   * The work a join waits for, by the join's name: `joinOperations()` joins each operation `trackOperation()` began, so
   * it reaches every function that begins one, and what that function waits on (a catalog read, the provider's
   * invocation, a race on the session's stop).
   */
  const joined = new Map<string, ts.FunctionLikeDeclaration[]>();
  const add = (map: Map<string, ts.Node[]>, key: string, node: ts.Node) => { map.set(key, [...(map.get(key) ?? []), node]); };
  /** A contract's member `name`, in whichever variant of a union declares it (an operations port's `supported` one). */
  const contractMembers = (type: ts.Type | undefined, name: string) => {
    const whole = type?.getNonNullableType();
    const variants = whole === undefined ? [] : whole.isUnion() ? whole.types : [whole];
    return [...new Set(variants.flatMap((variant) => checker.getPropertyOfType(variant, name)?.declarations ?? []))]
      .filter((declaration) => placeOf(declaration.getSourceFile().fileName));
  };
  for (const unit of program.getSourceFiles().filter((file) => placeOf(file.fileName)?.part !== undefined && placeOf(file.fileName)?.part !== 'dist')) {
    const visit = (node: ts.Node): void => {
      if (declaredName(node) !== undefined && !ts.isPropertyAssignment(node) && !ts.isShorthandPropertyAssignment(node)) add(declarations, keyOf(node), node);
      if (placeOf(unit.fileName)?.part === 'src' && ts.isObjectLiteralExpression(node)) {
        const frozen = ts.isCallExpression(node.parent) && node.parent.expression.getText() === 'Object.freeze' ? node.parent : node;
        // The freeze's own context, or the literal's, awaited too: a literal an async function returns is its promise's value.
        const contexts = [frozen, node].flatMap((at) => {
          const type = checker.getContextualType(at);
          return type === undefined ? [] : [type, checker.getAwaitedType(type) ?? type];
        });
        for (const member of node.properties) {
          const name = member.name?.getText();
          if (name === undefined || ts.isSpreadAssignment(member)) continue;
          const contracts = new Set(contexts.flatMap((type) => contractMembers(type, name)));
          for (const contract of contracts) if (contract !== member) add(implementations, keyOf(contract), member);
        }
      }
      if (placeOf(unit.fileName)?.part === 'src' && ts.isCallExpression(node) && JOINS.has(node.expression.getText().split('.').at(-1) ?? '')) {
        const join = JOINS.get(node.expression.getText().split('.').at(-1)!)!;
        let fn: ts.Node | undefined = node.parent;
        while (fn && !hasBody(fn)) fn = fn.parent;
        if (fn) joined.set(join, [...(joined.get(join) ?? []), fn as ts.FunctionLikeDeclaration]);
      }
      if (placeOf(unit.fileName)?.part === 'src' && ts.isClassDeclaration(node)) {
        for (const clause of node.heritageClauses ?? []) for (const implemented of clause.types) {
          for (const member of node.members) {
            const name = member.name?.getText();
            if (name !== undefined) for (const contract of contractMembers(checker.getTypeAtLocation(implemented), name)) add(implementations, keyOf(contract), member);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(unit);
  }

  const outsideLabel = (declaration: ts.Node) => {
    const file = declaration.getSourceFile().fileName;
    const source = /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/u.exec(file)?.[1] ?? named(file);
    return `${source === '@types/node' ? 'node' : source} ${namePath(declaration)}`;
  };
  const resolveDeclaration = (declaration: ts.Node, seen: Set<ts.Node>): CloseCallTarget[] => {
    if (seen.has(declaration)) return [];
    seen.add(declaration);
    const unit = declaration.getSourceFile();
    if (program.isSourceFileDefaultLibrary(unit)) return [];
    const place = placeOf(unit.fileName);
    if (place === undefined) return [{ kind: 'outside', label: outsideLabel(declaration) }];
    if (place.part === 'testing') return [];
    if (place.part === 'dist') {
      const found = declarations.get(keyOf(declaration)) ?? [];
      return found.length > 0 ? found.flatMap((source) => resolveDeclaration(source, seen)) : [{ kind: 'outside', label: keyOf(declaration) }];
    }
    if (hasBody(declaration)) return [{ kind: 'function', node: declaration }];
    if (ts.isClassDeclaration(declaration)) return declaration.members.filter(ts.isConstructorDeclaration).flatMap((constructor) => resolveDeclaration(constructor, seen));
    if ((ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration) || ts.isPropertyDeclaration(declaration)) && declaration.initializer) {
      return resolveExpression(declaration.initializer, seen);
    }
    if (ts.isShorthandPropertyAssignment(declaration)) {
      return (checker.getShorthandAssignmentValueSymbol(declaration)?.declarations ?? []).flatMap((value) => resolveDeclaration(value, seen));
    }
    if (ts.isBindingElement(declaration)) {
      const name = (declaration.propertyName ?? declaration.name).getText();
      return contractMembers(checker.getTypeAtLocation(declaration.parent), name).flatMap((member) => resolveDeclaration(member, seen));
    }
    if (ts.isPropertySignature(declaration) || ts.isMethodSignature(declaration)) {
      const found = implementations.get(keyOf(declaration)) ?? [];
      return found.length > 0 ? found.flatMap((member) => resolveDeclaration(member, seen)) : [{ kind: 'unresolved', label: keyOf(declaration) }];
    }
    return [];
  };
  /** The object literals `expression` can evaluate to, followed through variables, freezes, calls' returns and members. */
  const objectsOf = (expression: ts.Expression, depth: number): ts.ObjectLiteralExpression[] => {
    if (depth > FLOW_DEPTH) return [];
    const next = (inner: ts.Expression) => objectsOf(inner, depth + 1);
    if (ts.isObjectLiteralExpression(expression)) return [expression];
    if (ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression) || ts.isAsExpression(expression)
      || ts.isSatisfiesExpression(expression) || ts.isAwaitExpression(expression)) return next(expression.expression);
    if (ts.isConditionalExpression(expression)) return [...next(expression.whenTrue), ...next(expression.whenFalse)];
    if (ts.isBinaryExpression(expression)) return [...next(expression.left), ...next(expression.right)];
    if (ts.isCallExpression(expression)) {
      if (expression.expression.getText() === 'Object.freeze') return expression.arguments[0] ? next(expression.arguments[0]) : [];
      return resolveExpression(expression.expression, new Set()).flatMap((target) => target.kind === 'function' ? returnsOf(target.node).flatMap(next) : []);
    }
    if (ts.isPropertyAccessExpression(expression)) {
      return next(expression.expression).flatMap((object) => memberValues(object, expression.name.text)).flatMap((value) => ts.isExpression(value) ? next(value) : []);
    }
    if (!ts.isIdentifier(expression)) return [];
    let symbol = checker.getSymbolAtLocation(expression);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return (symbol?.declarations ?? []).flatMap((declaration) =>
      ts.isVariableDeclaration(declaration) && declaration.initializer && placeOf(declaration.getSourceFile().fileName)?.part === 'src' ? next(declaration.initializer) : []);
  };
  const returnsOf = (fn: ts.FunctionLikeDeclaration): ts.Expression[] => {
    if (fn.body && !ts.isBlock(fn.body)) return [fn.body];
    const found: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (node !== fn && hasBody(node)) return;
      if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
      ts.forEachChild(node, visit);
    };
    if (fn.body) visit(fn.body);
    return found;
  };
  /** What `object`'s member `name` is: a method, an initializer, or a shorthand's value; spreads are followed. */
  const memberValues = (object: ts.ObjectLiteralExpression, name: string): ts.Node[] => object.properties.flatMap((property): ts.Node[] => {
    if (ts.isSpreadAssignment(property)) return objectsOf(property.expression, FLOW_DEPTH - 2).flatMap((spread) => memberValues(spread, name));
    if (property.name?.getText() !== name) return [];
    if (ts.isPropertyAssignment(property)) return [property.initializer];
    if (ts.isShorthandPropertyAssignment(property)) return [property];
    return hasBody(property) ? [property] : [];
  });
  const resolveExpression = (expression: ts.Expression, seen: Set<ts.Node>): CloseCallTarget[] => {
    if (ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) {
      return resolveExpression(expression.expression, seen);
    }
    if (ts.isBinaryExpression(expression)) return [...resolveExpression(expression.left, seen), ...resolveExpression(expression.right, seen)];
    if (ts.isConditionalExpression(expression)) return [...resolveExpression(expression.whenTrue, seen), ...resolveExpression(expression.whenFalse, seen)];
    if (hasBody(expression)) return [{ kind: 'function', node: expression }];
    if (ts.isAwaitExpression(expression)) return resolveExpression(expression.expression, seen);
    if (ts.isCallExpression(expression)) {
      // A function a call returns, such as a factory's: the call's own targets' returns.
      if (expression.expression.getText() === 'Object.freeze') return [];
      if (ts.isPropertyAccessExpression(expression.expression) && expression.expression.name.text === 'bind') return resolveExpression(expression.expression.expression, seen);
      return resolveExpression(expression.expression, seen)
        .flatMap((target) => target.kind === 'function' ? returnsOf(target.node).flatMap((value) => resolveExpression(value, seen)) : []);
    }
    if (!ts.isIdentifier(expression) && !ts.isPropertyAccessExpression(expression)) return [];
    if (ts.isPropertyAccessExpression(expression) && (expression.name.text === 'call' || expression.name.text === 'apply')) {
      const called = resolveExpression(expression.expression, seen);
      if (called.length > 0) return called;
    }
    if (ts.isPropertyAccessExpression(expression)) {
      const values = objectsOf(expression.expression, 0).flatMap((object) => memberValues(object, expression.name.text));
      const flowed = values.flatMap((value) => hasBody(value) ? [{ kind: 'function' as const, node: value }]
        : ts.isShorthandPropertyAssignment(value) || !ts.isExpression(value) ? resolveDeclaration(value, seen) : resolveExpression(value, seen));
      if (flowed.length > 0) return flowed;
    }
    let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expression) ? expression.name : expression);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return (symbol?.declarations ?? []).flatMap((declaration) => resolveDeclaration(declaration, seen));
  };

  /** Whether a call's result can be waited on: an outside call that cannot is no wait of the close's. */
  const awaitable = (call: ts.Node) => {
    const type = checker.getTypeAtLocation(call).getNonNullableType();
    return (type.isUnion() ? type.types : [type]).some((member) => checker.getPropertyOfType(member, 'then') !== undefined);
  };
  const joinEvidence = [...JOINS].map(([tracker, join]) => evidenceOf(program, tracker, join));
  /** The functions whose work a call to `callee` joins, by its last name: only a join the code holds is followed. */
  const joinedBy = (callee: string) => {
    const join = callee.split('.').at(-1) ?? '';
    return joinEvidence.some((evidence) => evidence.join === join && evidence.holds) ? joined.get(join) ?? [] : [];
  };
  const implementationOf = (declaration: ts.Declaration): CloseCallTarget[] => {
    const candidates = implementations.get(keyOf(declaration)) ?? [];
    if (candidates.length === 0) return resolveDeclaration(declaration, new Set());
    return candidates.flatMap((candidate) => resolveDeclaration(candidate, new Set()));
  };
  return { program, checker, implementations, resolveDeclaration, resolveExpression, implementationOf, awaitable, joinedBy, joinEvidence };
}
