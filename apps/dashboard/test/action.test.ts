import { act, createElement, type ReactElement } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, newSession } from "../src/api.js";
import { RecordEditor } from "../src/pages/Draft.js";
import { Decide } from "../src/pages/Review.js";
import { NewRoom } from "../src/pages/Rooms.js";
import { navigate } from "../src/router.js";
import { sessionControl } from "../src/session.js";
import { actionControl, useAction, type ActionState } from "../src/useApi.js";
import { mount } from "./mount.js";

const captured = vi.hoisted(() => ({
  form: null as ReactElement<{ onSubmit: (e: unknown) => Promise<void> }> | null,
}));
// The dialog renders nothing here; its form is kept so the test can submit it.
vi.mock("../src/ui/Dialog.js", () => ({
  Dialog: ({ children }: { children: ReactElement<{ onSubmit: () => Promise<void> }> }) => {
    captured.form = children;
    return null;
  },
}));
vi.mock("../src/router.js", async (original) => ({
  ...(await original<typeof import("../src/router.js")>()),
  navigate: vi.fn(),
}));

afterEach(() => vi.unstubAllGlobals());

/** A run the test settles when it chooses. */
function held<R>() {
  let resolve!: (r: R) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<R>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function control() {
  const states: ActionState[] = [];
  const runs: ReturnType<typeof held<string>>[] = [];
  const page = { path: "/p/p" };
  const actions = actionControl(
    (s) => states.push(s),
    () => page.path,
  );
  const c = {
    run: (_what: string) =>
      actions.run(() => {
        const h = held<string>();
        runs.push(h);
        return h.promise;
      }),
  };
  return { c, states, runs, page, last: () => states.at(-1) };
}

const FAILED = new ApiError("INTERNAL", "", 500);
const REFUSED = new ApiError("FORBIDDEN", "", 403);

describe("an action's result lands only for its newest run, and never after the page is gone", () => {
  test("one run: busy, then its result; a failure shows its error and resolves undefined", async () => {
    const { c, runs, last } = control();
    const first = c.run("a");
    expect(last()).toEqual({ busy: true, error: null });
    runs[0]?.resolve("done");
    await expect(first).resolves.toBe("done");
    expect(last()).toEqual({ busy: false, error: null });
    const second = c.run("b");
    runs[1]?.reject(FAILED);
    await expect(second).resolves.toBeUndefined();
    expect(last()).toEqual({ busy: false, error: FAILED });
    void c.run("try again");
    expect(last()).toEqual({ busy: true, error: null });
  });

  test("an older run that succeeds after a newer one started resolves undefined and changes nothing", async () => {
    const { c, runs, states, last } = control();
    const older = c.run("retire a");
    const newer = c.run("retire b");
    runs[1]?.resolve("view after b");
    await expect(newer).resolves.toBe("view after b");
    const seen = states.length;
    runs[0]?.resolve("view after a");
    await expect(older).resolves.toBeUndefined();
    expect(states.length).toBe(seen);
    expect(last()).toEqual({ busy: false, error: null });
  });

  test("an older run's refusal is shown, busy stays on for the newer run, and its success keeps the refusal", async () => {
    const { c, runs, last } = control();
    const older = c.run("drag team a");
    const newer = c.run("drag person c");
    runs[0]?.reject(REFUSED);
    await expect(older).resolves.toBeUndefined();
    expect(last()).toEqual({ busy: true, error: REFUSED });
    runs[1]?.resolve("moved c");
    await expect(newer).resolves.toBe("moved c");
    expect(last()).toEqual({ busy: false, error: REFUSED });
  });

  test("an older run's success reaches its caller when the newer run failed or is still out", async () => {
    const { c, runs, last } = control();
    const a = c.run("drag team a");
    const b = c.run("drag person c");
    runs[1]?.reject(REFUSED);
    await b;
    runs[0]?.resolve("moved a");
    await expect(a).resolves.toBe("moved a");
    expect(last()).toEqual({ busy: false, error: REFUSED });
    const d = c.run("drag team d");
    const e = c.run("drag team e");
    runs[2]?.resolve("moved d");
    await expect(d).resolves.toBe("moved d");
    expect(last()).toEqual({ busy: true, error: null });
    runs[3]?.resolve("moved e");
    await expect(e).resolves.toBe("moved e");
  });

  test("three runs out at once: the first success landing doesn't drop the second's", async () => {
    const { c, runs } = control();
    const one = c.run("move a");
    const two = c.run("move b");
    const three = c.run("move c");
    runs[0]?.resolve("moved a");
    await expect(one).resolves.toBe("moved a");
    runs[1]?.resolve("moved b");
    await expect(two).resolves.toBe("moved b");
    runs[2]?.resolve("moved c");
    await expect(three).resolves.toBe("moved c");
  });

  test("a run started before the sign-in changed resolves undefined and shows nothing", async () => {
    vi.stubGlobal("document", { documentElement: { dataset: {} } });
    vi.stubGlobal("window", { location: { pathname: "/p/p/rooms" } });
    for (const change of [newSession, sessionControl(() => undefined).signedOut]) {
      const states: ActionState[] = [];
      const reply = held<string>();
      const pending = actionControl((s) => states.push(s)).run(() => reply.promise);
      change();
      reply.resolve("user A's new room");
      await expect(pending).resolves.toBeUndefined();
      expect(states).toHaveLength(1);
    }
  });

  test("a run that finishes after the person left the page resolves undefined and shows nothing", async () => {
    for (const settle of ["resolve", "reject"] as const) {
      const { c, runs, states, page } = control();
      const pending = c.run("create");
      page.path = "/p/p/rooms";
      const seen = states.length;
      if (settle === "resolve") runs[0]?.resolve("made");
      else runs[0]?.reject(FAILED);
      await expect(pending).resolves.toBeUndefined();
      expect([settle, states.length]).toEqual([settle, seen]);
    }
  });

  test("search: the reply for an older query never replaces the newer query's results", async () => {
    const { c, runs } = control();
    const ab = c.run("ab");
    const abc = c.run("abc");
    runs[1]?.resolve("hits for abc");
    runs[0]?.resolve("hits for ab");
    await expect(abc).resolves.toBe("hits for abc");
    await expect(ab).resolves.toBeUndefined();
  });
});

describe("a dialog closed while its action runs: the page that is still there gets the result", () => {
  let run: () => Promise<string | undefined>;
  function Opener({ work }: { work: () => Promise<string> }) {
    run = useAction(work).run;
    return null;
  }

  test("useAction: closing doesn't drop the result; leaving the page does", async () => {
    for (const leave of [false, true]) {
      const reply = held<string>();
      const view = await mount(createElement(Opener, { work: () => reply.promise }));
      let result: Promise<string | undefined> | undefined;
      await act(async () => {
        result = run();
      });
      await view.unmount();
      if (leave) window.location.pathname = "/p/p/rooms";
      reply.resolve("saved");
      await expect(result).resolves.toBe(leave ? undefined : "saved");
    }
  });

  /** Holds the next request until `answer` is called. */
  function serve() {
    const reply = held<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => reply.promise),
    );
    return (status: number, body: unknown) =>
      reply.resolve(new Response(JSON.stringify(body), { status }));
  }

  /** Submits the dialog's form, closes the dialog, then lets the server answer. */
  async function submitThenClose(
    dialog: ReactElement,
    status: number,
    body: unknown,
  ): Promise<void> {
    const answer = serve();
    const view = await mount(dialog);
    let submitted: Promise<void> | undefined;
    await act(async () => {
      submitted = captured.form?.props.onSubmit({ preventDefault: () => undefined });
    });
    await view.unmount();
    answer(status, body);
    await submitted;
  }

  test("Draft: a record saved after its editor closed still updates the page", async () => {
    const onSaved = vi.fn();
    const node = {
      id: "t.a",
      kind: "task",
      title: "B",
      description: "",
      sourceRefs: [],
      paths: [],
      tags: [],
      priority: "should",
      verification: "manual",
      details: { contractText: "", checkProfileId: "", acceptanceText: "" },
    };
    await submitThenClose(
      createElement(RecordEditor, {
        path: "/projects/p/drafts/d",
        editing: { node: node as never, edges: [], isNew: false },
        nodes: [],
        sources: [],
        canRequirements: true,
        version: 1,
        reread: async () => ({}) as never,
        onClose: () => undefined,
        onSaved,
      }),
      200,
      { ok: true, data: { title: "saved as B" } },
    );
    expect(onSaved).toHaveBeenCalledWith({ title: "saved as B" });
  });

  test("Review: a decision made after its dialog closed still re-reads the page", async () => {
    const onDone = vi.fn();
    const proposal = { id: "pr", proposalDigest: "d".repeat(64), currentRevision: 3 };
    await submitThenClose(
      createElement(Decide, {
        verb: "approve",
        projectId: "p",
        review: { proposal } as never,
        onClose: () => undefined,
        onDone,
        onStale: () => undefined,
      }),
      200,
      { ok: true, data: {} },
    );
    expect(onDone).toHaveBeenCalled();
  });

  test("Rooms: a room created after its dialog closed is still opened", async () => {
    await submitThenClose(
      createElement(NewRoom, { projectId: "p", onClose: () => undefined }),
      200,
      {
        ok: true,
        data: { id: "r9" },
      },
    );
    expect(navigate).toHaveBeenCalledWith({ name: "room", projectId: "p", roomId: "r9" });
  });
});
