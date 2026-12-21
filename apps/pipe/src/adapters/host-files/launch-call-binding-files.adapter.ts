import { TOKEN } from "./launch-carry-files.adapter.ts";
import { readLaunchBindingSync } from "./launch-witness-files.adapter.ts";
import { listPrivateFolderSync, readPrivateRecordSync } from "./private-record.adapter.ts";

/*
 * What a call's own id held, read for a call whose id is used again (`readCallBindingSync`), with what is missing told
 * apart from what was never written. The hook writes each launch's arrival record (`launches/<token>`) and then a
 * binding under every name of the launch (`names/`), the call's own id first (`launch-witness-files.adapter.ts`). So a
 * launch whose arrival record is there while no binding anywhere names it, and a call a task's binding names while
 * nothing is recorded under the call's own id, are records that are not whole: what they held is lost, not empty.
 */

/** The longest a binding record can be, as `launch-witness-files.adapter.ts` reads one. */
const RECORD_BYTES = 65_536;

/** A binding record's lines; none when it is not there. What cannot be read as a private record throws. */
function linesOf(path: string): readonly string[] {
  const read = readPrivateRecordSync(path, RECORD_BYTES);
  if (read.kind === "refused") {
    throw new Error(`a launch record could not be read: ${read.why}`);
  }
  if (read.kind === "absent") {
    return [];
  }
  return read.text.split("\n");
}

/** The names a folder listing holds, none for a folder that is not there. */
function namesIn(listed: ReturnType<typeof listPrivateFolderSync>): readonly string[] {
  if (listed.kind === "names") {
    return listed.names;
  }
  return [];
}

/**
 * Whether the folder's bindings are known not to be whole, for the call `callId`: launches recorded with no folder of
 * names at all, a launch that no binding names, or a binding under a task's name of a launch of the call. `unreadable` when what is there cannot
 * all be read, which is not known to be whole either.
 */
function isBindingLostSync(dir: string, callId: string): boolean | "unreadable" {
  const launches = listPrivateFolderSync(`${dir}/launches`);
  const names = listPrivateFolderSync(`${dir}/names`);
  if (launches.kind === "refused" || names.kind === "refused") {
    return "unreadable";
  }
  const tokens = namesIn(launches).filter((name) => TOKEN.test(name));
  if (names.kind === "absent") {
    // The id is asked about again only after a launch of it was announced, which made the folder of names: with a
    // launch recorded, a folder of names that is not there was lost, and is never one that holds no binding.
    return tokens.length > 0;
  }
  const bound = new Set<string>();
  for (const file of namesIn(names)) {
    for (const line of linesOf(`${dir}/names/${file}`)) {
      const [token, call] = line.split(" ");
      if (file.startsWith("task.") && call === callId) {
        return true;
      }
      bound.add(token ?? "");
    }
  }
  // A launch no binding names was announced and its bindings are gone, arrived or not. One whose hook is still
  // writing them reads so too, for that moment: what an earlier use owns is then not known, and is not taken as none.
  return tokens.some((token) => !bound.has(token));
}

/**
 * What is recorded under a call's own id, read as `readLaunchBindingSync` reads it, for a call whose id is used again:
 * what that id held until then is the earlier uses'. Nothing recorded there while the folder's bindings are known not
 * to be whole (`isBindingLostSync`) is read as `unreadable`: which launches the earlier uses own is then not known.
 */
function readCallBindingSync(dir: string, callId: string): ReturnType<typeof readLaunchBindingSync> {
  const found = readLaunchBindingSync(dir, callId);
  if (found !== undefined) {
    return found;
  }
  if (isBindingLostSync(dir, callId) === false) {
    return undefined;
  }
  return "unreadable";
}

export { readCallBindingSync };
