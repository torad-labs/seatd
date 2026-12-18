import type { OpenFile, OpenFiles, Read } from "../process-facts.port.ts";
import type { Result } from "../result.ts";
import { procPidFdInfo, procPidInfo } from "./libsystem.ts";
import {
  descriptorAt,
  FDINFO_BYTES,
  PROC_PIDFDVNODEPATHINFO,
  PROC_PIDLISTFDS,
  VNODE_PATH_INFO_BYTES,
  viewOf,
  vnodeFileOf,
} from "./proc-info.ts";

/*
 * A macOS process's open regular files, from libproc (.dev/plans/macos-support, milestone 09): its one process-wide
 * descriptor table listed with `PROC_PIDLISTFDS` and each vnode read with `PROC_PIDFDVNODEPATHINFO`. The table is one
 * for every thread, so there is no per-thread union and a table that shrinks is not a union's harmless subset: a
 * pass is read whole, and a table that moves while it is read (a listing differs, or a descriptor closes) discards
 * that pass and reads it again from the start. A pass whose two listings agree and whose descriptors were all read
 * names each regular file of the table those listings name, and only when no pass holds still within MAX_PASSES
 * readings is it `unreadable`, never a partial list. The listing names each descriptor's number and type, not the
 * file it holds, so a vnode replaced on the same open descriptor number is not a change the two listings can see.
 * The paths alone (`openPathsOf`) are read from one listing, as only the descriptors held throughout matter to them.
 */

const ESRCH = 3;
const EBADF = 9;
/** The readings of one process's descriptor table a read may make; one whose table never settles is unreadable. */
const MAX_PASSES = 8;

/** The libproc calls a descriptor-table pass makes, injected in tests to hold the reader at one call. */
interface OpenFilesReads {
  pidInfo(
    request: { readonly pid: number; readonly flavor: number },
    into: Uint8Array,
  ): Result<number, number>;
  pidFdInfo(
    request: { readonly pid: number; readonly descriptor: number; readonly flavor: number },
    into: Uint8Array,
  ): Result<number, number>;
}

const LIBPROC_READS: OpenFilesReads = { pidInfo: procPidInfo, pidFdInfo: procPidFdInfo };

/** The buffers one adapter reads descriptors into, grown as a larger limit is asked and reused after. */
interface DescriptorBuffers {
  /** The two listings of the table, compared. */
  listings: readonly [Uint8Array, Uint8Array];
  readonly vnode: Uint8Array;
}

type PassRead = Read<OpenFiles> | "moved";

function unreadable<Value>(reason: string): Read<Value> {
  return { kind: "unreadable", reason };
}

/** Room for one more descriptor than `limit`, so a table past it shows as one. */
function listingsFor(buffers: DescriptorBuffers, limit: number): readonly [Uint8Array, Uint8Array] {
  const bytes = (limit + 1) * FDINFO_BYTES;
  if (buffers.listings[0].byteLength < bytes) {
    buffers.listings = [new Uint8Array(bytes), new Uint8Array(bytes)];
  }
  return [buffers.listings[0].subarray(0, bytes), buffers.listings[1].subarray(0, bytes)];
}

/** The table listed into `into`: the bytes written, or the failed read. */
function listed(reads: OpenFilesReads, pid: number, into: Uint8Array): Read<number> {
  const read = reads.pidInfo({ pid, flavor: PROC_PIDLISTFDS }, into);
  if (read.ok) {
    return { kind: "known", value: read.value };
  }
  if (read.error === ESRCH) {
    return { kind: "absent" };
  }
  return unreadable(`proc_pidinfo PROC_PIDLISTFDS failed with errno ${read.error}`);
}

/** The regular file at `descriptor`, undefined for any other vnode, why it could not be read, or `moved` if closed. */
function fileAt(
  reads: OpenFilesReads,
  request: { readonly pid: number; readonly descriptor: number },
  into: Uint8Array,
): Read<OpenFile | undefined> | "moved" {
  const read = reads.pidFdInfo({ ...request, flavor: PROC_PIDFDVNODEPATHINFO }, into);
  if (!read.ok) {
    if (read.error === ESRCH) {
      return { kind: "absent" };
    }
    if (read.error === EBADF) {
      return "moved";
    }
    return unreadable(`proc_pidfdinfo failed with errno ${read.error}`);
  }
  if (read.value !== VNODE_PATH_INFO_BYTES) {
    return unreadable(`vnode_fdinfowithpath is ${read.value} bytes, not ${VNODE_PATH_INFO_BYTES}`);
  }
  const file = vnodeFileOf(into);
  if (!file.isRegular) {
    return { kind: "known", value: undefined };
  }
  const { isWritable, device, inode, path } = file;
  return { kind: "known", value: { descriptor: request.descriptor, isWritable, device, inode, path } };
}

