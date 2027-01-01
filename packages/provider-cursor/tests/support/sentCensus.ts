// ------------------------------------------------------------------------------------------------
//                sentCensus.ts - Every call into Cursor's SDK objects and the platform, found by symbol - Dependencies: typescript
// ------------------------------------------------------------------------------------------------

import { readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const CURSOR = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const SOURCE = join(CURSOR, 'src', 'node');
const NODE_TYPES = dirname(dirname(fileURLToPath(import.meta.resolve('@types/node/package.json'))));

export type SdkReference = {
  readonly member: string;
  readonly site: string;
  // How the reference is used: called, inspected (`typeof`, a condition, a negation), held in a
  // local whose own uses are then followed, or none of these.
  readonly use: 'call' | 'inspect' | 'escapes';
  // For a call: whether the write's promise is returned or awaited by the
  // action of `native.dispatch` with a write owner.
  readonly dispatched: boolean;
  readonly owner?: string;
};

/** The named functions, methods, properties and variables around `node`. */
function within(node: ts.Node): string {
  const names: string[] = [];
  for (let current = node.parent; current; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current) || ts.isVariableDeclaration(current)
      || ts.isPropertyAssignment(current)) && current.name && ts.isIdentifier(current.name)) names.unshift(current.name.text);
  }
  return names.join('.') || '(module)';
}

