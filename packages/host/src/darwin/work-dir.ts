import { procPidInfo } from "./libsystem.ts";

/** `proc_pidinfo`'s PROC_PIDVNODEPATHINFO (sys/proc_info.h): the vnodes of a process's working and root folders. */
const PROC_PIDVNODEPATHINFO = 9;
/** `struct vnode_info` before each path, and MAXPATHLEN. */
const VNODE_INFO_BYTES = 152;
const PATH_BYTES = 1024;
const BOTH_FOLDERS_BYTES: number = 2 * (VNODE_INFO_BYTES + PATH_BYTES);

/** `pid`'s working folder, or undefined when it is gone or may not be asked. */
function workDirOf(pid: number): string | undefined {
  const into = new Uint8Array(BOTH_FOLDERS_BYTES);
  const read = procPidInfo({ pid, flavor: PROC_PIDVNODEPATHINFO }, into);
  if (!read.ok || read.value !== BOTH_FOLDERS_BYTES) {
    return undefined;
  }
  const path = into.subarray(VNODE_INFO_BYTES, VNODE_INFO_BYTES + PATH_BYTES);
  const text = new TextDecoder().decode(path.subarray(0, path.indexOf(0)));
  if (text === "") {
    return undefined;
  }
  return text;
}

export { workDirOf };
