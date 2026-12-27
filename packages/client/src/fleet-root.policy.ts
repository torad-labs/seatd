import { ok, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import {
  type Environment,
  readVariable,
  type VariableConflict,
  type VariableNames,
} from "@seatd/protocol/variable-names";

/** The pairs a command reads its token from, in the order it reads them. */
function tokenVariablePairs(mode: "command" | "attach"): VariableNames[] {
  if (mode === "attach") {
    return [CLI_VARIABLE.attachToken, CLI_VARIABLE.seatToken];
  }
  return [CLI_VARIABLE.seatToken];
}

/**
 * The variables the commands read besides the root's, each under its seatd name and its old one
 * (docs/cli-reference.md section 1.3), as the environment contract's table names them. Two of a pair set to different values is a conflict the command reports.
 */
export const CLI_VARIABLE: Readonly<{
  seatToken: VariableNames;
  attachToken: VariableNames;
  attachPrefix: VariableNames;
  attachSizeFile: VariableNames;
}> = Object.freeze({
  seatToken: SEATD_VARIABLE.seatToken,
  attachToken: SEATD_VARIABLE.attachToken,
  attachPrefix: SEATD_VARIABLE.attachPrefix,
  attachSizeFile: SEATD_VARIABLE.attachSizeFile,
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
 * (docs/cli-reference.md §7): the seat's token is in the environment of every seat, so an attach token
 * set beside it has to win or it could never be used there. Each pair is read only when the one before
 * it is unset, so a conflict counts only in a pair the command consults (docs/cli-reference.md section 2).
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
