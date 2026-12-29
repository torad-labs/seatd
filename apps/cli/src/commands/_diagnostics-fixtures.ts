import { afterAll } from "bun:test";

/* What the tests of `doctor`, and of a command that finds no daemon, share. */

const ROOT_TAG_LENGTH = 8;

/** One check, as `doctor --json` prints it. */
interface WireCheck {
  readonly name: string;
  readonly status: string;
  readonly detail: string;
  readonly remediation: string | null;
}

/**
 * Makes root folders named after `prefix`, and removes them once every test of the calling file is done: tests run side
 * by side, each with a root of its own. The names are short, so a socket in one keeps within a socket path's limit.
 */
function rootMaker(prefix: string): () => Promise<string> {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.splice(0).map((root) => Bun.spawn(["rm", "-rf", root]).exited));
  });
  return async () => {
    const root = `/tmp/${prefix}-${crypto.randomUUID().slice(0, ROOT_TAG_LENGTH)}`;
    await Bun.spawn(["mkdir", "-p", root]).exited;
    roots.push(root);
    return root;
  };
}

export type { WireCheck };
export { rootMaker };
