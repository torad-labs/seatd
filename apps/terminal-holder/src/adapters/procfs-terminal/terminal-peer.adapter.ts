import { dlopen, FFIType } from "bun:ffi";

/** The exact-path fixed-libc exception is documented in architecture11. No caller-controlled native calls. */
const SYMBOLS = {
  ioctl: { args: [FFIType.i32, FFIType.u32, FFIType.i32], returns: FFIType.i32 },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
} as const;
let library: ReturnType<typeof dlopen<typeof SYMBOLS>> | undefined;
let hasAttemptedLoad = false;
const TIOCGPTPEER = 0x54_41;
const PEER_FLAGS = 0x8_09_00;

interface Peer {
  readonly dev: number;
  readonly ino: number;
  readonly rdev: number;
}

function libc(): typeof library {
  if (!hasAttemptedLoad) {
    hasAttemptedLoad = true;
    // Reached on Linux alone: the holder's composition builds this evidence only there (composition/platform.ts).
    try {
      library = dlopen("libc.so.6", SYMBOLS);
    } catch {
      return undefined;
    }
  }
  return library;
}

export type TerminalPeer = Peer;

export function samePeer(left: Peer, right: Peer): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.rdev === right.rdev;
}

/** Opens only this master's actual peer. The temporary FD cannot acquire a controlling tty or survive exec. */
export async function terminalPeer(masterFd: number): Promise<Peer | undefined> {
  const native = libc();
  if (native === undefined) {
    return undefined;
  }
  // Linux TIOCGPTPEER; O_RDONLY | O_NOCTTY | O_NONBLOCK | O_CLOEXEC.
  const peerFd = native.symbols.ioctl(masterFd, TIOCGPTPEER, PEER_FLAGS);
  if (peerFd < 0) {
    return undefined;
  }
  try {
    const stat = await Bun.file(peerFd).stat();
    if (!stat.isCharacterDevice()) {
      return undefined;
    }
    return { dev: stat.dev, ino: stat.ino, rdev: stat.rdev };
  } catch {
    return undefined;
  } finally {
    native.symbols.close(peerFd);
  }
}
