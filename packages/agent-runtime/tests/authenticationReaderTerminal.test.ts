// ------------------------------------------------------------------------------------------------
//                authenticationReaderTerminal.test.ts - A sign-in terminal the runtime pulled reaches the reader or one report
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  createAgentAuthenticationOutput,
  createAgentProviderRegistry,
  validateAgentProviderAdapter,
  type AgentAuthenticationStatus,
  type AgentProviderAuthentication,
  type AgentProviderOutput,
} from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";
import { collectDiagnostics } from "./fixtures/diagnostics.js";

const occurredAt = "2026-11-28T00:00:00.000Z";
const CHANNEL = "agen-ai:agent-runtime:authentication-reader";
const routes = ["registry", "validated adapter"] as const;
const gaps = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, "tick"] as const;
type Terminal = Extract<AgentAuthenticationStatus, "completed" | "failed" | "canceled">;
const attemptFor = (route: (typeof routes)[number], scenario: string) => `attempt:${route.replaceAll(" ", "-")}:${scenario}`;
const unreadReport = (providerKey: string, attemptId: string, status: Terminal) =>
  ({ code: "authentication_terminal_unread", providerKey, attemptId, status });
const obligations = new Map<string, ReturnType<typeof unreadReport> | undefined>();
let diagnostics: ReturnType<typeof collectDiagnostics>;
before(() => { diagnostics = collectDiagnostics(CHANNEL); });

function messagesFor(attemptId: string) {
  return diagnostics.messages.filter((message) =>
    message !== null && typeof message === "object" && "attemptId" in message && message.attemptId === attemptId);
}

const end = (): IteratorReturnResult<undefined> => ({ done: true, value: undefined });
const terminalOutput = (attemptId: string, status: Terminal) => createAgentAuthenticationOutput({ attemptId, status, occurredAt,
  ...(status === "failed" ? { error: { category: "authentication", code: "fixture_login_refused",
    message: "The fixture refused the login.", recovery: { kind: "retry" } } } : {}) });
/** Runs `act` exactly `gap` microtasks from now, synchronously for 0, or after a macrotask. */
function at<Value>(gap: (typeof gaps)[number], act: () => Promise<Value>): Promise<Value> {
  return new Promise((resolve, reject) => {
    const run = () => { act().then(resolve, reject); };
    if (gap === "tick") return void globalThis.setImmediate(run);
    let left = gap;
    const step = (): void => { if (left === 0) run(); else { left -= 1; queueMicrotask(step); } };
    step();
  });
}

/**
 * Cursor's reader: a terminal that resolves a pending read is delivered; a reader that leaves first gets `done`, and the
 * terminal is then reported once. `answer` settles the native login, `cancel` stops it and answers once it settled.
 */
function iteratorLogin(reports: string[]) {
  let answer = (_status: Terminal) => {};
  const authentication: AgentProviderAuthentication = {
    kind: "supported",
    start({ attemptId }) {
      const reads: PromiseWithResolvers<IteratorResult<AgentProviderOutput>>[] = [];
      let reader: "present" | "delivered" | "departed" = "present";
      let terminal: AgentProviderOutput | undefined;
      const deliver = () => {
        if (!terminal || reader !== "present" || reads.length === 0) return;
        reader = "delivered";
        reads.shift()!.resolve({ done: false, value: terminal });
        for (const queued of reads.splice(0)) queued.resolve(end());
      };
      const depart = () => {
        if (reader !== "present") return;
        reader = "departed";
        for (const read of reads.splice(0)) read.resolve(end());
        if (terminal) reports.push(`provider ${attemptId}`);
      };
      answer = (status) => {
        terminal = terminalOutput(attemptId, status);
        if (reader === "departed") reports.push(`provider ${attemptId}`);
        deliver();
      };
      const iterator: AsyncIterator<AgentProviderOutput> = {
        next() {
          if (reader !== "present") return Promise.resolve(end());
          const read = Promise.withResolvers<IteratorResult<AgentProviderOutput>>();
          reads.push(read);
          deliver();
          return read.promise;
        },
        return() { depart(); return Promise.resolve(end()); },
        throw(cause?: unknown) { depart(); return Promise.reject(cause); },
      };
      return { [Symbol.asyncIterator]: () => iterator };
    },
    async cancel() {
      await Promise.resolve();
      answer("canceled");
      await Promise.resolve();
      return { status: "canceled" };
    },
  };
  return { authentication, answer: (status: Terminal) => answer(status) };
}

