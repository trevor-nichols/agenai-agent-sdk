// ------------------------------------------------------------------------------------------------
//                sdkAuthStore.test.ts - The SDK auth store's fields against the installed SDK's declaration and code
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { cursorSdkAuthFields } from '../src/node/sdkAuthStore.js';
import { cursorSdkRoot } from './support/releaseRecords.js';
import { parseScript, readerKeys, shapedKeys } from './support/storeRecords.js';

const sdk = cursorSdkRoot();
const sorted = (values: Iterable<string>) => [...values].sort();

test("the SDK auth store's fields match the credential type the installed SDK declares", () => {
  const file = join(sdk, 'dist/esm/auth/credential-store.d.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const fields: string[] = [];
  const nested: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'StoredSdkCredentials') {
      for (const member of node.members) if (ts.isPropertySignature(member)) {
        const name = member.name.getText(source);
        fields.push(name);
        if (member.type && ts.isTypeLiteralNode(member.type)) for (const inner of member.type.members) nested.push(`${name}.${inner.name?.getText(source)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  // The login writes the record and the store validates what it loads (index.js).
  const index = parseScript(join(sdk, 'dist/esm/index.js'));
  const written = shapedKeys(index, ['apiKey', 'createdAtMs']);
  const read = readerKeys(index, ['apiKey', 'createdAtMs']);
  assert(written.size > 0 && read.size > 0, 'the SDK auth store writer and reader');
  assert.deepEqual(sorted(new Set([...fields, ...written, ...read])), sorted([...cursorSdkAuthFields.credential, ...cursorSdkAuthFields.ordinary]));
  assert.deepEqual(nested, []);
});
