// The exported contracts seed the public wait graph. Internal work can outlive the public wait.
import { join } from 'node:path';

import ts from 'typescript';

import { callerWaitCall, callsApplication, unwrap, waitsForCaller } from './invocationCensus.js';
import { createValueOrigins, type Bindings } from './valueOrigins.js';

type Body = ts.SignatureDeclaration & { readonly body: ts.ConciseBody };
type Method = Readonly<{ path: string; name: string; container: ts.Type; callable: ts.Type }>;
type Site = Readonly<{ kind: 'unguarded-await' | 'unguarded-callback' | 'unowned-signal'; node: ts.Node; entry: string }>;

const hasBody = (node: ts.Node | undefined): node is Body =>
  node !== undefined && ts.isFunctionLike(node) && 'body' in node && node.body !== undefined;
const parts = (type: ts.Type) => type.isUnion() ? type.types : [type];
const structured = (type: ts.Type) => (type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) !== 0;

function contract(program: ts.Program, checker: ts.TypeChecker, root: string) {
  const source = program.getSourceFile(join(root, 'src/node/index.ts'));
  const publicExports = source && checker.getSymbolAtLocation(source);
  const methods: Method[] = [];
  const callbacks = new Set<ts.SignatureDeclaration>();
  const resultAncestors = new Set<ts.Type>();
  const seenInputs = new Set<ts.Type>();
  const exported = new Map<string, Body>();
  const declaredType = (member: ts.Symbol) => checker.getTypeOfSymbol(member);
  const traversable = (type: ts.Type) => structured(type) && !checker.isArrayType(type) && !checker.isTupleType(type)
    && !(type.isIntersection() && type.types.some((part) => (part.flags & ts.TypeFlags.StringLike) !== 0));

  function input(type: ts.Type) {
    for (const branch of parts(type)) {
      if (!traversable(branch) || seenInputs.has(branch)) continue;
      const symbol = branch.getSymbol();
      if (symbol?.getDeclarations()?.[0]?.getSourceFile().hasNoDefaultLib) continue;
      seenInputs.add(branch);
      for (const property of checker.getPropertiesOfType(branch)) {
        if (property.getDeclarations()?.[0]?.getSourceFile().hasNoDefaultLib) continue;
        const value = declaredType(property);
        if (!value) continue;
        if (parts(value).some((candidate) => candidate.getCallSignatures().length > 0)) {
          // Transport, process creation and the clock are injected dependencies.
          const name = property.getName();
          if (symbol?.getName() === 'OpenCodeProviderOptions' && ['fetch', 'spawn', 'now'].includes(name)) continue;
          for (const sig of parts(value).flatMap((candidate) => [...candidate.getCallSignatures()])) {
            const declaration = sig.getDeclaration();
            if (declaration) callbacks.add(declaration);
          }
        } else input(value);
      }
    }
  }

  function result(type: ts.Type, path: string) {
    for (const branch of parts(type)) {
      if (!traversable(branch) || resultAncestors.has(branch)) continue;
      resultAncestors.add(branch);
      const awaited = checker.getAwaitedType(branch);
      if (awaited && awaited !== branch) {
        result(awaited, path);
        resultAncestors.delete(branch);
        continue;
      }
      const nameOfType = branch.getSymbol()?.getName() ?? '';
      const iterator = /^(Async.*Iterable|AsyncIterator|AsyncGenerator)/u.test(nameOfType);
      for (const property of checker.getPropertiesOfType(branch)) {
        if (!iterator && property.getDeclarations()?.[0]?.getSourceFile().hasNoDefaultLib) continue;
        const value = declaredType(property);
        if (!value) continue;
        const key = property.getName();
        const name = key.startsWith('__@asyncIterator') ? '[Symbol.asyncIterator]' : key;
        for (const callable of parts(value)) for (const sig of callable.getCallSignatures()) {
          methods.push({ path: path + '.' + name, name, container: branch, callable });
          for (const parameter of sig.getParameters()) {
            const type = declaredType(parameter);
            if (type) input(type);
          }
          result(sig.getReturnType(), path + '.' + name + '()');
        }
        result(value, path + '.' + name);
      }
      resultAncestors.delete(branch);
    }
  }

  for (const reference of publicExports ? checker.getExportsOfModule(publicExports) : []) {
    const symbol = reference.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(reference) : reference;
    const declaration = symbol.valueDeclaration;
    if (!declaration) continue;
    if (hasBody(declaration)) exported.set(reference.getName(), declaration);
    for (const sig of checker.getTypeOfSymbolAtLocation(symbol, declaration).getCallSignatures()) {
      for (const parameter of sig.getParameters()) {
        const type = declaredType(parameter);
        if (type) input(type);
      }
      result(sig.getReturnType(), reference.getName() + '()');
    }
  }
  return { methods, callbacks, exported };
}

