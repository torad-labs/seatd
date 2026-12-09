import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

/*
 * Installed folders for `seatd upgrade`'s tests: one laid out as a person's `~/.local/lib/seatd` is, and a picture of
 * a folder's every entry, hidden ones and links included, so a test can say a folder is exactly as it was.
 */

const EXECUTABLE_MODE = 0o755;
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
];

/** A shell script that answers `seatd --json version` as a build of `version` does. */
function buildScript(version: string): string {
  const reply = JSON.stringify({ ok: true, command: "version", result: { version } });
  return `#!/bin/sh\nprintf '%s\\n' '${reply}'\n`;
}

/** Makes `folder` an installed seatd: the executable, the library, and the applets, links unless named as copies. */
function makeInstalled(
  folder: string,
  input: { readonly executable: string; readonly library: string; readonly copies?: readonly string[] },
): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${folder}/seatd`, input.executable, { mode: EXECUTABLE_MODE });
  writeFileSync(`${folder}/libseatd_screen.so`, input.library);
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

/** Sets a folder's permission bits, as a test makes one that cannot be written and gives it back. */
function setFolderMode(folder: string, mode: number): void {
  chmodSync(folder, mode);
}

export { APPLETS, buildScript, makeInstalled, pictureOf, setFolderMode };
