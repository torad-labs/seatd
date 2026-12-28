// Runs the Desktop Stop and Gemini delivery product check against built `seatd-pipe` programs, for the release workflow
// (`.github/workflows/release.yml`): `bun scripts/product-check.ts <label>=<seatd-pipe> [<label>=<seatd-pipe> ...]`.
// Each argument is one form the launcher ships in, by a label and the path of its unpacked `seatd-pipe`; a release
// names two, its slim archive's own file and its full archive's symlink to the multi-call `seatd`. Every form gets
// the same run, one after another, with the Bun that runs this script, so the release's pinned Bun is the one the
// scenarios run on. A form passes only when its launcher is there, every file of the check is, and exactly the
// check's scenarios ran against it, all passing and none skipped (`scripts/product-check-verdict.ts`). Every form is
// run independently and reported under its own label, and the script fails when any failed.

import {
  PIPE_UNDER_TEST,
  PRODUCT_FILES,
  type ProductForm,
  productFormsOf,
  productPreconditionFaults,
  productRunFaults,
  productRunTotals,
} from "./product-check-verdict.ts";

const EXIT_REFUSED = 1;
const ARGV_OFFSET = 2;

/** What became of one form: what its run counted, and everything it left unproved. */
interface FormVerdict {
  readonly form: ProductForm;
  readonly totals: string;
  readonly faults: readonly string[];
}

function indented(faults: readonly string[]): string {
  return faults.map((fault) => `  ${fault}`).join("\n");
}

async function missingOf(files: readonly string[]): Promise<readonly string[]> {
  const found = await Promise.all(files.map((file) => Bun.file(file).exists()));
  return files.filter((_file, index) => found[index] !== true);
}

/** Runs every file of the check against one form's launcher and reads what the run proved. */
async function checkForm(form: ProductForm, missingFiles: readonly string[]): Promise<FormVerdict> {
  const before = productPreconditionFaults({
    launcher: form.launcher,
    isLauncherThere: form.launcher !== "" && (await Bun.file(form.launcher).exists()),
    missingFiles,
  });
  if (before.length > 0) {
    return { form, totals: "not run", faults: before };
  }
  console.log(`product check [${form.label}]: running against ${form.launcher}`);
  const folder = Bun.env.RUNNER_TEMP ?? Bun.env.TMPDIR ?? "/tmp";
  const report = `${folder}/seatd-product-check-${form.label}-${crypto.randomUUID()}.xml`;
  // Rosetta translates each child. Running all sixteen transport scenarios
  // together starved even the process monitor on the Intel archive runner.
  const concurrency: string[] = [];
  if (process.platform === "darwin") {
    concurrency.push("--max-concurrency=3");
  }
  const run = Bun.spawn(
    [
      process.execPath,
      "test",
      ...concurrency,
      "--reporter=junit",
      `--reporter-outfile=${report}`,
      ...PRODUCT_FILES,
    ],
    {
      env: { ...Bun.env, [PIPE_UNDER_TEST]: form.launcher },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const status = await run.exited;
  const written = Bun.file(report);
  if (!(await written.exists())) {
    return { form, totals: "no report", faults: [`bun test exited ${status} and wrote no report`] };
  }
  const text = await written.text();
  await written.delete();
  const faults = [...productRunFaults(text)];
  if (faults.length === 0 && status !== 0) {
    faults.push(`bun test exited ${status}`);
  }
  return { form, totals: productRunTotals(text), faults };
}

// The Stop scenarios already run concurrently inside a form. Two sets on the same Rosetta
// host can exhaust a real Stop deadline. Keep the deadline and run only one form at a time.
async function checkForms(
  forms: readonly ProductForm[],
  missingFiles: readonly string[],
): Promise<readonly FormVerdict[]> {
  const [first, ...rest] = forms;
  if (first === undefined) {
    return [];
  }
  let verdict: FormVerdict;
  try {
    verdict = await checkForm(first, missingFiles);
  } catch (error) {
    verdict = { form: first, totals: "incomplete", faults: [String(error)] };
  }
  return [verdict, ...(await checkForms(rest, missingFiles))];
}

function said(verdict: FormVerdict): string {
  const { form, totals, faults } = verdict;
  if (faults.length === 0) {
    return `product check [${form.label}]: passed (${totals}) against ${form.launcher}`;
  }
  return `product check [${form.label}]: FAILED (${totals}) against ${form.launcher}\n${indented(faults)}`;
}

async function main(): Promise<void> {
  const { forms, faults } = productFormsOf(Bun.argv.slice(ARGV_OFFSET));
  if (faults.length > 0) {
    console.error(`the product check proved nothing:\n${indented(faults)}`);
    process.exitCode = EXIT_REFUSED;
    return;
  }
  const verdicts = await checkForms(forms, await missingOf(PRODUCT_FILES));
  for (const verdict of verdicts) {
    if (verdict.faults.length === 0) {
      console.log(said(verdict));
    } else {
      console.error(said(verdict));
      process.exitCode = EXIT_REFUSED;
    }
  }
}

await main();
