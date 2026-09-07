/** Hash router. No dependency: the platform already routes on hashchange. */

export const ROUTES =
  /** @type {{id:string,path:string,label:string,tabs?:readonly string[],defaultTab?:string}[]} */ ([
    {
      id: "hierarchy",
      path: "/hierarchy",
      label: "Hierarchy",
    },
    {
      id: "knowledge",
      path: "/knowledge",
      label: "Knowledge",
      tabs: ["graph", "import"],
      defaultTab: "graph",
    },
    { id: "context", path: "/context", label: "Context inspector" },
    { id: "proposals", path: "/proposals", label: "Proposals" },
    {
      id: "share",
      path: "/share",
      label: "Files and notes",
      tabs: ["files", "notes"],
      defaultTab: "files",
    },
    {
      id: "devices",
      path: "/devices",
      label: "Devices",
      tabs: ["pair", "list"],
      defaultTab: "pair",
    },
    {
      id: "activity",
      path: "/activity",
      label: "Activity",
      tabs: ["audit", "sessions"],
      defaultTab: "audit",
    },
    { id: "setup", path: "/setup", label: "Setup" },
  ]);

export const HOME_ROUTE = "hierarchy";

/**
 * @param {string} hash
 * @returns {{route:string, tab:string|null, param:string|null, params:string[]}}
 */
export function parse(hash) {
  const raw = String(hash ?? "").replace(/^#/, "");
  const [pathPart] = raw.split("?");
  const segs = (pathPart ?? "").split("/").filter(Boolean).map(decodeURIComponent);
  const id = segs[0] ?? HOME_ROUTE;
  const known = ROUTES.find((r) => r.id === id);
  if (!known) return { route: HOME_ROUTE, tab: null, param: null, params: [] };
  const rest = segs.slice(1);
  if (known.tabs) {
    const tab = rest[0] && known.tabs.includes(rest[0]) ? rest[0] : known.defaultTab;
    return { route: known.id, tab: tab ?? null, param: null, params: rest.slice(1) };
  }
  return { route: known.id, tab: null, param: rest[0] ?? null, params: rest };
}

/** @param {string} route @param {...string} rest */
export function href(route, ...rest) {
  const q = globalThis.location?.search ?? "";
  const tail = rest.filter(Boolean).map(encodeURIComponent).join("/");
  return `${q}#/${route}${tail ? `/${tail}` : ""}`;
}

/** @param {(state:{route:string,tab:string|null,param:string|null,params:string[]})=>void} onChange */
export function start(onChange) {
  const emit = () => onChange(parse(globalThis.location.hash));
  globalThis.addEventListener("hashchange", emit);
  if (!globalThis.location.hash) globalThis.location.replace(href(HOME_ROUTE));
  else emit();
  return () => globalThis.removeEventListener("hashchange", emit);
}
