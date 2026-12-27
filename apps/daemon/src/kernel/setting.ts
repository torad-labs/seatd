/**
 * One variable a block reads from the daemon's environment, declared once in the block's own folder
 * (04-dependency-injection.md, Blocks): its seatd name and the old names still read beside it (docs/cli-reference.md
 * sections 1 and 2), taken from the environment contract's one table of names (`SEATD_VARIABLE`), and the value
 * the daemon runs with while it is unset, undefined where unset means none. The composition reads each under all
 * its names and checks its value, so a malformed one stops the daemon at start naming the variable it was set under.
 *
 * A variable cannot change under a running process, so a change to one takes a restart. A setting that
 * changes while the daemon runs is a file the daemon rereads on SIGHUP, which its block declares beside
 * its variables (docs/agent-integration.md section 1).
 */
export interface Setting<Value> {
  readonly current: string;
  readonly former: readonly string[];
  readonly defaultValue: Value;
}

/** A setting under its seatd name and its old ones, in that order, with the value an unset variable stands for. */
export function settingNamed<Value>(
  names: { readonly current: string; readonly former: readonly string[] },
  defaultValue: Value,
): Setting<Value> {
  return Object.freeze({ current: names.current, former: Object.freeze([...names.former]), defaultValue });
}
