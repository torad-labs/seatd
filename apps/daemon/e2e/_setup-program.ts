// A stand-in for a program that speaks Claude Code's stream, as far as its setup request goes. It notes the id of
// every `initialize` it is sent in the file NOTES, one a line, and answers each once the file GO exists: with its
// yes, twice, as a program that repeats itself would, or with its no in WORDS when it is given them.
const PROGRAM: string = import.meta.path;
const STEP_MS = 20;

interface Files {
  readonly notes: string;
  readonly go: string;
  readonly words: string | undefined;
}

function answerTo(id: string, words: string | undefined): string {
  let fields: Readonly<Record<string, unknown>> = { subtype: "success", response: {} };
  if (words !== undefined) {
    fields = { subtype: "error", error: words };
  }
  const response = { ...Object.fromEntries([["request_id", id]]), ...fields };
  return `${JSON.stringify({ type: "control_response", response })}\n`;
}

/** Notes the request, waits for `go`, and answers: twice with a yes, once with a no. */
async function answered(id: string, asked: string[], files: Files): Promise<void> {
  asked.push(id);
  await Bun.write(files.notes, `${asked.join("\n")}\n`);
  while (!(await Bun.file(files.go).exists())) {
    await Bun.sleep(STEP_MS);
  }
  const answer = answerTo(id, files.words);
  let said = answer;
  if (files.words === undefined) {
    said = answer + answer;
  }
  await Bun.stdout.write(said);
}

async function program(files: Files): Promise<void> {
  const asked: string[] = [];
  for await (const line of console) {
    const { type, request_id: id, request } = JSON.parse(line);
    if (type === "control_request" && request?.subtype === "initialize") {
      await answered(id, asked, files);
    }
  }
}

if (Bun.main === PROGRAM) {
  const [notes, go, words] = Bun.argv.slice(2);
  if (notes === undefined || go === undefined) {
    throw new Error("usage: _setup-program.ts NOTES GO [WORDS]");
  }
  await program({ notes, go, words });
}

export { PROGRAM };