/** OpenCode's reader, an async generator: it counts the terminal delivered as it yields it, and reports otherwise. */
function generatorLogin(reports: string[]) {
  const answered = Promise.withResolvers<Terminal>();
  const authentication: AgentProviderAuthentication = {
    kind: "supported",
    async *start({ attemptId }) {
      let delivered = false;
      try {
        const status = await answered.promise;
        delivered = true;
        yield terminalOutput(attemptId, status);
      } finally {
        if (!delivered) void answered.promise.then(() => reports.push(`provider ${attemptId}`));
      }
    },
    cancel: async () => ({ status: "canceled" }),
  };
  return { authentication, answer: (status: Terminal) => answered.resolve(status) };
}

async function signIn(route: (typeof routes)[number], authentication: AgentProviderAuthentication) {
  const fake = createFakeAgentProvider({ authentication: { flows: ["browser"] } });
  if (route === "validated adapter") {
    const instance = await fake.driver.materialize(fake.definition);
    const validated = validateAgentProviderAdapter(instance.capabilities, { ...instance.adapter, authentication });
    if (validated.authentication.kind !== "supported") throw new Error("Expected a login port.");
    return { providerKey: fake.definition.providerKey, port: validated.authentication, dispose: async () => { await instance.dispose(); } };
  }
  const driver = { ...fake.driver, async materialize(definition: typeof fake.definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, authentication } };
  } };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  const port = registry.requireInstance(fake.definition.instanceId).adapter.authentication;
  if (port.kind !== "supported") throw new Error("Expected a login port.");
  return { providerKey: fake.definition.providerKey, port, dispose: async () => { await registry.dispose(); } };
}

const statusOf = (result: IteratorResult<AgentProviderOutput>) => result.done ? "done"
  : result.value.kind === "authentication" ? result.value.progress.status : result.value.kind;

for (const route of routes)
test(`${route}: a terminal handed over just before the reader returns reaches the reader or one report`, async (t) => {
  const wrong: string[] = [];
  for (const status of ["completed", "failed"] as const) for (const gap of gaps) {
    const providerReports: string[] = [];
    const login = iteratorLogin(providerReports);
    const { port, providerKey, dispose } = await signIn(route, login.authentication);
    try {
      const attemptId = attemptFor(route, `handover:${status}:${gap}`);
      const reader = port.start({ attemptId, flow: "browser" })[Symbol.asyncIterator]();
      const read = reader.next();
      await setImmediate();
      login.answer(status);
      assert.deepEqual(await at(gap, () => reader.return!()), end());
      const received = statusOf(await read);
      // The provider resolved the read before the return, so it counts the terminal delivered and never reports it.
      const expected = received === status ? undefined : unreadReport(providerKey, attemptId, status);
      obligations.set(attemptId, expected);
      try {
        if (expected) await diagnostics.waitFor(expected);
      } finally {
        const published = messagesFor(attemptId);
        const row = `${status} ${gap}: reader=${received} reports=${JSON.stringify([...providerReports, ...published])}`;
        t.diagnostic(row);
        if (providerReports.length !== 0 || published.length !== (expected ? 1 : 0)) wrong.push(row);
      }
    } finally { await dispose(); }
  }
  assert.deepEqual(wrong, []);
});

