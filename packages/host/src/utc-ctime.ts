/*
 * A second after 1970 as C's ctime writes it in UTC, "Sat Nov 21 16:22:33 2026", which is what
 * `LC_ALL=C TZ=UTC ps -o lstart= -p <pid>` prints for a process's start on Linux and macOS alike: strftime's %c in the C
 * locale, "%a %b %e %H:%M:%S %Y", the day padded with a space. Each platform's start forms write their starts with it.
 */

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MS_PER_SECOND = 1000;
const FIELD_WIDTH = 2;

/** A clock field of two digits. */
function twoDigits(value: number): string {
  return String(value).padStart(FIELD_WIDTH, "0");
}

/** The second `seconds` after 1970 as C's ctime writes it in UTC, with no newline. */
export function utcCtimeOf(seconds: number): string {
  const date = new Date(seconds * MS_PER_SECOND);
  const day = String(date.getUTCDate()).padStart(FIELD_WIDTH, " ");
  const time = [date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()].map(twoDigits).join(":");
  return `${DAYS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${day} ${time} ${date.getUTCFullYear()}`;
}
