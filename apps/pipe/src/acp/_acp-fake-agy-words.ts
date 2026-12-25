import { shell, type World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * The words of tasks and subagents to a conversation of the stand-in `agy` (`_acp-fake-agy.adapter.ts`). They lie in
 * the conversation's own folder until they are read, so one an `agy` left there is read by whichever `agy` has the
 * conversation next, as `agy` 1.6.4 does.
 */

interface Word {
  readonly sender: string;
  readonly text: string;
}

const WORDS = new Bun.Glob("*.json");

function folderOf(world: World): string {
  return `${world.brain}/${world.conversation}/.system_generated/messages`;
}

function leaveWord(world: World, word: Word): void {
  const path = `${folderOf(world)}/${Date.now()}-${crypto.randomUUID()}`;
  shell('mkdir -p "$(dirname "$1")" && printf %s "$2" > "$1.part" && mv "$1.part" "$1.json"', [
    path,
    JSON.stringify(word),
  ]);
}

function unreadIn(world: World): readonly string[] {
  shell('mkdir -p "$1/read"', [folderOf(world)]);
  return [...WORDS.scanSync({ cwd: folderOf(world) })].toSorted();
}

function hasWords(world: World): boolean {
  return unreadIn(world).length > 0;
}

/** The words not read yet, oldest first, which are read by this. */
async function takeWords(world: World): Promise<readonly Word[]> {
  const words: Word[] = [];
  for (const name of unreadIn(world)) {
    shell('mv "$1/$2" "$1/read/$2"', [folderOf(world), name]);
    words.push(await Bun.file(`${folderOf(world)}/read/${name}`).json());
  }
  return words;
}

export type { Word };
export { hasWords, leaveWord, takeWords };
