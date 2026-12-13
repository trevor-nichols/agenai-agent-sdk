// ------------------------------------------------------------------------------------------------
//                publicDeclarations.test.ts - The public entries compile without the Claude Agent SDK, wherever installed
// ------------------------------------------------------------------------------------------------
// The SDK is a peer: an application that never installs it, or a test using ./testing, still compiles
// against `.`, `./node` and `./testing`. Their built declarations are compiled strictly, lib checks on,
// as where the peer is absent: none of the SDK's packages resolves.

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

import { nodeTypeRoots } from './support/nodeTypes.js';

const dist = resolve('dist');

test('the public entries\' declarations compile with no Claude Agent SDK installed, and reach nothing under sdk/', () => {
  const options: ts.CompilerOptions = {
    strict: true, skipLibCheck: false, noEmit: true, target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    types: ['node'], typeRoots: nodeTypeRoots,
  };
  const host = ts.createCompilerHost(options);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (path) => !path.includes(`${sep}node_modules${sep}@anthropic-ai${sep}`) && fileExists(path);
  const program = ts.createProgram(['index.d.ts', 'node/index.d.ts', 'testing/index.d.ts'].map((entry) => join(dist, entry)), options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program).map((diagnostic) => ts.formatDiagnostic(diagnostic, {
    getCanonicalFileName: (name) => name, getCurrentDirectory: () => dist, getNewLine: () => '\n',
  }).trim());
  assert.deepEqual(diagnostics, []);
  const reached = program.getSourceFiles().map((file) => file.fileName);
  assert.deepEqual(reached.filter((file) => file.startsWith(join(dist, 'node', 'sdk') + '/')), [], 'a public declaration reaches the SDK contracts');
  assert.deepEqual(reached.filter((file) => file.includes('/@anthropic-ai/')), [], 'a public declaration reaches the SDK');
});

test('no built declaration imports through a workspace or absolute path, which no installed consumer resolves', async () => {
  const imported = new Map<string, string[]>();
  for (const file of await readdir(dist, { recursive: true })) {
    if (!file.endsWith('.d.ts')) continue;
    const text = await readFile(join(dist, file), 'utf8');
    imported.set(file, [...text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gu)].map(([, specifier]) => specifier!));
  }
  assert.ok(imported.get('description.d.ts')?.includes('@agen-ai/provider-kit'), 'the description names the kit\'s type by its package');
  const unresolvable = [...imported].flatMap(([file, specifiers]) => specifiers
    .filter((specifier) => isAbsolute(specifier) || /(?:^|\/)packages\//u.test(specifier)).map((specifier) => `${file}: ${specifier}`));
  assert.deepEqual(unresolvable, []);
});
