// ------------------------------------------------------------------------------------------------
//                exhaustiveFindings.test.ts - The round-16 to round-20 orderings, replayed through the enumerator's worlds
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { replay } from "./support/exhaustive/run.js";

/**
 * Each finding's ordering, in the enumerator's own alphabet; each violated an invariant before the round's fixes. An
 * ordering the fixes made impossible expects the event it no longer offers.
 */
const FINDINGS: readonly (readonly [string, "login" | "turn" | "shared", string, (readonly string[])?])[] = [
  ["a refused cancel leaves disposal waiting behind the input", "login", "input | cancel | dispose | cancel=failed"],
  ["expiry joins the explicit cancel, so no second cancel can fence a confirmed cancellation", "login",
    "input | cancel | expire | cancel=canceled | cancel#2=failed", ["not-enabled cancel#2=failed"]],
  ["a terminal reader phase hides an attempt with input from cancel", "login", "input | reader=expired | cancel"],
  ["an input's cleanup retry settles before the reader's cleanup", "login", "input | input=accepted | reader=expired | retry | cancel=canceled"],
  ["a late input receipt succeeds after a confirmed cancel", "login", "input | cancel | cancel=canceled | input=completed"],
  ["a sign-in that won beside the cancel is reported canceled", "login", "waiting | cancel | reader=completed | cancel=completed"],
  ["a read held across a confirmed sign-out returns the old account", "login", "signed_in | sign_out | read | sign_out=completed | read#2=ok"],
  ["a failed verification read publishes the cached account", "login", "waiting | reader=completed | read#2=fail"],
  ["an interruption that throws after dispatch leaves the session reusable", "turn", "started | interrupt | interrupt=throw | callback=return"],
  ["an uncertain resolution after a canceled turn leaves the session reusable", "turn",
    "started | callback=return | pull=request | pull#2=complete_canceled | resolve=delivery_uncertain"],
  ["a failed close after a callback throw strands the turn behind steering", "turn", "started | steer | callback=throw | close=fail"],
  ["a retry of an input's owner after a definitive cancel settles before the attempt's reader ends", "login",
    "input | input=accepted | cancel | cancel=canceled | retry"],
  ["an interruption joined to a turn's native teardown resolves before the turn ends", "turn",
    "started | callback=return | pull=request | resolve=delivery_uncertain | interrupt"],
  // Round 17.
  ["cancel returns a successor's flow id and phase", "login", "input | start | cancel | cancel=canceled | input=failed"],
  ["an accepted cancel publishes canceled before a sign-in that won", "login", "waiting | cancel | cancel=accepted | reader=completed"],
  ["a second typed input reaches the harness beside an accepted one", "login", "input | input=accepted | respond#2"],
  ["input the runtime refused before dispatch fences a completed login", "login", "waiting | reader=completed+respond"],
  ["completed progress on a receipt is ignored when the reader ends quietly", "login", "receipts | reader=end | input=completed+progress"],
  ["an admitted opening installs during an accepted sign-out", "shared", "openings | open | sign_out | sign_out=accepted | open=ok"],
  ["an interruption joined to a close rejects although the close succeeds", "turn", "started | close+interrupt | close=succeed"],
  ["the interruption deadline closes again after a failed close, without its owner", "turn",
    "started | interrupt | close | close=fail | interrupt-deadline"],
  ["a reader throw beside typed input decides before the input's receipt", "login", "input | reader=throw | input=completed+progress"],
  ["disposal sends a second sign-out confirmation beside the one in flight", "login", "signed_in | sign_out | sign_out=accepted | dispose | retry"],
  ["a broken turn closes again after the interruption deadline's close failed", "turn", "started | interrupt | interrupt-deadline | close=fail"],
  // Found at depth 4 in the unfinished round-17 code.
  ["an ending decides at its completed receipt before typed input in flight answers", "login",
    "receipts | reader=end | cancel | cancel=completed | input=completed+progress"],
  ["a clean reader end beside an accepted input decides before the attempt's ending", "login",
    "receipts | reader=end | input=accepted | cancel | cancel=completed+progress"],
  ["a new login replaces an attempt before its ending published", "login", "waiting | cancel | reader=end | start | cancel=completed"],
  ["the deadline stops beside typed input the harness left uncertain", "login", "input | reader=end | input=accepted"],
  ["a disposal requested before the close failed retries it on its own", "turn", "cleanup | callback=throw | close=fail | dispose | close#2=fail"],
  ["a disposal sent with the close retries that close's failure on its own", "turn",
    "started | callback=return | pull=complete | close+dispose | close=fail"],
  // Round 18.
  ["a parked session's resumption installs and starts its turn during an accepted sign-out", "shared",
    "parked | run | sign_out | sign_out=accepted | open#3=ok"],
  ["a parked session's refused resumption still starts a turn, which disposal then ends", "shared",
    "parked | run | sign_out | sign_out=accepted | open#3=ok | dispose"],
  ["sign-out settles while an admitted opening's rollback still deletes its record", "shared",
    "rollback | sign_out | sign_out=accepted | open=ok | save=ok | close=succeed"],
  ["a refused cancel receipt loses the completed progress it carried", "login", "receipts | cancel | cancel=failed+progress"],
  ["a reader throw publishes failed before a recovery could supply the sign-in's proof", "login", "waiting | reader=throw"],
  ["a reader throw decides failed before a cancel's completed progress arrives", "login",
    "receipts | reader=throw | input=completed | cancel | cancel=completed+progress"],
  ["a receipt's newer prompt is published, but the next input is refused before dispatch", "login",
    "prompts | reader=disable | input=completed+prompt | respond#2"],
  ["a failed disposal ends the authentication watcher", "shared", "openings | open | open=ok | dispose | close=fail"],
  ["an interruption beside a close rejects when the provider cannot interrupt", "turn", "uninterruptible | close+interrupt"],
  // Compositions that expose a mutation, correct before and after round 18.
  ["a request deadline after a failed interruption-deadline close closes again without its owner", "turn",
    "requesting | interrupt | interrupt-deadline | close=fail | request-deadline"],
  ["an interruption after a failed teardown close, while the application holds the turn, ignores that close's owner", "turn",
    "blocked | resolve=delivery_uncertain | close=fail | interrupt"],
  ["a receipt's older prompt after the reader's newer one and a login command reopens terminal input", "login",
    "prompts | reader=disable | reader#2=command | input=completed+stale | respond#2"],
  ["a receipt's older prompt after the reader's newer one and progress with no interaction reopens terminal input", "login",
    "prompts | reader=disable | reader#2=bare | input=completed+stale | respond#2"],
  // Round 19.
  ["a sign-out settles while a stored resume it overlapped still restores the record's owner", "shared",
    "stored | sign_out | sign_out=completed | open#2=fail | read#2=ok"],
  ["a receipt's older prompt reopens the input the reader's newer prompt closed", "login",
    "prompts | reader=disable | input=completed+stale | respond#2"],
  // Round 20.
  ["a stored resume refused at install during a sign-out leaves the record under its own owner", "shared",
    "stored | sign_out | sign_out=accepted | open#2=ok"],
  // Found at depth 4 in the unfinished round-18 code.
  ["an unsettled cancel's fence keeps an attempt whose reader ended under its deadline", "login",
    "receipts | cancel | cancel=accepted | reader=end | input=completed"],
  ["an interruption of a turn whose terminal the host read refuses when the provider cannot interrupt", "turn",
    "uninterruptible | callback=return | pull=request | pull#2=complete | interrupt"],
];

for (const [name, area, sequence, expected = []] of FINDINGS) {
  test(`${name}: ${sequence}`, async () => {
    assert.deepEqual(await replay(area, sequence), expected);
  });
}
