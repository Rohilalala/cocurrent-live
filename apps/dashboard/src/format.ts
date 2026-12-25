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
