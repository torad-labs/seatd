import { err, ok, type Result } from "./result.ts";

declare const workLabelBrand: unique symbol;

/**
 * A letter or digit, then up to 63 more of lower-case letters, digits, `.`, `_`, `/` and `-`: a label a branch name
 * such as `feature/staged-checks` can be written as, with nothing a shell, a path or a terminal reads specially at
 * its start.
 */
const LABEL_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,63}$/u;

function isWorkLabel(raw: string): raw is WorkLabel {
  return LABEL_PATTERN.test(raw);
}

/**
 * The group of work a seat belongs to, as its caller named it on a declaration, a start or a spawn. seatd keeps it
 * and shows it, and never makes one up: a seat no caller labelled has none, whatever its name.
 */
export type WorkLabel = string & { readonly [workLabelBrand]: "WorkLabel" };

/** A work label as a caller sends it, or why it is not one. */
export function parseWorkLabel(raw: string): Result<WorkLabel, string> {
  if (isWorkLabel(raw)) {
    return ok(raw);
  }
  return err(
    `work label ${JSON.stringify(raw)} is not 1 to 64 of a-z, 0-9, '.', '_', '/' and '-' starting with a letter or digit`,
  );
}
