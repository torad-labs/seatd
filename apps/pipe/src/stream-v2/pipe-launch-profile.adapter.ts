import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { PipeCatalogFrameBody } from "@seatd/protocol/pipe-stream-v2.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { Environment } from "@seatd/protocol/variable-names";
import { readLaunchProfile } from "../adapters/host-files/pipe-profile-file.adapter.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";

/** An adapter or translator given on the command line: a name, or its definition as JSON. */
function specOf(value: string | undefined): unknown {
  const text = value?.trimStart();
  if (text?.startsWith("{") === true || text?.startsWith("[") === true) {
    return JSON.parse(text);
  }
  return value;
}

/** What a launch says is to read the program and to speak for it. */
function launchProfileOf(
  asked: PipeOptions,
  env: Environment,
): { readonly adapter: unknown; readonly translator: unknown } {
  if (asked.managedV2 !== undefined) {
    return { adapter: specOf(env[SEATD_VARIABLE.managedAdapter.current]), translator: undefined };
  }
  const translator = specOf(asked.translator);
  if (asked.pipeProfile === undefined) {
    return { adapter: specOf(asked.adapter), translator };
  }
  const profile = readLaunchProfile(asked.pipeProfile);
  if (!isObject(profile)) {
    throw new Error("expected a pipe profile object");
  }
  return { adapter: profile.pipeAdapter, translator: translator ?? profile.pipeTranslator };
}

function catalogBody(catalog: AdapterCatalog): PipeCatalogFrameBody {
  const { adapter, revision, interfaces, facts, actions, evidenceKinds } = catalog;
  const number = Number(revision);
  let catalogRev = 1;
  if (Number.isSafeInteger(number) && number > 0) {
    catalogRev = number;
  }
  return {
    kind: "catalog",
    catalogRev,
    adapter,
    revision,
    interfaces,
    evidenceKinds,
    facts: JSON.parse(JSON.stringify(facts)),
    actions: JSON.parse(JSON.stringify(actions)),
  };
}

export { catalogBody, launchProfileOf, specOf };
