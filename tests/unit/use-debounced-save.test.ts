import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSaveQueue, type SaveContext, type SaveFailure, type SaveState } from "@/lib/use-debounced-save";

// The save queue behind /sell, without React. A tiny screen and server stand in for the wizard: the
// form holds one text, the server acknowledges a text and a version, and `pending()` compares the
// two, exactly as the wizard compares its form with the draft the server last returned.

type Sent = { value: string; version: number; ctx: SaveContext; keepalive: boolean; resolve: () => void; reject: (error: unknown) => void };

function setup(options: { online?: () => boolean } = {}) {
  const screen = { form: "start", acked: "start", version: 1 };
  const sent: Sent[] = [];
  const states: SaveState[] = [];
  const request = (ctx: SaveContext, keepalive: boolean) =>
    new Promise<void>((resolve, reject) => {
      const value = screen.form;
      const version = screen.version;
      sent.push({
        value,
        version,
        ctx,
        keepalive,
        resolve: () => {
          // Only a result from the current generation is written into the screen, as in the wizard.
          if (ctx.generation === queue.generation()) {
            screen.acked = value;
            screen.version = version + 1;
          }
          resolve();
        },
        reject,
      });
    });
  const onConflict = vi.fn(async (_ctx: SaveContext) => {
    // The other screen's version: its text, and one version on.
    screen.acked = conflictText.value;
    screen.version += 1;
    screen.form = conflictText.keep ?? conflictText.value;
  });
  const conflictText: { value: string; keep?: string } = { value: "other" };
  const queue = createSaveQueue({
    delayMs: 1500,
    pauseMs: 60_000,
    pending: () => screen.form !== screen.acked,
    save: (ctx) => request(ctx, false),
    onConflict,
    onState: (state) => states.push(state),
    classify: (error): SaveFailure => {
      const status = (error as { status?: number })?.status;
      return status === 409 ? "conflict" : status === 0 ? "offline" : status === 429 ? "paused" : status === 403 ? "stopped" : "error";
    },
    isOnline: options.online ?? (() => true),
  });
  const type = (text: string) => {
    screen.form = text;
    queue.changed();
  };
  return { queue, screen, sent, states, onConflict, conflictText, type, request, last: () => states[states.length - 1] };
}

