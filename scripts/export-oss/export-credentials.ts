// The public export's credential check: gitleaks, with its default rules and nothing the copy holds honored, run
// four times: over the copy as written, so its rules for a kind of file read each file under its own path; over
// every file and link in pieces it reads whole under the entry's own name, so those rules read it whatever folder
// holds it and however it begins; over the texts of every file and link under names of their own, its bytes and
// every decoded view of them (export-views.ts), so a credential split across a recording's chunks or hidden in an
// encoding is whole, and none is passed over for what its file is called or how it begins; and over the list of the
// copy's paths, one a line, so a credential in a file's name is found and its line names the path. Only gitleaks'
// rule, file and line are read, and what it says on its error output goes to the work folder's log, never to the
// report. A finding the export cannot place on one path is reported under <unattributed>, and then every path the
// report prints is redacted.
//
// gitleaks reads a long file in fragments that share no byte, so a credential a cut goes through is in no fragment
// whole and is reported nowhere, and it skips a file whose start carries a binary format's mark. So the texts and the
// list are written in pieces it reads whole, each blank at its start (export-pieces.ts).
import { type Copied, ran } from "./export-copy.ts";
import { type Hit, UNATTRIBUTED } from "./export-findings.ts";
import { textOf } from "./export-names.ts";
import { lineInText, type Piece, piecesOf } from "./export-pieces.ts";
import { Refusal } from "./export-rules.ts";
import { viewsOf } from "./export-views.ts";

/** A piece of a file's texts, `<file index>-<piece>.txt`. */
const TEXT_NAME = /^(?<index>[0-9]+)-[0-9]+\.txt$/u;
/** A piece of an entry of the copy, `<entry index>-<piece>/<the end of its own name>`. */
const PIECE_NAME = /^(?<index>[0-9]+)-[0-9]+\//u;
/** A piece of the list of the copy's paths, `<piece>.txt`. */
const LIST_NAME = /^(?<piece>[0-9]+)\.txt$/u;
const RELATIVE_START = /^\.\//u;
/**
 * How many characters of an entry's name its pieces keep, from its end: the end is what gitleaks' rules for a kind of
 * file read, and so many characters, four bytes at most each, stay inside the 255 bytes a file system allows a name.
 */
const NAME_END = 63;

/** One finding of a gitleaks report: its rule, the file it is in relative to the folder scanned, and its line. */
interface Finding {
  readonly rule: string;
  readonly file: string;
  readonly line: number;
}

/** The line a gitleaks finding starts on, or 0, which names no line, when it gives none. */
function lineOf(finding: object): number {
  if ("StartLine" in finding && typeof finding.StartLine === "number") {
    return finding.StartLine;
  }
  return 0;
}

function findingOf(finding: unknown): Finding {
  if (typeof finding === "object" && finding !== null && "RuleID" in finding && "File" in finding) {
    const { RuleID: rule, File: file } = finding;
    if (typeof rule === "string" && typeof file === "string") {
      return { rule, file: file.replace(RELATIVE_START, ""), line: lineOf(finding) };
    }
  }
  throw new Refusal("gitleaks wrote a finding with no rule or file");
}

/**
 * gitleaks' findings in `folder`, with the default rules of `config` and no config, ignore file or inline allow the
 * folder holds.
 */
async function gitleaksOf(
  folder: string,
  { work, config }: { work: string; config: string },
): Promise<Finding[]> {
  const report = `${work}/gitleaks-${crypto.randomUUID()}.json`;
  const flags = ["--no-banner", "--redact=100", "--config", config, "--gitleaks-ignore-path", "/dev/null"];
  const output = [
    "--report-format",
    "json",
    "--report-path",
    report,
    "--exit-code",
    "0",
    "--log-level",
    "error",
  ];
  await ran(["gitleaks", "dir", ...flags, "--ignore-gitleaks-allow", ...output, "."], {
    step: "gitleaks",
    cwd: folder,
    log: `${work}/log`,
  });
  const findings: unknown = JSON.parse(await Bun.file(report).text());
  if (!Array.isArray(findings)) {
    throw new Refusal("gitleaks wrote no JSON report");
  }
  return findings.map(findingOf);
}

/**
 * Writes the texts of each entry in `copied` as pieces, `<index>-<piece>.txt`, under `folder`: its bytes, a file's or a
 * link's target, and then each view decoded from them, one a line. A name of a number is one no rule or allowance of
 * gitleaks' reads anything into, so each is read for what it holds alone.
 */
async function writtenTexts(folder: string, copied: readonly Copied[]): Promise<void> {
  await Promise.all(
    copied.flatMap(({ bytes }, index) => {
      if (bytes.length === 0) {
        return [];
      }
      const [, ...decoded] = viewsOf(bytes);
      const views = new TextEncoder().encode(decoded.map((view) => `\n${view}`).join(""));
      const texts = new Uint8Array(bytes.length + views.length);
      texts.set(bytes);
      texts.set(views, bytes.length);
      return piecesOf(texts).map((piece, at) => Bun.write(`${folder}/${index}-${at}.txt`, piece.bytes));
    }),
  );
}

