import { ofThisPlatform } from "@seatd/host/_platform-tests";
import {
  type Cohort,
  type Comparison,
  type Recording,
  type Report,
  reportFor,
  type Trial,
} from "../../../examples/programs/curriculum-examiner.ts";
import { digest, type Strategy } from "./_curriculum-evidence.ts";

const TASKS = 100;
const VISIBLE_LABELS = 4;
const DEFAULT_BROWSER = ofThisPlatform({
  linux: "/usr/bin/google-chrome",
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
});

type Rule = Strategy | "baseline" | "noop";
interface Request {
  trial: Trial;
  rule: Rule;
  served: string;
  injected: boolean;
}

function manifest(family: string): Trial[] {
  return Array.from({ length: TASKS }, (_, index) => {
    const id = family + ":" + index;
    const target = digest([id, "target"]);
    const other = digest([id, "neighbor"]);
    const keys = index % VISIBLE_LABELS === 0 ? [other, target] : [target, other];
    return { id, family, target, keys };
  });
}

// A disposable local document implements the actual form. The player sees only
// its rendered controls and the task. The scorer never runs in this context.
const PAGE = String.raw`
const root = document.querySelector("main");
function record({trial, rule, served, injected}) {
  root.replaceChildren();
  const writes = [];
  for (const key of trial.keys) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.name = key;
    input.setAttribute("aria-label", "reserve");
    input.addEventListener("change", () => writes.push(input.name));
    root.append(input);
  }
  function read() {
    return Array.from(root.querySelectorAll("input:checked"), input => input.name);
  }
  if (injected) root.querySelector('[name="' + trial.target + '"]').checked = true;
  const before = read();
  const visible = Array.from(root.querySelectorAll('[aria-label="reserve"]'));
  const selected = visible[0];
  if (rule === "identity" || (rule === "locator" && trial.family !== "returns")) {
    root.querySelector('[name="' + trial.target + '"]').click();
  } else if (rule !== "noop" && selected.name === trial.target) {
    selected.click();
  }
  return { id:trial.id, served, writes, before, after:read() };
}
const output = document.createElement("pre");
output.id = "recordings";
output.textContent = encodeURIComponent(JSON.stringify(requests.map(record)));
document.body.replaceChildren(output);
`;

async function play(dir: string, requests: Request[]): Promise<Recording[]> {
  const instance = crypto.randomUUID();
  const input = dir + "/" + instance + ".html";
  const data = JSON.stringify(requests).replaceAll("<", "\\u003c");
  await Bun.write(input, "<!doctype html><body><main></main><script>const requests=" + data + ";" + PAGE + "</script>");
  const browser = Bun.spawn([
    Bun.env.SEATD_WEB_TEST_CHROMIUM ?? DEFAULT_BROWSER,
    "--headless", "--no-first-run", "--disable-background-networking", "--disable-sync", "--disable-extensions",
    "--user-data-dir=" + dir + "/profile-" + instance,
    "--dump-dom", Bun.pathToFileURL(input).href,
  ], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, html, error] = await Promise.all([
    browser.exited, new Response(browser.stdout).text(), new Response(browser.stderr).text(),
  ]);
  const encoded = html.match(/<pre id="recordings">([^<]+)<\/pre>/u)?.[1];
  if (code !== 0 || !encoded) {
    throw new Error("Browser produced no held-out evidence: " + error);
  }
  const path = dir + "/capture-" + instance + ".json";
  await Bun.write(path, decodeURIComponent(encoded));
  return Bun.file(path).json();
}

async function exam(dir: string, served: string, rule: Strategy): Promise<Report> {
  const direct = manifest("dispatch");
  const families = [manifest("receiving"), manifest("returns")];
  const requests: Request[] = [];
  function enqueue(trials: Trial[], policy: Rule): void {
    for (const trial of trials) {
      requests.push({ trial, rule: policy, served, injected: false });
    }
  }
  enqueue(direct, rule);
  for (const trials of families) {
    enqueue(trials, "baseline");
    enqueue(trials, rule);
  }
  const responses = await play(dir, requests);
  if (responses.length !== requests.length) {
    throw new Error("Incomplete browser capture");
  }
  const take = (trials: Trial[]): Cohort => ({ trials, responses: responses.splice(0, trials.length) });
  const performance = take(direct);
  const comparisons: Comparison[] = families.map(trials => ({
    family: trials[0]?.family ?? "", control: take(trials), authored: take(trials),
  }));
  return reportFor(served, performance, comparisons);
}

export { exam, manifest, play };
