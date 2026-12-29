import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, readlinkSync } from "node:fs";
import { codeOf } from "../thrown-error.ts";

/*
 * Linux's process connector (linux/cn_proc.h): a netlink socket on which the kernel says each fork, exec and exit of
 * the machine as it happens. Since Linux 6.6 it needs no privilege and takes a filter by kind. It speaks of the first
 * pid namespace only, and to a listener in another namespace it says nothing at all, so that is asked first.
 */

const AF_NETLINK = 16;
const NETLINK_CONNECTOR = 11;
const SOCK_DGRAM = 2;
const SOCK_NONBLOCK = 0x8_00;
const SOCK_CLOEXEC = 0x8_00_00;
const SOL_SOCKET = 1;
const SO_RCVBUF = 8;
/** Room for some thousands of events, or what the machine allows, while the program is busy with something else. */
const RECEIVE_BYTES = 4_194_304;
const CN_IDX_PROC = 1;
const CN_VAL_PROC = 1;
const PROC_CN_MCAST_LISTEN = 1;

const EVENT_FORK = 0x1;
const EVENT_EXEC = 0x2;
const EVENT_EXIT = 0x80_00_00_00;

/** `sockaddr_nl`: family, padding, port id, groups. */
const ADDRESS_BYTES = 12;
const ADDRESS_GROUPS = 8;
/** `nlmsghdr`, then `cn_msg`, then `proc_input` with its filter. */
const HEADER_BYTES = 16;
const REQUEST_BYTES = 44;
const REQUEST = { length: 0, type: 4, index: 16, value: 20, size: 32, listen: 36, events: 40 } as const;
const NLMSG_DONE = 3;
const INPUT_BYTES = 8;
/** `proc_event`, after `nlmsghdr` and `cn_msg`: what, cpu, time, then what is said of that kind. */
const EVENT = { what: 36, first: 52, second: 56, third: 60, fourth: 64 } as const;
const MIN_EVENT_BYTES = 68;

/** A wait status: the signal in the low seven bits, a core dump's mark above them, and the code in the next byte. */
const SIGNALS = 128;
const BYTE = 256;

/** The first namespaces, by the inode numbers the kernel fixes for them (linux/proc_ns.h). */
const FIRST_NAMESPACES = { pid: "pid:[4026531836]", user: "user:[4026531837]" } as const;

type ConnectorEvent =
  | { readonly kind: "fork"; readonly parent: number; readonly pid: number }
  | { readonly kind: "exec"; readonly pid: number }
  /** A thread of process `pid` ended, the process's first or another: the process ends with the last of them. */
  | {
      readonly kind: "exit";
      readonly pid: number;
      readonly isFirst: boolean;
      readonly code: number | null;
      readonly signal: number | null;
    };

const LIBC_SYMBOLS = {
  socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  bind: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  send: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i64 },
  setsockopt: {
    args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32],
    returns: FFIType.i32,
  },
} as const;

let opened: ReturnType<typeof dlopen<typeof LIBC_SYMBOLS>> | undefined;

/** The C library, opened at the first listener, so a macOS process that imports this never names it. */
function libc(): ReturnType<typeof dlopen<typeof LIBC_SYMBOLS>>["symbols"] {
  opened ??= dlopen("libc.so.6", LIBC_SYMBOLS);
  return opened.symbols;
}

function listenRequest(): Uint8Array {
  const bytes = new Uint8Array(REQUEST_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(REQUEST.length, REQUEST_BYTES, true);
  view.setUint16(REQUEST.type, NLMSG_DONE, true);
  view.setUint32(REQUEST.index, CN_IDX_PROC, true);
  view.setUint32(REQUEST.value, CN_VAL_PROC, true);
  view.setUint16(REQUEST.size, INPUT_BYTES, true);
  view.setUint32(REQUEST.listen, PROC_CN_MCAST_LISTEN, true);
  view.setUint32(REQUEST.events, EVENT_FORK + EVENT_EXEC + EVENT_EXIT, true);
  return bytes;
}

function isHeard(): boolean {
  return Object.entries(FIRST_NAMESPACES).every(([name, first]) => {
    try {
      return readlinkSync(`/proc/self/ns/${name}`) === first;
    } catch (error) {
      if (codeOf(error) !== undefined) {
        return false;
      }
      throw error;
    }
  });
}

/** A socket that has asked for the events, or undefined where the kernel refuses it or would never speak. */
function openConnector(): number | undefined {
  if (!isHeard()) {
    return undefined;
  }
  const { socket, bind, send, setsockopt } = libc();
  const descriptor = socket(AF_NETLINK, SOCK_DGRAM + SOCK_NONBLOCK + SOCK_CLOEXEC, NETLINK_CONNECTOR);
  if (descriptor < 0) {
    return undefined;
  }
  const size = new Int32Array([RECEIVE_BYTES]);
  setsockopt(descriptor, SOL_SOCKET, SO_RCVBUF, ptr(size), size.byteLength);
  const address = new Uint8Array(ADDRESS_BYTES);
  const view = new DataView(address.buffer);
  view.setUint16(0, AF_NETLINK, true);
  view.setUint32(ADDRESS_GROUPS, CN_IDX_PROC, true);
  const request = listenRequest();
  const isListening =
    bind(descriptor, ptr(address), ADDRESS_BYTES) === 0 &&
    Number(send(descriptor, ptr(request), REQUEST_BYTES, 0)) === REQUEST_BYTES;
  if (isListening) {
    return descriptor;
  }
  closeSync(descriptor);
  return undefined;
}

/** How a thread ended, by its wait status. */
function endingOf(status: number): { readonly code: number | null; readonly signal: number | null } {
  const signal = status % SIGNALS;
  if (signal !== 0) {
    return { code: null, signal };
  }
  return { code: Math.floor(status / BYTE) % BYTE, signal: null };
}

/** One message as an event of a process; undefined for the start of a thread, which starts no process. */
function eventIn(view: DataView, at: number): ConnectorEvent | undefined {
  const field = (offset: number): number => view.getUint32(at + offset, true);
  const what = field(EVENT.what);
  if (what === EVENT_FORK) {
    if (field(EVENT.third) !== field(EVENT.fourth)) {
      return undefined;
    }
    return { kind: "fork", parent: field(EVENT.second), pid: field(EVENT.fourth) };
  }
  if (what === EVENT_EXEC) {
    return { kind: "exec", pid: field(EVENT.second) };
  }
  if (what === EVENT_EXIT) {
    const pid = field(EVENT.second);
    return { kind: "exit", pid, isFirst: field(EVENT.first) === pid, ...endingOf(field(EVENT.third)) };
  }
  return undefined;
}

/** Every event of a read, which holds one message or several, each naming its own length. */
function connectorEvents(bytes: Uint8Array): readonly ConnectorEvent[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const events: ConnectorEvent[] = [];
  let at = 0;
  while (at + HEADER_BYTES <= bytes.length) {
    const length = view.getUint32(at, true);
    if (length < HEADER_BYTES) {
      throw new Error("a process connector message of no length");
    }
    if (length >= MIN_EVENT_BYTES && at + length <= bytes.length) {
      const event = eventIn(view, at);
      if (event !== undefined) {
        events.push(event);
      }
    }
    at += length;
  }
  return events;
}

export type { ConnectorEvent };
export { connectorEvents, openConnector };
