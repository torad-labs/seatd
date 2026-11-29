import { describe, expect, test } from "bun:test";
import { runRows as runArgumentRows } from "./_verb-argument-rows.ts";
import { accepts, refusal, runRows } from "./_verb-result-rows.ts";
import { helloCapabilities } from "./capabilities.ts";
import { readWhoamiResult, WHOAMI_VERB } from "./verb-whoami.ts";
import { VERB_CAPABILITIES } from "./verbs.ts";

describe("whoami's arguments", () => {
  runArgumentRows(WHOAMI_VERB.parseArguments, [
    { name: "whoami with no args", args: undefined, expected: accepts({ isKindAsked: false }) },
    { name: "whoami asking for the kind", args: { kind: true }, expected: accepts({ isKindAsked: true }) },
    { name: "whoami declining the kind", args: { kind: false }, expected: accepts({ isKindAsked: false }) },
    {
      name: "whoami with a kind that is not a boolean",
      args: { kind: "yes" },
      expected: refusal("whoami kind must be a boolean"),
    },
    {
      name: "whoami with a null kind",
      args: { kind: null },
      expected: refusal("whoami kind must be a boolean"),
    },
  ]);
});

describe("whoami's reply", () => {
  runRows(readWhoamiResult, [
    {
      name: "a seat principal learns its seat",
      result: { seat: "builder-a" },
      expected: accepts({ seat: "builder-a" }),
    },
    {
      name: "a privileged principal learns its own name",
      result: { seat: "host" },
      expected: accepts({ seat: "host" }),
    },
    { name: "a reply with no seat", result: {}, expected: refusal("reply has no seat") },
    {
      name: "a seat named host is told from the host by its kind",
      result: { seat: "host", kind: "seat" },
      expected: accepts({ seat: "host", kind: "seat" }),
    },
    {
      name: "a role learns it is one",
      result: { seat: "gym", kind: "role" },
      expected: accepts({ seat: "gym", kind: "role" }),
    },
    {
      name: "a kind a newer daemon added reads as unknown",
      result: { seat: "host", kind: "service" },
      expected: accepts({ seat: "host", kind: "unknown" }),
    },
    {
      name: "a kind that is not a string",
      result: { seat: "host", kind: 1 },
      expected: refusal("reply has no valid kind"),
    },
  ]);
});

describe("whoami's capability", () => {
  test("whoami-kind is offered in the first place after the port's list, asked for by kind", () => {
    expect(WHOAMI_VERB.addedCapabilities).toEqual([{ capability: "whoami-kind", place: 14, optIn: "kind" }]);
    const hello = helloCapabilities(VERB_CAPABILITIES);
    expect(hello.indexOf("whoami-kind")).toBe(hello.indexOf("kill-episode-label") + 1);
  });
});
