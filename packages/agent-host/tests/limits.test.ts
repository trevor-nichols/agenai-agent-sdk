// ------------------------------------------------------------------------------------------------
//                limits.test.ts - Live session capacity, idle parking and transparent resume
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentInstanceId } from "@agen-ai/agent-protocol";

import { AgentHostError } from "../src/index.js";
import { cwd, fakeCapabilities, fakeHost, settle } from "./fixtures.js";

const hostError = (code: string) => (error: unknown) => error instanceof AgentHostError && error.code === code;

test("live sessions are bounded per host and per instance", async () => {
  const { host } = await fakeHost({
    limits: { maxLiveSessions: 2, maxLiveSessionsPerInstance: 1 },
    instances: (fake) => ["a", "b", "c"].map((name) => ({ ...fake.definition, instanceId: parseAgentInstanceId(`fake:${name}`) })),
  });
  const first = await host.openSession({ instanceId: "fake:a", cwd });
  await assert.rejects(host.openSession({ instanceId: "fake:a", cwd }), hostError("agent_host_capacity_exceeded"));
  await host.openSession({ instanceId: "fake:b", cwd });
  await assert.rejects(host.openSession({ instanceId: "fake:c", cwd }), hostError("agent_host_capacity_exceeded"));
  await first.close();
  await host.openSession({ instanceId: "fake:c", cwd });
  await host.dispose();
});

test("an idle session closes its provider session, frees its slot and resumes on its next turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fake, host, instanceId } = await fakeHost({ limits: { idleTtlMs: 1_000, maxLiveSessions: 1 } });
  const session = await host.openSession({ instanceId, cwd, sessionId: "idle:1" });
  await session.run("Before parking.", { onRequest: async () => null });
  t.mock.timers.tick(999);
  await settle();
  assert.equal(fake.snapshot().closeCounts["idle:1"], undefined);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(fake.snapshot().closeCounts["idle:1"], 1);
  const other = await host.openSession({ instanceId, cwd, sessionId: "idle:2" });
  await other.close();
  assert.equal((await session.run("After parking.", { onRequest: async () => null })).outcome, "completed");
  assert.deepEqual(fake.snapshot().resumedSessionIds, ["idle:1"]);
  await host.dispose();
});

test("an idle session expires when the provider cannot resume", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { host, instanceId } = await fakeHost({
    fake: { capabilities: fakeCapabilities({ sessions: { create: true, resume: false, branch: { kind: "unsupported" } } }) },
    limits: { idleTtlMs: 1_000 },
  });
  const session = await host.openSession({ instanceId, cwd });
  t.mock.timers.tick(1_000);
  await settle();
  await assert.rejects(session.run("Too late."), hostError("agent_host_session_expired"));
  await host.dispose();
});
