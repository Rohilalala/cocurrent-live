const DATE = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

const TIME = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });

export function day(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : DATE.format(d);
}

/** The time of day, with the date in front when it was not today. */
export function time(ms: number): string {
  const today = new Date(ms).toDateString() === new Date().toDateString();
  return today ? TIME.format(ms) : `${DATE.format(ms)}, ${TIME.format(ms)}`;
}

/** "1.2 GB": 1024-based, as the server counts its limit. */
export function storageSize(bytes: number): string {
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes / 1024;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit += 1;
  }
  return `${String(Math.round(n * 10) / 10)} ${units[unit] as string}`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

/**
 * A name someone else chose, inside a sentence that has to be a plain string (an accessible name,
 * a dialog title): isolated, so it cannot reorder the words around it. In markup, use <bdi>.
 */
export function isolate(name: string): string {
  return `\u2068${name}\u2069`;
}
