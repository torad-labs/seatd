import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

/*
 * Installed folders for `seatd upgrade`'s tests: one laid out as a person's `~/.local/lib/seatd` is, and a picture of
 * a folder's every entry, hidden ones and links included, so a test can say a folder is exactly as it was.
 */

const EXECUTABLE_MODE = 0o755;
/** A library's mode, as a release lays it out, named so it holds whatever the umask of the machine running the tests. */
const LIBRARY_MODE = 0o644;
const OCTAL = 8;
const PERMISSION_DIGITS = -3;

/** The applets, each a link to `seatd` unless a test makes it a copy, as an older hand install did. */
const APPLETS: readonly string[] = [
  "seat",
  "seatd-daemon",
  "seatd-holder",
  "seatd-pipe",
  "seatd-attach",
  "seatd-send",
  "seatd-web",
  "seatd-workflows",
];

/** What a build says of itself beyond its version: absent from a build that predates saying it, as 0.1.0. */
interface BuildSays {
  readonly schema?: number | undefined;
  /** Whether its screen library loads: true, false, or unsaid. */
  readonly loads?: boolean | undefined;
  /** The host it was built for, as the runtime names it. */
  readonly host?: { readonly platform: string; readonly arch: string } | undefined;
}

/** A shell script that answers `seatd --json version` as a build of `version` does. */
function buildScript(version: string, says: BuildSays = {}): string {
  const result: Record<string, unknown> = { version, ...says.host };
  if (says.schema !== undefined) {
    result.schema = says.schema;
  }
  if (says.loads === true) {
    result.screenLibrary = { loads: true, path: "libseatd_screen.so" };
  }
  if (says.loads === false) {
    result.screenLibrary = { loads: false, reason: "libseatd_screen.so: cannot open shared object file" };
  }
  const reply = JSON.stringify({ ok: true, command: "version", result });
  return `#!/bin/sh\nprintf '%s\\n' '${reply}'\n`;
}

/** Makes `folder` an installed seatd: the executable, the library, and the applets, links unless named as copies. */
function makeInstalled(
  folder: string,
  input: { readonly executable: string; readonly library: string; readonly copies?: readonly string[] },
): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${folder}/seatd`, input.executable, { mode: EXECUTABLE_MODE });
  writeFileSync(`${folder}/libseatd_screen.so`, input.library, { mode: LIBRARY_MODE });
  for (const applet of APPLETS) {
    if (input.copies?.includes(applet) === true) {
      writeFileSync(`${folder}/${applet}`, input.executable, { mode: EXECUTABLE_MODE });
    } else {
      symlinkSync("seatd", `${folder}/${applet}`);
    }
  }
}

/** Every entry under `folder`, by its path inside it: a file's text, a link's target, or a folder. */
function pictureOf(folder: string): Readonly<Record<string, string>> {
  const picture: Record<string, string> = {};
  const walk = (relative: string): void => {
    for (const name of readdirSync(`${folder}${relative}`).sort()) {
      const path = `${relative}/${name}`;
      const stats = lstatSync(`${folder}${path}`);
      if (stats.isSymbolicLink()) {
        picture[path] = `link -> ${readlinkSync(`${folder}${path}`)}`;
      } else if (stats.isDirectory()) {
        picture[path] = "folder";
        walk(path);
      } else {
        // A file's permission bits are the last three octal digits of its mode.
        const permissions = stats.mode.toString(OCTAL).slice(PERMISSION_DIGITS);
        picture[path] = `file ${permissions}: ${readFileSync(`${folder}${path}`, "utf8")}`;
      }
    }
  };
  walk("");
  return picture;
}

/** What a folder holds of the swap's own files, which must all be gone once it is settled. */
function leftovers(folder: string): readonly string[] {
  return readdirSync(folder).filter((name) => name.startsWith(".seatd-upgrade"));
}

/** Sets a folder's permission bits, as a test makes one that cannot be written and gives it back. */
function setFolderMode(folder: string, mode: number): void {
  chmodSync(folder, mode);
}

/** Removes what is at `path`, a folder with all it holds, as a test takes a part of a build away. */
function removeEntry(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** Keep the installed program under a versioned name and use it through an applet link. */
function linkProgram(folder: string, name: string, target: string): void {
  renameSync(`${folder}/${name}`, `${folder}/${target}`);
  symlinkSync(target, `${folder}/${name}`);
}

/** Temporarily take a versioned program out of the folder, returning the operation that restores it. */
function setAside(path: string, saved: string): () => void {
  renameSync(path, saved);
  return () => renameSync(saved, path);
}

function appletLink(folder: string, name: string, target: string): void {
  rmSync(`${folder}/${name}`, { force: true });
  symlinkSync(target, `${folder}/${name}`);
}

export type { BuildSays };
export {
  APPLETS,
  appletLink,
  buildScript,
  leftovers,
  linkProgram,
  makeInstalled,
  pictureOf,
  removeEntry,
  setAside,
  setFolderMode,
};
