import type { PipeHarnessTranslator, PipeModelSwitch } from "./pipe-plan.types.ts";
import { isFields } from "./pipe-profile-fields.policy.ts";

const HOME_PREFIX = "~/";
const TRAILING_SLASHES = /\/+$/u;

function expandHomePath(path: string, homeDir: string): string {
  if (!path.startsWith(HOME_PREFIX)) {
    return path;
  }
  return `${homeDir.replace(TRAILING_SLASHES, "")}/${path.slice(HOME_PREFIX.length)}`;
}

function switchForModel<Switch extends PipeModelSwitch>(
  switches: readonly Switch[],
  model: string | undefined,
): Switch | undefined {
  if (model === undefined) {
    return undefined;
  }
  return switches.find((entry) => model.startsWith(entry.prefix));
}

function switchTranslatorOf(settings: PipeHarnessTranslator): PipeHarnessTranslator {
  const { translator, translatorArgs, standInFlag } = settings;
  if (translatorArgs !== undefined && translatorArgs.length > 0) {
    return { translator, translatorArgs, standInFlag };
  }
  return { translator, standInFlag };
}

function wireArgsOf(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const args: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") {
      return undefined;
    }
    args.push(value);
  }
  return args;
}

/** A partial or malformed wire entry is ignored. The profile reader has stricter rules. */
function readWireModelSwitch(raw: unknown): PipeModelSwitch | undefined {
  if (!isFields(raw)) {
    return undefined;
  }
  const { prefix, translator, standInFlag } = raw;
  if (
    typeof prefix !== "string" ||
    prefix.length === 0 ||
    typeof translator !== "string" ||
    !translator.startsWith("/") ||
    typeof standInFlag !== "string" ||
    !standInFlag.startsWith("-")
  ) {
    return undefined;
  }
  let translatorArgs: readonly string[] | undefined;
  if (raw.translatorArgs !== undefined) {
    translatorArgs = wireArgsOf(raw.translatorArgs);
    if (translatorArgs === undefined) {
      return undefined;
    }
  }
  return { prefix, ...switchTranslatorOf({ translator, translatorArgs, standInFlag }) };
}

export type { PipeModelSwitch } from "./pipe-plan.types.ts";
export { expandHomePath, readWireModelSwitch, switchForModel, switchTranslatorOf };
