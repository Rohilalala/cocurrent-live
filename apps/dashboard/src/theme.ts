export type Theme = "system" | "light" | "dark";

let applied = 0;
/** How many themes were applied so far: a theme read sent before the latest one is out of date. */
export const themesApplied = (): number => applied;

/** "system" follows the operating system; the other two pin the palette (tokens.css). */
export function applyTheme(theme: Theme): void {
  applied += 1;
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
}
