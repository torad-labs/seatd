/*
 * Tables keyed by a union of names, written as `[name, value]` rows (Desktop's names are snake_case, which an object
 * literal's keys may not be). `namingEvery<K, V>()(rows)` compiles only when the rows name every member of `K`, each
 * once: while one is left out, the call asks for a second argument, `{ rowMissingFor }`, whose type is the names left
 * out, and while one is named twice, `{ rowRepeatedFor }`, whose type is the names repeated. `readerOf` then reads the
 * rows by name; it finds every name, and the one row for it, because the rows given to it were checked so.
 */

type Rows<K extends string, V> = readonly (readonly [K, V])[];
type Unnamed<K extends string, T extends Rows<K, unknown>> = Exclude<K, T[number][0]>;
/** The names more than one of rows `T` name, found row by row (tail-recursive, so a long table stays checkable). */
type Repeated<T, Seen extends string = never, Found extends string = never> = T extends readonly [
  readonly [infer Name extends string, unknown],
  ...infer Rest,
]
  ? Repeated<Rest, Seen | Name, Found | Extract<Name, Seen>>
  : Found;
/**
 * Nothing more when the rows name every member of `K` once; else an argument no caller has, naming the members left
 * out, or those named twice.
 */
type Unchecked<K extends string, T extends Rows<K, unknown>> = [Unnamed<K, T>] extends [never]
  ? [Repeated<T>] extends [never]
    ? []
    : [repeated: { readonly rowRepeatedFor: Repeated<T> }]
  : [unnamed: { readonly rowMissingFor: Unnamed<K, T> }];

/** Checks rows that name every member of `K` once, each with its `V`, and keeps them as written so their types stay exact. */
type RowsNamingEvery<K extends string, V> = <const T extends Rows<K, V>>(
  rows: T,
  ...unchecked: Unchecked<K, T>
) => T;

function namingEvery<K extends string, V>(): RowsNamingEvery<K, V> {
  return <const T extends Rows<K, V>>(rows: T, ..._unchecked: Unchecked<K, T>): T => rows;
}

/** The rows `namingEvery` checked, read by name. */
function readerOf<K extends string, V>(rows: Rows<K, V>): (name: K) => V {
  const byName = new Map<K, V>(rows);
  return (name: K): V => {
    const value = byName.get(name);
    if (value === undefined) {
      throw new Error(`no row names ${name}: the rows were not checked by namingEvery`);
    }
    return value;
  };
}

export { namingEvery, readerOf };
