// ------------------------------------------------------------------------------------------------
//                sdkSourcePins.test.ts - Plugin routing and OAuth client authentication in the installed SDK's code
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compareHarnessVersions } from '@agen-ai/provider-kit';
import { cursorChunk, cursorSdkRoot, installedCursorRelease } from './support/releaseRecords.js';
import { sdkFunction } from './support/sdkInterpreter.js';
import { classDeclaring, parseScript, walk } from './support/storeRecords.js';

// Each pin follows the installed SDK's own functions through their syntax tree (sdkInterpreter.ts)
// over servers and URLs chosen here; no SDK module is loaded.
const source = parseScript(cursorChunk('getPluginMcpServers'));
const plugins = classDeclaring(source, 'getPluginMcpServers');
const method = plugins?.members.find((entry) => entry.name?.getText(source) === 'getPluginMcpServers');
assert(plugins && method && ts.isMethodDeclaration(method), 'the plugin MCP server service');
// The plugin builder and the URL normalizer are functions of the service's own module.
const moduleFunction = (name: string) => (plugins.parent as ts.Block | ts.SourceFile).statements
  .find((statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
// The service spreads the builder's servers into its accumulator: `list.push(...builder(...))`.
let spreadPush: ts.CallExpression | undefined;
walk(method, (node) => {
  if (ts.isSpreadElement(node) && ts.isCallExpression(node.expression) && ts.isIdentifier(node.expression.expression)
    && ts.isCallExpression(node.parent) && ts.isPropertyAccessExpression(node.parent.expression) && node.parent.expression.name.text === 'push') {
    spreadPush = node.parent;
  }
});
const builderCall = spreadPush?.arguments[0] && ts.isSpreadElement(spreadPush.arguments[0]) ? spreadPush.arguments[0].expression as ts.CallExpression : undefined;
const builder = builderCall && moduleFunction((builderCall.expression as ts.Identifier).text);
assert(spreadPush && builder, 'the plugin server builder');
const build = sdkFunction(builder, moduleFunction);
type Built = Record<string, unknown>;

// The declaration an identifier in the service names, by block scope.
function declarationOf(name: ts.Identifier) {
  for (let at: ts.Node | undefined = name.parent; at; at = at.parent) {
    const statements = ts.isBlock(at) || ts.isSourceFile(at) ? at.statements : [];
    for (const statement of statements) if (ts.isVariableStatement(statement)) {
      const found = statement.declarationList.declarations.find((entry) => ts.isIdentifier(entry.name) && entry.name.text === name.text);
      if (found) return found;
    }
    if (at === method) return undefined;
  }
  return undefined;
}

test('the installed SDK builds a plugin server with a URL over HTTP, one with only a command over stdio, and skips one with neither', () => {
  const servers = {
    http: { url: 'https://mcp.example.invalid/a' },
    both: { url: 'https://mcp.example.invalid/b', command: 'run-b' },
    stdio: { command: 'run-c', args: ['--flag'] },
    neither: {},
    'empty url': { url: '', command: 'run-e' },
    'empty both': { url: '', command: '' },
  };
  const built = build({ mcpServers: servers }, 'cursor-public', 'market-id', 'probe', 'plugin-id', 'local') as Built[];
  assert.deepEqual(built.map(({ name, type, url, command }) => ({ name, type, url, command })), [
    { name: 'http', type: 'streamableHttp', url: 'https://mcp.example.invalid/a', command: undefined },
    { name: 'both', type: 'streamableHttp', url: 'https://mcp.example.invalid/b', command: undefined },
    { name: 'stdio', type: 'stdio', url: undefined, command: 'run-c' },
    { name: 'empty url', type: 'stdio', url: undefined, command: 'run-e' },
  ]);
  for (const server of built) assert(server.pluginManaged === true && server.identifier === `plugin-probe-${String(server.name)}`);
  assert.deepEqual([built[2]!.args, built[3]!.args, built[3]!.env], [['--flag'], [], {}]);
  assert.deepEqual(build({}, 'cursor-public', 'market-id', 'probe', 'plugin-id', 'local'), []);
});

test('the HTTP builder preserves explicit connectFrom where supported and omits absent values and stdio', () => {
  const url = 'https://mcp.example.invalid/probe';
  const mcpServers = { routed: { url, connectFrom: 'worker' }, inherited: { url }, stdio: { command: 'run', connectFrom: 'worker' } };
  const built = build({ mcpServers }, 'cursor-public', 'market-id', 'probe', 'plugin-id', 'local') as Built[];
  const forwarded = compareHarnessVersions(installedCursorRelease(), '1.7.0') !== -1;
  assert.deepEqual(built.map(server => [server.name, Object.hasOwn(server, 'connectFrom'), server.connectFrom]), [
    ['routed', forwarded, forwarded ? 'worker' : undefined],
    ['inherited', false, undefined],
    ['stdio', false, undefined],
  ]);
});

test('the SDK reader rejects unreviewed spreads even when the condition would omit them', () => {
  for (const spread of ['input', 'input.value ? {futureField:input.value} : {}', 'input.value ? {connectFrom:input.value} : input']) {
    const parsed = ts.createSourceFile('fixture.js', `function build(input) { return { ...${spread} }; }`, ts.ScriptTarget.Latest, true);
    const fn = parsed.statements[0]!;
    assert(ts.isFunctionDeclaration(fn));
    assert.throws(() => sdkFunction(fn, () => undefined)({}), /unrecognized SDK code/u);
  }
});

test('the installed SDK drops a later plugin server whose normalized URL repeats an earlier one', () => {
  const returned = method.body?.statements.find(ts.isReturnStatement)?.expression;
  assert(returned && ts.isCallExpression(returned), 'the de-duplicating call');
  const callee = ts.isParenthesizedExpression(returned.expression) ? returned.expression.expression : returned.expression;
  assert(ts.isFunctionExpression(callee), 'the de-duplicating function');
  const dedupe = sdkFunction(callee, moduleFunction);
  // Two command-only stdio servers, without a URL, as the builder makes them.
  const runners = build({ mcpServers: { 'first runner': { command: 'run-first' }, 'second runner': { command: 'run-second' } } },
    'cursor-public', 'market-id', 'probe', 'plugin-id', 'local') as Built[];
  assert.deepEqual(runners.map(({ type, url }) => [type, url]), [['stdio', undefined], ['stdio', undefined]]);
  const servers: Built[] = [
    { name: 'first', type: 'streamableHttp', url: 'https://mcp.example.invalid/mcp/' },
    runners[0]!,
    // The same server written differently: case, the default port and no final slash.
    { name: 'equivalent', type: 'streamableHttp', url: 'HTTPS://MCP.EXAMPLE.invalid:443/mcp' },
    { name: 'other path', type: 'streamableHttp', url: 'https://mcp.example.invalid/other' },
    { name: 'other query', type: 'streamableHttp', url: 'https://mcp.example.invalid/mcp?team=a' },
    // Not HTTP, or no URL: kept without a key, however often they repeat.
    { name: 'stdio', type: 'stdio', url: 'https://mcp.example.invalid/mcp' },
    { name: 'stdio again', type: 'stdio', url: 'https://mcp.example.invalid/mcp' },
    { name: 'empty url', type: 'streamableHttp', url: '' },
    { name: 'no url', type: 'streamableHttp' },
    // A URL that does not parse is keyed by its trimmed lower-case text.
    { name: 'unparsable', type: 'streamableHttp', url: ' Not A URL ' },
    { name: 'unparsable twin', type: 'streamableHttp', url: 'not a url' },
    runners[1]!,
  ];
  const kept = dedupe(servers) as Built[];
  assert.deepEqual(kept.map(({ name }) => name),
    ['first', 'first runner', 'other path', 'other query', 'stdio', 'stdio again', 'empty url', 'no url', 'unparsable', 'second runner']);
  for (const server of kept) assert.equal(server, servers.find(({ name }) => name === server.name));
  assert.deepEqual([kept[1], kept.at(-1)], runners);
});

test('the installed SDK de-duplicates the servers it built from every plugin, in the list it returns', () => {
  // The accumulator the builder's servers are pushed onto is the list the service de-duplicates.
  const returned = method.body?.statements.find(ts.isReturnStatement)?.expression;
  assert(returned && ts.isCallExpression(returned) && returned.arguments.length === 1, 'the de-duplicating call');
  const [handed] = returned.arguments;
  const receiver = (spreadPush!.expression as ts.PropertyAccessExpression).expression;
  assert(ts.isIdentifier(receiver) && handed && ts.isIdentifier(handed), 'the accumulator and the list handed on');
  const accumulator = declarationOf(receiver);
  assert(accumulator && accumulator === declarationOf(handed), 'the service de-duplicates its own accumulator');
  assert(accumulator.initializer && ts.isArrayLiteralExpression(accumulator.initializer) && !accumulator.initializer.elements.length);
  // The service itself, over three plugins: two of them configure the same server URL.
  const records = [
    { identifier: { sourceInfo: { marketplace: 'cursor-public', marketplaceDbId: 'market-1', name: 'first', pluginDbId: 'plugin-1' }, source: 'marketplace' },
      mcpConfig: { mcpServers: { docs: { url: 'https://mcp.example.invalid/mcp/' }, runner: { command: 'run-first' } } } },
    { identifier: { sourceInfo: { name: 'second' }, source: 'local' },
      mcpConfig: { mcpServers: { docs: { url: 'HTTPS://MCP.EXAMPLE.invalid:443/mcp' }, runner: { command: 'run-second' },
        other: { url: 'https://mcp.example.invalid/other' } } } },
    { identifier: { sourceInfo: { name: 'unconfigured' }, source: 'local' } },
  ];
  const reload = () => records;
  const servers = sdkFunction(method, moduleFunction, { self: { pluginsService: { reload } }, stubs: new Set([reload]) })() as Built[];
  assert.deepEqual(servers.map(({ identifier, type, marketplace }) => [identifier, type, marketplace]), [
    ['plugin-first-docs', 'streamableHttp', 'cursor-public'],
    ['plugin-first-runner', 'stdio', 'cursor-public'],
    ['plugin-second-runner', 'stdio', undefined],
    ['plugin-second-other', 'streamableHttp', undefined],
  ]);
});

test('the installed SDK reads tokenEndpointAuth only in its MCP OAuth consumer and forwarding wrapper, and nothing implements it', () => {
  // Every executable ESM chunk, the entry point included, with quoted names and element accesses.
  const directory = join(cursorSdkRoot(), 'dist/esm');
  const sites: string[] = [];
  for (const file of readdirSync(directory).filter((name) => name.endsWith('.js')).sort()) {
    const chunk = parseScript(join(directory, file));
    walk(chunk, (node) => {
      if (!(ts.isIdentifier(node) || ts.isStringLiteralLike(node)) || node.text !== 'tokenEndpointAuth') return;
      const parent = node.parent;
      const call = ts.isIdentifier(node) && ts.isPropertyAccessExpression(parent) && parent.name === node && ts.isCallExpression(parent.parent)
        ? parent.parent : undefined;
      const wrapper = ts.findAncestor(node, ts.isMethodDeclaration);
      const forwards = wrapper?.name.kind === ts.SyntaxKind.Identifier && wrapper.name.getText(chunk) === 'tokenEndpointAuth'
        && wrapper.body?.statements.length === 1 && ts.isReturnStatement(wrapper.body.statements[0]!) && wrapper.body.statements[0].expression === call
        && /^this\.options\.inner\.tokenEndpointAuth\?\.\(\w+\)$/u.test(call?.getText(chunk) ?? '');
      if (ts.isIdentifier(node) && ts.isMethodDeclaration(parent) && parent.name === node && parent.body?.statements.length === 1) sites.push(file + ' wrapper method');
      else if (forwards) sites.push(file + ' wrapper forward');
      else if (call && ts.isPropertyAssignment(call.parent) && call.parent.name.getText(chunk) === 'addClientAuthentication') sites.push(file + ' consumer');
      else sites.push(file + ' other: ' + parent.getText(chunk).slice(0, 160));
    });
  }
  const chunk = cursorChunk('tokenEndpointAuth').split('/').at(-1)!;
  assert.deepEqual(sites.sort(), [`${chunk} consumer`, `${chunk} wrapper forward`, `${chunk} wrapper method`]);
});
