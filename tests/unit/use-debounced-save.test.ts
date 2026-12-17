import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDebouncedSaver, type SaveState } from "@/lib/use-debounced-save";

// The autosave behind /sell, without React: one save per pause, one request at a time, a newer
// value replacing the one waiting, and a 409 handed to the screen to reload.

type Deferred = { resolve: () => void; reject: (error: unknown) => void; signal: AbortSignal; value: string };

function setup(options: { online?: () => boolean; budget?: { count: number; windowMs: number } } = {}) {
  const calls: Deferred[] = [];
  const states: SaveState[] = [];
  const onConflict = vi.fn(async () => undefined);
  const saver = createDebouncedSaver<string>({
    initial: "start",
    delayMs: 1500,
    save: (value, signal) =>
      new Promise<void>((resolve, reject) => {
        calls.push({ resolve, reject, signal, value });
      }),
    onConflict,
    onState: (state) => states.push(state),
    isConflict: (error) => (error as { status?: number })?.status === 409,
    isOffline: (error) => (error as { status?: number })?.status === 0,
    isOnline: options.online ?? (() => true),
    budget: options.budget,
    now: () => Date.now(),
  });
  return { saver, calls, states, onConflict, last: () => states[states.length - 1] };
}

/** Lets the promise callbacks inside the saver run. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("saving an unfinished application while the seller types", () => {
  it("debounces to one save per pause", async () => {
    const { saver, calls, last } = setup();
    saver.update("s");
    vi.advanceTimersByTime(500);
    saver.update("sh");
    vi.advanceTimersByTime(500);
    saver.update("sho");
    vi.advanceTimersByTime(1499);
    expect(calls).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(calls.map((call) => call.value)).toEqual(["sho"]);
    expect(last()).toBe("saving");
    calls[0]!.resolve();
    await settle();
    expect(last()).toBe("saved");
    // The value it started from is never sent again, and nothing is sent without a change.
    vi.advanceTimersByTime(10_000);
    expect(calls).toHaveLength(1);
  });

  it("never claims Saved while a newer change is waiting", async () => {
    const { saver, calls, last } = setup();
    saver.update("a");
    vi.advanceTimersByTime(1500);
    calls[0]!.resolve();
    await settle();
    expect(last()).toBe("saved");
    saver.update("ab");
    expect(last()).toBe("idle");
  });

  it("cancels a stale request", async () => {
    const { saver, calls, last } = setup();
    saver.update("a");
    vi.advanceTimersByTime(1500);
    expect(calls).toHaveLength(1);
    // Two newer values while the first request is out: only one request at a time, and the middle
    // value is never sent.
    saver.update("ab");
    vi.advanceTimersByTime(1500);
    saver.update("abc");
    vi.advanceTimersByTime(1500);
    expect(calls).toHaveLength(1);
    calls[0]!.resolve();
    await settle();
    // The older answer does not report Saved: a newer value is on its way.
    expect(last()).toBe("saving");
    expect(calls.map((call) => call.value)).toEqual(["a", "abc"]);
    // Stopping the screen aborts the request still out, and its answer changes nothing.
    saver.stop();
    expect(calls[1]!.signal.aborted).toBe(true);
    calls[1]!.resolve();
    await settle();
    expect(last()).toBe("saving");
  });

  it("calls onConflict on 409", async () => {
    const { saver, calls, onConflict, states } = setup();
    saver.update("mine");
    vi.advanceTimersByTime(1500);
    calls[0]!.reject({ status: 409 });
    await settle();
    expect(onConflict).toHaveBeenCalledTimes(1);
    expect(states).not.toContain("error");
    expect(states).not.toContain("saved");
    // The screen reloads and keeps the typed field; that value is saved after the next pause.
    saver.update("mine after reload");
    vi.advanceTimersByTime(1500);
    expect(calls.map((call) => call.value)).toEqual(["mine", "mine after reload"]);
  });

  it("says offline instead of trying, and tries again when the connection is back", async () => {
    let online = false;
    const { saver, calls, last } = setup({ online: () => online });
    saver.update("x");
    vi.advanceTimersByTime(1500);
    expect(calls).toHaveLength(0);
    expect(last()).toBe("offline");
    online = true;
    saver.retry();
    expect(calls.map((call) => call.value)).toEqual(["x"]);
    calls[0]!.reject({ status: 0 });
    await settle();
    expect(last()).toBe("offline");
  });

  it("reports any other failure as not saved", async () => {
    const { saver, calls, last } = setup();
    saver.update("x");
    vi.advanceTimersByTime(1500);
    calls[0]!.reject({ status: 429 });
    await settle();
    expect(last()).toBe("error");
  });

  it("flush sends what is waiting at once, after the request already out", async () => {
    const { saver, calls } = setup();
    saver.update("a");
    vi.advanceTimersByTime(1500);
    saver.update("ab");
    const flushed = saver.flush();
    calls[0]!.resolve();
    await settle();
    expect(calls.map((call) => call.value)).toEqual(["a", "ab"]);
    calls[1]!.resolve();
    await flushed;
  });

  it("hold waits for the request already out and sends nothing until resumed", async () => {
    const { saver, calls } = setup();
    saver.update("a");
    vi.advanceTimersByTime(1500);
    saver.update("ab");
    let held = false;
    void saver.hold().then(() => (held = true));
    await settle();
    expect(held).toBe(false);
    calls[0]!.resolve();
    await settle();
    expect(held).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(calls).toHaveLength(1);
    saver.resume();
    saver.update("abc");
    vi.advanceTimersByTime(1500);
    expect(calls.map((call) => call.value)).toEqual(["a", "abc"]);
  });

  it("keeps autosave inside a budget so the seller's own Save is never refused for too many attempts", async () => {
    const { saver, calls } = setup({ budget: { count: 2, windowMs: 60_000 } });
    for (const value of ["a", "b", "c"]) {
      saver.update(value);
      vi.advanceTimersByTime(1500);
      calls[calls.length - 1]?.resolve();
      await settle();
    }
    expect(calls.map((call) => call.value)).toEqual(["a", "b"]);
    vi.advanceTimersByTime(60_000);
    expect(calls.map((call) => call.value)).toEqual(["a", "b", "c"]);
  });
});
