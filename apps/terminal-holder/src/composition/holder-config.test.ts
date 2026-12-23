import { describe, expect, test } from "bun:test";
import type { ProofFinding } from "@seatd/protocol/root-folder";
import { loadHolderConfig } from "./holder-config.ts";

/* Doc 20 section 3: the holder's root and its replay size, under their two names. */

const ROOT = "/tmp/seatd-holder-root";
const HOME = "/home/someone";
const DEFAULT_REPLAY_BYTES = 1_048_576;
const GIB = 1_073_741_824;
const CURRENT = "SEATD_HOLDER_REPLAY_BYTES";
const FORMER = "TORAD_SEATD_HOLDER_REPLAY_BYTES";
const NOTHING_THERE: ProofFinding = { kind: "none" };
const A_FILE_THERE: ProofFinding = { kind: "file" };
const noProof = (): ProofFinding => NOTHING_THERE;
const legacyProof = (): ProofFinding => A_FILE_THERE;

function envOf(pairs: readonly (readonly [string, string])[]): Readonly<Record<string, string>> {
  return Object.fromEntries(pairs);
}

describe("the root", () => {
  test("only an absolute named root can hold the socket and token", () => {
    expect(loadHolderConfig(envOf([["SEATD_ROOT", "relative/root"]]), noProof)).toMatchObject({ ok: false });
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

  test("only proof of the legacy root displaces the standard default", () => {
    const env = envOf([["HOME", HOME]]);
    expect(loadHolderConfig(env, legacyProof)).toMatchObject({ ok: true, value: { root: `${HOME}/.torad` } });
    expect(loadHolderConfig(env, noProof)).toMatchObject({
      ok: true,
      value: { root: `${HOME}/.local/state/seatd` },
    });
  });
});

function replayUnder(name: string, value: string): ReturnType<typeof loadHolderConfig> {
  return loadHolderConfig(
    envOf([
      ["SEATD_ROOT", ROOT],
      [name, value],
    ]),
    noProof,
  );
}

describe("the replay size", () => {
  test("both replay settings have the same range and accept the same unsigned decimal spelling", () => {
    for (let bytes = 1; bytes <= GIB; bytes *= 2) {
      const current = replayUnder(CURRENT, String(bytes));
      expect(current).toMatchObject({ ok: true, value: { replayBytes: bytes } });
      expect(replayUnder(FORMER, String(bytes))).toEqual(current);
      for (const name of [CURRENT, FORMER]) {
        const refused = { ok: false, error: expect.stringMatching(new RegExp(`^${name} `, "u")) };
        for (const raw of [`-${bytes}`, `+${bytes}`, `${bytes}.5`]) {
          expect(replayUnder(name, raw), raw).toMatchObject(refused);
        }
      }
    }
    for (const name of [CURRENT, FORMER]) {
      for (const raw of ["0", String(GIB + 1), "lots"]) {
        expect(replayUnder(name, raw), raw).toMatchObject({
          ok: false,
          error: expect.stringContaining(name),
        });
      }
    }
  });

  test("two names holding different values are refused, naming both and neither value", () => {
    const config = loadHolderConfig(
      envOf([
        ["SEATD_ROOT", ROOT],
        [CURRENT, "2048"],
        [FORMER, "4096"],
      ]),
      noProof,
    );
    expect(config).toMatchObject({
      ok: false,
      error: expect.stringContaining("SEATD_HOLDER_REPLAY_BYTES and TORAD_SEATD_HOLDER_REPLAY_BYTES"),
    });
    expect(JSON.stringify(config)).not.toContain("2048");
    expect(JSON.stringify(config)).not.toContain("4096");
  });
});
