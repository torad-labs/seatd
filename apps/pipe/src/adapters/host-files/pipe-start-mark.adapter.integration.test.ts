import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { testsOn } from "@seatd/host/_platform-tests";
import { createStartMark } from "./pipe-start-mark.adapter.ts";

/** Names a shell may drop from its environment, as `sh` does where it is dash. */
const ODD_NAMES: Readonly<Record<string, string>> = Object.fromEntries([
  ["npm_config_//registry.example/:_auth", "a"],
  ["BASH_FUNC_module%%", "() { :; }"],
  ["PLAIN", "b"],
]);

function inFolder(body: (folder: string) => void): void {
  const folder = mkdtempSync("/tmp/pipe-start-mark-");
  try {
    body(folder);
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}

function markIn(folder: string): NonNullable<ReturnType<typeof createStartMark>> {
  const mark = createStartMark({ flock: "flock", dirPrefixes: [`${folder}/start-`] });
  if (mark === undefined) {
    throw new Error("no start mark could be made");
  }
  return mark;
}

testsOn("linux", () => {
  describe("a start mark", () => {
    test("is absent until its command runs, then left, with the program's environment untouched", () => {
      inFolder((folder) => {
        const mark = markIn(folder);
        expect(mark.read()).toBe("absent");
        const ran = Bun.spawnSync([...mark.argv, "/usr/bin/env", "-0"], { env: ODD_NAMES });
        const held = ran.stdout
          .toString()
          .split("\0")
          .filter((entry) => entry !== "");
        expect(held.sort()).toEqual(
          Object.entries(ODD_NAMES)
            .map(([name, value]) => `${name}=${value}`)
            .sort(),
        );
        expect(mark.read()).toBe("left");
        mark.clear();
        expect(readdirSync(folder)).toEqual([]);
      });
    });

    test("proves nothing once its folder was removed by another", () => {
      inFolder((folder) => {
        const mark = markIn(folder);
        for (const entry of readdirSync(folder)) {
          rmSync(`${folder}/${entry}`, { recursive: true });
        }
        expect(mark.read()).toBe("unknown");
      });
    });

    test("a failed prefix is skipped, or prevents a mark when it is the only choice", () => {
      for (const refused of ["/nonexistent/start-", "/tmp/no\0such/start-"]) {
        inFolder((folder) => {
          const mark = createStartMark({ flock: "flock", dirPrefixes: [refused, `${folder}/start-`] });
          expect(mark?.read(), refused).toBe("absent");
          expect(readdirSync(folder), refused).toHaveLength(1);
          mark?.clear();
          expect(createStartMark({ flock: "flock", dirPrefixes: [refused] }), refused).toBeUndefined();
        });
      }
    });
  });
});
