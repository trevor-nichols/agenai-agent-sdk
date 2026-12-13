// ------------------------------------------------------------------------------------------------
//                provenanceCensus.ts - Every caller wait's signal and every write's owners, judged by where they come from - typescript
// ------------------------------------------------------------------------------------------------

import { relative, resolve } from 'node:path';
import ts from 'typescript';

import { assertNodeTypes, nodeTypeRoots } from './nodeTypes.js';
import { createProvenance } from './provenance.js';
import { createOwnerJudge, createSignalJudge, type OwnerKind } from './provenanceJudges.js';

export const CLAUDE_CODE_SOURCE_ROOT = resolve('src/node');

/** The provider's program, with `replace` substituting a source file's text (a census break), reusing `previous` where unchanged. */
export function claudeCodeProgram(replace: ReadonlyMap<string, string> = new Map(), previous?: ts.Program): ts.Program {
  const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
  const options = { ...parsed.options, types: ['node'], typeRoots: nodeTypeRoots, noEmit: true };
  const host = ts.createCompilerHost(options);
  const read = host.readFile.bind(host);
  host.readFile = (path) => replace.get(path) ?? read(path);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (path, language, onError, fresh) => replace.has(path)
    ? ts.createSourceFile(path, replace.get(path)!, language, true) : getSourceFile(path, language, onError, fresh);
  const program = ts.createProgram(parsed.fileNames, options, host, previous);
  assertNodeTypes(program);
  return program;
}