/** Each vnode descriptor of a listing read, its regular files kept; `moved` when one closed meanwhile. */
function filesOf(
  reads: OpenFilesReads,
  request: { readonly pid: number; readonly listing: Uint8Array; readonly count: number },
  vnode: Uint8Array,
): Read<readonly OpenFile[]> | "moved" {
  const view = viewOf(request.listing);
  const files: OpenFile[] = [];
  for (let index = 0; index < request.count; index += 1) {
    const { descriptor, isVnode } = descriptorAt(view, index);
    if (isVnode) {
      const read = fileAt(reads, { pid: request.pid, descriptor }, vnode);
      if (read === "moved") {
        return "moved";
      }
      if (read.kind !== "known") {
        return read;
      }
      if (read.value !== undefined) {
        files.push(read.value);
      }
    }
  }
  return { kind: "known", value: files };
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/** One reading of the table: its files when both listings agree, the failed read, or `moved` when it changed. */
function openPass(
  request: { readonly pid: number; readonly limit: number },
  buffers: DescriptorBuffers,
  reads: OpenFilesReads,
): PassRead {
  const [first, second] = listingsFor(buffers, request.limit);
  const before = listed(reads, request.pid, first);
  if (before.kind !== "known") {
    return before;
  }
  const count = before.value / FDINFO_BYTES;
  if (count > request.limit) {
    return unreadable(`${request.pid} holds more than ${request.limit} descriptors`);
  }
  const files = filesOf(reads, { pid: request.pid, listing: first, count }, buffers.vnode);
  if (files === "moved") {
    return "moved";
  }
  if (files.kind !== "known") {
    return files;
  }
  const after = listed(reads, request.pid, second);
  if (after.kind !== "known") {
    return after;
  }
  if (!sameBytes(first.subarray(0, before.value), second.subarray(0, after.value))) {
    return "moved";
  }
  return { kind: "known", value: { files: files.value, descriptors: count } };
}

/**
 * `pid`'s open regular files. More than `limit` descriptors is `unreadable` before any descriptor is read: a listing
 * has room for one past the limit, so a longer table fills it. `descriptors` counts every descriptor listed.
 */
function openFilesOf(
  request: { readonly pid: number; readonly limit: number },
  buffers: DescriptorBuffers,
  reads: OpenFilesReads = LIBPROC_READS,
): Read<OpenFiles> {
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const read = openPass(request, buffers, reads);
    if (read !== "moved") {
      return read;
    }
  }
  return unreadable(`${request.pid}'s descriptor table did not hold still for ${MAX_PASSES} readings of it`);
}

/** The path `descriptor` names when it is a regular file; undefined for anything else, or one closed meanwhile. */
function pathAt(
  request: { readonly pid: number; readonly descriptor: number },
  into: Uint8Array,
): Read<string | undefined> {
  const read = procPidFdInfo({ ...request, flavor: PROC_PIDFDVNODEPATHINFO }, into);
  if (!read.ok) {
    if (read.error === ESRCH) {
      return { kind: "absent" };
    }
    if (read.error === EBADF) {
      return { kind: "known", value: undefined };
    }
    return unreadable(`proc_pidfdinfo failed with errno ${read.error}`);
  }
  if (read.value !== VNODE_PATH_INFO_BYTES) {
    return unreadable(`vnode_fdinfowithpath is ${read.value} bytes, not ${VNODE_PATH_INFO_BYTES}`);
  }
  const file = vnodeFileOf(into);
  if (!file.isRegular) {
    return { kind: "known", value: undefined };
  }
  return { kind: "known", value: file.path };
}

/**
 * The paths `pid`'s regular files name, its table listed once: a descriptor closed while it is read is left out and
 * one opened after the listing is not seen, so every descriptor held throughout is named. libproc reads each vnode,
 * which a mount that no longer answers can hold up; macOS offers no read of the path alone.
 */
function openPathsOf(
  request: { readonly pid: number; readonly limit: number },
  buffers: DescriptorBuffers,
): Read<readonly string[]> {
  const [listing] = listingsFor(buffers, request.limit);
  const read = listed(LIBPROC_READS, request.pid, listing);
  if (read.kind !== "known") {
    return read;
  }
  const count = read.value / FDINFO_BYTES;
  if (count > request.limit) {
    return unreadable(`${request.pid} holds more than ${request.limit} descriptors`);
  }
  const view = viewOf(listing);
  const paths: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const { descriptor, isVnode } = descriptorAt(view, index);
    if (isVnode) {
      const path = pathAt({ pid: request.pid, descriptor }, buffers.vnode);
      if (path.kind !== "known") {
        return path;
      }
      if (path.value !== undefined) {
        paths.push(path.value);
      }
    }
  }
  return { kind: "known", value: paths };
}

/** Buffers for one adapter: a vnode's record, and listings that grow with the largest limit asked. */
function descriptorBuffers(): DescriptorBuffers {
  return {
    listings: [new Uint8Array(FDINFO_BYTES), new Uint8Array(FDINFO_BYTES)],
    vnode: new Uint8Array(VNODE_PATH_INFO_BYTES),
  };
}

export type { DescriptorBuffers, OpenFilesReads };
export { descriptorBuffers, openFilesOf, openPathsOf };
