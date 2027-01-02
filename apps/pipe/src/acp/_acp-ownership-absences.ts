/*
 * A record that is not where it was written, for the ownership oracle (`_acp-ownership-evidence.ts`): moved aside
 * whole, with its mode, to a place no translator looks in, and put back later or never. To a reader it is a record
 * that is not there, which is not a record that never was: what it said is unknown for as long as it is aside.
 */

/** A record moved aside, as the fault it is (`_acp-ownership-evidence.ts`): where it was written, and where it is kept. */
interface Aside {
  readonly path: string;
  readonly kind: "hidden" | "lost";
  readonly put: string;
  readonly was: string;
}

/** How many records were moved aside: each has a place of its own. */
let moved = 0;

/** Moves the record at `path` aside into `aside`; nothing when there is no such record. */
async function setAside(
  path: string,
  to: { readonly aside: string; readonly kind: "hidden" | "lost" },
): Promise<Aside | undefined> {
  if (!(await Bun.file(path).exists())) {
    return undefined;
  }
  moved += 1;
  const put = `${to.aside}/${moved}`;
  await Bun.$`mkdir -p ${to.aside}`.quiet();
  await Bun.$`mv ${path} ${put}`.quiet();
  return { path, kind: to.kind, put, was: "" };
}

/** Whether the record is still aside. */
async function isAside(fault: { readonly put: string | null }): Promise<boolean> {
  return fault.put !== null && (await Bun.file(fault.put).exists());
}

/**
 * Puts the record back where it was written. What was written in its place meanwhile stays, after what the record
 * said: both are a record of lines, and neither writer's lines are lost.
 */
async function putBack(fault: { readonly path: string; readonly put: string | null }): Promise<void> {
  if (fault.put === null) {
    return;
  }
  const since = Bun.file(fault.path);
  if (await since.exists()) {
    await Bun.write(fault.path, `${await Bun.file(fault.put).text()}${await since.text()}`);
    await Bun.file(fault.put).delete();
    return;
  }
  await Bun.$`mv ${fault.put} ${fault.path}`.quiet();
}

export { isAside, putBack, setAside };