/** Each use of the background owner as a value: `<file> <function>: <how>`, where `default` is a parameter's default and `fallback` `??`'s. */
export function claudeCodeBackgroundOwnerUses(program: ts.Program, root = CLAUDE_CODE_SOURCE_ROOT): string[] {
  const uses: string[] = [];
  for (const file of program.getSourceFiles()) {
    if (!file.fileName.startsWith(root + '/')) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === 'claudeCodeBackgroundWrite' && !ts.isImportSpecifier(node.parent)
        && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) && !ts.isExportSpecifier(node.parent)) {
        let value: ts.Node = node;
        while (ts.isArrayLiteralExpression(value.parent) || ts.isParenthesizedExpression(value.parent)) value = value.parent;
        const parent = value.parent;
        const how = ts.isParameter(parent) && parent.initializer === value ? 'default'
          : ts.isBinaryExpression(parent) && parent.right === value && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ? 'fallback'
            : ts.isBinaryExpression(parent) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]
              .includes(parent.operatorToken.kind) ? 'comparison' : 'value';
        let name = '';
        for (let at = node.parent; at && !name; at = at.parent) {
          if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) name = at.name.getText();
          else if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at)) && (ts.isPropertyAssignment(at.parent) || ts.isVariableDeclaration(at.parent))) {
            name = at.parent.name.getText();
          } else if (ts.isVariableDeclaration(at) && ts.isSourceFile(at.parent.parent.parent)) name = at.name.getText();
        }
        uses.push(`${relative(root, file.fileName)} ${name}: ${how}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return uses.sort();
}

export interface ProvenanceCensus {
  /** `<file> <function>: <promise>` → `caller`, `none` (no signal) or `not caller`. */
  readonly waits: ReadonlyMap<string, string>;
  /** `<file> <function>: <operation>` → the kinds of owner its alternatives give the write's own (first) owner. */
  readonly writes: ReadonlyMap<string, readonly OwnerKind[]>;
}

export function claudeCodeProvenanceCensus(program: ts.Program, root = CLAUDE_CODE_SOURCE_ROOT): ProvenanceCensus {
  const provenance = createProvenance(program, root);
  const { checker, nodes, symbolOf } = provenance;
  const signals = createSignalJudge(provenance);
  const created = (call: ts.CallExpression) => symbolOf(call.expression)?.name === 'createClaudeCodeWriteOwner';
  const owners = createOwnerJudge(provenance, created, ['cleanupWrites', 'disposalWrites']);
  const label = (node: ts.Node) => {
    let name = '';
    for (let at = node.parent; at && !name; at = at.parent) {
      if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) name = at.name.getText();
      else if (ts.isArrowFunction(at) && (ts.isPropertyAssignment(at.parent) || ts.isVariableDeclaration(at.parent))) name = at.parent.name.getText();
    }
    return `${relative(root, node.getSourceFile().fileName)} ${name}`;
  };
  const methods = (file: string, factory: string, names: readonly string[]) => {
    const source = program.getSourceFile(resolve(root, file))!;
    const definition = source.statements.filter(ts.isFunctionDeclaration).find((node) => node.name?.text === factory)!;
    const api = checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(definition)!);
    return names.flatMap((name) => checker.getTypeOfSymbolAtLocation(api.getProperty(name)!, definition).getCallSignatures()
      .map((signature) => signature.declaration));
  };
  const senders = new Set([...methods('session/sent.ts', 'createClaudeCodeSender', ['send', 'stop', 'input', 'retry']),
    ...methods('session/runtime.ts', 'createClaudeCodeRuntime', ['stop'])]);

  const waits = new Map<string, string>();
  const writes = new Map<string, OwnerKind[]>();
  for (const node of nodes) {
    if (!ts.isCallExpression(node)) continue;
    const name = symbolOf(node.expression)?.name;
    if (name === 'waitForClaudeCodeCaller') {
      const [work, signal] = node.arguments;
      const source = work && ts.isCallExpression(work) ? work.expression : work;
      const verdict = provenance.absent(signal) ? 'none' : signals.caller(signal!) ? 'caller' : 'not caller';
      const key = `${label(node)}: ${source?.getText()}`;
      waits.set(key, waits.has(key) && waits.get(key) !== verdict ? 'not caller' : verdict);
      continue;
    }
    // The sender's own forwarding is judged where its callers hand it their owners. The mode controller's writes are judged both at
    // its own `send`, per kind, and at the runtime's forwarding to the sender.
    const own = node.getSourceFile().fileName.endsWith('/session/sent.ts');
    const sender = !own && senders.has(checker.getResolvedSignature(node)?.declaration as never);
    const receipt = !own && name === 'ownClaudeCodeReceipt';
    const mode = node.getSourceFile().fileName.endsWith('/session/modes.ts') && ts.isIdentifier(node.expression) && name === 'send';
    if (!sender && !receipt && !mode) continue;
    const operation = node.arguments[1];
    const key = `${label(node)}: ${operation && ts.isStringLiteral(operation) ? operation.text : (node.expression as ts.PropertyAccessExpression).name?.getText()}`;
    const tuple = mode ? node.arguments[3] : node.arguments[0];
    const kinds = tuple === undefined ? ['none' as const] : owners.judge(tuple);
    writes.set(key, [...new Set([...writes.get(key) ?? [], ...kinds])].sort());
  }
  return { waits, writes };
}

/**
 * The waits with no signal of their own: the opening's signal reaches every wait inside the opening (session/open.ts), and the
 * instance's disposal has no caller signal, only its own deadline.
 */
export const CLAUDE_CODE_SIGNAL_LESS_WAITS: readonly string[] = ['driver.ts dispose: dispose', 'driver.ts open: opened'];

/** Whose owner each write carries as its own, over every alternative. Each background or cleanup entry names why. */
export const CLAUDE_CODE_WRITE_OWNERS: Readonly<Record<string, readonly OwnerKind[]>> = {
  // Background: the sign-out's confirming read and a sign-in attempt's account reads, which that operation's own receipt reports.
  'authentication/index.ts observe: auth_status': ['background', 'operation'],
  'authentication/signOut.ts run: sign_out': ['operation'],
  // The mode controller's own writes, per kind (session/modes.ts). None: close's restore of a plan turn still entering, which the
  // runtime sends for close's owners, and the controller's reapply of the member's intent after Claude showed it unapplied.
  'session/modes.ts enter: plan': ['operation'],
  'session/modes.ts restore: restore': ['none', 'operation'],
  'session/modes.ts select: select': ['operation'],
  'session/modes.ts snapshot: reapply': ['none'],
  // Close's own retry of every write it still owes.
  'session/runtime.ts began: retry': ['cleanup'],
  'session/runtime.ts createClaudeCodeRuntime: withdraw': ['operation'],
  // Background: the provider's own reply, a prompt's cancel after the bridge closed or at its turn's teardown, with nobody waiting.
  'session/runtime.ts handoff: request_reply': ['background', 'operation'],
  'session/runtime.ts owned: send': ['operation'],
  'session/runtime.ts sendInterrupt: interrupt': ['operation'],
  'session/runtime.ts write: input': ['operation'],
  // The runtime's forwarding of the controller's writes. Cleanup: a restore, which close owns. Background: a write with no owner of its
  // own (the controller's reapply), for which the forwarding's default applies.
  'session/runtime.ts write: send': ['background', 'cleanup', 'operation'],
  'session/subagentStop.ts dispatch: stop_task': ['operation'],
};

/**
 * The background owner: where no caller supplied an owner (a parameter's default or `??`'s fallback), the receipt's and the hand-over's
 * own checks (it holds no receipt), and the two status reads another operation's receipt reports (a sign-out's confirming read, a
 * sign-in attempt's account reads).
 */
export const CLAUDE_CODE_BACKGROUND_OWNER_USES: readonly string[] = [
  'authentication/index.ts confirm: value',
  'authentication/index.ts createClaudeCodeAuthentication: fallback',
  'authentication/index.ts observe: value',
  'session/callerWait.ts handOver: comparison',
  'session/callerWait.ts ownClaudeCodeReceipt: comparison',
  'session/callerWait.ts ownClaudeCodeReceipt: comparison',
  'session/runtime.ts createClaudeCodeRuntime: fallback',
  'session/runtime.ts handoff: fallback',
  'session/runtime.ts write: default',
];

/** Every way `program` departs from the census policy, as one line each; empty when it holds. */
export function claudeCodeProvenanceViolations(program: ts.Program): string[] {
  const { waits, writes } = claudeCodeProvenanceCensus(program);
  const violations: string[] = [];
  for (const [key, verdict] of waits) {
    if (verdict === 'not caller') violations.push(`wait ${key}: not its caller's signal`);
    else if (verdict === 'none' && !CLAUDE_CODE_SIGNAL_LESS_WAITS.includes(key)) violations.push(`wait ${key}: no signal`);
  }
  for (const key of CLAUDE_CODE_SIGNAL_LESS_WAITS) if (!waits.has(key)) violations.push(`policy: ${key} is no longer a wait`);
  for (const [key, kinds] of writes) {
    const expected = CLAUDE_CODE_WRITE_OWNERS[key];
    if (expected === undefined) violations.push(`write ${key}: not in the policy`);
    else if (kinds.join() !== expected.join()) violations.push(`write ${key}: ${kinds.join(', ')} (policy: ${expected.join(', ')})`);
  }
  for (const key of Object.keys(CLAUDE_CODE_WRITE_OWNERS)) if (!writes.has(key)) violations.push(`policy: ${key} is no longer a write`);
  const uses = claudeCodeBackgroundOwnerUses(program);
  const expected = [...CLAUDE_CODE_BACKGROUND_OWNER_USES];
  for (const use of uses) {
    const index = expected.indexOf(use);
    if (index >= 0) expected.splice(index, 1);
    else violations.push(`background owner ${use}`);
  }
  for (const missing of expected) violations.push(`policy: background owner ${missing} is gone`);
  return violations;
}
