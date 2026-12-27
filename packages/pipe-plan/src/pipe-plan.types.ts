/**
 * How a pipe seat's launcher swaps the program under the seat when Claude Desktop switches to or from a model another
 * program serves (docs/architecture.md section 2.1). The daemon reads it from the program's profile and hands it in the
 * seat's plan; the launcher starts the translator instead of the program while a model whose name shares `prefix` is
 * chosen, and gives the translator the flag it takes the program it stands in for by.
 */
interface PipeModelSwitch {
  /** The model name prefix the translator serves, such as `claude-antigravity--`. */
  readonly prefix: string;
  /** The absolute or `~/`-prefixed path of the program that serves those models. */
  readonly translator: string;
  /** Optional leading arguments passed to `translator` before `standInFlag` (such as `["--agy"]`). */
  readonly translatorArgs?: readonly string[] | undefined;
  /** The flag the translator takes the program it stands in for by, such as `--stands-in-for`. */
  readonly standInFlag: string;
}
/*
 * `pipeHarnessMap` (docs/harness-profiles.md, "Desktop model switches from Splice's harness map"): where a program's
 * profile finds Splice's map of which program each Desktop model family runs on, the families seatd reads from it,
 * and, keyed by the harness id Splice's map names it by, the model-name prefixes each harness serves and how seatd
 * starts it. Splice's map at version 1 carries neither prefixes nor programs, so both are seatd's data until it does.
 */

/** How a harness is started in place of the program: everything of a model switch but its prefix. */
type PipeHarnessTranslator = Omit<PipeModelSwitch, "prefix">;

/** A harness seatd can start: the model-name prefixes it serves, and how it starts. */
interface PipeHarness extends PipeHarnessTranslator {
  readonly prefixes: readonly string[];
}

interface PipeHarnessMap {
  /** The map's absolute or `~/` path. */
  readonly file: string;
  /** The harness id the map names this program itself by; a family on it has no switch. */
  readonly program: string | undefined;
  /** The family ids seatd reads from the map; a row on any other is left out. */
  readonly families: readonly string[];
  /** Each harness id seatd can start, and how. A harness absent here is one seatd has no translator for. */
  readonly harnesses: Readonly<Record<string, PipeHarness>>;
}

/** One `families` row of Splice's map: the family's sessions run on `harness` while `isEnabled`. */
interface DesktopHarnessRow {
  readonly family: string;
  readonly harness: string;
  readonly isEnabled: boolean;
}

/** One read of Splice's map: not there, there but not one seatd can use and why, or its rows. */
type DesktopHarnessMapRead =
  | { readonly kind: "absent" }
  | { readonly kind: "unusable"; readonly reason: string }
  /** `notes` names each row seatd could not read, which it leaves out. */
  | { readonly kind: "read"; readonly rows: readonly DesktopHarnessRow[]; readonly notes: readonly string[] };
/** Where a switch in force came from. */
type SwitchSource = "built-in" | "splice" | "harness-profiles.json";

interface SourcedSwitch {
  readonly modelSwitch: PipeModelSwitch;
  readonly source: SwitchSource;
}

interface ComposedSwitches {
  /** Longest prefix first, which is Splice's rule and the order the launcher's first match reads. */
  readonly switches: readonly SourcedSwitch[];
  /** What of the map seatd left out, and why. */
  readonly notes: readonly string[];
}

interface SwitchLayers {
  /** The program's switches in the live catalog: the profiles file's when it sets them, else the defaults. */
  readonly live: readonly PipeModelSwitch[] | undefined;
  /** The built-in profile's switches, and the startup variable's. */
  readonly defaults: readonly PipeModelSwitch[] | undefined;
  /** The profiles file's `pipeModelSwitches`, only when the file sets it. */
  readonly overrides: readonly PipeModelSwitch[] | undefined;
  /** The id the map names the program itself by. */
  readonly program: string | undefined;
  /** The family ids seatd reads from the map. */
  readonly families: readonly string[];
  readonly harnesses: Readonly<Record<string, PipeHarness>>;
  readonly map: DesktopHarnessMapRead;
}

export type {
  ComposedSwitches,
  DesktopHarnessMapRead,
  DesktopHarnessRow,
  PipeHarness,
  PipeHarnessMap,
  PipeHarnessTranslator,
  PipeModelSwitch,
  SourcedSwitch,
  SwitchLayers,
  SwitchSource,
};
