/**
 * Sign-in.
 *
 * The password goes to `POST /pilot/v1/auth/login` and nowhere else. No
 * credential is written to localStorage, sessionStorage, the URL, the DOM or a
 * log; the session is an HttpOnly cookie the server sets, which this code
 * cannot read by design. No account is embedded in this source.
 */
import { h, hf, hform } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { adoptSession } from "../lib/store.js";
import { errorBlock, field } from "./ui.js";
import { takeReturnPath } from "./return-path.js";

/** @param {() => void} onSignedIn */
export function renderLogin(onSignedIn) {
  const status = h("div", { class: "login__status", role: "alert", "aria-live": "assertive" });
  const submit = hf("button", {
    class: "btn btn--primary btn--block",
    type: "submit",
    text: "Sign in",
  });

  const form = hform({ class: "login__form", novalidate: "novalidate" }, [
    field({ label: "Username", name: "username", required: true, autocomplete: "username" }),
    field({
      label: "Password",
      name: "password",
      type: "password",
      required: true,
      autocomplete: "current-password",
    }),
    submit,
    status,
  ]);

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const data = new FormData(form);
    submit.disabled = true;
    status.replaceChildren(h("p", { class: "login__busy", text: "Signing in…" }));
    try {
      const info = await api.login(
        String(data.get("username") ?? ""),
        String(data.get("password") ?? ""),
      );
      adoptSession(info);
      status.replaceChildren();
      form.reset();
      const back = takeReturnPath();
      if (back) globalThis.location.hash = back;
      onSignedIn();
    } catch (err) {
      status.replaceChildren(errorBlock(err, "Sign-in failed"));
    } finally {
      submit.disabled = false;
    }
  });

  return h("div", { class: "login" }, [
    h("div", { class: "login__card" }, [
      h("div", { class: "login__brand" }, [
        h("span", { class: "brand__mark", "aria-hidden": "true", text: "Co" }),
        h("span", { class: "login__wordmark", text: "Cocurrent" }),
      ]),
      h("h1", { class: "login__title", text: "Sign in" }),
      h("p", {
        class: "login__lede",
        text: "Accounts are created by a Product Admin. There is no self-registration in this pilot.",
      }),
      form,
    ]),
  ]);
}
