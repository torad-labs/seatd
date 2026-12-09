/**
 * The schema `seatd.db` is at once this build's daemon has opened it: the number of migrations it carries, which it
 * records in `PRAGMA user_version`. A daemon refuses a database at a higher schema than its own, so a build is put in
 * place by `seatd upgrade` only over a database it can open, and `seatd version --json` names it as `result.schema`.
 * The daemon's migration list must have this many entries; its test holds the two equal.
 */
export const DATABASE_SCHEMA = 21;
