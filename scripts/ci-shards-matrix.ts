// How GitHub expands a job's `strategy.matrix` into the jobs it runs, and which of them belong to one platform. The
// shard rules in ci-shards.ts hold each platform's shards to 1/n ... n/n, and they can only do that over the legs the
// run will really have: a matrix is not its `include` entries, and an entry that overwrites another's field is not a
// leg of its own. See CONTRIBUTING.md.

/** The matrix keys that are not dimensions of its product. */
const MATRIX_SHAPING_KEYS = ["include", "exclude"];

/** One job of the matrix: the value the run gives each dimension. */
type Leg = Readonly<Record<string, string>>;

/** `value` as a mapping, or an empty one: YAML the workflow's shape does not fit is reported, never read. */
function mappingOf(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value));
}

/** `value` as a sequence, or an empty one. */
function sequenceOf(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  return [];
}

/**
 * One matrix value as the text that tells it from another. A value may be an object -- `platform: {runner, target}`,
 * read as `matrix.platform.runner`, is how a cross-compile matrix is usually written -- and `String` turns every one
 * of those into `[object Object]`, which made every platform look like the same platform and its shards complete.
 *
 * An object's keys are written in order, at every level, because GitHub matches an `exclude` or `include` entry
 * against a value, not against the text of one: an entry writing `{target, runner}` where the dimension wrote
 * `{runner, target}` drops the same leg. Compared as the workflow spelled them, that entry matched nothing and the
 * guard kept a leg the run would not have.
 */
function valueText(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(valueText).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const fields = Object.entries(value)
      .map(([key, field]): readonly [string, string] => [key, valueText(field)])
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, field]) => `${JSON.stringify(key)}:${field}`);
    return `{${fields.join(",")}}`;
  }
  return String(value);
}

/** The values in `value`, whether the workflow wrote one or a list of them. */
function namesOf(value: unknown): readonly string[] {
  if (Array.isArray(value)) {
    return value.map(valueText);
  }
  if (value === undefined) {
    return [];
  }
  return [valueText(value)];
}

/** A job's `matrix`, as a mapping. */
function matrixOfJob(job: unknown): Readonly<Record<string, unknown>> {
  return mappingOf(mappingOf(mappingOf(job).strategy).matrix);
}

/** An include or exclude entry as a leg: every field it names, as strings. */
function entryLeg(entry: unknown): Leg {
  return Object.fromEntries(Object.entries(mappingOf(entry)).map(([key, value]) => [key, valueText(value)]));
}

/** Whether `leg` has every field `pattern` names, with the same value: GitHub's rule for excluding a leg. */
function legMatches(leg: Leg, pattern: Leg): boolean {
  return Object.entries(pattern).every(([key, value]) => leg[key] === value);
}

/** The matrix keys that are dimensions of its product, in the order the workflow wrote them. */
function dimensionKeysOf(matrix: Readonly<Record<string, unknown>>): readonly string[] {
  return Object.keys(matrix).filter((key) => !MATRIX_SHAPING_KEYS.includes(key));
}

/**
 * Whether an include entry belongs on the product leg `original`. GitHub decides this on the product's own values
 * alone: an entry joins a combination when it can do so without overwriting a value the product gave it, and the
 * fields it names outside those keys are added, overwriting what an earlier entry added. So the test is against the
 * leg as the product made it, never as an earlier entry left it, and never against a leg `include` created.
 */
function entryBelongs(original: Leg, entry: Leg, dimensions: readonly string[]): boolean {
  return dimensions.every((key) => entry[key] === undefined || entry[key] === original[key]);
}

/** The product of the matrix's dimensions, less what `exclude` removes. */
function productOf(matrix: Readonly<Record<string, unknown>>, dimensions: readonly string[]): Leg[] {
  // With no dimension of its own, a matrix is its `include` entries alone, not one leg with no fields.
  let product: Leg[] = [];
  if (dimensions.length > 0) {
    product = [{}];
  }
  for (const key of dimensions) {
    const values = namesOf(matrix[key]);
    product = product.flatMap((leg) => values.map((each) => ({ ...leg, [key]: each })));
  }
  for (const pattern of sequenceOf(matrix.exclude).map(entryLeg)) {
    product = product.filter((leg) => !legMatches(leg, pattern));
  }
  return product;
}

/**
 * Every job the matrix runs, as GitHub expands it: the product of its dimensions, then each `include` entry merged
 * into every product leg it belongs on, or appended as a leg of its own when it belongs on none. Appending is how a
 * platform is given more shards than the product gives it; merging is how a leg is given one more field.
 *
 * Reading the two as one was a hole. An entry that names a dimension's value and a `part` the product has no
 * dimension for overwrites the `part` an earlier entry added, so a matrix GitHub runs as two jobs read here as
 * thirteen with every shard accounted for, and eleven shards would run nowhere with both aggregators green.
 */
