import ts from 'typescript';

import { hasBody, named, namePath, placeOf, type createCloseCallGraph } from './closeCallGraph.js';
import type { LifecycleMethod } from './publicLifecycleSurface.js';

type Graph = ReturnType<typeof createCloseCallGraph>;
type Body = ts.FunctionLikeDeclaration;
type Wait = ts.AwaitExpression | ts.ForOfStatement | ts.YieldExpression;
type Coverage = 'caller wait' | 'owned work' | 'cleanup wait' | 'unclassified';
type Ownership = { readonly boundary: string; readonly cleanup: boolean };

function isProviderSource(node: ts.Node): boolean {
  const place = placeOf(node.getSourceFile().fileName);
  return place?.name === 'provider-codex' && place.part === 'src';
}

export function lifecycleLocation(node: ts.Node): string {
  const source = node.getSourceFile();
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart());
  return `${named(source.fileName)}:${line + 1}:${character + 1}`;
}

function callableName(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return undefined;
}

function observerBoundary(node: Body): boolean {
  return /(?:^|\.)(?:invokeCodexCallback|callCodexApplication|notifyCodexObserver|readCodexCallback)$/u.test(namePath(node));
}

/** Stock library iterator declarations have no provider implementation symbol. The producing call is their origin. */
function producer(method: LifecycleMethod, byPath: Map<string, LifecycleMethod>): LifecycleMethod | undefined {
  const marker = method.path.indexOf('.[Symbol.asyncIterator]');
  if (marker < 0) return undefined;
  const prefix = method.path.slice(0, marker);
  if (prefix.endsWith('().outputs')) return byPath.get(prefix.slice(0, -'().outputs'.length));
  if (prefix.endsWith('()')) return byPath.get(prefix.slice(0, -2));
  return undefined;
}

