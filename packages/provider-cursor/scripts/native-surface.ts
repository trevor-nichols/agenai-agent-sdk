// ------------------------------------------------------------------------------------------------
//                native-surface.ts - Discover the installed SDK's exported declarations
// ------------------------------------------------------------------------------------------------

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as sdk from '@cursor/sdk';

export function cursorSdkDeclarations() {
  const entry = fileURLToPath(new URL('index.d.ts', import.meta.resolve('@cursor/sdk')));
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    strictNullChecks: true,
    skipLibCheck: true,
    types: [],
    typeRoots: [],
  };
  let workspace = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(workspace, 'pnpm-workspace.yaml'))) {
    if (dirname(workspace) === workspace) throw new Error('The Cursor provider is outside a pnpm workspace.');
    workspace = dirname(workspace);
  }
  const install = dirname(realpathSync(join(workspace, 'node_modules')));
  const inWorkspace = (file: string) => [workspace, install].some((root) => {
    const offset = relative(root, file);
    return !isAbsolute(offset) && offset !== '..' && !offset.startsWith('..' + sep);
  });
  // Resolve the installed package and its workspace dependencies. An
  // unresolved SDK import must not probe ancestor node_modules directories.
  const host = ts.createCompilerHost(options);
  const { directoryExists, fileExists, getDirectories, readFile } = host;
  host.directoryExists = (file) => inWorkspace(file) && directoryExists?.(file) === true;
  host.fileExists = (file) => inWorkspace(file) && fileExists(file);
  host.getDirectories = (file) => inWorkspace(file) ? getDirectories?.(file) ?? [] : [];
  host.readFile = (file) => inWorkspace(file) ? readFile(file) : undefined;
  const program = ts.createProgram([entry], options, host);
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entry);
  const scope = source && checker.getSymbolAtLocation(source);
  if (!scope) throw new Error('Cursor SDK declarations are missing.');
  const exported = new Map(checker.getExportsOfModule(scope).map((symbol) => [
    symbol.name, symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
  ]));
  return { checker, exported, program, directory: new URL('.', import.meta.resolve('@cursor/sdk')) };
}

export function cursorNativeSurface(): readonly string[] {
  const names = new Set<string>();
  const { checker, exported } = cursorSdkDeclarations();

  function walk(type: ts.TypeNode | undefined, name: string) {
    if (!type) return;
    if (ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal)) names.add(`${name}=${type.literal.text}`);
    else if (ts.isTypeLiteralNode(type)) members(type.members, name);
    else if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) type.types.forEach((entry) => walk(entry, name));
    else if (ts.isTypeOperatorNode(type) || ts.isParenthesizedTypeNode(type)) walk(type.type, name);
    else if (ts.isArrayTypeNode(type)) walk(type.elementType, name);
    else if (ts.isTypeReferenceNode(type)) type.typeArguments?.forEach((entry) => walk(entry, name));
  }

  function members(entries: readonly (ts.ClassElement | ts.TypeElement)[], scope: string) {
    for (const entry of entries) {
      if (!entry.name || (ts.canHaveModifiers(entry) && ts.getModifiers(entry)?.some(({ kind }) =>
        kind === ts.SyntaxKind.PrivateKeyword || kind === ts.SyntaxKind.ProtectedKeyword))) continue;
      const name = `${scope}.${entry.name.getText().replace(/^\\[|\\]$/gu, '')}`;
      if (!(ts.isPropertyDeclaration(entry) || ts.isPropertySignature(entry)) || !entry.type || !ts.isTypeLiteralNode(entry.type)) {
        names.add(name);
      }
      if (ts.isPropertyDeclaration(entry) || ts.isPropertySignature(entry)) walk(entry.type, name);
    }
  }

  for (const [name, symbol] of exported) {
    names.add(name);
    for (const declaration of symbol.declarations ?? []) {
      if (ts.isClassDeclaration(declaration) || ts.isInterfaceDeclaration(declaration)) members(declaration.members, name);
      if (ts.isTypeAliasDeclaration(declaration)) walk(declaration.type, name);
    }
  }
  for (const [name, owner] of [['Agent', sdk.Agent], ['Cursor', sdk.Cursor]] as const) {
    for (const key of Object.getOwnPropertyNames(owner).filter((key) => !['length', 'name', 'prototype'].includes(key))) {
      const value: unknown = Reflect.get(owner, key);
      if (value && typeof value === 'object') {
        for (const method of Object.keys(value)) names.add(`${name}.${key}.${method}`);
      } else {
        names.add(`${name}.${key}`);
      }
    }
  }
  // These aliases infer a Zod object's properties instead of listing
  // members directly in a TypeScript interface.
  for (const type of ['ShellOutputDeltaUpdate', 'ShellSuccess']) {
    const symbol = exported.get(type);
    if (!symbol) throw new Error(`Cursor SDK declaration ${type} is missing.`);
    for (const field of checker.getDeclaredTypeOfSymbol(symbol).getProperties()) names.add(`${type}.${field.name}`);
  }

  // The public shell delta declares event as a record. Its actual oneof
  // and value fields come from the SDK's bundled protobuf declarations.
  const directory = new URL('.', import.meta.resolve('@cursor/sdk'));
  const prototypes = new Map<string, string>();
  for (const entry of readdirSync(directory).filter((name) => name.endsWith('.js'))) {
    for (const match of readFileSync(new URL(entry, directory), 'utf8')
      .matchAll(/"(ShellOutputDeltaUpdate|ShellStreamStdout|ShellStreamStderr|ShellStreamStart|ShellStreamExit)(\|[^"]+)"/gu)) {
      prototypes.set(match[1]!, match[2]!);
    }
  }
  const fields = (type: string) => {
    const schema = prototypes.get(type);
    if (!schema) throw new Error(`Cursor SDK protobuf declaration ${type} is missing.`);
    return [...schema.matchAll(/\|\d+ (\w+) /gu)].map(([, field]) => field!.replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase()));
  };
  for (const tag of fields('ShellOutputDeltaUpdate')) {
    names.add(`shell.event=${tag}`);
    for (const field of fields(`ShellStream${tag[0]!.toUpperCase()}${tag.slice(1)}`)) names.add(`shell.${tag}.${field}`);
  }

  const message = exported.get('SDKMessage');
  if (!message) throw new Error('Cursor SDK message declaration is missing.');
  const messages = checker.getDeclaredTypeOfSymbol(message);
  for (const shape of messages.isUnion() ? messages.types : [messages]) {
    const type = shape.getProperty('type');
    if (!type?.valueDeclaration) continue;
    const tag = checker.getTypeOfSymbolAtLocation(type, type.valueDeclaration);
    if (tag.isStringLiteral()) names.add(`message.${tag.value}`);
  }
  for (const option of sdk.InteractionUpdateSchema.options) {
    names.add(`delta.${option.shape.type.value}`);
    if (option.shape.type.value === 'tool-call-started' && 'toolCall' in option.shape) {
      for (const tool of option.shape.toolCall.options) names.add(`tool.${tool.shape.type.value}`);
    }
  }
  for (const option of sdk.NestedTaskUpdateSchema.options) names.add(`nested.${option.shape.type.value}`);
  return [...names].sort();
}