function legsOf(matrix: Readonly<Record<string, unknown>>): readonly Leg[] {
  const dimensions = dimensionKeysOf(matrix);
  const product = productOf(matrix, dimensions);
  // The legs as the product made them, beside the copies the entries write into: an entry is matched against the
  // first and merged into the second, so one entry's field does not hide the next entry's leg from it.
  const originals: readonly Leg[] = product.map((leg) => ({ ...leg }));
  const appended: Leg[] = [];
  for (const entry of sequenceOf(matrix.include).map(entryLeg)) {
    const at = originals.flatMap((leg, index) => {
      if (entryBelongs(leg, entry, dimensions)) {
        return [index];
      }
      return [];
    });
    if (at.length === 0) {
      appended.push(entry);
    }
    for (const index of at) {
      Object.assign(product[index] ?? {}, entry);
    }
  }
  return [...product, ...appended];
}

/**
 * A key the job's `runs-on` reads from the matrix, written as `matrix.key` or `matrix['key']`. A double-quoted
 * `matrix["key"]` is not matched: `runs-on` is read through JSON, which escapes that quote, and Actions expressions
 * take single-quoted strings only -- written anyway, it falls to the finding for a `runs-on` nothing can read.
 */
const RUNS_ON_KEYS = /matrix(?:\.(?<dotted>[A-Za-z_][\w-]*)|\[\s*["'](?<quoted>[^"']+)["']\s*\])/gu;
/** Whether `runs-on` reads the matrix at all. */
const READS_THE_MATRIX = /matrix/u;

/**
 * The keys that say which platform a leg belongs to: the ones the job's own `runs-on` reads, since those are what
 * decide the machine a leg lands on and so which legs share a suite to cut. Taking instead every key the legs happen
 * to carry was a hole: one leg without `os` -- an `include` entry naming only a `part`, say -- took `os` out of the
 * grouping and ran every platform together, where an excluded shard on one platform was covered by the other's.
 *
 * With `runs-on` naming none, the keys every leg carries stand in, less `part`. A key only some legs have cannot name
 * a platform by itself: an entry that adds one field to one leg would split that platform in two and leave each half
 * looking short of shards. A leg missing a key `runs-on` reads is its own platform, named by what it does carry.
 */
function matrixKeysIn(runsOn: string, legs: readonly Leg[] = []): readonly string[] {
  // Actions resolves `matrix.OS` to the matrix's `os`, so a key is found however `runs-on` spells it. The spellings
  // are taken from every leg, not the first: an entry that carries no `os` can be the first leg of all.
  const carried = new Map(legs.flatMap((leg) => Object.keys(leg)).map((key) => [key.toLowerCase(), key]));
  const read = [...runsOn.matchAll(RUNS_ON_KEYS)].flatMap((found) => {
    const spelled = found.groups?.dotted ?? found.groups?.quoted;
    if (spelled === undefined) {
      return [];
    }
    const key = carried.get(spelled.toLowerCase()) ?? spelled;
    if (key === "part") {
      return [];
    }
    return [key];
  });
  return [...new Set(read)].sort((left, right) => left.localeCompare(right));
}

/** Whether `runs-on` reads the matrix but names no key this can read: the platform a leg lands on is then unknown. */
function runsOnIsUnreadable(runsOn: string, legs: readonly Leg[]): boolean {
  return READS_THE_MATRIX.test(runsOn) && matrixKeysIn(runsOn, legs).length === 0;
}

function platformKeysOf(legs: readonly Leg[], runsOn: string): readonly string[] {
  const read = matrixKeysIn(runsOn, legs);
  if (read.length > 0) {
    return read;
  }
  const [first] = legs;
  if (first === undefined) {
    return [];
  }
  return Object.keys(first)
    .filter((key) => key !== "part" && legs.every((leg) => leg[key] !== undefined))
    .sort((left, right) => left.localeCompare(right));
}

/** The legs grouped by platform, each group holding that platform's shards. */
function platformsOf(legs: readonly Leg[], runsOn = ""): Map<string, string[]> {
  const keys = platformKeysOf(legs, runsOn);
  const platforms = new Map<string, string[]>();
  for (const leg of legs) {
    // A leg that carries none of these keys is named for itself, never folded into a platform it may not run on.
    const platform = keys.map((key) => leg[key] ?? `no ${key}`).join(", ");
    const parts = platforms.get(platform) ?? [];
    parts.push(leg.part ?? "");
    platforms.set(platform, parts);
  }
  return platforms;
}

export { type Leg, legsOf, mappingOf, matrixOfJob, namesOf, platformsOf, runsOnIsUnreadable, sequenceOf };
