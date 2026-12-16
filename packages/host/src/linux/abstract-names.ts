import { realpathSync } from "node:fs";
import { err, ok, type Result } from "../result.ts";

/*
 * Linux's abstract unix socket names held as an election: what the socket lease
 * (`abstract-socket-lease.adapter.ts`) and the path lease (`abstract-path-lease.adapter.ts`) are both made of. A name
 * is a prefix plus the hex SHA-256 of a canonical path, so two links to one folder name one election and any path fits
 * the abstract namespace's length limit (`server/SocketServer.kt:595-612,681-718`). The kernel drops an abstract name
 * when its last descriptor closes, so a process's death releases it.
 */

function readMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** An abstract name as `ss -xl` shows it, with `@` for the leading NUL. */
function shownName(name: string): string {
  return `@${name.slice(1)}`;
}

/** The path's parent folder, POSIX-split so the result cannot drift with a runtime's path semantics. */
function parentDirOf(path: string): string {
  const separator = path.lastIndexOf("/");
  if (separator < 0) {
    return ".";
  }
  if (separator === 0) {
    return "/";
  }
  return path.slice(0, separator);
}

/**
 * The canonical parent plus the path's base name: what a name hashes. The parent is canonicalized with
 * `realpathSync` and never the path itself, so a symlink parked at the path cannot stand for another target
 * (`server/SocketServer.kt:44-56`). The error is why the parent would not canonicalize.
 */
function canonicalPathOf(path: string): Result<string, string> {
  let canonicalParent: string;
  try {
    canonicalParent = realpathSync(parentDirOf(path));
  } catch (error) {
    return err(readMessage(error));
  }
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (canonicalParent === "/") {
    return ok(`/${base}`);
  }
  return ok(`${canonicalParent}/${base}`);
}

/** The abstract name of `canonical` under `prefix`. */
function abstractNameOf(prefix: string, canonical: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(canonical);
  return `\0${prefix}${hasher.digest("hex")}`;
}

/** A name this process has bound. */
interface BoundName {
  stop(): void;
}

/**
 * Binds one abstract name. Any failure means another holder has it. The name is an election, not a service: a peer
 * that connects to it is dropped on arrival (`server/SocketServer.kt:880`).
 */
function bindName(name: string): Result<BoundName, string> {
  try {
    const bound = Bun.listen({
      unix: name,
      socket: {
        open: (peer: Bun.Socket<undefined>): void => peer.terminate(),
        data: (): undefined => undefined,
        drain: (): undefined => undefined,
        close: (): undefined => undefined,
        error: (peer: Bun.Socket<undefined>): void => peer.terminate(),
      },
    });
    bound.unref();
    return ok(bound);
  } catch (error) {
    return err(readMessage(error));
  }
}

/** Stops every bound name once, in the order they were bound. */
function releaseNames(bound: BoundName[]): void {
  for (const name of bound.splice(0)) {
    name.stop();
  }
}

/** The name a bind was refused, and what the kernel said. */
interface NameRefused {
  readonly name: string;
  readonly detail: string;
}

/** Binds the names in order. A refused bind releases the names taken before it. */
function holdNames(names: readonly string[]): Result<BoundName[], NameRefused> {
  const bound: BoundName[] = [];
  for (const name of names) {
    const taken = bindName(name);
    if (!taken.ok) {
      releaseNames(bound);
      return err({ name, detail: taken.error });
    }
    bound.push(taken.value);
  }
  return ok(bound);
}

export type { BoundName, NameRefused };
export { abstractNameOf, canonicalPathOf, holdNames, releaseNames, shownName };
