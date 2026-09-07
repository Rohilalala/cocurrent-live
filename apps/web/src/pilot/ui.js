/**
 * View plumbing shared by the pilot dashboard screens.
 *
 * The rules encoded here, once, so no screen can drift from them:
 *  - a screen shows loading, then either server data or the server's own error;
 *  - an error is rendered with the code and requestId the server sent;
 *  - a failed refresh is labelled on screen, never left as silent stale data;
 *  - a mutation that the server refused never leaves an optimistic trace.
 */
import { h, hf, hform, icon } from "../lib/dom.js";
import { ApiError } from "../lib/api.js";
import { poll } from "../lib/store.js";

/** @type {(() => void)[]} */
let cleanups = [];

/** Register teardown for the current route. */
export function onCleanup(fn) {
  cleanups.push(fn);
}
/** Called by the router before rendering the next route. */
export function runCleanups() {
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {
      /* teardown must never break navigation */
    }
  }
}

/** @param {unknown} err */
export function errorMessage(err) {
  if (err instanceof ApiError) return err.message;
  return "Something went wrong in the dashboard.";
}

/**
 * Render an error exactly as the server stated it.
 * @param {unknown} err @param {string} [heading]
 */
export function errorBlock(err, heading) {
  const api = err instanceof ApiError ? err : null;
  if (api?.code === "ENDPOINT_UNAVAILABLE") {
    return h("div", { class: "emptystate", role: "status" }, [
      h("h3", { text: "Endpoint unavailable on this server" }),
      h("p", {
        text: "This server did not answer for this part of the API. Nothing is wrong with your account or your access. Why it is unavailable — not built yet, not enabled, or routed elsewhere — cannot be told apart from the response, so this screen does not guess.",
      }),
    ]);
  }
  const title =
    heading ??
    (api?.code === "FORBIDDEN"
      ? "Not permitted"
      : api?.code === "UNAUTHENTICATED"
        ? "Signed out"
        : api?.code === "NOT_FOUND"
          ? "Not found"
          : "Request failed");
  return h("div", { class: "emptystate emptystate--error", role: "alert" }, [
    h("h3", { text: title }),
    h("p", { text: errorMessage(err) }),
    api?.details?.length
      ? h(
          "ul",
          { class: "errorlist" },
          api.details.map((d) => h("li", { text: d })),
        )
      : null,
    api
      ? h("p", { class: "errormeta" }, [
          h("span", { class: "mono", text: api.code }),
          api.requestId ? h("span", { class: "mono", text: `request ${api.requestId}` }) : null,
        ])
      : null,
  ]);
}

export function loading(label = "Loading…") {
  return h("div", { class: "emptystate", role: "status", "aria-live": "polite" }, [
    h("h3", { text: "Loading" }),
    h("p", { text: label }),
  ]);
}

/** @param {{title:string, body:string, action?:Node|null}} spec */
export function empty(spec) {
  return h("div", { class: "emptystate", role: "status" }, [
    h("h3", { text: spec.title }),
    h("p", { text: spec.body }),
    spec.action ? h("div", { style: "margin-top:16px", text: "" }, [spec.action]) : null,
  ]);
}

/**
 * An asynchronous region.
 *
 * `reload()` refetches. A refetch that fails leaves the last good render in
 * place but stamps a visible "could not refresh" banner on it — never an
 * unlabelled stale screen.
 *
 * @template T
 * @param {{load:()=>Promise<T>, render:(value:T, reload:()=>void)=>Node,
 *          label?:string, pollMs?:number}} spec
 */