// `extra` adds files beside the provider's source, as the census's own test does.
export function cursorSourceProgram(extra: readonly string[] = [], patch: ReadonlyMap<string, string> = new Map()) {
  const config = ts.getParsedCommandLineOfConfigFile(join(CURSOR, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
  const files = [...readdirSync(SOURCE).filter((name) => name.endsWith('.ts')).map((name) => join(SOURCE, name)),
    ...extra.map((file) => join(CURSOR, file))];
  const options = { ...config?.options, types: ['node'], typeRoots: [NODE_TYPES],
    noEmit: true, composite: false, declaration: false, declarationMap: false, skipLibCheck: true };
  const host = ts.createCompilerHost(options);
  const read = host.readFile.bind(host);
  host.readFile = filename => patch.get(relative(CURSOR, filename)) ?? read(filename);
  const created = ts.createProgram(files, options, host);
  return { files, program: created, checker: created.getTypeChecker() };
}

const resolved = (checker: ts.TypeChecker, symbol: ts.Symbol | undefined) =>
  symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

/**
 * Every reference in `src/node` to a member of Cursor's SDK module, `Agent`, `Cursor`, agent, run,
 * auth and model objects, as the provider's port types and the SDK's own types declare them,
 * resolved by symbol through aliases however the member is reached (property, element by a literal,
 * union or generic key, or destructuring), with how each is used.
 */
export function cursorSdkCensus(extra: readonly string[] = [], patch?: ReadonlyMap<string, string>): readonly SdkReference[] {
  const { files, program: created, checker } = cursorSourceProgram(extra, patch);
  const options = created.getSourceFile(join(SOURCE, 'options.ts'))!;
  const declared = (name: string) => {
    const statement = options.statements.find((entry): entry is ts.TypeAliasDeclaration | ts.InterfaceDeclaration =>
      (ts.isTypeAliasDeclaration(entry) || ts.isInterfaceDeclaration(entry)) && entry.name.text === name);
    if (!statement) throw new Error(`${name} is not declared in options.ts.`);
    return checker.getTypeAtLocation(statement.name);
  };
  const property = (type: ts.Type, name: string) => checker.getNonNullableType(checker.getTypeOfSymbol(type.getProperty(name)!));
  // The SDK's own module, as the installed release declares it.
  const specifier = options.statements.flatMap((entry) => ts.isImportDeclaration(entry) && ts.isStringLiteral(entry.moduleSpecifier)
    && entry.moduleSpecifier.text === '@cursor/sdk' ? [entry.moduleSpecifier] : [])[0]!;
  const sdk = checker.getSymbolAtLocation(specifier)!;
  const exported = (name: string) => checker.getExportsOfModule(sdk).find((entry) => entry.name === name)!;
  const sdkCursor = checker.getTypeOfSymbol(exported('Cursor'));
  const port = declared('CursorSdkModule');
  const cursor = property(port, 'Cursor');
  const owners: readonly [string, ts.Type][] = [['module', port], ['Agent', property(port, 'Agent')], ['Cursor', cursor],
    ['auth', property(cursor, 'auth')], ['models', property(cursor, 'models')], ['agent', declared('CursorAgent')], ['run', declared('CursorRun')],
    ['Agent', checker.getTypeOfSymbol(exported('Agent'))], ['Cursor', sdkCursor], ['auth', property(sdkCursor, 'auth')],
    ['models', property(sdkCursor, 'models')], ['agent', checker.getDeclaredTypeOfSymbol(exported('SDKAgent'))],
    ['run', checker.getDeclaredTypeOfSymbol(exported('Run'))]];
  const members = new Map<ts.Declaration, string>();
  for (const [owner, type] of owners) for (const symbol of type.getProperties()) {
    for (const declaration of symbol.declarations ?? []) members.set(declaration, `${owner}.${checker.symbolToString(symbol)}`);
  }
  for (const symbol of checker.getExportsOfModule(sdk)) {
    for (const declaration of resolved(checker, symbol)?.declarations ?? []) if (!members.has(declaration)) members.set(declaration, `module.${symbol.name}`);
  }
  const memberOf = (symbol: ts.Symbol | undefined) => resolved(checker, symbol)?.declarations?.map((entry) => members.get(entry))
    .find((entry) => entry !== undefined);
  const nativeDeclaration = created.getSourceFile(join(SOURCE, 'native.ts'))!.statements
    .find((entry): entry is ts.FunctionDeclaration => ts.isFunctionDeclaration(entry) && entry.name?.text === 'createCursorNative')!;
  const nativeDispatch = checker.getTypeAtLocation(nativeDeclaration.name!).getCallSignatures()[0]!.getReturnType()
    .getProperty('dispatch');

  // The dispatch action must return or await the write's own promise.
  // Nested functions, stashed closures and fire-and-forget writes lack ownership.
  const writeOwner = (call: ts.CallExpression) => {
    let awaited = false;
    for (let current: ts.Node = call; current.parent; current = current.parent) {
      const parent = current.parent;
      if (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) {
        const action = parent.parent;
        const concise = parent.body === current;
        if (!(concise || awaited) || !ts.isCallExpression(action) || action.arguments[2] !== parent
          || !ts.isPropertyAccessExpression(action.expression)
          || checker.getSymbolAtLocation(action.expression.name) !== nativeDispatch) return;
        const owner = action.arguments[3];
        if (owner && (ts.isIdentifier(owner) || ts.isPropertyAccessExpression(owner))
          && action.arguments.slice(0, 4).every(argument => !ts.isSpreadElement(argument))
          && checker.getTypeAtLocation(owner).getProperty('register')?.declarations
          ?.some(entry => entry.getSourceFile().fileName === join(SOURCE, 'joinedWrite.ts'))) return owner.getText();
        return;
      }
      if (ts.isFunctionLike(parent)) return;
      if (ts.isAwaitExpression(parent) || ts.isReturnStatement(parent)) { awaited = true; continue; }
      if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent)) continue;
      if (ts.isConditionalExpression(parent) && parent.condition !== current) continue;
      if (awaited && (ts.isVariableDeclaration(parent) || ts.isVariableDeclarationList(parent) || ts.isVariableStatement(parent)
        || ts.isExpressionStatement(parent) || ts.isBlock(parent))) continue;
      return;
    }
  };
  const unwrap = (node: ts.Node): ts.Node => {
    let current = node;
    while (ts.isNonNullExpression(current.parent) || ts.isParenthesizedExpression(current.parent)) current = current.parent;
    return current;
  };
  const called = (node: ts.Node) => {
    const parent = node.parent;
    if (ts.isCallExpression(parent) && parent.expression === node) return parent;
    if (ts.isPropertyAccessExpression(parent) && ['call', 'apply'].includes(parent.name.text) && ts.isCallExpression(parent.parent)
      && parent.parent.expression === parent) return parent.parent;
    return undefined;
  };
  const logical = (node: ts.Node): node is ts.BinaryExpression => ts.isBinaryExpression(node)
    && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind);
  // Only a test of the member is an inspection; the right operand of `&&`, `||` or `??` is the
  // expression's value, judged where that value goes.
  const inspected = (node: ts.Node): boolean => {
    const parent = node.parent;
    // A strict reference comparison yields only a Boolean. A call or assignment inside
    // either operand still has its own parent and must pass the ordinary ownership check.
    if (ts.isBinaryExpression(parent) && (parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
      || parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken)) return true;
    if (logical(parent)) return parent.left === node && parent.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken;
    return ts.isTypeOfExpression(parent) || (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken)
      || (ts.isConditionalExpression(parent) && parent.condition === node) || (ts.isIfStatement(parent) && parent.expression === node);
  };

  const references: SdkReference[] = [];
  const record = (member: string, reached: ts.Node) => {
    const node = unwrap(reached);
    const site = `${relative(CURSOR, node.getSourceFile().fileName)} ${within(node)}`;
    const call = called(node);
    if (call) {
      const owner = writeOwner(call);
      return references.push({ member, site, use: 'call', dispatched: owner !== undefined, ...(owner === undefined ? {} : { owner }) });
    }
    if (inspected(node)) return references.push({ member, site, use: 'inspect', dispatched: false });
    const parent = node.parent;
    if (logical(parent) && parent.left !== node || (logical(parent) && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      return record(member, parent);
    }
    if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isIdentifier(parent.name)) {
      // A held member: each use of the local is judged as a use of the member.
      const local = checker.getSymbolAtLocation(parent.name);
      const visit = (child: ts.Node): void => {
        if (ts.isIdentifier(child) && child !== parent.name && checker.getSymbolAtLocation(child) === local) record(member, child);
        ts.forEachChild(child, visit);
      };
      visit(node.getSourceFile());
      return;
    }
    references.push({ member, site, use: 'escapes', dispatched: false });
  };

  // The literal names a key can take: a string literal or `Symbol.*`, a union of them, or a generic
  // key's constraint.
  const keys = (key: ts.Expression) => {
    if (ts.isPropertyAccessExpression(key) && key.expression.getText() === 'Symbol') return [`[Symbol.${key.name.text}]`];
    let type = checker.getTypeAtLocation(key);
    if (type.flags & ts.TypeFlags.TypeParameter) type = checker.getBaseConstraintOfType(type) ?? type;
    return (type.isUnion() ? type.types : [type]).flatMap((entry) => entry.isStringLiteral() ? [entry.value] : []);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      const member = memberOf(checker.getSymbolAtLocation(node.name));
      if (member) record(member, node);
    }
    if (ts.isElementAccessExpression(node)) {
      const type = checker.getNonNullableType(checker.getTypeAtLocation(node.expression));
      const target = type.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(type) ?? type : type;
      for (const name of keys(node.argumentExpression)) {
        const member = memberOf(target.getProperties().find((entry) => checker.symbolToString(entry) === name));
        if (member) record(member, node);
      }
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key)) {
        const member = memberOf(checker.getTypeAtLocation(node.parent).getProperty(key.text));
        if (member) references.push({ member, site: `${relative(CURSOR, node.getSourceFile().fileName)} ${within(node)}`, use: 'escapes', dispatched: false });
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const file of files) visit(created.getSourceFile(file)!);
  return references;
}

