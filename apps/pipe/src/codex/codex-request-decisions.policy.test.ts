import { expect, test } from "bun:test";
import { SHARED_FEATURES } from "../acp/acp-request-decisions.policy.ts";
import { codexDecisionOf } from "./codex-request-decisions.policy.ts";

/*
 * A Codex session lists the shared features in its `initialize` answer (`initializedResponse`), not the extra ones
 * served by ACP alone, and Desktop offers a feature's requests to every session that lists it, so each request a
 * declared feature brings must be one the Codex table serves, or a person sees a control that does nothing on Codex.
 */

test("the Codex decision table serves every request of the features a Codex session declares", () => {
  const unserved = SHARED_FEATURES.flatMap(([, requests]) =>
    requests.filter((name) => codexDecisionOf(name).kind !== "served"),
  );

  expect(unserved).toEqual([]);
});
