import { describe, expect, test } from "bun:test";
import { PORT_CAPABILITIES } from "@seatd/protocol/capabilities";
import { VERB_ADDED_CAPABILITIES } from "@seatd/protocol/verbs";
import { err } from "#kernel/result.ts";
import type { ExtensionVerb, VerbExtension } from "./verb-extension.port.ts";
import {
  clashingExtensionVerbs,
  extensionVerbOf,
  helloCapabilitiesOf,
  isRegisteredVerb,
} from "./verb-extensions.policy.ts";

function extensionOf(...names: string[]): VerbExtension {
  const verb: ExtensionVerb = {
    access: {
      callers: "everyone",
      attach: "never",
      mode: "observe",
      targetRelations: ["self", "owned-child", "granted"],
    },
    targetOf: () => undefined,
    parse: () => err("never parsed here"),
  };
  return { capabilities: [], verbs: new Map(names.map((name) => [name, verb])) };
}

test("the guard admits core verbs and finds extension verbs only while their owner runs", () => {
  const first = extensionOf("note");
  const second = extensionOf("audit");
  const running = [first, second];
  expect(isRegisteredVerb([], "spawn")).toBe(true);
  expect(isRegisteredVerb(running, "status")).toBe(true);
  expect(isRegisteredVerb(running, "note")).toBe(true);
  expect(isRegisteredVerb([], "note")).toBe(false);
  expect(extensionVerbOf(running, "note")).toBe(first.verbs.get("note"));
  expect(extensionVerbOf(running, "audit")).toBe(second.verbs.get("audit"));
  expect(extensionVerbOf([second], "note")).toBeUndefined();
  expect(extensionVerbOf([], "note")).toBeUndefined();
});

test("the two verbs that left seatd with claims are not registered", () => {
  expect(isRegisteredVerb([], "claim")).toBe(false);
  expect(isRegisteredVerb([], "closeClaimWindow")).toBe(false);
});

test("hello lists core capabilities first, then each extension capability once in registration order", () => {
  const core = [...PORT_CAPABILITIES, ...VERB_ADDED_CAPABILITIES.map((added) => added.capability)];
  expect(helloCapabilitiesOf([])).toEqual(core);
  expect(
    helloCapabilitiesOf([
      { ...extensionOf("note"), capabilities: ["probe-notes"] },
      { ...extensionOf("audit"), capabilities: ["probe-audits", "write-enc"] },
    ]),
  ).toEqual([...core, "probe-notes", "probe-audits"]);
});

describe("verbs the root refuses to start with", () => {
  test("none when every extension's verbs are its own", () => {
    expect(clashingExtensionVerbs([extensionOf("note"), extensionOf("audit")])).toEqual([]);
    expect(clashingExtensionVerbs([])).toEqual([]);
  });

  test("reports core and repeated names once each and never lets extensions shadow the core", () => {
    const extensions = [extensionOf("note", "spawn"), extensionOf("note", "whoami"), extensionOf("note")];
    expect(clashingExtensionVerbs(extensions)).toEqual(["spawn", "note", "whoami"]);
    expect(extensionVerbOf(extensions, "whoami")).toBeUndefined();
  });
});
