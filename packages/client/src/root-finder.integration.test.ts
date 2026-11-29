import { describe, expect, test } from "bun:test";
import type { Environment } from "@seatd/protocol/variable-names";
import { findRoot, placeRoot } from "./root-finder.ts";

/**
 * The root finder against a real home folder. The client may not reach node:fs, so folders, links and
 * modes are made the way a shell makes them. Integration tests run concurrently, so each test removes
 * the homes it made itself.
 */

/** The radix of the random suffix that keeps each test's homes apart: digits and letters. */
const SUFFIX_RADIX = 36;

async function run(...argv: readonly string[]): Promise<void> {
  const exitCode = await Bun.spawn([...argv]).exited;
  if (exitCode !== 0) {
    throw new Error(`${argv.join(" ")} exited ${exitCode}`);
  }
}

/** An environment from name and value pairs; variable names are not camelCase, so they stay strings. */
function envOf(...pairs: ReadonlyArray<readonly [string, string]>): Environment {
  return Object.fromEntries(pairs);
}

/** One home for each name, in the order of the names. */
type HomesOf<Names extends readonly string[]> = { readonly [Index in keyof Names]: string };

/** Whether `homes` holds one home for each of `names`, which making one per name guarantees. */
function isHomesOf<Names extends readonly string[]>(
  homes: readonly string[],
  names: Names,
): homes is HomesOf<Names> {
  return homes.length === names.length;
}

