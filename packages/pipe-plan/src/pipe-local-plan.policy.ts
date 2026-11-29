import defaults from "./pipe-local-defaults.json" with { type: "json" };
import { composeModelSwitches } from "./pipe-plan.ts";
import type {
  ComposedSwitches,
  DesktopHarnessMapRead,
  PipeHarness,
  PipeModelSwitch,
} from "./pipe-plan.types.ts";

interface SelfCommand {
  readonly path: string;
  readonly leadingArgs: readonly string[];
}

/** Unlike a wire switch, a local harness may name the launcher itself by omitting its translator. */
interface LocalHarness extends Omit<PipeHarness, "translator"> {
  readonly translator?: string;
}

function resolveTranslator(harness: LocalHarness, self: SelfCommand): PipeHarness {
  if (harness.translator !== undefined) {
    return { ...harness, translator: harness.translator };
  }
  return {
    ...harness,
    translator: self.path,
    translatorArgs: [...self.leadingArgs, ...(harness.translatorArgs ?? [])],
  };
}

function localSwitchesOf(map: DesktopHarnessMapRead, self: SelfCommand): ComposedSwitches {
  const { program, families } = defaults;
  const harnesses = Object.fromEntries(
    Object.entries(defaults.harnesses).map(([name, harness]) => [name, resolveTranslator(harness, self)]),
  );
  const builtIn: PipeModelSwitch[] = [];
  const fallback = harnesses[defaults.defaultHarness];
  if (fallback !== undefined) {
    const { prefixes, ...translator } = fallback;
    for (const prefix of prefixes) {
      builtIn.push({ prefix, ...translator });
    }
  }
  return composeModelSwitches({
    program,
    families,
    harnesses,
    map,
    live: builtIn,
    defaults: builtIn,
    overrides: undefined,
  });
}

export type { SelfCommand };
export { localSwitchesOf };
