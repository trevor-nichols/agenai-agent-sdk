// ------------------------------------------------------------------------------------------------
//                providerReach.ts - Type-checked scan for provider objects reached outside the native module
// ------------------------------------------------------------------------------------------------

import { fileURLToPath } from "node:url";

import ts from "typescript";

const PACKAGE = fileURLToPath(new URL("../../", import.meta.url));
export const SOURCE = `${PACKAGE}src/`;
export const NATIVE = `${SOURCE}native/`;
export const DECLARATIONS = `${SOURCE}types.ts`;

/**
 * The provider's drivers, instances, ports and executions, and the receipts its operations return; any value of these
 * types belongs to the native module, which hands the rest of the host only `Outcome`s.
 */
const PROVIDER_TYPES = new Set([
  "AgentProviderDriver", "MaterializedAgentProviderInstance", "ValidatedMaterializedAgentProviderInstance", "AgentProviderAdapter",
  "AgentProviderSession", "AgentProviderTurnExecution", "AgentProviderAuthentication", "AgentSessionResumption", "AgentSessionBranching",
  "AgentTurnInterruption", "AgentTurnSteering", "AgentInstanceConfigurationPort", "AgentInstanceAuthenticationStatePort",
  "AgentProviderRegistry",
  "AgentProviderOperationResult", "AgentProviderTurnInterruptionResult", "AgentTurnSteeringResult", "AgentRequestResolutionResult",
]);

/** A program over the package's sources, plus any virtual files keyed by absolute path. */
export function sourceProgram(virtual: ReadonlyMap<string, string> = new Map()) {
  const config = ts.getParsedCommandLineOfConfigFile(`${PACKAGE}tsconfig.json`, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })!;
  const host = ts.createCompilerHost(config.options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, language, ...rest) => virtual.has(fileName)
    ? ts.createSourceFile(fileName, virtual.get(fileName)!, language) : getSourceFile(fileName, language, ...rest);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (fileName) => virtual.has(fileName) || fileExists(fileName);
  return ts.createProgram({ rootNames: [...config.fileNames, ...virtual.keys()], options: config.options, host });
}

