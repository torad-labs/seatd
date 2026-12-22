import { expect, test } from "bun:test";
import { DESKTOP_REQUEST_NAMES } from "../acp/acp-desktop-request-names.policy.ts";
import { SHARED_FEATURES } from "../acp/acp-request-decisions.policy.ts";
import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import { CODEX_DECISION_ROWS, codexDecisionOf } from "./codex-request-decisions.policy.ts";

/*
 * The Codex table decides each request Desktop can send once, and nothing else; the compiler holds that every name has
 * a row, and this holds that none has two. A Codex session lists the shared features in its `initialize` answer
 * (`initializedResponse`), not the extra ones served by ACP alone, and Desktop offers a feature's requests to every session that lists it, so
 * each request a declared feature brings must be one the Codex table serves, or a person sees a control that does
 * nothing on Codex.
 */

test("the Codex table names each request Desktop sends once, and the launcher's drain", () => {
  const names: readonly string[] = CODEX_DECISION_ROWS.map(([name]) => name);
  const desktopNames: readonly string[] = [...DESKTOP_REQUEST_NAMES, TRANSLATOR_DRAIN];

  expect(new Set(names).size).toBe(names.length);
  expect([...names].sort()).toEqual([...desktopNames].sort());
});

test("each feature a Codex session declares to Desktop brings only requests the Codex table serves", () => {
  const unserved = SHARED_FEATURES.flatMap(([, requests]) =>
    requests.filter((name) => codexDecisionOf(name).kind !== "served"),
  );

  expect(unserved).toEqual([]);
});
