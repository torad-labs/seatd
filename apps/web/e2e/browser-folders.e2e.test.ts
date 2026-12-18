import { afterEach, expect, test } from "@seatd/host/_linux-tests";
import { forgetBrowserFolder, ownedBrowserFolder, ownedProgramsFolder } from "./_browser-folders.adapter.ts";

/** The field of /proc/<pid>/stat, counted after the command's closing parenthesis, that holds its start. */
const START_FIELD = 19;
const made: string[] = [];

afterEach(async () => {
  for (const folder of made.splice(0)) {
    await Bun.spawn(["/bin/rm", "-rf", "--", folder]).exited;
    forgetBrowserFolder(folder);
  }
});

async function startOf(pid: number | "self"): Promise<string> {
  const stat = await Bun.file(`/proc/${pid}/stat`).text();
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[START_FIELD] ?? "";
}

async function folderOf(owner: string): Promise<string> {
  const folder = `/tmp/seatd-browser-${owner}-${crypto.randomUUID()}`;
  await Bun.write(`${folder}/out/build-output`, "a world's build");
  made.push(folder);
  return folder;
}

test("a new browser world removes the folders of ended test runs and keeps those whose run still goes on", async () => {
  const ended = Bun.spawn(["/bin/sleep", "30"]);
  const endedOwner = `${ended.pid}.${await startOf(ended.pid)}`;
  ended.kill("SIGKILL");
  await ended.exited;
  const abandoned = await folderOf(endedOwner);
  const running = await folderOf(`${process.pid}.${await startOf("self")}`);
  // A PID now taken by another process is not the run that made the folder.
  const reused = await folderOf(`${process.pid}.1`);

  const folder = await ownedBrowserFolder(() => []);
  made.push(folder);

  expect(await Bun.file(`${abandoned}/out/build-output`).exists()).toBe(false);
  expect(await Bun.file(`${reused}/out/build-output`).exists()).toBe(false);
  expect(await Bun.file(`${running}/out/build-output`).exists()).toBe(true);
  expect(folder.startsWith(`/tmp/seatd-browser-${process.pid}.${await startOf("self")}-`)).toBe(true);
});

test("a folder that names no owner is left for whoever made it", async () => {
  const unnamed = `/tmp/seatd-browser-${crypto.randomUUID()}`;
  await Bun.write(`${unnamed}/out/build-output`, "a world's build");
  made.push(unnamed);

  made.push(await ownedBrowserFolder(() => []));

  expect(await Bun.file(`${unnamed}/out/build-output`).exists()).toBe(true);
});

test("the programs folder is named for this process, swept once its owner ends, and emptied for a rerun", async () => {
  const ended = Bun.spawn(["/bin/sleep", "30"]);
  const endedOwner = `${ended.pid}.${await startOf(ended.pid)}`;
  ended.kill("SIGKILL");
  await ended.exited;
  const abandoned = `/tmp/seatd-browser-${endedOwner}-programs`;
  await Bun.write(`${abandoned}/seatd`, "old programs");
  made.push(abandoned);

  // A worker runs files one after another, so an earlier journey file may have made this process's folder already.
  const mine = `/tmp/seatd-browser-${process.pid}.${await startOf("self")}-programs`;
  await Bun.spawn(["/bin/rm", "-rf", "--", mine]).exited;
  const first = await ownedProgramsFolder();
  made.push(first.folder);

  expect(first.folder).toBe(mine);
  expect(first.isNew).toBe(true);
  expect(await Bun.file(`${abandoned}/seatd`).exists()).toBe(false);

  await Bun.write(`${first.folder}/seatd`, "programs of the run before");
  const rerun = await ownedProgramsFolder();

  expect(rerun).toEqual({ folder: first.folder, isNew: false });
  expect(await Bun.file(`${first.folder}/seatd`).exists()).toBe(false);
});
