import ts from 'typescript';

export function unwrap(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression)
    || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression;
  return expression;
}

function member(expression: ts.Expression): { receiver: ts.Expression; name: string } | undefined {
  if (ts.isPropertyAccessExpression(expression)) return { receiver: expression.expression, name: expression.name.text };
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)) {
    return { receiver: expression.expression, name: expression.argumentExpression.text };
  }
  return undefined;
}

const standard = (checker: ts.TypeChecker, expression: ts.Expression) => checker.getTypeAtLocation(expression).getCallSignatures()
  .some((signature) => signature.getDeclaration()?.getSourceFile().hasNoDefaultLib);

export function referencedValue(checker: ts.TypeChecker, expression: ts.Expression): ts.Expression | undefined {
  const name = ts.isPropertyAccessExpression(expression) ? expression.name : expression;
  let symbol = checker.getSymbolAtLocation(name);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  if (symbol?.valueDeclaration && ts.isShorthandPropertyAssignment(symbol.valueDeclaration)) {
    symbol = checker.getShorthandAssignmentValueSymbol(symbol.valueDeclaration);
  }
  const declaration = symbol?.valueDeclaration;
  if (declaration && (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration))) return declaration.initializer;
  return undefined;
}

export function isBackgroundOwner(checker: ts.TypeChecker, candidate: ts.Expression, seen = new Set<ts.Expression>()): boolean {
  const expression = unwrap(candidate);
  if (seen.has(expression)) return false;
  seen.add(expression);
  const symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expression) ? expression.name : expression);
  const original = symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  if (original?.getName() === 'openCodeBackgroundWrites' && original.valueDeclaration?.getSourceFile().fileName.endsWith('/joinedCalls.ts')) return true;
  const initializer = referencedValue(checker, expression);
  return initializer !== undefined && isBackgroundOwner(checker, initializer, seen);
}

function reflectedCall(checker: ts.TypeChecker, call: ts.CallExpression) {
  const reflect = (candidate: ts.Expression, followed: Set<ts.Expression>): boolean => {
    const expression = unwrap(candidate);
    if (followed.has(expression)) return false;
    followed.add(expression);
    const target = member(expression);
    if (target?.name === 'apply' && standard(checker, expression)
      && checker.getSymbolAtLocation(target.receiver)?.getName() === 'Reflect') return true;
    const initializer = referencedValue(checker, expression);
    return initializer !== undefined && reflect(initializer, followed);
  };
  const arrayArguments = (argument?: ts.Expression) => {
    const expression = argument && unwrap(argument);
    if (expression && ts.isArrayLiteralExpression(expression) && !expression.elements.some(ts.isSpreadElement)) return expression.elements;
    return undefined;
  };
  const callee = unwrap(call.expression);
  const first = call.arguments[0];
  if (first && reflect(callee, new Set())) return { target: first, arguments: arrayArguments(call.arguments[2]) };
  const target = member(callee);
  if (target && standard(checker, callee)) {
    if (target.name === 'call') return { target: target.receiver, arguments: call.arguments.slice(1) };
    if (target.name === 'apply') return { target: target.receiver, arguments: arrayArguments(call.arguments[1]) };
  }
  return undefined;
}

const waitPrimitive = (declaration?: ts.SignatureDeclaration) => declaration !== undefined && ts.isFunctionDeclaration(declaration)
  && declaration.getSourceFile().fileName.endsWith('/joinedCalls.ts')
  && ['openCodeCallerWait', 'openCodeCallerStream'].includes(declaration.name?.text ?? '');

export function callerWaitCall(checker: ts.TypeChecker, call: ts.CallExpression): { signal: ts.Expression | undefined } | undefined {
  if (waitPrimitive(checker.getResolvedSignature(call)?.getDeclaration())) return { signal: call.arguments[1] };
  const reflected = reflectedCall(checker, call);
  const seen = new Set<ts.Expression>();
  let target: ts.Expression | undefined = reflected?.target ?? call.expression;
  while (target) {
    target = unwrap(target);
    if (seen.has(target)) break;
    seen.add(target);
    if (checker.getTypeAtLocation(target).getCallSignatures().some((signature) => waitPrimitive(signature.getDeclaration()))) {
      return { signal: reflected ? reflected.arguments?.[1] : call.arguments[1] };
    }
    target = referencedValue(checker, target);
  }
  return undefined;
}

export function waitsForCaller(checker: ts.TypeChecker, expression: ts.Expression): boolean {
  const seen = new Set<ts.Expression>();
  for (let candidate: ts.Expression | undefined = expression; candidate;) {
    candidate = unwrap(candidate);
    if (seen.has(candidate)) return false;
    seen.add(candidate);
    const type = checker.getTypeAtLocation(candidate);
    const branches = type.isUnion() ? type.types : [type];
    if (branches.some((branch) => {
      const awaited = checker.getAwaitedType(branch);
      return (awaited !== undefined && awaited !== branch)
        || branch.getProperties().some((property) => property.getName().startsWith('__@asyncIterator'));
    })) return true;
    if (ts.isCallExpression(candidate) && callerWaitCall(checker, candidate)) return true;
    candidate = referencedValue(checker, candidate);
  }
  return false;
}

/** Map platform invocation forms back to the callable they invoke, including bound or stored references. */
export function callsApplication(checker: ts.TypeChecker, call: ts.CallExpression, callbacks: ReadonlySet<ts.SignatureDeclaration>): boolean {
  const signatures = (expression: ts.Expression) => {
    const type = checker.getNonNullableType(checker.getTypeAtLocation(expression));
    return type.getCallSignatures().some((signature) => callbacks.has(signature.getDeclaration()));
  };
  const seen = new Set<ts.Expression>();
  const isCallback = (candidate: ts.Expression): boolean => {
    const expression = unwrap(candidate);
    if (seen.has(expression)) return false;
    seen.add(expression);
    if (signatures(expression)) return true;
    const initializer = referencedValue(checker, expression);
    if (initializer) return isCallback(initializer);
    if (!ts.isCallExpression(expression)) return false;
    const binder = unwrap(expression.expression);
    const target = member(binder);
    return target?.name === 'bind' && standard(checker, binder) && isCallback(target.receiver);
  };
  const signature = checker.getResolvedSignature(call)?.getDeclaration();
  if (signature && callbacks.has(signature)) return true;
  return isCallback(reflectedCall(checker, call)?.target ?? call.expression);
}
