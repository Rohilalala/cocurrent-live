export type Theme = "system" | "light" | "dark";

/** "system" follows the operating system; the other two pin the palette (tokens.css). */
export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
}
