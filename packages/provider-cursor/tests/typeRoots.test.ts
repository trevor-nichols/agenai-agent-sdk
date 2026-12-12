// ------------------------------------------------------------------------------------------------
//                typeRoots.test.ts - Compiler programs use the installed type packages
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { cursorSdkDeclarations } from '../scripts/native-surface.js';
import { cursorPlatformCensus } from './support/sentCensus.js';

test('Cursor censuses do not enumerate ancestor type roots', () => {
  const installedNodeTypes = dirname(dirname(fileURLToPath(import.meta.resolve('@types/node/package.json'))));
  const getDirectories = ts.sys.getDirectories;
  const enumerated = new Set<string>();
  ts.sys.getDirectories = (directory) => {
    if (directory.endsWith('/node_modules/@types') && directory !== installedNodeTypes) enumerated.add(directory);
    return getDirectories(directory);
  };
  try {
    assert(cursorPlatformCensus().some((site) => site.endsWith(' setTimeout')));
    assert(cursorSdkDeclarations().exported.has('Cursor'));
    assert.deepEqual([...enumerated], []);
  } finally {
    ts.sys.getDirectories = getDirectories;
  }
});
