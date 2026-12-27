import { helloCapabilities } from "@seatd/protocol/capabilities";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { isVerbName, VERB_CAPABILITIES } from "@seatd/protocol/verbs";
import type { ExtensionAccess, ExtensionVerb, VerbExtension } from "./verb-extension.port.ts";

/**
 * How the server reads the configured extensions (17-evaluation-layer.md section 6.3). A core verb is
 * resolved first and is never an extension's, so an extension cannot shadow one.
 */

/** The extension verb a frame names, or undefined when it names a core verb or none that runs. */
export function extensionVerbOf(
  extensions: readonly VerbExtension[],
  verb: string,
): ExtensionVerb | undefined {
  if (isVerbName(verb)) {
    return undefined;
  }
  for (const extension of extensions) {
    const found = extension.verbs.get(verb);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/** The principal check and the live owner-peer check must judge the same operation. */
export function extensionAccessOf(verb: ExtensionVerb, args: JsonObject | undefined): ExtensionAccess {
  if (verb.requiresOwner?.(args) === true) {
    return { callers: "hostOnly", attach: "never", mode: "admin", targetRelations: ["host"] };
  }
  return verb.access;
}

/** Whether the frame guard admits the verb: a core verb, or one a running extension serves. */
export function isRegisteredVerb(extensions: readonly VerbExtension[], verb: string): boolean {
  return isVerbName(verb) || extensionVerbOf(extensions, verb) !== undefined;
}

/**
 * The hello's capabilities: this build's own (the core's in the port's order, then each one the protocol's table
 * adds, in the place its verb's file gives it), then each one a running extension adds, once.
 */
export function helloCapabilitiesOf(extensions: readonly VerbExtension[]): readonly string[] {
  return helloCapabilities([
    ...VERB_CAPABILITIES,
    ...extensions.flatMap((extension) => extension.capabilities),
  ]);
}

/**
 * The verbs that would be ambiguous: one an extension names that is a core verb, or one two
 * extensions both name. The root refuses to start with any.
 */
export function clashingExtensionVerbs(extensions: readonly VerbExtension[]): readonly string[] {
  const seen = new Set<string>();
  const clashing = new Set<string>();
  for (const extension of extensions) {
    for (const verb of extension.verbs.keys()) {
      if (isVerbName(verb) || seen.has(verb)) {
        clashing.add(verb);
      }
      seen.add(verb);
    }
  }
  return [...clashing];
}
