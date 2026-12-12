// ------------------------------------------------------------------------------------------------
//                deferredCompositions.test.ts - Compositions in MS013's Deferred list, kept as skipped stubs for MS012
// ------------------------------------------------------------------------------------------------

import test from "node:test";

test("an interruption that lands between a teardown's turn ending and its close dispatch joins that ending, on a provider without interruption (G7d)",
  { skip: "MS013 Deferred: the window is microtasks long; the blocked turn world exposes no ordering at depth 4" }, () => {});

test("a disposal entered just after a sign-out confirmation returned accepted dispatches a confirmation of its own (X2)",
  { skip: "MS013 Deferred: one microtask separates it from a disposal that legitimately joins the confirmation in flight" }, () => {});
