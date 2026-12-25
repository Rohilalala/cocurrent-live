import { ComputerIcon } from "@hugeicons/core-free-icons";
import { useCallback, useState } from "react";
import { api } from "../api.js";
import { MANY_DEVICES, STALE_AFTER_DAYS, labelDevices, type DeviceLabel } from "../devices.js";
import { day, isolate } from "../format.js";
import { PageHead } from "../shell/Header.js";
import type { Device, ProjectMember } from "../types.js";
import { useAction, useApi } from "../useApi.js";
import { Dialog } from "../ui/Dialog.js";
import { Link } from "../ui/Link.js";
import { Empty, ErrorState, FormError, Loading } from "../ui/States.js";

const LABEL: Record<DeviceLabel, string> = {
  never_used: "Never used",
  stale: `Unused ${String(STALE_AFTER_DAYS)}+ days`,
  owner_removed: "Owner removed",
  many_devices: `Owner has ${String(MANY_DEVICES)}+`,
};

/**
 * The project's paired devices: the credentials its sessions act with. The server decides which
 * devices it returns and who may revoke them; the page adds no rule of its own. Labels only point
 * out devices worth revoking.
 */
export function Devices({ projectId }: { projectId: string }) {
  const devices = useApi<Device[]>("/devices");
  const members = useApi<ProjectMember[]>(`/projects/${projectId}/members`);
  const [revoking, setRevoking] = useState<Device | null>(null);
  const failed = devices.state === "error" ? devices : members.state === "error" ? members : null;
  return (
    <>
      <PageHead
        title="Devices"
        description="Paired devices act for their owner in this project's sessions. You see your own; PMs see everyone's."
        actions={
          <Link className="btn-dark caps" to={{ name: "pairDevice" }}>
            Pair a device
          </Link>
        }
      />
      <div className="page-body">
        {failed !== null ? (
          <ErrorState error={failed.error} onRetry={failed.reload} />
        ) : devices.state === "ready" && members.state === "ready" ? (
          <DeviceTable
            rows={labelDevices(projectId, devices.data, members.data, new Date())}
            members={members.data}
            onRevoke={setRevoking}
          />
        ) : (
          <Loading />
        )}
      </div>
      {revoking !== null && (
        <Revoke device={revoking} onClose={() => setRevoking(null)} onDone={devices.reload} />
      )}
    </>
  );
}

/** One row per live device, its labels in words, and a Revoke button on each. */
export function DeviceTable({
  rows,
  members,
  onRevoke,
}: {
  rows: readonly { device: Device; labels: readonly DeviceLabel[] }[];
  members: readonly ProjectMember[];
  onRevoke: (device: Device) => void;
}) {
  if (rows.length === 0) {
    return (
      <div className="card">
        <Empty icon={ComputerIcon} title="No paired devices">
          A device appears here after you run <span className="mono">cocurrent-pilot pair</span> and
          approve its code under Pair a device.
        </Empty>
      </div>
    );
  }
  return (
    <section className="card scroll-x" tabIndex={0} aria-label="Paired devices">
      <table className="diff devices">
        <thead>
          <tr>
            <th scope="col">Device</th>
            <th scope="col">Owner</th>
            <th scope="col">Paired</th>
            <th scope="col">Last used</th>
            <th scope="col">Needs attention</th>
            <th scope="col">
              <span className="visually-hidden">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ device: d, labels }) => {
            const owner = members.find((m) => m.userId === d.userId)?.displayName ?? d.username;
            return (
              <tr key={d.id}>
                <th scope="row">
                  <bdi>{d.name}</bdi>
                </th>
                <td>{owner}</td>
                <td>{day(d.createdAt)}</td>
                <td>{d.lastSeenAt === null ? "Never" : day(d.lastSeenAt)}</td>
                <td>
                  {labels.length === 0 ? (
                    <span className="muted">None</span>
                  ) : (
                    labels.map((l) => (
                      <span key={l} className={l === "owner_removed" ? "tag danger" : "tag"}>
                        {LABEL[l]}
                      </span>
                    ))
                  )}
                </td>
                <td>
                  <button
                    className="btn-line caps"
                    aria-label={`Revoke ${isolate(d.name)}, ${owner}`}
                    onClick={() => onRevoke(d)}
                  >
                    Revoke
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

/**
 * After a revoke attempt: on success the dialog says so and the list reloads. `useAction` answers
 * undefined when the request failed; the dialog then keeps asking and shows the error.
 */
export async function finishRevoke(
  attempt: Promise<unknown>,
  setDone: (done: boolean) => void,
  onDone: () => void,
): Promise<void> {
  if ((await attempt) === undefined) return;
  setDone(true);
  onDone();
}

/**
 * Confirm, then revoke. The dialog stays open to say it worked, so focus is not lost when the
 * revoked row leaves the table under it.
 */
function Revoke({
  device,
  onClose,
  onDone,
}: {
  device: Device;
  onClose: () => void;
  onDone: () => void;
}) {
  const [done, setDone] = useState(false);
  const revoke = useAction(
    useCallback(
      () => api(`/devices/${device.id}/revoke`, { method: "POST", body: {} }),
      [device.id],
    ),
  );
  return (
    <Dialog open title={`Revoke ${isolate(device.name)}`} onClose={onClose}>
      {done ? (
        <div className="stack">
          <p className="notice" role="status">
            <bdi>{device.name}</bdi> is revoked.
          </p>
          <div className="modal-actions">
            <button className="btn-dark caps" type="button" autoFocus onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      ) : (
        <div className="stack">
          <p className="hint">
            Sessions using <bdi>{device.name}</bdi> stop working in this project at once. This can't
            be undone: its owner pairs the device again to keep working.
          </p>
          <FormError error={revoke.error} />
          <div className="modal-actions">
            <button className="btn-line caps" type="button" onClick={onClose}>
              Keep
            </button>
            <button
              className="btn-dark caps danger"
              disabled={revoke.busy}
              onClick={() => void finishRevoke(revoke.run(), setDone, onDone)}
            >
              Revoke device
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
