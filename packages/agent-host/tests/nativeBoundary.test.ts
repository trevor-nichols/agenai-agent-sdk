// ------------------------------------------------------------------------------------------------
//                nativeBoundary.test.ts - Only the native module reaches the provider's objects, checked by type
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import ts from "typescript";

import { SURFACE } from "./support/nativeMembers.js";
import { DECLARATIONS, NATIVE, SOURCE, nativeSurface, providerReaches, sourceProgram, valueStatements } from "./support/providerReach.js";

const BYPASS_PRELUDE = `import type {
  AgentProviderAuthentication, AgentProviderDriver, AgentProviderOperationResult, AgentProviderSession, AgentProviderTurnExecution,
  AgentTurnSteeringResult, MaterializedAgentProviderInstance,
} from "@agen-ai/agent-runtime";
import type { CreateAgentHostInput } from "./types.js";
declare const input: CreateAgentHostInput;
declare const driver: AgentProviderDriver;
declare const instance: MaterializedAgentProviderInstance;
declare const materialized: MaterializedAgentProviderInstance;
declare const session: AgentProviderSession;
declare const port: AgentProviderSession;
declare const execution: AgentProviderTurnExecution;
declare const login: Extract<AgentProviderAuthentication, { kind: "supported" }>;
declare const closeInput: Parameters<AgentProviderSession["close"]>[0];
declare const signal: AbortSignal;
declare const attemptId: string;
declare const receipt: AgentProviderOperationResult;
declare const steered: () => Promise<AgentTurnSteeringResult>;
export async function bypass(): Promise<unknown> {
`;

/** Each way a module could reach a provider object; every one must be found. */
const BYPASSES = [
  "return input.drivers[0]!.materialize(input.instances[0]!);",
  "const [first] = input.drivers; return first!.materialize(input.instances[0]!);",
  "const { drivers: list } = input; return list[0]!.materialize(input.instances[0]!);",
  "const pick = input[\"drivers\"]; return pick[0]!.materialize(input.instances[0]!);",
  "return Reflect.get(driver, \"materialize\");",
  "const adapter = instance[\"adapter\"]; return adapter.createSession;",
  "const { adapter: alias } = instance; return alias.createSession;",
  "const { startTurn } = session; return startTurn;",
  "return session[\"close\"]({ reason: \"error\" });",
  "return execution.outputs[Symbol.asyncIterator]();",
  "return port.close(closeInput);",
  "return login.cancel({ reason: \"other\", attemptId, signal });",
  "const signOutInput = { signal }; return login.signOut?.(signOutInput);",
  "return materialized.dispose();",
  "const ports = [instance, materialized] as const; return ports[1].dispose();",
  "return ((value: typeof driver) => value)(driver).materialize;",
  "return (input as unknown as { drivers: unknown[] }).drivers;",
  "return Reflect.get(input, \"drivers\");",
  "const copy = { ...input }; return copy;",
  "return Object.values(input);",
  "const narrowed: { readonly drivers: readonly { materialize(definition: unknown): unknown }[] } = input; "
    + "return narrowed.drivers[0]!.materialize(input.instances[0]);",
  "let later: { drivers: readonly unknown[] }; later = input; return later;",
  "const holder = { source: input }; return holder;",
  "const pass = (value: { drivers: readonly unknown[] }) => value; return pass(input);",
  "return ((): { drivers: readonly unknown[] } => input)();",
  "return receipt.status;",
  "const pending = steered(); return pending;",
  "return { kind: \"settled\", value: receipt };",
];


test("no host module outside the native module holds a value of a provider type", () => {
  const program = sourceProgram();
  const outside = Object.fromEntries(program.getRootFileNames()
    .filter((file) => file.startsWith(SOURCE) && !file.startsWith(NATIVE) && file !== DECLARATIONS)
    .map((file) => [file.slice(SOURCE.length), providerReaches(program, file)] as const)
    .filter(([, found]) => found.length > 0));
  assert.deepEqual(outside, {});
});

test("every native effect returns an Outcome, a turn's resolution included, and every native member is classified", () => {
  const program = sourceProgram();
  const surface = nativeSurface(program);
  assert.deepEqual([...surface.keys()].filter((name) => SURFACE[name] === undefined), [], "Classify each new native member.");
  const effects = [...surface].filter(([name]) => SURFACE[name] === "effect");
  assert.deepEqual(effects.filter(([, returned]) => !/^Promise<Outcome(?:<[^<>]*>)?>$/u.test(returned)), []);
  assert.equal(effects.length, Object.values(SURFACE).filter((kind) => kind === "effect").length);
  assert.equal(surface.get("steer"), "Promise<SteeringReceipt>");
  assert.equal(surface.get("beginTurn"), "NativeTurn");
  const turn = nativeSurface(program, "contracts.ts", "NativeTurn");
  assert.equal(turn.get("resolve"), "Readonly<{ outcome: Promise<Outcome<undefined, ResolutionRefusal>>; abort: (reason: unknown) => void; }>");
});

test("the native module itself is where the provider's values are reached", () => {
  const program = sourceProgram();
  const native = program.getRootFileNames().filter((file) => file.startsWith(NATIVE)).flatMap((file) => providerReaches(program, file));
  assert.ok(native.length > 0, "The scan found no provider value even where the host calls the provider.");
});

test("the declarations module holds type-only statements, so it can neither reach nor re-export a value", () => {
  const program = sourceProgram();
  assert.deepEqual(valueStatements(program.getSourceFile(DECLARATIONS)!), []);
  const reexport = ts.createSourceFile("types.ts", "export { createAgentHost } from \"./host.js\";\nexport type { AgentHost } from \"./types.js\";", ts.ScriptTarget.Latest);
  assert.deepEqual(valueStatements(reexport), ["export { createAgentHost } from \"./host.js\";"]);
});

test("every way of reaching a provider value outside the native module is found, and plain host data is not", () => {
  const shapes = [...BYPASSES, "return input.instances.length;"];
  const files = new Map(shapes.map((shape, index) => [`${SOURCE}bypass${index}.ts`, `${BYPASS_PRELUDE}  ${shape}\n}\n`]));
  const program = sourceProgram(files);
  const diagnostics = [...files.keys()].flatMap((file) => ts.getPreEmitDiagnostics(program, program.getSourceFile(file)))
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  assert.deepEqual(diagnostics, [], "Every shape must be valid TypeScript, so the scan judges real code.");
  const shapeLine = BYPASS_PRELUDE.split("\n").length;
  const found = shapes.map((_, index) => providerReaches(program, `${SOURCE}bypass${index}.ts`).some((line) => Number.parseInt(line, 10) === shapeLine));
  assert.deepEqual(shapes.filter((_, index) => found[index] !== index < BYPASSES.length), []);
});
