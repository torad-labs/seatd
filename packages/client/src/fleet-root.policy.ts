import { ok, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import {
  type Environment,
  readVariable,
  type VariableConflict,
  type VariableNames,
} from "@seatd/protocol/variable-names";

/** A variable's seatd name and the old name still read beside it. */
function namesOf(current: string, former: string): VariableNames {
  return Object.freeze({ current, former: Object.freeze([former]) });
}

/** The pairs a command reads its token from, in the order it reads them. */
function tokenVariablePairs(mode: "command" | "attach"): VariableNames[] {
  if (mode === "attach") {
    return [CLI_VARIABLE.attachToken, CLI_VARIABLE.seatToken];
  }
  return [CLI_VARIABLE.seatToken];
}

/**
 * The variables the commands read besides the root's, each under its seatd name and its old one
 * (18-names.md section 1.3). Two of a pair set to different values is a conflict the command reports.
 */
export const CLI_VARIABLE: Readonly<{
  seatToken: VariableNames;
  attachToken: VariableNames;
  attachPrefix: VariableNames;
  attachSizeFile: VariableNames;
}> = Object.freeze({
  seatToken: namesOf("SEATD_SEAT_TOKEN", "TORAD_SEAT_TOKEN"),
  attachToken: namesOf("SEATD_ATTACH_TOKEN", "TORAD_ATTACH_TOKEN"),
  attachPrefix: namesOf("SEATD_ATTACH_PREFIX", "TORAD_ATTACH_PREFIX"),
  attachSizeFile: namesOf("SEATD_ATTACH_SIZE_FILE", "TORAD_ATTACH_SIZE_FILE"),
});

/**
 * Where a command gets its token. The token itself is never described: `describeTokenSource` names the
 * variable or the file, and that is all a message ever says about it.
 */
export type TokenSource =
  | { readonly kind: "env"; readonly variable: string; readonly token: string }
  | { readonly kind: "hostFile"; readonly path: string };

/**
 * The seat's token when it is set, so a seat acts as itself; otherwise the host token beside the
 * socket. Attach reads its own token first, as `seatd-attach` did before the other commands existed
 * (15-fleet-commands.md §7): the seat's token is in the environment of every seat, so an attach token
 * set beside it has to win or it could never be used there. Each pair is read only when the one before
 * it is unset, so a conflict counts only in a pair the command consults (18-names.md section 2).
 */
export function chooseTokenSource(input: {
  readonly env: Environment;
  readonly root: string;
  readonly mode: "command" | "attach";
}): Result<TokenSource, VariableConflict> {
  for (const names of tokenVariablePairs(input.mode)) {
    const read = readVariable(input.env, names);
    if (!read.ok) {
      return read;
    }
    if (read.value !== undefined) {
      return ok({ kind: "env", variable: read.value.name, token: read.value.value });
    }
  }
  return ok({ kind: "hostFile", path: pathInRoot(input.root, ROOT_FILE.hostToken) });
}

export function describeTokenSource(source: TokenSource): string {
  if (source.kind === "env") {
    return `$${source.variable}`;
  }
  return source.path;
}