// The platform's own calls the census counts wherever the provider reaches them, through an alias
// or `globalThis` included: network fetches, timers and aborts.
const platformNames = new Set(['fetch', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'abort']);
const platformFile = (file: string) => file.includes(`${sep}typescript${sep}lib${sep}`) || file.includes(`${sep}@types${sep}node${sep}`);

/** Every reference in `src/node` to the platform's fetch, timers and `AbortController.abort`, by site. */
export function cursorPlatformCensus(extra: readonly string[] = []): readonly string[] {
  const { files, program: created, checker } = cursorSourceProgram(extra);
  const sites: string[] = [];
  const visit = (node: ts.Node): void => {
    const name = ts.isIdentifier(node) ? node : undefined;
    if (name) {
      const parent = name.parent;
      const binding = ts.isShorthandPropertyAssignment(parent) && parent.name === name
        ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(name);
      const symbol = resolved(checker, binding);
      const canonical = symbol?.getName();
      const declarations = symbol?.declarations ?? [];
      if (canonical && platformNames.has(canonical) && declarations.length && declarations.every((entry) => platformFile(entry.getSourceFile().fileName))
        && !(ts.isImportSpecifier(node.parent) || ts.isPropertySignature(node.parent)
          || (ts.isPropertyAssignment(node.parent) && node.parent.name === node))) {
        sites.push(`${relative(CURSOR, node.getSourceFile().fileName)} ${within(node)} ${canonical}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const file of files) visit(created.getSourceFile(file)!);
  return sites.sort();
}
