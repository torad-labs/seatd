import { dlopen, FFIType, type Library, ptr, read } from "bun:ffi";
import type { HostService, NotifyFailure, ServiceManager } from "../host-service.port.ts";
import { err, ok, type Result } from "../result.ts";
import { type WatchdogLimit, watchdogLimitOf } from "../watchdog-limit.ts";

/*
 * systemd as the host's service manager (.dev/plans/macos-support, milestone 05): sd_notify datagrams to
 * NOTIFY_SOCKET, sent from this process through libc, so a loaded host never has to schedule a helper to send one. It
 * serves the daemon and the holder alike (`Main.kt:832-1226`).
 */

/** The variables systemd sets in a service's environment, which nothing the service starts may inherit. */
const SYSTEMD_VARIABLES: readonly string[] = [
  "NOTIFY_SOCKET",
  "WATCHDOG_USEC",
  "WATCHDOG_PID",
  "INVOCATION_ID",
  "JOURNAL_STREAM",
  "LISTEN_PID",
  "LISTEN_FDS",
  "LISTEN_FDNAMES",
  "CREDENTIALS_DIRECTORY",
  "RUNTIME_DIRECTORY",
  "STATE_DIRECTORY",
  "CACHE_DIRECTORY",
  "LOGS_DIRECTORY",
];

/** A full notification queue gets time to drain even on a loaded host. No child process is involved. */
const NOTIFICATION_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 25;
/** `sun_path` on Linux, the NUL of a path included. */
const UNIX_PATH_BYTES = 108;
const FAMILY_BYTES = 2;
const AF_UNIX = 1;
/** SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC from Linux socket.h. */
const SOCK_DGRAM_NONBLOCK_CLOEXEC = 526_338;
const EINTR = 4;
const EAGAIN = 11;
const ENOBUFS = 105;

const ERRNO_LOCATION = "__errno_location";
const LIBC_SYMBOLS = {
  socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  sendto: {
    args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32],
    returns: FFIType.i64,
  },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
  [ERRNO_LOCATION]: { args: [], returns: FFIType.ptr },
} as const;

type Libc = Library<typeof LIBC_SYMBOLS>;

/** Opened at the first notification, never at load, so a process that tells systemd nothing never opens libc. */
let libc: Libc | undefined;

function present(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  return trimmed;
}

/** The watchdog systemd armed for this process: WATCHDOG_USEC, when NOTIFY_SOCKET is set and WATCHDOG_PID allows it. */
function watchdogOf(start: SdNotifyStart): WatchdogLimit | undefined {
  if (present(start.env.NOTIFY_SOCKET) === undefined) {
    return undefined;
  }
  const watchdogPid = present(start.env.WATCHDOG_PID);
  if (watchdogPid !== undefined && watchdogPid !== String(start.pid)) {
    return undefined;
  }
  return watchdogLimitOf(start.env.WATCHDOG_USEC);
}

/** Linux sockaddr_un, including systemd's @-prefixed abstract namespace addresses. */
function addressOf(socket: string): Result<Uint8Array, NotifyFailure> {
  if (!(socket.startsWith("/") || socket.startsWith("@"))) {
    return err({ reason: "NOTIFY_SOCKET must be an absolute path or an @ abstract socket" });
  }
  if (socket.includes("\0")) {
    return err({ reason: "NOTIFY_SOCKET contains a NUL byte" });
  }
  const path = new TextEncoder().encode(socket);
  const isAbstract = socket.startsWith("@");
  let pathLength = path.byteLength;
  if (!isAbstract) {
    pathLength += 1;
  }
  if (pathLength > UNIX_PATH_BYTES) {
    return err({ reason: `NOTIFY_SOCKET exceeds ${UNIX_PATH_BYTES} address bytes` });
  }
  const address = new Uint8Array(FAMILY_BYTES + pathLength);
  new DataView(address.buffer).setUint16(0, AF_UNIX, true);
  address.set(path, FAMILY_BYTES);
  if (isAbstract) {
    address[FAMILY_BYTES] = 0;
  }
  return ok(address);
}

