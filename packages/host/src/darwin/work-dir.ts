import { statSync } from "node:fs";
import { procPidInfo } from "./libsystem.ts";
import { viewOf } from "./proc-info.ts";

/** `proc_pidinfo`'s PROC_PIDVNODEPATHINFO (sys/proc_info.h): the vnodes of a process's working and root folders. */
const PROC_PIDVNODEPATHINFO = 9;
/** `struct vnode_info` before each path, and MAXPATHLEN. Its stat comes first: `vst_dev` at 0, `vst_ino` at 8. */
const VNODE_INFO_BYTES = 152;
const VNODE_INODE = 8;
const PATH_BYTES = 1024;
const BOTH_FOLDERS_BYTES: number = 2 * (VNODE_INFO_BYTES + PATH_BYTES);
/** The longest name a folder can have: 255 UTF-16 units, each at most three bytes of UTF-8. */
const NAME_BYTES = 765;
/** A path with room left for one more name, its slash and the closing NUL is whole. */
const SURELY_WHOLE_BYTES: number = PATH_BYTES - NAME_BYTES - 2;

/** Whether `path` names the folder that `vnode`, its `vnode_info`, tells of. */
function isNameOf(path: string, vnode: Uint8Array): boolean {
  const view = viewOf(vnode);
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return dev === BigInt(view.getInt32(0, true)) && ino === view.getBigUint64(VNODE_INODE, true);
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      return false;
    }
    throw error;
  }
}

/**
 * `pid`'s working folder, or undefined when it is gone, may not be asked, or is too deep to name. Of a path longer than
 * MAXPATHLEN the kernel gives the last names that fit, with no word that the first are missing, so one long enough to
 * be such a tail is looked up. A shorter one is not, as a mount that no longer answers would hold that up.
 */
function workDirOf(pid: number): string | undefined {
  const into = new Uint8Array(BOTH_FOLDERS_BYTES);
  const read = procPidInfo({ pid, flavor: PROC_PIDVNODEPATHINFO }, into);
  if (!read.ok || read.value !== BOTH_FOLDERS_BYTES) {
    return undefined;
  }
  const room = into.subarray(VNODE_INFO_BYTES, VNODE_INFO_BYTES + PATH_BYTES);
  const path = room.subarray(0, room.indexOf(0));
  const text = new TextDecoder().decode(path);
  if (text === "" || (path.length > SURELY_WHOLE_BYTES && !isNameOf(text, into))) {
    return undefined;
  }
  return text;
}

export { workDirOf };
