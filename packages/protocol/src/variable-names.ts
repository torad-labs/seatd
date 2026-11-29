import { err, ok, type Result } from "./protocol-result.ts";

/** A present, non-blank value, trimmed. A blank value is no value, as the daemon has always read it. */
function presentValue(env: Environment, name: string): string | undefined {
  const trimmed = env[name]?.trim();
  if (trimmed === undefined || trimmed === "") {
    return undefined;
  }
  return trimmed;
}

/** An environment as a reader is handed it: variable names to values, any of them absent. */
export type Environment = Readonly<Record<string, string | undefined>>;

/**
 * One setting's names: its seatd name, then the `TORAD_*` names it had before, which are still read
 * (docs/deployment.md, "Legacy aliases").
 */
export interface VariableNames {
  readonly current: string;
  readonly former: readonly string[];
}

/** A setting that is set: its value, trimmed, and the name it was read under. */
export interface VariableValue {
  readonly value: string;
  /** The seatd name when that one is set, else the first old name that is. */
  readonly name: string;
}

/** Two names of one setting hold different values. It carries the names only, since a value may be a token. */
export interface VariableConflict {
  readonly names: readonly [string, string];
}

/**
 * A setting read under all of its names. Unset under every name is
 * `ok(undefined)`. Set under one, or under several to the same value, is that value. Set under two to
 * different values is the conflict, naming the first name set and the first that disagrees with it.
 */
export function readVariable(
  env: Environment,
  names: VariableNames,
): Result<VariableValue | undefined, VariableConflict> {
  let found: VariableValue | undefined;
  for (const name of [names.current, ...names.former]) {
    const value = presentValue(env, name);
    if (value !== undefined) {
      if (found === undefined) {
        found = { value, name };
      } else if (found.value !== value) {
        return err({ names: [found.name, name] });
      }
    }
  }
  return ok(found);
}

/** What an operator reads about a conflict: both names and the fix, never a value. */
export function describeVariableConflict(conflict: VariableConflict): string {
  const [first, second] = conflict.names;
  return `${first} and ${second} name one setting and hold different values: unset one, or set both alike`;
}
