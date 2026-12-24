// ------------------------------------------------------------------------------------------------
//                exhaustiveCoverage.test.ts - The enumerator's alphabet covers every surface the host has, found mechanically
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test, { mock } from "node:test";

import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, createAgentHost, createInMemoryAgentSessionStore } from "../src/index.js";
import { ALPHABETS, NATIVE_EVENTS, PROVIDER_EVENTS, PUBLIC_EVENTS, RECEIPTS, SHAPES, TIMER_EVENTS, UNOBSERVED, known } from "./support/exhaustive/coverage.js";
import { enumerate, type MakeWorld } from "./support/exhaustive/enumerate.js";
import { FINISH, observeReach } from "./support/exhaustive/reach.js";
import { AREAS } from "./support/exhaustive/run.js";
import { SURFACE, TURN_SURFACE } from "./support/nativeMembers.js";
import { SOURCE, nativeSurface, providerCalls, runtimeUnion, sourceProgram } from "./support/providerReach.js";

const methods = (owner: string, value: object) =>
  Object.entries(value).filter(([, member]) => typeof member === "function").map(([name]) => `${owner}.${name}`);
/** Every name has events, every entry names something that exists, and every event is one its world offers. */
const covered = (table: Readonly<Record<string, readonly string[]>>, names: readonly string[]) => ({
  missing: names.filter((name) => (table[name]?.length ?? 0) === 0),
  stale: Object.keys(table).filter((name) => !names.includes(name)),
  unknown: Object.entries(table).flatMap(([name, events]) => events.filter((event) => !known(event)).map((event) => `${name} -> ${event}`)),
});
const NONE = { missing: [], stale: [], unknown: [] };
/** An event as its alphabet names it: a repeated latch's release under the latch's own name. */
const named = (event: string) => event.replace(/^([a-z_]+)#\d+=/u, "$1=");

test("every public method of the host, its sessions, a cleanup owner and the session store has an enumerator event", async () => {
  const fake = createFakeAgentProvider({ authentication: { flows: ["terminal"] } });
  const host = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition] });
  try {
    const session = await host.openSession({ instanceId: fake.definition.instanceId, cwd: "/workspace/coverage" });
    const names = [...methods("host", host), ...methods("session", session),
      ...methods("cleanup", new AgentHostCleanupError([], async () => {})), ...methods("store", createInMemoryAgentSessionStore())];
    assert.deepEqual(covered(PUBLIC_EVENTS, names), NONE);
  } finally {
    await host.dispose();
  }
});

test("every native member that reaches the provider, and every provider operation it calls, has an enumerator event", () => {
  const program = sourceProgram();
  const turn = [...nativeSurface(program, "contracts.ts", "NativeTurn").keys()];
  assert.deepEqual(turn.filter((name) => TURN_SURFACE[name] === undefined), [], "Classify each new native turn member.");
  const members = [...nativeSurface(program).keys()].filter((name) => SURFACE[name] !== "state");
  assert.deepEqual(covered(NATIVE_EVENTS, [...members, ...turn]), NONE);
  assert.deepEqual(covered(PROVIDER_EVENTS, [...providerCalls(program)]), NONE);
});

test("every receipt the runtime validates is a value of its latch, and every named outcome shape has events", () => {
  const program = sourceProgram();
  const uncovered = RECEIPTS.flatMap(({ union, member, world, latch, implicit = {} }) => {
    const values = ALPHABETS[world]!.latches[latch]!;
    const statuses = runtimeUnion(program, union, member);
    assert.ok(statuses.length > 0, `The runtime exports no members of ${union}.`);
    return statuses.filter((status) => implicit[status] === undefined
      && !values.some((value) => value === status || value.startsWith(`${status}+`) || value.startsWith(`${status}_`) || value.endsWith(`_${status}`)))
      .map((status) => `${world}:${latch} lacks ${status}`);
  });
  assert.deepEqual(uncovered, []);
  assert.deepEqual(Object.entries(SHAPES).flatMap(([shape, events]) => events.filter((event) => !known(event)).map((event) => `${shape} -> ${event}`)), []);
});

test("every host timer has its own time event", () => {
  const files = readdirSync(SOURCE, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && file !== "limits.ts");
  const timers = files.flatMap((file) => [...readFileSync(`${SOURCE}${file}`, "utf8").matchAll(/startHostTimer\(([^,]+),/gu)]
    .map((match) => `${file} ${match[1]!.trim()}`));
  const expected = Object.entries(TIMER_EVENTS).flatMap(([timer, events]) => events.map(() => timer));
  assert.deepEqual(timers.sort(), expected.sort());
  const events = Object.values(TIMER_EVENTS).flat();
  assert.equal(new Set(events).size, events.length);
  assert.deepEqual(events.filter((event) => !known(event)), []);
});

/** A release answers for an operation dispatched earlier in its sequence; a call or time event for those dispatched after it. */
const COVERAGE_DEPTH = 3;
const tables = { PUBLIC_EVENTS, NATIVE_EVENTS, PROVIDER_EVENTS, SHAPES, TIMER: TIMER_EVENTS };

test("each world offers only events of its alphabet, and every mapped event is offered and reaches its operation", { timeout: 1_800_000 }, async () => {
  const offered = new Set<string>();
  const reach = new Map<string, Set<string>>();
  const record = (event: string, operation: string) => reach.set(event, (reach.get(event) ?? new Set()).add(operation));
  for (const [area, { make, prefixes }] of Object.entries(AREAS)) {
    const watched: MakeWorld = async (prefix) => {
      let answering: string | null = `${area}:prefix=${prefix}`;
      const seen = new Set<string>();
      observeReach((operation) => {
        if (operation === FINISH) answering = null;
        else {
          seen.add(operation);
          if (answering !== null) record(answering, operation);
        }
      });
      const world = await make(prefix);
      return { ...world, enabled: () => {
        const events = world.enabled();
        for (const event of events) offered.add(`${area}:${named(event)}`);
        return events;
      }, async apply(event) {
        const name = `${area}:${named(event)}`;
        if (event.includes("=")) for (const operation of seen) record(name, operation);
        else answering = name;
        await world.apply(event);
      } };
    };
    await enumerate(watched, prefixes, COVERAGE_DEPTH);
  }
  observeReach(undefined);
  mock.timers.reset();
  assert.deepEqual([...offered].filter((event) => !known(event)), []);
  const exercised = (event: string) => event.endsWith(":@watch") || event.includes(":prefix=") || offered.has(event);
  assert.deepEqual(Object.entries(tables).flatMap(([table, entries]) => Object.entries(entries)
    .flatMap(([name, events]) => events.filter((event) => !exercised(event)).map((event) => `${table} ${name} -> ${event}`))), []);
  const unreached = Object.entries(PROVIDER_EVENTS).filter(([operation]) => !UNOBSERVED.has(operation))
    .concat(Object.entries(PUBLIC_EVENTS).filter(([name]) => name.startsWith("store.")))
    .flatMap(([operation, events]) => events.filter((event) => reach.get(event)?.has(operation) !== true).map((event) => `${event} -> ${operation}`));
  assert.deepEqual(unreached, []);
});