/** Lets the promise callbacks inside the queue run. */
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("save queue", () => {
  it("debounces to one save per pause", async () => {
    const t = setup();
    t.type("a");
    await vi.advanceTimersByTimeAsync(1000);
    t.type("ab");
    await vi.advanceTimersByTimeAsync(1000);
    t.type("abc");
    await vi.advanceTimersByTimeAsync(1499);
    expect(t.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sent.map((s) => s.value)).toEqual(["abc"]);
    expect(t.last()).toBe("saving");
    t.sent[0]!.resolve();
    await settle();
    expect(t.last()).toBe("saved");
    expect(t.screen).toMatchObject({ acked: "abc", version: 2 });
  });

  it("keeps one request in flight and sends the newest text against the version the first one made", async () => {
    const t = setup();
    t.type("one");
    await vi.advanceTimersByTimeAsync(1500);
    t.type("one two");
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.sent).toHaveLength(1);
    t.sent[0]!.resolve();
    await settle();
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]).toMatchObject({ value: "one two", version: 2 });
    // The first answer does not claim "saved" while newer text is still going.
    expect(t.states.slice(-1)[0]).toBe("saving");
    t.sent[1]!.resolve();
    await settle();
    expect(t.last()).toBe("saved");
  });

  it("cancels a stale request: a result from before the form was replaced never reaches the screen", async () => {
    const t = setup();
    t.type("old");
    await vi.advanceTimersByTimeAsync(1500);
    t.queue.invalidate();
    t.sent[0]!.resolve();
    await settle();
    expect(t.screen).toMatchObject({ acked: "start", version: 1 });
    expect(t.last()).not.toBe("saved");
  });

  it("calls onConflict on 409, merges inside the queue, then saves the kept text", async () => {
    const t = setup();
    // Another screen saved "other"; this screen is typing "mine" in the same field.
    t.conflictText.keep = "mine";
    t.type("mine");
    await vi.advanceTimersByTimeAsync(1500);
    t.sent[0]!.reject({ status: 409 });
    await settle();
    expect(t.onConflict).toHaveBeenCalledTimes(1);
    expect(t.screen).toMatchObject({ acked: "other", version: 2, form: "mine" });
    // The kept text differs from the server's: it is scheduled without any new key press.
    expect(t.last()).toBe("idle");
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.sent[1]).toMatchObject({ value: "mine", version: 2 });
    t.sent[1]!.resolve();
    await settle();
    expect(t.last()).toBe("saved");
  });

  it("never claims Saved over a different server value (autosave A, Save and continue B, back to A)", async () => {
    const t = setup();
    t.type("A");
    await vi.advanceTimersByTimeAsync(1500);
    t.sent[0]!.resolve();
    await settle();
    expect(t.screen.acked).toBe("A");
    t.type("B");
    const manual = t.queue.run(async (ctx) => {
      // Save and continue writes B.
      await t.request(ctx, false);
      return true;
    });
    await settle();
    // Nothing else was pending apart from B, so the flush sent B through the queue first.
    t.sent[t.sent.length - 1]!.resolve();
    await settle();
    t.sent[t.sent.length - 1]?.resolve();
    await settle();
    expect(await manual).toMatchObject({ ok: true });
    expect(t.screen.acked).toBe("B");
    t.type("A");
    await vi.advanceTimersByTimeAsync(1500);
    const last = t.sent[t.sent.length - 1]!;
    expect(last.value).toBe("A");
    expect(t.last()).toBe("saving");
    last.resolve();
    await settle();
    expect(t.screen.acked).toBe("A");
    expect(t.last()).toBe("saved");
  });

  it("does not send a Save and continue asked for before a conflict replaced the form", async () => {
    const t = setup();
    t.type("mine");
    await vi.advanceTimersByTimeAsync(1500);
    const task = vi.fn(async () => true);
    const manual = t.queue.run(task);
    t.sent[0]!.reject({ status: 409 });
    await settle();
    expect(await manual).toEqual({ ok: false });
    expect(task).not.toHaveBeenCalled();
  });

  it("waits for a slow conflict read before anything else is sent", async () => {
    const t = setup();
    let release!: () => void;
    t.onConflict.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      t.screen.acked = "other";
      t.screen.version += 1;
      t.screen.form = "other";
    });
    t.type("mine");
    await vi.advanceTimersByTimeAsync(1500);
    t.sent[0]!.reject({ status: 409 });
    await settle();
    const manual = t.queue.run(async (ctx) => {
      await t.request(ctx, false);
      return true;
    });
    await settle();
    expect(t.sent).toHaveLength(1);
    release();
    await settle();
    // The Save and continue was asked for while the form was being replaced: it is not sent.
    expect(await manual).toEqual({ ok: false });
    expect(t.sent).toHaveLength(1);
  });

  it("waits while offline and tries again once back online", async () => {
    let online = false;
    const t = setup({ online: () => online });
    t.type("offline text");
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.sent).toHaveLength(0);
    expect(t.last()).toBe("offline");
    online = true;
    t.queue.retry();
    await settle();
    expect(t.sent).toHaveLength(1);
  });

  it("shows an error that is not a conflict and does not retry by itself", async () => {
    const t = setup();
    t.type("x");
    await vi.advanceTimersByTimeAsync(1500);
    t.sent[0]!.reject({ status: 500 });
    await settle();
    expect(t.last()).toBe("error");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent).toHaveLength(1);
  });

  it("pauses after too many saves, counting only requests that were sent, and resumes after the wait", async () => {
    const t = setup();
    t.type("x");
    await vi.advanceTimersByTimeAsync(1500);
    t.sent[0]!.reject({ status: 429 });
    await settle();
    expect(t.last()).toBe("paused");
    t.type("xy");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(t.sent).toHaveLength(1);
    // A Save and continue still goes through while saving as you type is paused.
    const manual = t.queue.run(async () => "manual");
    await settle();
    expect(await manual).toEqual({ ok: true, value: "manual" });
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(t.sent.map((s) => s.value)).toEqual(["x", "xy"]);
  });

  it("sends nothing for a pause in which nothing differs from the server", async () => {
    const t = setup();
    t.type("x");
    t.type("start");
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.sent).toHaveLength(0);
    expect(t.last()).not.toBe("saved");
  });

  it("holds later work behind a final save even when a previous save was active", async () => {
    const t = setup();
    t.type("first");
    await vi.advanceTimersByTimeAsync(1500);
    t.type("second");
    t.queue.final(ctx => t.request(ctx, true));
    t.sent[0]!.resolve();
    await settle();
    t.type("third");
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.sent.map(item => item.value)).toEqual(["first", "second"]);
    t.sent[1]!.resolve();
    await settle();
    expect(t.sent.at(-1)?.value).toBe("third");
  });

  it("sends a final save at once when the page is hidden, even with a request in flight", async () => {
    const t = setup();
    t.type("first");
    await vi.advanceTimersByTimeAsync(1500);
    t.type("first and more");
    t.queue.final((ctx) => t.request(ctx, true));
    // Sent synchronously, so it leaves before the page goes.
    expect(t.sent.map((s) => [s.value, s.keepalive])).toEqual([
      ["first", false],
      ["first and more", true],
    ]);
    // Nothing waits for a timer any more.
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.sent).toHaveLength(2);
  });

  it("stops: no further request and no state change after stop", async () => {
    const t = setup();
    t.type("x");
    await vi.advanceTimersByTimeAsync(1500);
    t.queue.stop();
    expect(t.sent[0]!.ctx.signal.aborted).toBe(true);
    const before = t.states.length;
    t.type("y");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.sent).toHaveLength(1);
    expect(await t.queue.run(async () => true)).toEqual({ ok: false });
    expect(t.states.length).toBe(before);
  });

  it("stops when the save says the account changed", async () => {
    const t = setup();
    t.type("x");
    await vi.advanceTimersByTimeAsync(1500);
    t.sent[0]!.reject({ status: 403 });
    await settle();
    t.type("y");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.sent).toHaveLength(1);
  });
});