/** Runs `body` with a fresh empty home for each name, and removes them all after. */
async function withHomes<const Names extends readonly string[]>(
  names: Names,
  body: (homes: HomesOf<Names>) => Promise<void>,
): Promise<void> {
  const base = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-root-finder-${Math.random().toString(SUFFIX_RADIX).slice(2)}`;
  const homes = names.map((name) => `${base}/${name}`);
  await run("mkdir", "-p", ...homes);
  try {
    if (!isHomesOf(homes, names)) {
      throw new Error("a home was not made for each name");
    }
    await body(homes);
  } finally {
    await run("chmod", "-R", "u+rwx", base);
    await run("rm", "-rf", base);
  }
}

describe("the client's root finder, in a home", () => {
  test("a home where no daemon ran gets the standard root, under XDG_STATE_HOME when it is absolute", async () => {
    await withHomes(["home"], async ([home]) => {
      expect(await findRoot(envOf(["HOME", home]))).toEqual({
        ok: true,
        value: `${home}/.local/state/seatd`,
      });
      expect(await findRoot(envOf(["HOME", home], ["XDG_STATE_HOME", "/var/state/m"]))).toEqual({
        ok: true,
        value: "/var/state/m/seatd",
      });
    });
  });

  test("a ~/.torad holding a host token, or a link to one, stays the root", async () => {
    await withHomes(["home", "linked"], async ([home, linked]) => {
      await run("mkdir", "-p", `${home}/.torad`, `${linked}/.torad`);
      await Bun.write(`${home}/.torad/host.token`, "");
      expect(await findRoot(envOf(["HOME", home], ["XDG_STATE_HOME", "/var/state/m"]))).toEqual({
        ok: true,
        value: `${home}/.torad`,
      });
      await run("ln", "-s", `${home}/.torad/host.token`, `${linked}/.torad/host.token`);
      expect(await findRoot(envOf(["HOME", linked]))).toEqual({ ok: true, value: `${linked}/.torad` });
    });
  });

  test("a ~/.torad without a host token, a folder in its place, or a file for ~/.torad proves nothing", async () => {
    await withHomes(["folder-token", "fleet-only", "plain"], async ([folderToken, fleetOnly, plain]) => {
      await run("mkdir", "-p", `${folderToken}/.torad/host.token`, `${fleetOnly}/.torad/ledger`);
      await Bun.write(`${plain}/.torad`, "");
      const homes = [folderToken, fleetOnly, plain];
      const found = await Promise.all(homes.map((home) => findRoot(envOf(["HOME", home]))));
      expect(found).toEqual(homes.map((home) => ({ ok: true, value: `${home}/.local/state/seatd` })));
    });
  });
});

/** The root found when a `~/.torad` cannot be searched, by the user who can search any folder. */
interface FoundRoot {
  readonly ok: true;
  readonly value: string;
}

/** The refusal when a `~/.torad` cannot be searched, by an ordinary user. */
interface RefusedProof {
  readonly ok: false;
  readonly error: { readonly kind: "unreadableProof"; readonly path: string };
}

/** What finding the root gives for a `~/.torad` that cannot be searched. Root searches any folder, so the refusal shows only to an ordinary user. */
function searchOutcome(home: string, isRoot: boolean): FoundRoot | RefusedProof {
  if (isRoot) {
    return { ok: true, value: `${home}/.torad` };
  }
  return { ok: false, error: { kind: "unreadableProof", path: `${home}/.torad/host.token` } };
}

describe("the client's root finder, on a folder it cannot search and on named roots", () => {
  test("a ~/.torad that cannot be searched is refused with its path, never guessed", async () => {
    await withHomes(["home"], async ([home]) => {
      await run("mkdir", "-p", `${home}/.torad`);
      await Bun.write(`${home}/.torad/host.token`, "");
      await run("chmod", "000", `${home}/.torad`);
      const found = await findRoot(envOf(["HOME", home]));
      expect(found).toMatchObject(searchOutcome(home, process.getuid?.() === 0));
    });
  });

  test("a named root is taken as it is, and two that disagree are returned as the conflict", async () => {
    await withHomes(["home"], async ([home]) => {
      await run("mkdir", "-p", `${home}/.torad`);
      await Bun.write(`${home}/.torad/host.token`, "");
      expect(await findRoot(envOf(["HOME", home], ["SEATD_ROOT", "/srv/seatd"]))).toEqual({
        ok: true,
        value: "/srv/seatd",
      });
    });
    expect(await findRoot(envOf(["TORAD_FLEET_ROOT", "/srv/fleet"]))).toEqual({
      ok: true,
      value: "/srv/fleet",
    });
    expect(await findRoot(envOf(["SEATD_ROOT", "/srv/a"], ["TORAD_FLEET_ROOT", "/srv/b"]))).toEqual({
      ok: false,
      error: { kind: "conflict", conflict: { names: ["SEATD_ROOT", "TORAD_FLEET_ROOT"] } },
    });
    expect(await findRoot(envOf())).toEqual({ ok: false, error: { kind: "noHome" } });
  });
});

describe("the installed client's root", () => {
  test("an absolute XDG client config is read even when HOME is absent or not absolute", async () => {
    await withHomes(["config"], async ([config]) => {
      const root = "/var/state/installed-seatd";
      await Bun.write(`${config}/seatd/client.json`, JSON.stringify({ root }));
      const env = envOf(["XDG_CONFIG_HOME", config]);
      expect(await placeRoot({ rootFlag: undefined, env })).toEqual({ ok: true, value: root });
      const relativeHome = envOf(["XDG_CONFIG_HOME", config], ["HOME", "relative"]);
      expect(await placeRoot({ rootFlag: undefined, env: relativeHome })).toEqual({ ok: true, value: root });
    });
  });

  test("a relative XDG_CONFIG_HOME is ignored in favor of the config in HOME", async () => {
    await withHomes(["home", "config"], async ([home, config]) => {
      const root = "/var/state/home-seatd";
      await Bun.write(`${home}/.config/seatd/client.json`, JSON.stringify({ root }));
      await Bun.write(`${config}/seatd/client.json`, JSON.stringify({ root: "/var/state/ignored-seatd" }));
      // Reach the fixture from cwd without changing cwd for concurrent tests.
      const relative = `${"../".repeat(process.cwd().split("/").length)}${config.slice(1)}`;
      const env = envOf(["HOME", home], ["XDG_CONFIG_HOME", relative]);
      expect(await placeRoot({ rootFlag: undefined, env })).toEqual({ ok: true, value: root });
    });
  });

  test("a relative XDG_CONFIG_HOME without HOME does not supply a root", async () => {
    const env = envOf(["XDG_CONFIG_HOME", "relative"]);
    expect(await placeRoot({ rootFlag: undefined, env })).toEqual({
      ok: false,
      error: { kind: "noHome" },
    });
  });

  test("the explicit environment root or conflict is resolved before client config", async () => {
    await withHomes(["config"], async ([config]) => {
      await Bun.write(`${config}/seatd/client.json`, JSON.stringify({ root: "/var/state/installed-seatd" }));
      const env = envOf(["XDG_CONFIG_HOME", config], ["SEATD_ROOT", "/srv/seatd"]);
      expect(await placeRoot({ rootFlag: undefined, env })).toEqual({ ok: true, value: "/srv/seatd" });
      const conflict = envOf(
        ["XDG_CONFIG_HOME", config],
        ["SEATD_ROOT", "/srv/seatd"],
        ["TORAD_FLEET_ROOT", "/srv/fleet"],
      );
      expect(await placeRoot({ rootFlag: undefined, env: conflict })).toEqual({
        ok: false,
        error: { kind: "conflict", conflict: { names: ["SEATD_ROOT", "TORAD_FLEET_ROOT"] } },
      });
      expect(await placeRoot({ rootFlag: "/srv/flag", env: conflict })).toEqual({
        ok: true,
        value: "/srv/flag",
      });
    });
  });
});
