import { dlopen, FFIType, type Library, ptr, read } from "bun:ffi";

/*
 * A real systemd-style datagram receiver for the tests of the notifier and of the daemon's watchdog. An abstract
 * address leaves no file behind.
 */

const AF_UNIX = 1;
/** SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC from Linux socket.h. */
const SOCK_DGRAM_NONBLOCK_CLOEXEC = 526_338;
const FAMILY_BYTES = 2;
const MESSAGE_BYTES = 4096;
const ERRNO_LOCATION = "__errno_location";
const LIBC_SYMBOLS = {
  socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  bind: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  recv: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i64 },
  sendto: {
    args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32],
    returns: FFIType.i64,
  },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
  [ERRNO_LOCATION]: { args: [], returns: FFIType.ptr },
} as const;

type Libc = Library<typeof LIBC_SYMBOLS>;

/** Opened at the first receiver, never at load, so a file that imports this loads on a host with no libc.so.6. */
let opened: Libc | undefined;

function libcOf(): Libc {
  opened ??= dlopen("libc.so.6", LIBC_SYMBOLS);
  return opened;
}

function readAll(fd: number): readonly string[] {
  const libc = libcOf();
  const bytes = new Uint8Array(MESSAGE_BYTES);
  const messages: string[] = [];
  for (;;) {
    const length = Number(libc.symbols.recv(fd, ptr(bytes), bytes.byteLength, 0));
    if (length < 0) {
      return messages;
    }
    messages.push(new TextDecoder().decode(bytes.subarray(0, length)));
  }
}

function fill(address: Uint8Array, senders: number[]): number {
  const libc = libcOf();
  const bytes = new TextEncoder().encode("occupied");
  let total = 0;
  for (;;) {
    const sender = libc.symbols.socket(AF_UNIX, SOCK_DGRAM_NONBLOCK_CLOEXEC, 0);
    senders.push(sender);
    let sent = 0;
    while (
      Number(libc.symbols.sendto(sender, ptr(bytes), bytes.byteLength, 0, ptr(address), address.byteLength)) >
      0
    ) {
      sent += 1;
    }
    total += sent;
    if (sent === 0) {
      return total;
    }
  }
}

function addressOf(path: string): Uint8Array {
  const encoded = new TextEncoder().encode(path);
  const isAbstract = path.startsWith("@");
  let pathLength = encoded.byteLength;
  if (!isAbstract) {
    pathLength += 1;
  }
  const address = new Uint8Array(FAMILY_BYTES + pathLength);
  new DataView(address.buffer).setUint16(0, AF_UNIX, true);
  address.set(encoded, FAMILY_BYTES);
  if (isAbstract) {
    address[FAMILY_BYTES] = 0;
  }
  return address;
}

/** A bound receiver: what arrived since the last read, and a way to fill its queue as a stalled manager's is. */
export interface NotificationSocket extends Disposable {
  readonly path: string;
  readAll(): readonly string[];
  fill(): number;
}

/** Binds a receiver at `path`, an abstract `@` name of its own unless one is given. */
export function notificationSocket(path = `@seatd-notify-${crypto.randomUUID()}`): NotificationSocket {
  const libc = libcOf();
  const address = addressOf(path);
  const fd = libc.symbols.socket(AF_UNIX, SOCK_DGRAM_NONBLOCK_CLOEXEC, 0);
  if (fd < 0 || libc.symbols.bind(fd, ptr(address), address.byteLength) !== 0) {
    const errno = libc.symbols[ERRNO_LOCATION]();
    libc.symbols.close(fd);
    let error = 0;
    if (errno !== null) {
      error = read.i32(errno);
    }
    throw new Error(`cannot bind test datagram socket: errno ${error}`);
  }
  const senders: number[] = [];
  return {
    path,
    readAll: (): readonly string[] => readAll(fd),
    fill: (): number => fill(address, senders),
    [Symbol.dispose](): void {
      libc.symbols.close(fd);
      for (const sender of senders) {
        libc.symbols.close(sender);
      }
    },
  };
}
