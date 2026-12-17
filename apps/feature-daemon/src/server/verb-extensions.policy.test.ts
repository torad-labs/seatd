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

/** A verb whose parse refuses everything: these rows read only how the server finds verbs. */
function refusingVerb(): ExtensionVerb {
  return {
    access: { callers: "everyone", attach: "never" },
    targetOf: () => undefined,
    parse: () => err("never parsed here"),
  };
}

function extensionOf(capabilities: readonly string[], verbs: readonly string[]): VerbExtension {
  return { capabilities, verbs: new Map(verbs.map((verb) => [verb, refusingVerb()])) };
}

/** The verb an extension serves, which the rows below know it serves. */
function servedVerb(extension: VerbExtension, verb: string): ExtensionVerb {
  const served = extension.verbs.get(verb);
  if (served === undefined) {
    throw new Error(`the extension serves no ${verb}`);
  }
  return served;
}

describe("finding an extension's verb", () => {
  test("a verb a running extension serves is found, in the first extension that serves it", () => {
    const first = extensionOf([], ["note"]);
    const second = extensionOf([], ["audit"]);
    expect(extensionVerbOf([first, second], "note")).toBe(servedVerb(first, "note"));
    expect(extensionVerbOf([first, second], "audit")).toBe(servedVerb(second, "audit"));
  });

  test("a verb no running extension serves, or none at all, is not found", () => {
    expect(extensionVerbOf([], "note")).toBeUndefined();
    expect(extensionVerbOf([extensionOf([], ["audit"])], "note")).toBeUndefined();
  });

  test("a core verb is never an extension's, even one an extension names", () => {
    expect(extensionVerbOf([extensionOf([], ["whoami"])], "whoami")).toBeUndefined();
  });
});

describe("which verbs the frame guard admits", () => {
  test("every core verb, with or without extensions", () => {
    expect(isRegisteredVerb([], "spawn")).toBe(true);
    expect(isRegisteredVerb([extensionOf([], ["note"])], "status")).toBe(true);
  });

  test("an extension's verb only while it runs", () => {
    expect(isRegisteredVerb([extensionOf([], ["note"])], "note")).toBe(true);
    expect(isRegisteredVerb([], "note")).toBe(false);
  });

  test("not the two verbs that left seatd with claims (17-evaluation-layer.md section 6.1)", () => {
    expect(isRegisteredVerb([], "claim")).toBe(false);
    expect(isRegisteredVerb([], "closeClaimWindow")).toBe(false);
  });
});

describe("the hello's capabilities", () => {
  /** The core's: the port's list, then each one the protocol's table adds, in its place. */
  const core = [...PORT_CAPABILITIES, ...VERB_ADDED_CAPABILITIES.map((added) => added.capability)];

  test("with no extension, the core's alone", () => {
    expect(helloCapabilitiesOf([])).toEqual(core);
  });

  test("each extension's capabilities join after the core's, in the order the extensions run", () => {
    expect(
      helloCapabilitiesOf([extensionOf(["probe-notes"], []), extensionOf(["probe-audits", "write-enc"], [])]),
    ).toEqual([...core, "probe-notes", "probe-audits"]);
  });
});

describe("verbs the root refuses to start with", () => {
  test("none when every extension's verbs are its own", () => {
    expect(clashingExtensionVerbs([extensionOf([], ["note"]), extensionOf([], ["audit"])])).toEqual([]);
    expect(clashingExtensionVerbs([])).toEqual([]);
  });

  test("a core verb an extension names", () => {
    expect(clashingExtensionVerbs([extensionOf([], ["note", "spawn"])])).toEqual(["spawn"]);
  });

  test("a verb two extensions both name, once", () => {
    expect(
      clashingExtensionVerbs([
        extensionOf([], ["note"]),
        extensionOf([], ["note"]),
        extensionOf([], ["note"]),
      ]),
    ).toEqual(["note"]);
  });
});