export function inspectLifecycleGraph(graph: Graph, methods: readonly LifecycleMethod[]) {
  const byPath = new Map(methods.map((method) => [method.path, method]));
  const waits = new Map<Wait, { readonly routes: Set<string>; readonly coverage: Set<Coverage>; readonly owners: Set<string> }>();
  const functions = new Set<Body>();
  const exposedWaits = new Set<Wait>();
  const invalidCallerWaits = new Set<ts.CallExpression>();
  const missing = new Set<string>();
  const cache = new Map<ts.Expression, readonly Body[]>();
  const bodies = (expression: ts.Expression): readonly Body[] => {
    const found = cache.get(expression);
    if (found) return found;
    const resolved = graph.resolveExpression(expression, new Set()).flatMap((target) =>
      target.kind === 'function' ? [target.node] : []);
    cache.set(expression, resolved);
    return resolved;
  };
  const callerWait = (call: ts.CallExpression): boolean => {
    const declaration = graph.checker.getResolvedSignature(call)?.getDeclaration();
    if (!declaration || !hasBody(declaration)) return false;
    const filename = named(declaration.getSourceFile().fileName);
    const path = namePath(declaration);
    return filename === 'provider-codex/src/node/client/joinedCall.ts'
      && /(?:^|\.)(?:waitForCodexCaller|wait|observe)$/u.test(path);
  };
  const hasCallerSignal = (call: ts.CallExpression): boolean => {
    const { checker } = graph;
    const signal = call.arguments[1];
    const parameter = checker.getResolvedSignature(call)?.parameters[1];
    if (!signal || !parameter || ts.isSpreadElement(signal)) return false;
    const supplied = checker.getTypeAtLocation(signal).getNonNullableType();
    const expected = checker.getTypeOfSymbolAtLocation(parameter, signal).getNonNullableType();
    if (supplied.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never | ts.TypeFlags.Unknown)) return false;
    return checker.isTypeAssignableTo(supplied, expected);
  };

  const cleanupOwner = (call: ts.CallExpression): boolean => {
    const declaration = graph.checker.getResolvedSignature(call)?.getDeclaration();
    if (!declaration) return false;
    return namePath(declaration) === 'enterCleanupAttempt'
      && named(declaration.getSourceFile().fileName).startsWith('agent-runtime/');
  };
  const guardedInitializers = new Map<ts.Expression, Ownership>();
  for (const source of graph.program.getSourceFiles()) {
    if (!isProviderSource(source)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && callerWait(node)) {
        if (!hasCallerSignal(node)) invalidCallerWaits.add(node);
        const operation = node.arguments[0];
        if (!invalidCallerWaits.has(node) && operation && ts.isIdentifier(operation)) {
          const declaration = graph.checker.getSymbolAtLocation(operation)?.valueDeclaration;
          if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
            guardedInitializers.set(declaration.initializer, { boundary: lifecycleLocation(node), cleanup: false });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  for (const method of methods) {
    const origin = producer(method, byPath) ?? method;
    const queue: { fn: Body; owned: Ownership | undefined }[] = origin.declarations.flatMap((declaration) => graph.implementationOf(declaration)).flatMap((target) =>
      target.kind === 'function' ? [{ fn: target.node, owned: undefined }] : []);
    const roots = new Set(queue.map(({ fn }) => fn));
    if (!queue.length) missing.add(method.path);
    const seen = new Map<Body, Set<boolean>>();
    while (queue.length > 0) {
      const { fn, owned } = queue.pop()!;
      const prior = seen.get(fn) ?? new Set();
      if (prior.has(owned !== undefined) || !isProviderSource(fn)) continue;
      prior.add(owned !== undefined);
      seen.set(fn, prior);
      functions.add(fn);
      const visit = (node: ts.Node, inheritedOwner: Ownership | undefined): void => {
        const protectedWork = inheritedOwner ?? (ts.isExpression(node) ? guardedInitializers.get(node) : undefined);
        if (node !== fn && hasBody(node)) {
          // Nested callbacks and async generators can run after their parent returns. Keep the owner's information
          // when the enclosing expression hands one to a race, but never infer ownership from its lexical placement.
          queue.push({ fn: node, owned: protectedWork });
          return;
        }
        if (ts.isAwaitExpression(node) || ts.isForOfStatement(node) && node.awaitModifier
          || ts.isYieldExpression(node) && node.asteriskToken) {
          const site = waits.get(node) ?? { routes: new Set<string>(), coverage: new Set<Coverage>(), owners: new Set<string>() };
          site.routes.add(method.path);
          const guarded = node.expression && ts.isCallExpression(node.expression)
            && callerWait(node.expression) && !invalidCallerWaits.has(node.expression);
          if (roots.has(fn) && method.signal && !guarded && !protectedWork) exposedWaits.add(node);
          site.coverage.add(guarded ? 'caller wait' : protectedWork?.cleanup ? 'cleanup wait' : protectedWork ? 'owned work' : 'unclassified');
          if (protectedWork) site.owners.add(protectedWork.boundary);
          waits.set(node, site);
        }
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          // Calls through symbols, contextual object/class implementations and local aliases.
          for (const target of bodies(node.expression)) queue.push({ fn: target, owned: protectedWork });
          if (ts.isCallExpression(node)) {
            const cleanup = cleanupOwner(node);
            if (cleanup || callerWait(node) && !invalidCallerWaits.has(node)) {
              visit(node.expression, protectedWork);
              const boundary = { boundary: lifecycleLocation(node), cleanup };
              for (const [index, argument] of node.arguments.entries()) {
                visit(argument, index === (cleanup ? 1 : 0) ? boundary : protectedWork);
              }
              return;
            }
          }
        }
        ts.forEachChild(node, (child) => visit(child, protectedWork));
      };
      visit(fn, owned);
    }
  }
  return { waits, functions, missing, exposedWaits, invalidCallerWaits };
}

/** Calls through the application callback types reachable from this package's public parameter declarations. */
export function inspectApplicationCallbacks(graph: Graph, methods: readonly LifecycleMethod[]) {
  const { checker } = graph;
  const declarations = new Set<ts.Declaration>();
  const callbackSignatures = new Set<ts.SignatureDeclaration | ts.JSDocSignature>();
  const names = new Set<string>();
  const callbackAliases = new Map<ts.Symbol, string>();
  const typeAliases = (type: ts.TypeNode): ts.Symbol[] => {
    if (ts.isUnionTypeNode(type)) return type.types.flatMap(typeAliases);
    if (!ts.isTypeReferenceNode(type)) return [];
    const symbol = checker.getSymbolAtLocation(type.typeName);
    if (!symbol) return [];
    return [symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol];
  };
  function inputs(type: ts.Type, seen: Set<ts.Type>) {
    if (seen.has(type) || type.getSymbol()?.getName() === 'CodexAppServerProcess') return;
    seen.add(type);
    if (type.isUnionOrIntersection()) {
      for (const variant of type.types) inputs(variant, seen);
      return;
    }
    for (const property of type.getProperties()) {
      const sources = property.declarations?.filter((declaration) => placeOf(declaration.getSourceFile().fileName)) ?? [];
      for (const source of sources) {
        const value = checker.getTypeOfSymbolAtLocation(property, source).getNonNullableType();
        const signatures = (value.isUnion() ? value.types : [value]).flatMap((part) => part.getCallSignatures());
        if (signatures.length > 0) {
          declarations.add(source);
          names.add(property.name);
          if (ts.isPropertySignature(source) && source.type) {
            for (const alias of typeAliases(source.type)) callbackAliases.set(alias, property.name);
          }
          for (const signature of signatures) {
            if (signature.declaration) callbackSignatures.add(signature.declaration);
            inputs(checker.getAwaitedType(signature.getReturnType()) ?? signature.getReturnType(), seen);
          }
        } else if (value.flags & ts.TypeFlags.Object) inputs(value, seen);
      }
    }
  }
  const seenInputs = new Set<ts.Type>();
  for (const method of methods) for (const declaration of method.declarations) {
    const type = checker.getTypeAtLocation(declaration).getNonNullableType();
    for (const signature of type.getCallSignatures()) for (const parameter of signature.parameters) {
      inputs(checker.getTypeOfSymbolAtLocation(parameter, declaration), seenInputs);
    }
  }
  const callbackName = (expression: ts.Expression, seen = new Set<ts.Expression>()): string | undefined => {
    if (seen.has(expression)) return undefined;
    seen.add(expression);
    if (ts.isParenthesizedExpression(expression)) return callbackName(expression.expression, seen);
    if (ts.isBinaryExpression(expression)) return callbackName(expression.left, seen) ?? callbackName(expression.right, seen);
    const name = callableName(expression);
    if ((ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
      && (name === 'apply' || name === 'call')) {
      return callbackName(expression.expression, seen);
    }
    const symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expression) ? expression.name : expression);
    if (symbol?.declarations?.some((declaration) => declarations.has(declaration))) return name;
    const value = checker.getTypeAtLocation(expression).getNonNullableType();
    const signatures = value.getCallSignatures();
    if (signatures.some((signature) => signature.declaration && callbackSignatures.has(signature.declaration))) return name;
    if (signatures.some((signature) => signature.declaration && namePath(signature.declaration) === 'ProviderStderrOption')) return 'stderr';
    for (const declaration of symbol?.declarations ?? []) {
      if (ts.isParameter(declaration) && declaration.type) {
        for (const alias of typeAliases(declaration.type)) {
          const callback = callbackAliases.get(alias);
          if (callback) return callback;
        }
      }
      if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
        const origin = callbackName(declaration.initializer, seen);
        if (origin) return origin;
      }
      // Provider inputs copy the runtime's observer fields into more specific operation contracts.
      if (name && names.has(name) && /^on[A-Z]/u.test(name) && !hasBody(declaration)
        && (ts.isPropertySignature(declaration) || ts.isBindingElement(declaration))) return name;
    }
    return undefined;
  };
  const invokedCallback = (call: ts.CallExpression): string | undefined => {
    const declaration = checker.getResolvedSignature(call)?.getDeclaration();
    if (declaration && graph.program.isSourceFileDefaultLibrary(declaration.getSourceFile())
      && ts.isFunctionDeclaration(declaration) && declaration.name?.text === 'apply'
      && ts.isModuleBlock(declaration.parent) && ts.isModuleDeclaration(declaration.parent.parent)
      && declaration.parent.parent.name.text === 'Reflect') {
      const target = call.arguments[0];
      return target && callbackName(target);
    }
    return callbackName(call.expression);
  };
  const sites = new Map<ts.CallExpression, { readonly callback: string; readonly guarded: boolean }>();
  for (const source of graph.program.getSourceFiles()) {
    if (!isProviderSource(source)) continue;
    function visit(node: ts.Node, guarded: boolean): void {
      if (ts.isCallExpression(node)) {
        const callback = invokedCallback(node);
        if (callback) sites.set(node, { callback, guarded });
        const name = callableName(node.expression);
        const isInvoker = name !== undefined && /^(?:invokeCodexCallback|callCodexApplication|notifyCodexObserver|readCodexCallback)$/u.test(name)
          && graph.resolveExpression(node.expression, new Set()).some((target) =>
            target.kind === 'function' && isProviderSource(target.node) && observerBoundary(target.node));
        if (isInvoker) {
          const argument = node.arguments[0];
          const reference = argument && callbackName(argument);
          if (reference) sites.set(node, { callback: reference, guarded: true });
          visit(node.expression, guarded);
          for (const [index, argument] of node.arguments.entries()) visit(argument, guarded || index === 0);
          return;
        }
      }
      ts.forEachChild(node, (child) => visit(child, guarded));
    }
    visit(source, false);
  }
  return sites;
}