export function openCodePublicWaitCensus(program: ts.Program, checker: ts.TypeChecker, root: string) {
  const { methods, callbacks, exported } = contract(program, checker, root);
  const matched = new Map<Body, Set<string>>();
  const sites: Site[] = [];
  const sourceRoot = join(root, 'src/node') + '/';
  const sourceFiles = program.getSourceFiles().filter((source) => source.fileName.startsWith(sourceRoot));

  function bodyOf(candidate: ts.Expression, followed = new Set<ts.Symbol>()): Body | undefined {
    const expression = unwrap(candidate);
    if (hasBody(expression)) return expression;
    const name = ts.isPropertyAccessExpression(expression) ? expression.name : expression;
    let symbol = checker.getSymbolAtLocation(name);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    if (!symbol || followed.has(symbol)) return undefined;
    followed.add(symbol);
    if (symbol.valueDeclaration && ts.isShorthandPropertyAssignment(symbol.valueDeclaration)) {
      symbol = checker.getShorthandAssignmentValueSymbol(symbol.valueDeclaration);
    }
    const declaration = symbol?.valueDeclaration;
    if (hasBody(declaration)) return declaration;
    if (declaration && (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) && declaration.initializer) {
      return bodyOf(declaration.initializer, followed);
    }
    return undefined;
  }

  for (const source of sourceFiles) {
    const visit = (node: ts.Node) => {
      if ((ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
        && (ts.isObjectLiteralExpression(node.parent) || ts.isClassLike(node.parent))) {
        const key = node.name.getText();
        const contextual = ts.isObjectLiteralExpression(node.parent) ? checker.getContextualType(node.parent) : undefined;
        const named = methods.filter((method) => method.name === key);
        if (named.length) {
          const body = ts.isMethodDeclaration(node) ? (hasBody(node) ? node : undefined)
            : bodyOf(ts.isPropertyAssignment(node) ? node.initializer : node.name);
          if (body) {
            const object = checker.getTypeAtLocation(node.parent);
            for (const method of named) {
              const expected = method.container.getSymbol()?.getName();
              const contextualPort = contextual?.getSymbol()?.getName();
              const ownCallable = checker.getTypeAtLocation(node.name);
              // Optional spread members can implement an isolated port method before the port's kind is attached.
              const typedMember = checker.isTypeAssignableTo(ownCallable, method.callable)
                && ownCallable.getCallSignatures().some((signature) => signature.getParameters().length > 0)
                && checker.getPropertiesOfType(object).length === 1;
              const iterator = /^Async(?:Iterable)?Iterator$/u.test(expected ?? '') && /^Async(?:Iterable)?Iterator$/u.test(contextualPort ?? '');
              if (contextual === method.container || checker.isTypeAssignableTo(object, method.container) || iterator || typedMember) {
                const paths = matched.get(body) ?? new Set();
                paths.add(method.path);
                matched.set(body, paths);
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  const callbackInvoker = (call: ts.CallExpression) => {
    const declaration = checker.getResolvedSignature(call)?.getDeclaration();
    return declaration !== undefined && ts.isFunctionDeclaration(declaration)
      && declaration.getSourceFile().fileName.endsWith('/applicationCallbacks.ts') && declaration.name?.text !== 'openCodeThenable';
  };

  type Arguments = Bindings;
  // A wait is bounded only by the input signal of the innermost public operation reading it. The instance boundary's
  // `guarded` wrapper is every public member; its first argument is that call's input.
  const entryBodies = new Set<ts.Node>([...matched.keys(), ...exported.values()]);
  const boundary = (body: ts.Node) => ts.isFunctionExpression(body) && body.name?.text === 'guarded'
    && body.getSourceFile().fileName === join(sourceRoot, 'instanceBoundary.ts');
  const operationOf = (node: ts.Node) => {
    for (let at = node.parent; at; at = at.parent) if (entryBodies.has(at) || boundary(at)) return at;
    return undefined;
  };
  // An operation whose input carries a signal waits on its own. A reader's step has none and inherits its stream's.
  const signalTyped = (type: ts.Type) => parts(type).some((branch) => branch.getSymbol()?.getName() === 'AbortSignal');
  const ownsSignal = (body: ts.Node) => hasBody(body) && body.parameters.some((parameter) => parts(checker.getTypeAtLocation(parameter))
    .some((branch) => signalTyped(branch) || checker.getPropertiesOfType(branch).some((property) => signalTyped(checker.getTypeOfSymbol(property)))));
  let operation: ts.Node | undefined;
  const signals = createValueOrigins({ checker, sourceFiles, signals: true, root: (parameter, reference) => operationOf(reference) === parameter.parent
    && (operation === undefined || parameter.parent === operation || !ownsSignal(operation)) });
  const ownSignal = (candidate: ts.Expression | undefined, argumentsOf: Arguments = new Map(), path: readonly string[] = []) =>
    candidate !== undefined && signals.rooted(signals.origins(candidate, argumentsOf, path));
  const cleanupOwner = program.getSourceFile(join(sourceRoot, 'cleanupOwner.ts'));
  // A cleanup pass registers with a write under its attempt's own signal, which the cleanup owner publishes.
  const departureSignal = (candidate: ts.Expression | undefined) => {
    const origins = candidate === undefined ? [] : signals.origins(candidate);
    return origins.length > 0 && origins.every((origin) => origin.kind === 'root'
      || (origin.kind !== 'absent' && origin.node.getSourceFile() === cleanupOwner));
  };
  const joinedCalls = program.getSourceFile(join(sourceRoot, 'joinedCalls.ts'));
  // The caller stream's own withdrawal ends its pulls; each call into the primitive is checked for its caller's signal.
  const stream = joinedCalls?.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'openCodeCallerStream');
  const primitive = (node: ts.Node) => {
    for (let at = node.parent; at; at = at.parent) if (at === stream) return true;
    return false;
  };
  const writeCallers = joinedCalls?.statements.find((statement): statement is ts.ClassDeclaration => ts.isClassDeclaration(statement)
    && statement.name?.text === 'OpenCodeWriteCallers');
  const joinedWrite = writeCallers?.members.find((member): member is ts.MethodDeclaration => ts.isMethodDeclaration(member) && member.name.getText() === 'join');
  // A facade's own wait uses the signal it is given; each call is then checked for the caller's signal.
  const ownWait = (body: ts.Node | undefined, signal?: ts.Node): boolean => {
    const waits = (node: ts.Node): boolean => {
      const wait = ts.isCallExpression(node) ? callerWaitCall(checker, node) : undefined;
      if (wait?.signal && (signal === undefined || unwrap(wait.signal).getText() === signal.getText())) return true;
      return !!ts.forEachChild(node, waits);
    };
    return body !== undefined && waits(body);
  };
  const cleanupOwnsWait = ownWait(cleanupOwner);
  const joinOwnsWait = ownWait(joinedWrite, joinedWrite?.parameters[2]?.name);

  // Trace aliases and helper calls until their promise is owned, checking every suspension before it.
  const waitsFor = (expression: ts.Expression) => waitsForCaller(checker, expression);
  const returnedBody = (node: ts.Node) => (ts.isReturnStatement(node) ? node.expression : undefined);
  function bounds(body: Body, checking: Set<Body>, argumentsOf: Arguments): boolean {
    if (checking.has(body)) return false;
    checking.add(body);
    let naked = false;
    const inspect = (node: ts.Node) => {
      if (hasBody(node)) return;
      if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier)) {
        const limited = bounded(node.expression, checking, argumentsOf);
        naked ||= !limited;
        return;
      }
      const returned = returnedBody(node);
      if (returned && waitsFor(returned)) {
        const limited = bounded(returned, checking, argumentsOf);
        naked ||= !limited;
        return;
      }
      ts.forEachChild(node, inspect);
    };
    if (ts.isBlock(body.body)) inspect(body.body);
    else naked = waitsFor(body.body) && !bounded(body.body, checking, argumentsOf);
    checking.delete(body);
    return !naked;
  }

  function bounded(candidate: ts.Expression, checking = new Set<Body>(), argumentsOf: Arguments = new Map()): boolean {
    const expression = unwrap(candidate);
    if (ts.isAwaitExpression(expression)) return bounded(expression.expression, checking, argumentsOf);
    if (ts.isConditionalExpression(expression)) {
      return [expression.whenTrue, expression.whenFalse].every((arm) => !waitsFor(arm) || bounded(arm, checking, argumentsOf));
    }
    if (ts.isIdentifier(expression)) {
      const declaration = checker.getSymbolAtLocation(expression)?.valueDeclaration;
      return !!(declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
        && declaration.initializer !== expression && bounded(declaration.initializer, checking, argumentsOf));
    }
    if (!ts.isCallExpression(expression)) return false;
    const wait = callerWaitCall(checker, expression);
    if (wait) return primitive(expression) || ownSignal(wait.signal, argumentsOf);
    const callee = expression.expression;
    const signature = checker.getResolvedSignature(expression)?.getDeclaration();
    if (ts.isPropertyAccessExpression(callee)) {
      if (['then', 'catch', 'finally'].includes(callee.name.text)) return bounded(callee.expression, checking, argumentsOf);
      // The typed cleanup and joined-write facades publish an independent wait before returning.
      if (signature?.getSourceFile() === cleanupOwner && ['attempt', 'pending'].includes(callee.name.text)) return cleanupOwnsWait;
      if (signature === joinedWrite) return joinOwnsWait && ownSignal(expression.arguments[2], argumentsOf);
    }
    const declaration = checker.getSymbolAtLocation(callee)?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isCallExpression(declaration.initializer)
      && checker.getResolvedSignature(declaration.initializer)?.getDeclaration()?.getSourceFile() === joinedCalls) {
      return joinOwnsWait && ownSignal(expression.arguments[2], argumentsOf, ['signal']);
    }
    if (ts.isPropertyAccessExpression(callee) && signature?.getSourceFile().hasNoDefaultLib) {
      if (callee.name.text === 'reject' || (callee.name.text === 'resolve' && !expression.arguments.some(waitsFor))) return true;
      // Forwarding a reader step retains the source's wait. Its concrete reader is checked at its own declaration.
      if (['next', 'return', 'throw'].includes(callee.name.text)
        && signature.getSourceFile().fileName.endsWith('lib.es2018.asynciterable.d.ts')) return true;
    }
    const parameter = declaration && ts.isParameter(declaration) ? checker.getSymbolAtLocation(declaration.name) : undefined;
    const supplied = parameter && argumentsOf.get(parameter);
    const body = (supplied && bodyOf(supplied)) ?? bodyOf(callee) ?? (hasBody(signature) ? signature : undefined);
    if (!body?.getSourceFile().fileName.startsWith(sourceRoot)) return false;
    const boundArguments = new Map(argumentsOf);
    body.parameters.forEach((parameter, index) => {
      const symbol = checker.getSymbolAtLocation(parameter.name);
      if (symbol) boundArguments.set(symbol, expression.arguments[index] ?? parameter.initializer ?? null);
    });
    return bounds(body, checking, boundArguments);
  }

  const entries = matched.size;
  for (const [name, body] of exported) matched.set(body, new Set([name]));
  for (const [body, entries] of matched) {
    const entry = [...entries].sort()[0]!;
    operation = body;
    const inspect = (expression: ts.Expression) => {
      if (!bounded(expression)) sites.push({ kind: 'unguarded-await', node: expression, entry });
    };
    const visit = (node: ts.Node) => {
      if (hasBody(node)) return;
      if (ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier)) {
        inspect(node.expression);
        return;
      }
      const returned = returnedBody(node);
      if (returned && waitsFor(returned)) {
        inspect(returned);
        return;
      }
      ts.forEachChild(node, visit);
    };
    if (ts.isBlock(body.body)) visit(body.body);
    else if (waitsFor(body.body)) inspect(body.body);
  }
  operation = undefined;

  for (const source of sourceFiles) {
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const expression = unwrap(node.expression);
        const name = ts.isPropertyAccessExpression(expression) ? expression.name.text : ts.isIdentifier(expression) ? expression.text : '';
        if (callsApplication(checker, node, callbacks)) {
          let guarded = false;
          for (let at = node.parent; at && at !== source; at = at.parent) {
            if (hasBody(at) && ts.isCallExpression(at.parent) && at.parent.arguments[0] === at && callbackInvoker(at.parent)) {
              guarded = true;
              break;
            }
          }
          if (!guarded) sites.push({ kind: 'unguarded-callback', node, entry: name });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  // A joined wait registers its caller's departure with the write wherever it is made, under an outer wait or not.
  const writeWait = writeCallers?.members.find((member): member is ts.MethodDeclaration => ts.isMethodDeclaration(member) && member.name.getText() === 'wait');
  for (const source of sourceFiles) {
    const visit = (node: ts.Node) => {
      if (node === writeCallers) return;
      if (ts.isCallExpression(node)) {
        const declaration = checker.getResolvedSignature(node)?.getDeclaration();
        operation = operationOf(node);
        if (declaration === joinedWrite && !ownSignal(node.arguments[2])) sites.push({ kind: 'unowned-signal', node, entry: 'join' });
        if (declaration === writeWait && node.arguments[0] && !departureSignal(node.arguments[0])) sites.push({ kind: 'unowned-signal', node, entry: 'wait' });
        operation = undefined;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { entries, sites };
}
