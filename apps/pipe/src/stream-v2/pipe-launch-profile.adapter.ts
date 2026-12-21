import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { PipeCatalogFrameBody } from "@seatd/protocol/pipe-stream-v2.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { Environment } from "@seatd/protocol/variable-names";
import { readLaunchProfile } from "../adapters/host-files/pipe-profile-file.adapter.ts";
import { watchAdapterProfile } from "../adapters-v2/pipe-profile.adapter.ts";
import type { PipeOptions } from "../pipe/pipe-options.policy.ts";

function adapterSpec(value: string | undefined): unknown {
  if (value?.trimStart().startsWith("{") === true) {
    return JSON.parse(value);
  }
  return value;
}

function profileOf(asked: PipeOptions, env: Environment): unknown {
  if (asked.managedV2 !== undefined) {
    return { pipeAdapter: adapterSpec(env[SEATD_VARIABLE.managedAdapter.current]) };
  }
  if (asked.pipeProfile !== undefined) {
    return readLaunchProfile(asked.pipeProfile);
  }
  return { pipeAdapter: adapterSpec(asked.adapter) };
}

function subscriptionFor(
  asked: PipeOptions,
  options: { env: Environment; err(line: string): void },
): { subscription: ReturnType<typeof watchAdapterProfile>; translator: unknown } {
  const profile = profileOf(asked, options.env);
  if (!isObject(profile)) {
    throw new Error("expected a pipe profile object");
  }
  let initial: unknown = profile;
  const subscription = watchAdapterProfile({
    read(): unknown {
      const config = initial ?? profileOf(asked, options.env);
      initial = undefined;
      return config;
    },
    rejected(): void {
      options.err("seatd-pipe: profile reload refused; active revision unchanged");
    },
  });
  return { subscription, translator: asked.translator ?? profile.pipeTranslator };
}

function catalogBody(catalog: AdapterCatalog): PipeCatalogFrameBody {
  const { adapter, revision, interfaces, facts, actions } = catalog;
  const number = Number(revision);
  let catalogRev = 1;
  if (Number.isSafeInteger(number) && number > 0) {
    catalogRev = number;
  }
  return {
    kind: "catalog",
    catalogRev,
    adapter,
    interfaces,
    facts: JSON.parse(JSON.stringify(facts)),
    actions: JSON.parse(JSON.stringify(actions)),
  };
}

export { catalogBody, subscriptionFor };
