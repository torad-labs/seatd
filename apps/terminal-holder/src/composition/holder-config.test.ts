import { describe, expect, test } from "bun:test";
import type { ProofFinding } from "@seatd/protocol/root-folder";
import { loadHolderConfig } from "./holder-config.ts";

/* Doc 20 section 3: the holder's root and its replay size, under their two names. */

const ROOT = "/tmp/seatd-holder-root";
const HOME = "/home/someone";
const DEFAULT_REPLAY_BYTES = 1_048_576;
const GIB = 1_073_741_824;
const NOTHING_THERE: ProofFinding = { kind: "none" };
const A_FILE_THERE: ProofFinding = { kind: "file" };
const noProof = (): ProofFinding => NOTHING_THERE;
const legacyProof = (): ProofFinding => A_FILE_THERE;

function envOf(pairs: readonly (readonly [string, string])[]): Readonly<Record<string, string>> {
  return Object.fromEntries(pairs);
}

describe("the root", () => {
  test("a named root holds the socket and the token", () => {
    expect(loadHolderConfig(envOf([["SEATD_ROOT", ROOT]]), noProof)).toEqual({
      ok: true,
      value: {
        root: ROOT,
        socketPath: `${ROOT}/holder.sock`,
        tokenPath: `${ROOT}/holder.token`,
        replayBytes: DEFAULT_REPLAY_BYTES,
      },
    });
  });

  test("with no root named, the legacy root is taken when its host token is there, as every reader does", () => {
    const config = loadHolderConfig(envOf([["HOME", HOME]]), legacyProof);
    expect(config).toMatchObject({ ok: true, value: { root: `${HOME}/.torad` } });
  });

  test("with no root named and no legacy token, the standard root is taken", () => {
    const config = loadHolderConfig(envOf([["HOME", HOME]]), noProof);
    expect(config).toMatchObject({ ok: true, value: { root: `${HOME}/.local/state/seatd` } });
  });

  test("a relative root is refused", () => {
    expect(loadHolderConfig(envOf([["SEATD_ROOT", "relative/root"]]), noProof)).toMatchObject({ ok: false });
  });
});

describe("the replay size", () => {
  test("is read under its seatd name and its former name", () => {
    const current = loadHolderConfig(
      envOf([
        ["SEATD_ROOT", ROOT],
        ["SEATD_HOLDER_REPLAY_BYTES", "2048"],
      ]),
      noProof,
    );
    const former = loadHolderConfig(
      envOf([
        ["SEATD_ROOT", ROOT],
        ["TORAD_SEATD_HOLDER_REPLAY_BYTES", "4096"],
      ]),
      noProof,
    );
    expect(current).toMatchObject({ ok: true, value: { replayBytes: 2048 } });
    expect(former).toMatchObject({ ok: true, value: { replayBytes: 4096 } });
  });

  test("two names holding different values are refused, naming both and neither value", () => {
    const config = loadHolderConfig(
      envOf([
        ["SEATD_ROOT", ROOT],
        ["SEATD_HOLDER_REPLAY_BYTES", "2048"],
        ["TORAD_SEATD_HOLDER_REPLAY_BYTES", "4096"],
      ]),
      noProof,
    );
    expect(config).toMatchObject({
      ok: false,
      error: expect.stringContaining("TORAD_SEATD_HOLDER_REPLAY_BYTES"),
    });
    expect(JSON.stringify(config)).not.toContain("4096");
  });
});

describe("a replay size that is not one", () => {
  test.each(["0", "-1", "1.5", "lots", String(GIB + 1)])(
    "%p is refused, under the name it was read",
    (value: string) => {
      const config = loadHolderConfig(
        envOf([
          ["SEATD_ROOT", ROOT],
          ["SEATD_HOLDER_REPLAY_BYTES", value],
        ]),
        noProof,
      );
      expect(config).toMatchObject({
        ok: false,
        error: expect.stringContaining("SEATD_HOLDER_REPLAY_BYTES"),
      });
    },
  );

  test("a GiB is the most it takes", () => {
    const config = loadHolderConfig(
      envOf([
        ["SEATD_ROOT", ROOT],
        ["SEATD_HOLDER_REPLAY_BYTES", String(GIB)],
      ]),
      noProof,
    );
    expect(config).toMatchObject({ ok: true, value: { replayBytes: GIB } });
  });
});
