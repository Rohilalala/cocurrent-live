import {
  CheckmarkBadge01Icon,
  Comment01Icon,
  ComputerIcon,
  DashboardSpeed02Icon,
  FileEditIcon,
  Folder01Icon,
  GitPullRequestIcon,
  HierarchySquare01Icon,
  Search01Icon,
  Settings01Icon,
  Settings02Icon,
  Share08Icon,
  UserGroupIcon,
  UserMultiple02Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api.js";
import { COLLECTIONS, collectionMeta } from "../collections.js";
import { navigate, type Route } from "../router.js";
import { useMe } from "../session.js";
import type { SearchHit } from "../types.js";
import { Icon, type IconSvgElement } from "../ui/Icon.js";
import { useAction } from "../useApi.js";

const OPEN = "cocurrent:palette";

/** Opens the palette from anywhere (the header's ⌘K button). */
export function openPalette(): void {
  window.dispatchEvent(new Event(OPEN));
}

interface Option {
  readonly group: string;
  readonly label: string;
  readonly sub?: string;
  readonly icon: IconSvgElement;
  readonly to: Route;
}

const matches = (text: string, q: string) => text.toLowerCase().includes(q.toLowerCase());

/**
 * Records and threads of this project matching `q`. A stale answer for another query or project is
 * never shown, and only the newest search's reply lands (useAction), so an older one can't
 * overwrite a newer one's.
 */
export function useRecordSearch(projectId: string | null, q: string): readonly SearchHit[] {
  const [hits, setHits] = useState<{ key: string; hits: readonly SearchHit[] }>({
    key: "",
    hits: [],
  });
  const key = `${projectId ?? ""}\n${q.trim()}`;
  const search = useAction(
    useCallback(
      (pid: string, query: string) =>
        api<{ hits: SearchHit[] }>(`/projects/${pid}/search?q=${encodeURIComponent(query)}`),
      [],
    ),
  ).run;
  useEffect(() => {
    const query = q.trim();
    if (projectId === null || query.length < 2) return;
    const timer = setTimeout(() => {
      void search(projectId, query).then((r) => r !== undefined && setHits({ key, hits: r.hits }));
    }, 200);
    return () => clearTimeout(timer);
  }, [projectId, q, key, search]);
  return hits.key === key ? hits.hits : [];
}

/**
 * ⌘K: pages of this project, other projects, and approved records matching the query. App passes
 * `projectId` only when the caller is a member of the project (`project.role !== null`, the
 * sidebar's condition for its project pages), so every page listed here is one they can open.
 */
export function CommandPalette({ projectId }: { projectId: string | null }) {
  const me = useMe();
  const dialog = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const hits = useRecordSearch(projectId, q);

  useEffect(() => {
    const open = () => {
      const d = dialog.current;
      if (d === null || d.open) return;
      setQ("");
      setActive(0);
      d.showModal();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (dialog.current?.open === true) dialog.current.close();
        else open();
      }
    };
    window.addEventListener(OPEN, open);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener(OPEN, open);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const options = useMemo<Option[]>(() => {
    const out: Option[] = [];
    if (projectId !== null) {
      const pages: Option[] = [
        {
          group: "Pages",
          label: "Overview",
          icon: DashboardSpeed02Icon,
          to: { name: "overview", projectId },
        },
        ...COLLECTIONS.map((c) => ({
          group: "Pages",
          label: c.title,
          icon: c.icon,
          to: { name: "collection", projectId, key: c.key } as Route,
        })),
        { group: "Pages", label: "Drafts", icon: FileEditIcon, to: { name: "drafts", projectId } },
        {
          group: "Pages",
          label: "Review",
          icon: GitPullRequestIcon,
          to: { name: "reviews", projectId },
        },
        {
          group: "Pages",
          label: "Rooms",
          icon: UserMultiple02Icon,
          to: { name: "rooms", projectId },
        },
        {
          group: "Pages",
          label: "Checks",
          icon: CheckmarkBadge01Icon,
          to: { name: "checks", projectId },
        },
        {
          group: "Pages",
          label: "Threads",
          icon: Comment01Icon,
          to: { name: "threads", projectId },
        },
        {
          group: "Pages",
          label: "Shared",
          icon: Share08Icon,
          to: { name: "shares", projectId },
        },
        {
          group: "Pages",
          label: "Members",
          icon: UserGroupIcon,
          to: { name: "members", projectId },
        },
        {
          group: "Pages",
          label: "Devices",
          icon: ComputerIcon,
          to: { name: "devices", projectId },
        },
        {
          group: "Pages",
          label: "Project settings",
          icon: Settings02Icon,
          to: { name: "projectSettings", projectId },
        },
      ];
      out.push(...pages.filter((o) => matches(o.label, q)));
    }
    for (const company of me.companies) {
      const companyPages: Option[] = [
        {
          group: "Company",
          label: "People and teams",
          sub: company.name,
          icon: HierarchySquare01Icon,
          to: { name: "people", companyId: company.id },
        },
        {
          group: "Company",
          label: "Company settings",
          sub: company.name,
          icon: Settings01Icon,
          to: { name: "companySettings", companyId: company.id },
        },
      ];
      out.push(...companyPages.filter((o) => matches(`${o.label} ${company.name}`, q)));
    }
    if (matches("Your settings", q)) {
      out.push({
        group: "Account",
        label: "Your settings",
        icon: Settings02Icon,
        to: { name: "mySettings" },
      });
    }
    for (const company of me.companies) {
      for (const p of company.projects) {
        if (p.role === null || p.id === projectId) continue;
        if (matches(`${p.name} ${company.name}`, q)) {
          out.push({
            group: "Projects",
            label: p.name,
            sub: company.name,
            icon: Folder01Icon,
            to: { name: "overview", projectId: p.id },
          });
        }
      }
    }
    if (projectId !== null) {
      for (const h of hits) {
        if (h.type === "thread") {
          out.push({
            group: "Threads",
            label: h.title,
            sub: "Conversation",
            icon: Comment01Icon,
            to: { name: "thread", projectId, threadId: h.id },
          });
          continue;
        }
        out.push({
          group: "Approved records",
          label: h.title,
          sub: collectionMeta(h.collection)?.title ?? h.collection,
          icon: collectionMeta(h.collection)?.icon ?? Search01Icon,
          to: { name: "record", projectId, recordId: h.id },
        });
      }
    }
    return out;
  }, [projectId, q, me.companies, hits]);

  const go = (o: Option | undefined) => {
    if (o === undefined) return;
    dialog.current?.close();
    navigate(o.to);
  };
  const current = Math.min(active, Math.max(options.length - 1, 0));

  // The arrow keys move the choice past the bottom of the list; the list follows it.
  useEffect(() => {
    document.getElementById(`palette-opt-${String(current)}`)?.scrollIntoView({ block: "nearest" });
  }, [current]);

  return (
    <dialog
      ref={dialog}
      className="palette"
      aria-label="Go to or search"
      onClick={(e) => e.target === dialog.current && dialog.current.close()}
    >
      <div className="search">
        <Icon icon={Search01Icon} size={18} />
        <input
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-results"
          aria-activedescendant={options.length > 0 ? `palette-opt-${String(current)}` : undefined}
          aria-label="Search pages, projects and approved records"
          placeholder={
            projectId === null ? "Go to a project" : "Search pages, projects and approved records"
          }
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((i) => Math.min(i + 1, options.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((i) => Math.max(i - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              go(options[current]);
            }
          }}
        />
      </div>
      {/* A listbox holds only options, so "nothing" is said beside it, and announced. */}
      <div role="status">
        {options.length === 0 && <p className="empty">Nothing matches “{q}”.</p>}
      </div>
      <ul id="palette-results" className="results" role="listbox" aria-label="Results">
        {options.map((o, i) => (
          <li key={`${o.group}-${String(i)}`} role="presentation">
            {(i === 0 || options[i - 1]?.group !== o.group) && (
              <div className="group caps">{o.group}</div>
            )}
            <button
              id={`palette-opt-${String(i)}`}
              role="option"
              aria-selected={i === current}
              tabIndex={-1}
              className="option"
              onMouseMove={() => setActive(i)}
              onClick={() => go(o)}
            >
              <span className="ic">
                <Icon icon={o.icon} size={16} />
              </span>
              {o.label}
              {o.sub !== undefined && <span className="sub">{o.sub}</span>}
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  );
}
