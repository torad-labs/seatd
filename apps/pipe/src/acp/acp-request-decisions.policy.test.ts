import { expect, test } from "bun:test";
import recorded from "../../../../fixtures/desktop-cli-protocol/desktop-requests.json" with { type: "json" };
import contract from "../../../../fixtures/desktop-cli-protocol/protocol-contract.json" with { type: "json" };
import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import { DESKTOP_REQUEST_NAMES } from "./acp-desktop-request-names.policy.ts";
import { DECISION_ROWS, DECLARED_FEATURES, decisionOf } from "./acp-request-decisions.policy.ts";

/*
 * The decision table names every control request Desktop can send, and nothing else. What Desktop can send is read
 * out of its own bundle (`scripts/desktop-requests.ts`) and recorded per version: the installed version's whole list
 * in `desktop-requests.json`, with the names its one variable-named request body was read by hand to send, and an
 * older version's in the protocol contract. A name every recorded list lacks is a dead entry; a recorded name the table
 * lacks would reach the translator undecided. The features the translator declares are names Desktop reads, and each
 * request a declared feature brings is one the table serves.
 */

const INSTALLED: readonly string[] = [...recorded.requests, ...recorded.named_by_variable_requests];
const RECORDED_LISTS: readonly (readonly string[])[] = [INSTALLED, contract.app_to_cli_requests];
const TABLE_NAMES: readonly string[] = DECISION_ROWS.map(([name]) => name);

test("every request the installed Desktop can send is named, and decided once", () => {
  const named = new Set<string>(DESKTOP_REQUEST_NAMES);
  const undecided = INSTALLED.filter((name) => !(named.has(name) && TABLE_NAMES.includes(name)));

  expect(undecided).toEqual([]);
  expect(new Set(TABLE_NAMES).size).toBe(TABLE_NAMES.length);
});

test("the table names nothing that no recorded Desktop sends, beyond the launcher's own drain", () => {
  const dead = TABLE_NAMES.filter(
    (name) => name !== TRANSLATOR_DRAIN && !RECORDED_LISTS.some((list) => list.includes(name)),
  );

  expect(dead).toEqual([]);
});

test("each feature the translator declares is one Desktop reads, and brings only requests the table serves", () => {
  const unread = DECLARED_FEATURES.filter(([feature]) => !recorded.features.includes(feature));
  const unserved = DECLARED_FEATURES.flatMap(([, requests]) =>
    requests.filter((name) => decisionOf(name).kind !== "served"),
  );

  expect(unread).toEqual([]);
  expect(unserved).toEqual([]);
});
