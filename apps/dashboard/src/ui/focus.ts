/** Where focus goes when the control that had it is gone: the nearest of these still on the page. */
const PLACES = "dialog, section, main";

/**
 * A keyboard or screen reader user keeps their place. A button disabled while it saves drops focus
 * to the page body, and so does a row that leaves a list; this gives focus back to the control once
 * it works again, or to the nearest surviving part of the page. A click moves focus on purpose, so
 * it forgets. Watched once for the whole app, not in every form and list.
 */
export function keepFocus(doc: Document = document): () => void {
  let held: HTMLElement | null = null;
  let around: HTMLElement[] = [];
  let waiting = false;
  const hold = (e: Event) => {
    held = e.target as HTMLElement;
    waiting = false;
    around = [];
    for (let el = held.parentElement; el !== null; el = el.parentElement) {
      if (el.matches(PLACES)) around.push(el);
    }
  };
  const forget = () => {
    held = null;
  };
  const check = () => {
    if (held === null) return;
    const lost = doc.activeElement === null || doc.activeElement === doc.body;
    if (held.isConnected) {
      if (held.matches(":disabled")) waiting = true;
      else if (waiting) {
        waiting = false;
        if (lost) held.focus();
      }
      return;
    }
    held = null;
    if (!lost) return;
    const usable = (el: HTMLElement) => el.isConnected && !el.matches("dialog:not([open])");
    const place =
      around.find(usable) ??
      doc.querySelector<HTMLElement>("dialog[open]") ??
      doc.getElementById("main");
    if (place === null) return;
    if (!place.hasAttribute("tabindex")) place.setAttribute("tabindex", "-1");
    place.focus({ preventScroll: true });
  };
  doc.addEventListener("focusin", hold);
  doc.addEventListener("pointerdown", forget, true);
  const watch = new MutationObserver(check);
  watch.observe(doc.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["disabled"],
  });
  return () => {
    watch.disconnect();
    doc.removeEventListener("focusin", hold);
    doc.removeEventListener("pointerdown", forget, true);
  };
}

/**
 * A new page under the same document: focus its heading, so it is announced and the keyboard
 * starts there. A page that already put the person in a field keeps them there.
 */
export function focusHeading(doc: Document = document): void {
  if (doc.activeElement?.matches("input, textarea, select") === true) return;
  const heading = doc.querySelector<HTMLElement>("main h1");
  if (heading === null) return;
  heading.tabIndex = -1;
  heading.focus();
}
