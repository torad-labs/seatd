import { HOLDER_ROOT_FILE } from "@seatd/holder-protocol/holder-protocol";
import {
  chooseRoot,
  describeRootRefusal,
  type ProofFinding,
  pathInRoot,
  settleRoot,
} from "@seatd/protocol/root-folder";
import {
  describeVariableConflict,
  type Environment,
  readVariable,
  type VariableNames,
} from "@seatd/protocol/variable-names";
import { err, ok, type Result } from "#kernel/result.ts";

/*
 * The holder's settings, read once at start (doc 20 section 3): the root, by the rule every reader of seatd's root
 * shares (doc 19 section 2.1), and the replay's size, under its two names (doc 19 section 1). The config does no
 * I/O of its own: whether the legacy root's token is there is asked of the caller.
 */

/** The replay's size under its seatd name and the `TORAD_*` name 18-names.md's rule gives it. */
const REPLAY_BYTES_VARIABLE: VariableNames = Object.freeze({
  current: "SEATD_HOLDER_REPLAY_BYTES",
  former: Object.freeze(["TORAD_SEATD_HOLDER_REPLAY_BYTES"]),
});
const DEFAULT_REPLAY_BYTES = 1_048_576;
/** A GiB per terminal is far past any screen's worth of output, and keeps a typo from filling the machine. */
const MAX_REPLAY_BYTES = 1_073_741_824;
const DECIMAL_DIGITS = /^\d+$/u;

function _rootOf(env: Environment, findLegacyProof: (path: string) => ProofFinding): Result<string, string> {
  const choice = chooseRoot(env);
  if (!choice.ok) {
    return err(describeRootRefusal(choice.error));
  }
  if (choice.value.kind === "named") {
    return ok(choice.value.root);
  }
  const settled = settleRoot(choice.value, findLegacyProof(choice.value.legacyProof));
  if (!settled.ok) {
    return err(describeRootRefusal(settled.error));
  }
  return ok(settled.value);
}

function _replayBytesOf(env: Environment): Result<number, string> {
  const read = readVariable(env, REPLAY_BYTES_VARIABLE);
  if (!read.ok) {
    return err(describeVariableConflict(read.error));
  }
  if (read.value === undefined) {
    return ok(DEFAULT_REPLAY_BYTES);
  }
  const { name, value } = read.value;
  const bytes = Number(value);
  if (!DECIMAL_DIGITS.test(value) || bytes < 1 || bytes > MAX_REPLAY_BYTES) {
    return err(
      `${name} must be a whole number of bytes from 1 to ${MAX_REPLAY_BYTES}, and is ${JSON.stringify(value)}`,
    );
  }
  return ok(bytes);
}

export interface HolderConfig {
  readonly root: string;
  /** `holder.sock` in the root. */
  readonly socketPath: string;
  /** `holder.token` in the root. */
  readonly tokenPath: string;
  /** `SEATD_HOLDER_REPLAY_BYTES`. */
  readonly replayBytes: number;
}

/** The holder's settings, or why it cannot start, said as an operator reads it. */
export function loadHolderConfig(
  env: Environment,
  findLegacyProof: (path: string) => ProofFinding,
): Result<HolderConfig, string> {
  const root = _rootOf(env, findLegacyProof);
  if (!root.ok) {
    return root;
  }
  const replayBytes = _replayBytesOf(env);
  if (!replayBytes.ok) {
    return replayBytes;
  }
  return ok({
    root: root.value,
    socketPath: pathInRoot(root.value, HOLDER_ROOT_FILE.socket),
    tokenPath: pathInRoot(root.value, HOLDER_ROOT_FILE.token),
    replayBytes: replayBytes.value,
  });
}
