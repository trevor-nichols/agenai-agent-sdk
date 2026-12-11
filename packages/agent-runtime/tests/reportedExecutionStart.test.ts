// ------------------------------------------------------------------------------------------------
//                reportedExecutionStart.test.ts - The application's observer of an execution start a provider reported - Dependencies: fake provider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { ACKNOWLEDGEMENT_CHANNEL, collectDiagnostics } from "./fixtures/diagnostics.js";
import { invoke, openRoute, outcomeOf, RETURNED, ROUTES, sessionInput } from "./fixtures/lateOperationOutput.js";

for (const route of ROUTES) {
  for (const failure of ["throws", "rejects"] as const) {
    test(`${route}: a start observer that ${failure} is the application's failure, execution counts as started, and the provider's result stands`, async (t) => {
      let seen: string | undefined;
      const opened = await openRoute(route, async (input) => {
        seen = await outcomeOf(() => { input.onProviderExecutionStarted?.(); });
        return { invocationId: input.invocation.invocationId, status: "completed" as const };
      }, { providerKey: `reported-start-${route.replaceAll(" ", "-")}-${failure}` });
      t.after(opened.dispose);
      const session = await opened.adapter.createSession(sessionInput(`start-${failure}`));
      const diagnostics = collectDiagnostics(ACKNOWLEDGEMENT_CHANNEL);
      t.after(() => { diagnostics.stop(); });
      const expected = { code: failure === "throws" ? "sync_acknowledgement_threw" : "async_acknowledgement_rejected",
        observer: "onProviderExecutionStarted", providerKey: opened.providerKey };
      try {
        const failed = new Error("The application could not record the start.");
        const result = await invoke(session, { onProviderExecutionStarted() {
          if (failure === "throws") throw failed;
          return Promise.reject(failed) as unknown as void;
        } });
        if (route !== "registry with reporter") await diagnostics.waitFor(expected);
        assert.deepEqual({ result, seen }, { result: "completed", seen: RETURNED });
        // The session stays usable for the next operation.
        assert.equal(await invoke(session), "completed");
      } finally { await session.close({ reason: "idle" }); }
      await diagnostics.drainQueuedDelivery();
      assert.deepEqual({ reports: opened.reports, published: diagnostics.messages }, route === "registry with reporter"
        ? { reports: ["onProviderExecutionStarted"], published: [] }
        : { reports: [], published: [expected] });
    });
  }
}