function declaredAsProvider(symbol: ts.Symbol | undefined): boolean {
  if (symbol === undefined) return false;
  if (PROVIDER_TYPES.has(symbol.getName())) return true;
  return (symbol.declarations ?? []).some((declaration) => {
    for (let node: ts.Node | undefined = declaration; node !== undefined; node = node.parent) {
      if ((ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && PROVIDER_TYPES.has(node.name.text)) return true;
    }
    return false;
  });
}

function providerTyped(checker: ts.TypeChecker, type: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  if (declaredAsProvider(type.aliasSymbol) || declaredAsProvider(type.getSymbol())) return true;
  if (type.isUnionOrIntersection()) return type.types.some((part) => providerTyped(checker, part, seen));
  const references = (type.flags & ts.TypeFlags.Object) !== 0 && ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0
    ? checker.getTypeArguments(type as ts.TypeReference) : [];
  return [...references, ...(type.aliasTypeArguments ?? [])].some((argument) => providerTyped(checker, argument, seen));
}

/** Each member of a native module type (`NativeInstance` in index.ts, `NativeTurn` in contracts.ts), and the text of what it returns. */
export function nativeSurface(program: ts.Program, file = "index.ts", name = "NativeInstance"): ReadonlyMap<string, string> {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(`${NATIVE}${file}`)!;
  const alias = source.statements.find((statement): statement is ts.TypeAliasDeclaration | ts.InterfaceDeclaration =>
    (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) && statement.name.text === name)!;
  const type = checker.getTypeAtLocation(alias.name);
  return new Map(checker.getPropertiesOfType(type).map((property) => {
    const member = checker.getTypeOfSymbolAtLocation(property, alias);
    const signature = member.getCallSignatures()[0];
    return [property.getName(), checker.typeToString(signature === undefined ? member : signature.getReturnType(), alias,
      ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope)] as const;
  }));
}

/** A provider value, or a value carrying one in a property, such as the host's input with its drivers. */
function providerBearing(checker: ts.TypeChecker, type: ts.Type, at: ts.Node): boolean {
  return providerTyped(checker, type) || checker.getPropertiesOfType(type).some((property) =>
    providerTyped(checker, checker.getTypeOfSymbolAtLocation(property, at)));
}

const declaredInNative = (checker: ts.TypeChecker, call: ts.CallExpression) =>
  (checker.getResolvedSignature(call)?.getDeclaration()?.getSourceFile().fileName ?? "").startsWith(NATIVE);

/**
 * Every value expression of a provider type in `file` (an identifier, a member or element access, a call), and every
 * place a value carrying one flows on where its type can be narrowed away: a type assertion, a spread, an argument to
 * anything outside the native module, a variable initializer, an assignment, an object property, or a returned value.
 */
export function providerReaches(program: ts.Program, file: string): string[] {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file)!;
  const found: string[] = [];
  const flag = (node: ts.Node) => found.push(`${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${node.getText(source)}`);
  const bearing = (node: ts.Expression) => providerBearing(checker, checker.getTypeAtLocation(node), node);
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isImportDeclaration(node)) return;
    if (ts.isExportDeclaration(node) && node.isTypeOnly) return;
    const value = ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isCallExpression(node);
    if (value && providerTyped(checker, checker.getTypeAtLocation(node))) flag(node);
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && bearing(node.expression)) flag(node);
    if ((ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) && bearing(node.expression)) flag(node);
    if (ts.isCallExpression(node) && !declaredInNative(checker, node) && node.arguments.some(bearing)) flag(node);
    const flowsOn = ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) ? node.initializer
      : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? node.right
        : ts.isReturnStatement(node) ? node.expression
          : ts.isArrowFunction(node) && !ts.isBlock(node.body) ? node.body : undefined;
    if (flowsOn !== undefined && bearing(flowsOn)) flag(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The provider type that declares a member: the interface or type alias around its declaration. */
const declaringType = (symbol: ts.Symbol) => {
  for (let node: ts.Node | undefined = symbol.declarations?.[0]; node !== undefined; node = node.parent) {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return node.name.text;
  }
  return "unknown";
};

/**
 * Every provider operation the native module calls, as `DeclaringType.member`: each call of a member the runtime
 * package declares, which is how the host reaches a provider's ports, sessions, executions and registry.
 */
export function providerCalls(program: ts.Program): ReadonlySet<string> {
  const checker = program.getTypeChecker();
  const calls = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isNonNullExpression(node.expression) ? node.expression.expression : node.expression;
      let symbol = ts.isPropertyAccessExpression(callee) ? checker.getSymbolAtLocation(callee.name) : undefined;
      // Optional provider methods can be captured after narrowing and invoked with their receiver.
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "call") {
        const binding = checker.getSymbolAtLocation(callee.expression)?.valueDeclaration;
        if (binding && ts.isVariableDeclaration(binding) && binding.initializer && ts.isPropertyAccessExpression(binding.initializer)) {
          symbol = checker.getSymbolAtLocation(binding.initializer.name);
        }
      }
      if (symbol?.declarations?.[0]?.getSourceFile().fileName.includes("/agent-runtime/") === true) {
        calls.add(`${declaringType(symbol)}.${symbol.getName()}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const file of program.getRootFileNames().filter((name) => name.startsWith(NATIVE))) visit(program.getSourceFile(file)!);
  return calls;
}

/** The members of a type the runtime exports, through the module the native module imports it from. */
export function runtimeUnion(program: ts.Program, name: string, member?: string): readonly string[] {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(`${NATIVE}sessions.ts`)!;
  const runtime = source.statements.find((statement): statement is ts.ImportDeclaration => ts.isImportDeclaration(statement)
    && (statement.moduleSpecifier as ts.StringLiteral).text === "@agen-ai/agent-runtime")!;
  const runtimeModule = checker.getSymbolAtLocation(runtime.moduleSpecifier)!;
  const exported = checker.getExportsOfModule(runtimeModule).find((symbol) => symbol.getName() === name)!;
  const declared = checker.getDeclaredTypeOfSymbol(exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported);
  const parts = declared.isUnion() ? declared.types : [declared];
  const literals = parts.flatMap((part) => {
    const property = member === undefined ? undefined : checker.getPropertyOfType(part, member);
    const type = member === undefined ? part : property === undefined ? undefined : checker.getTypeOfSymbolAtLocation(property, runtime);
    if (type === undefined) return [];
    return (type.isUnion() ? type.types : [type]).flatMap((each: ts.Type) => each.isStringLiteral() ? [each.value] : []);
  });
  return [...new Set(literals)];
}

/** Statements in a declarations module that are not type-only: a value import, export or declaration. */
export function valueStatements(source: ts.SourceFile): string[] {
  return source.statements.filter((statement) => !(ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)
    || (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly === true)
    || (ts.isExportDeclaration(statement) && statement.isTypeOnly))).map((statement) => statement.getText(source));
}
