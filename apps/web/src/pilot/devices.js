/**
 * Device pairing and revocation.
 *
 * The browser side of pairing handles exactly one secret-free value: the short
 * human `userCode`. The connector's `pollSecret` is never sent here, and the
 * device credential is never returned to the browser — `deviceCredential` on an
 * approval is a constant `null`, and the credential is issued to the connector
 * once, on its own next poll. Nothing in this file reads, stores or renders a
 * credential of any kind.
 */
import { ctl, h, hf, hform, icon } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { user } from "../lib/store.js";
import { asyncBlock, card, empty, errorBlock, when } from "./ui.js";
import { pill } from "../components.js";

function pairPane() {
  const status = h("div", { class: "pairing__status" });
  const input = hf("input", {
    class: "control control--code",
    name: "userCode",
    placeholder: "XXXX-XXXX",
    autocomplete: "off",
    spellcheck: "false",
    "aria-label": "Pairing code shown by your local connector",
    maxlength: "9",
  });
  const previewButton = hf("button", {
    class: "btn btn--primary",
    type: "submit",
    text: "Look up code",
  });

  const form = hform({ class: "pairing__form" }, [input, previewButton]);

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const code = input.value.trim().toUpperCase();
    previewButton.disabled = true;
    status.replaceChildren(h("p", { class: "formstatus__busy", text: "Looking up the code…" }));
    try {
      // Read-only. Approves nothing and records no audit event.
      const preview = await api.previewPairing(code);
      status.replaceChildren(confirmCard(preview, code));
    } catch (err) {
      status.replaceChildren(errorBlock(err, "That code could not be used"));
    } finally {
      previewButton.disabled = false;
    }
  });

  /** @param {import("@cocurrent/contracts").PilotDevicePairingPreview} preview */
  function confirmCard(preview, code) {
    const approve = hf("button", {
      class: "btn btn--primary",
      type: "button",
      text: "Approve this device",
    });
    const cancel = hf("button", {
      class: "btn",
      type: "button",
      text: "Cancel",
      onClick: () => status.replaceChildren(),
    });
    const result = h("div", { class: "formstatus", role: "status", "aria-live": "polite" });

    approve.addEventListener("click", async () => {
      approve.disabled = true;
      result.replaceChildren(h("span", { class: "formstatus__busy", text: "Approving…" }));
      try {
        const approved = await api.approvePairing(code);
        status.replaceChildren(
          h("div", { class: "notice notice--inline", role: "status" }, [
            icon("check"),
            h("div", { class: "notice__body" }, [
              h("strong", {
                text: `Approved "${approved.deviceName}" for ${approved.projectName}.`,
              }),
              h("span", {
                text: `Approved by ${approved.approvedByUsername} at ${when(approved.approvedAt)}. The device credential is issued to your local connector on its next poll and is never shown in this page.`,
              }),
            ]),
          ]),
        );
      } catch (err) {
        result.replaceChildren(errorBlock(err, "Not approved"));
      } finally {
        approve.disabled = false;
      }
    });

    return h("div", { class: "pairing__confirm" }, [
      h("h3", { class: "pairing__title", text: "Confirm this pairing" }),
      h("dl", { class: "deflist deflist--grid" }, [
        h("dt", { text: "Device" }),
        h("dd", { text: preview.deviceName }),
        h("dt", { text: "Project" }),
        h("dd", { text: preview.projectName }),
        h("dt", { text: "Organization" }),
        h("dd", { text: preview.organizationName }),
        h("dt", { text: "Code" }),
        h("dd", { class: "mono", text: preview.userCode }),
        h("dt", { text: "State" }),
        h("dd", { text: preview.state }),
        h("dt", { text: "Expires" }),
        h("dd", { text: when(preview.expiresAt) }),
      ]),
      h("p", {
        class: "pairing__warn",
        text: "Approving lets that device fetch the context you are authorized to receive, as you. Approve it only if you started this pairing yourself.",
      }),
      h("div", { class: "actionform__foot" }, [approve, cancel, result]),
    ]);
  }

  return card("Pair a device", [
    h("p", {
      class: "card__sub",
      text: "Your local connector prints a short code. Enter it here to see which device and project it refers to, then approve it. The code is submitted in the request body, never in the URL.",
    }),
    form,
    status,
  ]);
}

function devicesPane() {
  return asyncBlock({
    label: "Reading devices.",
    pollMs: 5000,
    load: () => api.devices(),
    render: (devices, reload) => {
      if (devices.length === 0) {
        return empty({
          title: "No devices",
          body: "Nothing is paired yet. Run your local connector, then approve the code it prints on the Pair tab.",
        });
      }
      return h(
        "ul",
        { class: "devicelist" },
        devices.map((device) => {
          const status = h("span", { class: "devicelist__status" });
          const revoke = h("button", {
            class: "btn btn--ghost",
            type: "button",
            text: "Revoke",
            disabled: device.revokedAt ? "disabled" : null,
            onClick: async (ev) => {
              ctl(ev).disabled = true;
              status.replaceChildren(h("span", { class: "formstatus__busy", text: "Revoking…" }));
              try {
                await api.revokeDevice(device.id);
                // The list is the server's answer, not ours.
                reload();
              } catch (err) {
                status.replaceChildren(errorBlock(err, "Not revoked"));
                ctl(ev).disabled = false;
              }
            },
          });
          return h("li", { class: "devicelist__item" }, [
            h("div", { class: "devicelist__head" }, [
              icon("terminal"),
              h("span", { class: "devicelist__name", text: device.name }),
              device.revokedAt ? pill("error", "Revoked") : pill("ok", "Active"),
              h("span", { class: "devicelist__meta", text: device.projectName }),
              device.revokedAt ? null : revoke,
            ]),
            h("dl", { class: "deflist deflist--grid" }, [
              h("dt", { text: "Owner" }),
              h("dd", {
                text: `${device.username}${device.userId === user()?.id ? " (you)" : ""}`,
              }),
              h("dt", { text: "Paired" }),
              h("dd", { text: when(device.createdAt) }),
              h("dt", { text: "Last seen" }),
              h("dd", {
                text: device.lastSeenAt ? when(device.lastSeenAt) : "no request recorded",
              }),
              device.revokedAt ? h("dt", { text: "Revoked" }) : null,
              device.revokedAt ? h("dd", { text: when(device.revokedAt) }) : null,
            ]),
            status,
          ]);
        }),
      );
    },
  });
}

/** @param {string|null} tab */
export function renderDevices(tab) {
  return {
    title: "Devices",
    lede: "Approve the local connector that will receive this project's context, and revoke one when it should stop.",
    body: tab === "list" ? devicesPane() : pairPane(),
  };
}

export const DEVICE_TABS = /** @type {[string,string][]} */ ([
  ["pair", "Pair a device"],
  ["list", "Your devices"],
]);