async function leaveGenerator(route: (typeof routes)[number], attemptId: string, method: "return" | "throw", status: Terminal) {
  const providerReports: string[] = [];
  const login = generatorLogin(providerReports);
  const { port, providerKey, dispose } = await signIn(route, login.authentication);
  try {
    const reader = port.start({ attemptId, flow: "browser" })[Symbol.asyncIterator]();
    const read = reader.next();
    await setImmediate();
    const cause = new Error("The application left the login.");
    if (method === "return") assert.deepEqual(await reader.return!(), end());
    else await assert.rejects(reader.throw!(cause), (error: unknown) => error === cause);
    assert.deepEqual(await read, end());
    const expected = unreadReport(providerKey, attemptId, status);
    obligations.set(attemptId, expected);
    login.answer(status);
    await diagnostics.waitFor(expected);
    assert.deepEqual({ providerReports, published: messagesFor(attemptId) }, { providerReports: [], published: [expected] });
  } finally { await dispose(); }
}

for (const route of routes) for (const method of ["return", "throw"] as const)
test(`${route}: a generator reader's ${method}() queued behind its pending read reports the terminal it then yields once`, async () => {
  for (const status of ["completed", "failed"] as const) {
    await leaveGenerator(route, attemptFor(route, `generator:${method}:${status}`), method, status);
  }
});

for (const route of routes)
test(`${route}: cancel, await its receipt, then return the reader: the reader receives the terminal, and nothing reports`, async () => {
  for (const awaited of ["receipt", "receipt then a hop", "receipt then a tick"] as const) {
    const providerReports: string[] = [];
    const login = iteratorLogin(providerReports);
    const { port, dispose } = await signIn(route, login.authentication);
    try {
      const attemptId = attemptFor(route, `cancel-then-return:${awaited.replaceAll(" ", "-")}`);
      obligations.set(attemptId, undefined);
      const reader = port.start({ attemptId, flow: "browser" })[Symbol.asyncIterator]();
      const read = reader.next();
      await setImmediate();
      assert.equal((await port.cancel({ attemptId })).status, "canceled");
      if (awaited === "receipt then a hop") await Promise.resolve();
      if (awaited === "receipt then a tick") await setImmediate();
      await reader.return!();
      assert.equal(statusOf(await read), "canceled", awaited);
      assert.deepEqual(providerReports, [], awaited);
    } finally { await dispose(); }
  }
});

test("a terminal the reader received, and a pulled progress that is not terminal, are never reported", async () => {
  const receivedAttempt = attemptFor("registry", "received");
  const progressAttempt = attemptFor("registry", "progress");
  const answered = Promise.withResolvers<void>();
  const authentication: AgentProviderAuthentication = {
    kind: "supported",
    async *start({ attemptId }) {
      if (attemptId === receivedAttempt) return void (yield createAgentAuthenticationOutput({ attemptId, status: "completed", occurredAt }));
      await answered.promise;
      yield createAgentAuthenticationOutput({ attemptId, status: "awaiting_user", occurredAt,
        interaction: { kind: "browser", url: "https://example.com/login" } });
    },
    cancel: async () => ({ status: "canceled" }),
  };
  const { port, dispose } = await signIn("registry", authentication);
  try {
    const received = port.start({ attemptId: receivedAttempt, flow: "browser" })[Symbol.asyncIterator]();
    obligations.set(receivedAttempt, undefined);
    assert.equal(statusOf(await received.next()), "completed");
    await received.return!();
    const progress = port.start({ attemptId: progressAttempt, flow: "browser" })[Symbol.asyncIterator]();
    obligations.set(progressAttempt, undefined);
    const pending = progress.next();
    await setImmediate();
    await progress.return!();
    assert.deepEqual(await pending, end());
    answered.resolve();
  } finally { await dispose(); }
});

after(async () => {
  if (!diagnostics) return;
  try {
    if (obligations.size === 0) return;
    // The fence uses the same publisher and still runs when the runner selects only one case.
    await leaveGenerator("registry", attemptFor("registry", "fence"), "return", "completed");
    await diagnostics.drainQueuedDelivery();
    let owed = 0;
    for (const [attemptId, report] of obligations) {
      if (report) owed += 1;
      assert.deepEqual(messagesFor(attemptId), report ? [report] : [], attemptId);
    }
    assert.equal(diagnostics.messages.length, owed, "A report used an unrecognized attempt ID.");
  } finally {
    diagnostics.stop();
  }
});