function errnoOf(native: Libc): number {
  const location = native.symbols[ERRNO_LOCATION]();
  if (location === null) {
    return 0;
  }
  return read.i32(location);
}

async function sendDatagram(
  native: Libc,
  datagram: { readonly address: Uint8Array; readonly message: string },
  timeoutMs: number,
): Promise<Result<void, NotifyFailure>> {
  const { address, message } = datagram;
  const fd = native.symbols.socket(AF_UNIX, SOCK_DGRAM_NONBLOCK_CLOEXEC, 0);
  if (fd < 0) {
    return err({ reason: `notification socket failed: errno ${errnoOf(native)}` });
  }
  const bytes = new TextEncoder().encode(message);
  const deadline = performance.now() + timeoutMs;
  try {
    for (;;) {
      const written = native.symbols.sendto(
        fd,
        ptr(bytes),
        bytes.byteLength,
        0,
        ptr(address),
        address.byteLength,
      );
      if (Number(written) === bytes.byteLength) {
        return ok();
      }
      const error = errnoOf(native);
      if (![EINTR, EAGAIN, ENOBUFS].includes(error) || performance.now() >= deadline) {
        return err({ reason: `${message} notification failed: errno ${error} (budget ${timeoutMs} ms)` });
      }
      await Bun.sleep(Math.min(RETRY_DELAY_MS, Math.max(0, deadline - performance.now())));
    }
  } finally {
    native.symbols.close(fd);
  }
}

async function sendMessage(start: SdNotifyStart, message: string): Promise<Result<void, NotifyFailure>> {
  const socket = present(start.env.NOTIFY_SOCKET);
  if (socket === undefined) {
    return ok();
  }
  const address = addressOf(socket);
  if (!address.ok) {
    return address;
  }
  try {
    libc ??= dlopen("libc.so.6", LIBC_SYMBOLS);
    const timeout = start.notificationTimeoutMs ?? NOTIFICATION_TIMEOUT_MS;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      return err({ reason: "notification timeout must be positive and finite" });
    }
    return await sendDatagram(libc, { address: address.value, message }, timeout);
  } catch (error) {
    return err({ reason: `in-process ${message} notification failed: ${String(error)}` });
  }
}

/** What the adapter reads: the process's environment as systemd set it, and its pid. */
export interface SdNotifyStart {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly pid: number;
  /** How long a full datagram queue is retried, in milliseconds. Defaults to 15 seconds. */
  readonly notificationTimeoutMs?: number | undefined;
}

/** Whether systemd runs this process, which it says by INVOCATION_ID in every service's environment. */
export function systemdManagerOf(env: Readonly<Record<string, string | undefined>>): ServiceManager {
  return { isManaged: present(env.INVOCATION_ID) !== undefined, ownVariables: SYSTEMD_VARIABLES };
}

/** systemd's side of HostService. Outside systemd, with no NOTIFY_SOCKET, every message answers ok and goes nowhere. */
export function createSdNotifyService(start: SdNotifyStart): HostService {
  let delivered: Promise<Result<void, NotifyFailure>> | undefined;
  const ready = async (): Promise<Result<void, NotifyFailure>> => {
    if (delivered !== undefined) {
      const earlier = await delivered;
      if (earlier.ok) {
        return earlier;
      }
    }
    delivered = sendMessage(start, "READY=1");
    return delivered;
  };
  return {
    ...systemdManagerOf(start.env),
    ready,
    heartbeat: (): Promise<Result<void, NotifyFailure>> => sendMessage(start, "WATCHDOG=1"),
    stopping: (): Promise<Result<void, NotifyFailure>> => sendMessage(start, "STOPPING=1"),
    watchdogInterval: (): number | undefined => watchdogOf(start)?.intervalMs,
    watchdogLimit: (): number | undefined => watchdogOf(start)?.limitMs,
  };
}