/**
 * Writes each entry of `copied` as pieces under `folder`, `<index>-<piece>/<name>`, each with the entry's own name, so
 * a rule gitleaks keeps for a kind of file reads it as it reads the file, whatever folder holds it, however it begins.
 */
async function writtenPieces(folder: string, copied: readonly Copied[]): Promise<void> {
  await Promise.all(
    copied.flatMap(({ entry, bytes }, index) => {
      if (bytes.length === 0) {
        return [];
      }
      const path = textOf(entry.path);
      const name = [...path.slice(path.lastIndexOf("/") + 1)].slice(-NAME_END).join("");
      return piecesOf(bytes).map((piece, at) => Bun.write(`${folder}/${index}-${at}/${name}`, piece.bytes));
    }),
  );
}

/** The copied path a file written for gitleaks stands for, by the index its name gives under `named`. */
function pathByIndex(file: string, { named, files }: { named: RegExp; files: readonly Copied[] }): string {
  return files[Number(named.exec(file)?.groups?.index)]?.entry.path ?? UNATTRIBUTED;
}

/** The path a finding in the list of paths stands for: the list's line its piece and its line there name. */
function listedPath(
  { file, line }: { file: string; line: number },
  { pieces, listed }: { pieces: readonly Piece[]; listed: readonly string[] },
): string {
  const found = pieces[Number(LIST_NAME.exec(file)?.groups?.piece)];
  if (found === undefined) {
    return UNATTRIBUTED;
  }
  const inText = lineInText(found, line);
  if (inText === undefined) {
    return UNATTRIBUTED;
  }
  return listed[inText - 1] ?? UNATTRIBUTED;
}

/** gitleaks' hits in the copy at `out`, in every text of its files and links, and in the list of its paths. */
async function credentialHits(
  out: string,
  { copied, work }: { copied: readonly Copied[]; work: string },
): Promise<Hit[]> {
  const texts = `${work}/texts`;
  const paths = `${work}/paths`;
  const pieces = `${work}/pieces`;
  await ran(["mkdir", "-p", "--", texts, paths, pieces], { step: "mkdir", cwd: work, log: `${work}/log` });
  await writtenTexts(texts, copied);
  await writtenPieces(pieces, copied);
  // One path a line, as its UTF-8 text; a path whose text holds a line feed is written with it as a space, so it
  // takes one line and no finding's line number is shifted. Piece <n> of the list is `<n>.txt`.
  const listed = copied.map(({ entry }) => entry.path);
  const list = `${listed.map((path) => textOf(path).replaceAll(/[\r\n]/gu, " ")).join("\n")}\n`;
  const listPieces = piecesOf(new TextEncoder().encode(list));
  await Promise.all(listPieces.map((piece, at) => Bun.write(`${paths}/${at}.txt`, piece.bytes)));
  // One config, written before any run reads it, so no run reads it while another writes it and runs with no rules.
  const config = `${work}/gitleaks.toml`;
  await Bun.write(config, "[extend]\nuseDefault = true\n");
  const [inCopy, inPieces, inTexts, inPaths] = await Promise.all([
    gitleaksOf(out, { work, config }),
    gitleaksOf(pieces, { work, config }),
    gitleaksOf(texts, { work, config }),
    gitleaksOf(paths, { work, config }),
  ]);
  // A path gitleaks reports in the copy is the copy's own bytes, read a byte to a character as every path here is.
  // gitleaks names a file by its name read as UTF-8, which two names apart only in a byte that is not UTF-8 share: such
  // a name stands for no one path, so a finding in it is unattributed, and every path printed is redacted.
  const byName = new Map<string, string>();
  const shared = new Set<string>();
  for (const { entry } of copied) {
    const name = textOf(entry.path);
    if (byName.has(name)) {
      shared.add(name);
    }
    byName.set(name, entry.path);
  }
  for (const name of shared) {
    byName.set(name, UNATTRIBUTED);
  }
  return [
    ...inCopy.map(({ rule, file }) => ({ kind: `gitleaks:${rule}`, path: byName.get(file) ?? UNATTRIBUTED })),
    ...inPieces.map(({ rule, file }) => ({
      kind: `gitleaks:${rule}`,
      path: pathByIndex(file, { named: PIECE_NAME, files: copied }),
    })),
    ...inTexts.map(({ rule, file }) => ({
      kind: `gitleaks:${rule}`,
      path: pathByIndex(file, { named: TEXT_NAME, files: copied }),
    })),
    // Each finding in the path list names its line, and its line is the path at that place in the list.
    ...inPaths.map(({ rule, file, line }) => ({
      kind: `gitleaks:${rule}`,
      path: listedPath({ file, line }, { pieces: listPieces, listed }),
    })),
  ];
}

export { credentialHits };