export function asyncBlock(spec) {
  const host = h("div", { class: "async" });
  const stale = h("div", { class: "notice notice--inline", role: "status", hidden: "hidden" }, [
    icon("alert"),
    h("div", { class: "notice__body" }, [h("strong", { text: "Could not refresh." })]),
  ]);
  const slot = h("div", {});
  host.append(stale, slot);

  let settled = false;
  let inFlight = false;

  const reload = async () => {
    if (inFlight) return;
    inFlight = true;
    if (!settled) slot.replaceChildren(loading(spec.label));
    try {
      const value = await spec.load();
      slot.replaceChildren(spec.render(value, () => void reload()));
      settled = true;
      stale.hidden = true;
    } catch (err) {
      if (settled) {
        stale.hidden = false;
        const label = stale.querySelector("strong");
        if (label) label.textContent = `Could not refresh — ${errorMessage(err)}`;
      } else {
        slot.replaceChildren(errorBlock(err));
      }
    } finally {
      inFlight = false;
    }
  };

  void reload();
  if (spec.pollMs) {
    // A background refresh replaces this whole block, which would throw away a
    // half-typed form and — worse — the error the server just returned. While
    // the user is working inside it, hold the refresh; the next tick after they
    // move on picks the new state up.
    const userIsWorkingHere = () => {
      const active = document.activeElement;
      return active !== null && active !== document.body && host.contains(active);
    };
    onCleanup(
      poll(() => {
        if (!userIsWorkingHere()) void reload();
      }, spec.pollMs),
    );
  }
  /** @type {any} */ (host).reload = () => void reload();
  return /** @type {HTMLElement & {reload:() => void}} */ (/** @type {any} */ (host));
}

/* form primitives -------------------------------------------------------- */

/**
 * @param {{label:string, name:string, type?:string, value?:string, required?:boolean,
 *          placeholder?:string, autocomplete?:string, hint?:string,
 *          options?:{value:string,label:string}[], disabled?:boolean}} spec
 */
export function field(spec) {
  const id = `f-${spec.name}-${Math.random().toString(36).slice(2, 8)}`;
  const control = spec.options
    ? hf(
        "select",
        { id, name: spec.name, class: "control", disabled: spec.disabled ? "disabled" : null },
        spec.options.map((o) =>
          h("option", { value: o.value, selected: o.value === spec.value ? "selected" : null }, [
            o.label,
          ]),
        ),
      )
    : hf("input", {
        id,
        name: spec.name,
        class: "control",
        type: spec.type ?? "text",
        value: spec.value ?? "",
        placeholder: spec.placeholder ?? "",
        autocomplete: spec.autocomplete ?? "off",
        required: spec.required ? "required" : null,
        disabled: spec.disabled ? "disabled" : null,
      });
  return h("label", { class: "formfield", for: id }, [
    h("span", { class: "formfield__label", text: spec.label }),
    control,
    spec.hint ? h("span", { class: "formfield__hint", text: spec.hint }) : null,
  ]);
}

/**
 * A form whose submit calls the server and reports exactly what came back.
 * On failure nothing in the surrounding view changes.
 *
 * @param {{title:string, fields:Node[], submitLabel:string,
 *          onSubmit:(values:Record<string,string>)=>Promise<string>,
 *          onDone?:()=>void, note?:string}} spec
 */
export function actionForm(spec) {
  const status = h("div", { class: "formstatus", role: "status", "aria-live": "polite" });
  const button = hf("button", {
    class: "btn btn--primary",
    type: "submit",
    text: spec.submitLabel,
  });
  const form = hform({ class: "actionform", novalidate: "novalidate" }, [
    h("h3", { class: "actionform__title", text: spec.title }),
    spec.note ? h("p", { class: "actionform__note", text: spec.note }) : null,
    h("div", { class: "actionform__grid" }, spec.fields),
    h("div", { class: "actionform__foot" }, [button, status]),
  ]);

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    button.disabled = true;
    status.replaceChildren(h("span", { class: "formstatus__busy", text: "Working…" }));
    /** @type {Record<string,string>} */
    const values = {};
    for (const [k, v] of new FormData(form).entries()) values[k] = String(v);
    try {
      const message = await spec.onSubmit(values);
      status.replaceChildren(h("span", { class: "formstatus__ok", text: message }));
      form.reset();
      spec.onDone?.();
    } catch (err) {
      status.replaceChildren(errorBlock(err));
    } finally {
      button.disabled = false;
    }
  });
  return form;
}

/** @param {string} iso */
export function when(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** @param {number} n */
export function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(2)} MiB`;
}

/** @param {import("@cocurrent/contracts").PilotAudience|null} audience */
export function audienceLabel(audience) {
  if (!audience) return "Private";
  if (audience.kind === "project") return "Whole project";
  return `Roles: ${audience.roleKeys.join(", ")}`;
}

/** @param {string} title @param {(Node|null|false)[]} children @param {Node|null} [action] */
export function card(title, children, action) {
  return h("section", { class: "card" }, [
    h("div", { class: "card__head" }, [
      h("h2", { class: "card__title", text: title }),
      action ?? null,
    ]),
    h("div", { class: "card__rows" }, children),
  ]);
}
