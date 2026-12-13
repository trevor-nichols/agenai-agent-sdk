// ------------------------------------------------------------------------------------------------
//                nodeTypes.ts - Node's declarations for the package's compiler probes, found from the package
// ------------------------------------------------------------------------------------------------
// Each probe compiles with `types: ['node']` and these type roots: where this package resolves @types/node, whatever the checkout's
// layout. A probe whose program read no Node declarations checked nothing that goes through Node's API, so the programs say so.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type ts from 'typescript';

/** The directory that holds the @types/node this package resolves. */
export const nodeTypeRoots = [dirname(dirname(createRequire(import.meta.url).resolve('@types/node/package.json')))];

/** Fails unless `program` read Node's declarations. */
export function assertNodeTypes(program: ts.Program): void {
  assert.ok(program.getSourceFiles().some((file) => file.fileName.includes('/@types/node/')), 'the program reads Node\'s declarations');
}
