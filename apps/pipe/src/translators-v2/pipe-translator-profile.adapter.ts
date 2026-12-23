import type { Fields, InterfaceName } from "@seatd/protocol/pipe-interfaces.types";
import { isInterface, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { readsClaudeStream } from "../adapters-v2/bridged-program.policy.ts";
import { timeoutOf } from "../adapters-v2/helper-timeout.policy.ts";
import { acpTranslator } from "./acp-translator.service.ts";
import { declarativeTranslator } from "./declarative-translator.service.ts";
import { desktopTranslator } from "./desktop-translator.service.ts";
import { executableTranslator } from "./executable-translator.adapter.ts";
import { filterTranslator } from "./filter-translator.service.ts";
import { passthroughTranslator } from "./passthrough-translator.service.ts";
import type { PipeTranslator } from "./pipe-translator.port.ts";
import { stackTranslators } from "./stack-translators.service.ts";

function names(value: unknown): string[] {
  if (!(Array.isArray(value) && value.every(isName))) {
    throw new Error("expected a list of names");
  }
  return value;
}
function interfaces(value: unknown): InterfaceName[] {
  const list = names(value);
  if (!list.every(isInterface)) {
    throw new Error("invalid translator interfaces");
  }
  return list;
}

async function layer(value: unknown, signal?: AbortSignal): Promise<PipeTranslator> {
  let spec: Fields = { kind: value };
  if (isObject(value)) {
    spec = value;
  }
  switch (spec.kind) {
    case "acp":
      return acpTranslator();
    case "desktop":
      return desktopTranslator({ shouldIncludeReply: true });
    case "passthrough":
      return passthroughTranslator();
    case "filter":
      return filterTranslator({
        ...(spec.interfaces !== undefined && { interfaces: interfaces(spec.interfaces) }),
        ...(spec.actions !== undefined && { actions: names(spec.actions) }),
        ...(spec.facts !== undefined && { facts: names(spec.facts) }),
        ...(spec.requiredInterfaces !== undefined && {
          requiredInterfaces: interfaces(spec.requiredInterfaces),
        }),
        ...(spec.requiredActions !== undefined && { requiredActions: names(spec.requiredActions) }),
        shouldForwardOutput: spec.shouldForwardOutput === true,
        shouldForwardOutcomes: spec.shouldForwardOutcomes === true,
      });
    case "executable":
      return await executableTranslator({
        argv: names(spec.argv),
        signal,
        timeoutMs: timeoutOf(spec.timeoutMs),
      });
    case "declarative":
      return declarativeTranslator(spec);
    default:
      throw new Error("unknown pipe translator");
  }
}

async function selectTranslator(
  value: unknown,
  signal?: AbortSignal,
  adapter?: string,
): Promise<PipeTranslator> {
  // A native Desktop stream already carries the complete client protocol,
  // including control traffic no set of core facts can reconstruct. Synthesise
  // that protocol only for a different wire format (e.g. ACP).
  if (readsClaudeStream(adapter) && (value === "desktop" || (isObject(value) && value.kind === "desktop"))) {
    return passthroughTranslator();
  }
  if (!Array.isArray(value)) {
    return await layer(value, signal);
  }
  const parts = await Promise.allSettled(value.map((spec: unknown) => layer(spec, signal)));
  const ready = parts.filter((entry) => entry.status === "fulfilled").map((entry) => entry.value);
  const [base, ...addons] = ready;
  if (base === undefined || ready.length !== parts.length) {
    await Promise.all(ready.map((translator) => translator.close()));
    throw new Error("translator stack could not open");
  }
  return stackTranslators(base, addons);
}

export { selectTranslator };
