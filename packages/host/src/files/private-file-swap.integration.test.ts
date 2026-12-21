import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { type PrivateSwap, swapPrivateFile } from "./private-file.ts";

/*
 * The compare-and-replace of a whole file, on a real folder: the file at the name is replaced only when it is as the
 * caller expects, and a file made at the name while it was being compared is never written over. Whatever the answer,
 * nothing is left at the name it was compared under.
 */

const PERMISSION_BITS = 0o1000;
const OWNER_ONLY = 0o600;
const encoder = new TextEncoder();
const folders: string[] = [];

afterAll(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A record saying `old` at its name in a folder of its own (none for nothing there), and where it is taken aside. */
function recordSaying(old: string | undefined): { readonly path: string; readonly taken: string } {
  const folder = realpathSync(mkdtempSync("/tmp/seatd-private-swap-"));
  folders.push(folder);
  const path = `${folder}/owner.json`;
  if (old !== undefined) {
    writeFileSync(path, old, { mode: OWNER_ONLY });
  }
  return { path, taken: `${path}.taken` };
}

function swapOf(taken: string, isExpected: (text: string) => boolean): PrivateSwap {
  return {
    mode: OWNER_ONLY,
    unique: crypto.randomUUID(),
    taken,
    isExpected: (at: string): boolean => isExpected(readFileSync(at, "utf8")),
  };
}

test("swapPrivateFile replaces the file when it is as expected, owner's own whatever the umask, and leaves nothing aside", () => {
  const { path, taken } = recordSaying("old");
  const swapped = swapPrivateFile(
    path,
    encoder.encode("new"),
    swapOf(taken, (text) => text === "old"),
  );
  expect(swapped.ok).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("new");
  expect(lstatSync(path).mode % PERMISSION_BITS).toBe(OWNER_ONLY);
  expect(existsSync(taken)).toBe(false);
});

test("swapPrivateFile leaves a file that is not as expected as it was, and nothing aside", () => {
  const { path, taken } = recordSaying("another's");
  const swapped = swapPrivateFile(
    path,
    encoder.encode("new"),
    swapOf(taken, (text) => text === "old"),
  );
  expect(swapped).toMatchObject({ ok: false, error: { step: "check" } });
  expect(readFileSync(path, "utf8")).toBe("another's");
  expect(existsSync(taken)).toBe(false);
});

test("swapPrivateFile makes nothing where no file is", () => {
  const { path, taken } = recordSaying(undefined);
  const swapped = swapPrivateFile(
    path,
    encoder.encode("new"),
    swapOf(taken, () => true),
  );
  expect(swapped).toMatchObject({ ok: false, error: { step: "rename" } });
  expect(existsSync(path)).toBe(false);
});

test("swapPrivateFile never writes over a file made at the name while the one there was compared: that one stands", () => {
  const { path, taken } = recordSaying("old");
  const swapped = swapPrivateFile(
    path,
    encoder.encode("new"),
    swapOf(taken, (text) => {
      // Another writer, between the take and the replace.
      writeFileSync(path, "written meanwhile", { mode: OWNER_ONLY });
      return text === "old";
    }),
  );
  expect(swapped).toMatchObject({ ok: false, error: { step: "write" } });
  expect(readFileSync(path, "utf8")).toBe("written meanwhile");
  expect(existsSync(taken)).toBe(false);
});

test("swapPrivateFile puts the file back when the comparison throws", () => {
  const { path, taken } = recordSaying("old");
  const swapped = swapPrivateFile(
    path,
    encoder.encode("new"),
    swapOf(taken, () => {
      throw new Error("unreadable");
    }),
  );
  expect(swapped).toMatchObject({ ok: false, error: { step: "check" } });
  expect(readFileSync(path, "utf8")).toBe("old");
  expect(existsSync(taken)).toBe(false);
});
