import { type JsonObject, parsed, textOf } from "./_acp-fake-agy-json.ts";
import { shell, type World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * The words of tasks and subagents to a conversation of the stand-in `agy` (`_acp-fake-agy.adapter.ts`), kept as `agy`
 * 1.6.4 keeps them: a file each in the conversation's own folder, and the list of those that were read. So one an
 * `agy` left there is read by whichever `agy` has the conversation next.
 */

interface Word {
  readonly sender: string;
  readonly text: string;
}

const WORDS = new Bun.Glob("*.json");
const READ = "read.json";

function folderOf(world: World): string {
  return `${world.brain}/${world.conversation}/.system_generated/messages`;
}

function write(world: World, name: string, content: JsonObject): void {
  shell('mkdir -p "$(dirname "$1")" && printf %s "$2" > "$1.part" && mv "$1.part" "$1"', [
    `${folderOf(world)}/${name}`,
    JSON.stringify(content),
  ]);
}

function leaveWord(world: World, { sender, text }: Word): void {
  // Named by its time, so that the names' order is the order they came in.
  const id = `${Date.now()}-${crypto.randomUUID()}`;
  write(world, `${id}.json`, { id, recipient: world.conversation, sender, content: text });
}

async function contentOf(world: World, name: string): Promise<JsonObject> {
  const file = Bun.file(`${folderOf(world)}/${name}`);
  if (await file.exists()) {
    return parsed(await file.text()) ?? {};
  }
  return {};
}

async function unreadIn(world: World): Promise<readonly string[]> {
  shell('mkdir -p "$1"', [folderOf(world)]);
  const read = await contentOf(world, READ);
  return [...WORDS.scanSync({ cwd: folderOf(world) })]
    .filter((name) => name !== READ && read[name.slice(0, -".json".length)] !== true)
    .toSorted((one, other) => one.localeCompare(other));
}

async function hasWords(world: World): Promise<boolean> {
  return (await unreadIn(world)).length > 0;
}

/** The words not read yet, oldest first, which are read by this. */
async function takeWords(world: World): Promise<readonly Word[]> {
  const names = await unreadIn(world);
  const words = await Promise.all(names.map((name) => contentOf(world, name)));
  const read = await contentOf(world, READ);
  const taken = Object.fromEntries(names.map((name) => [name.slice(0, -".json".length), true]));
  write(world, READ, { ...read, ...taken });
  return words.map((word) => ({ sender: textOf(word, "sender") ?? "", text: textOf(word, "content") ?? "" }));
}

export type { Word };
export { hasWords, leaveWord, takeWords };
