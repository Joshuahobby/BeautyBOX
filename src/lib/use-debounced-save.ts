"use client";

// Autosave for a form that is typed over minutes: one save per pause, one request at a time, and a
// newer value replacing the one waiting. The rules live in a plain object (createDebouncedSaver) so
// they are tested without a browser; the hook only connects it to React and to the page's events.
//
// A request that is already out is never aborted to make room for a newer one: the server may have
// applied it, and the next request is checked against the version it returned. A newer value waits
// for it instead, and the older answer never reports "saved" while the newer value is still to go.
// Only stopping the screen aborts the request still out, and then its answer changes nothing.

import { useEffect, useRef, useState } from "react";

export type SaveState = "idle" | "saving" | "saved" | "offline" | "error";

export type SaverOptions<T> = {
  /** The value the form started from: it is never sent. */
  initial: T;
  delayMs: number;
  save: (value: T, signal: AbortSignal) => Promise<void>;
  /** Another screen saved first: reload the saved draft. The form then gives a new value. */
  onConflict: () => Promise<void>;
  onState: (state: SaveState) => void;
  isEqual?: (a: T, b: T) => boolean;
  isConflict?: (error: unknown) => boolean;
  isOffline?: (error: unknown) => boolean;
  isOnline?: () => boolean;
  /** At most `count` autosaves in any `windowMs`, so the seller's own Save is never refused as too many attempts. */
  budget?: { count: number; windowMs: number };
  now?: () => number;
};

export type DebouncedSaver<T> = {
  update: (value: T) => void;
  /** Sends what is waiting now (after the request already out), whatever the pause or the budget. */
  flush: () => Promise<void>;
  /** Drops what is waiting and resolves once the request already out has settled. Nothing is sent until resume. */
  hold: () => Promise<void>;
  resume: () => void;
  /** Tries again, for example when the connection is back. */
  retry: () => void;
  /** The screen is going away: the request still out is aborted and its answer ignored. */
  stop: () => void;
};

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function createDebouncedSaver<T>(options: SaverOptions<T>): DebouncedSaver<T> {
  const isEqual = options.isEqual ?? sameJson;
  const isOnline = options.isOnline ?? (() => true);
  const now = options.now ?? (() => Date.now());
  let latest = options.initial;
  let lastSaved = options.initial;
  let everSaved = false;
  let state: SaveState = "idle";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let controller: AbortController | null = null;
  let queued = false;
  let held = false;
  let stopped = false;
  const starts: number[] = [];

  const setState = (next: SaveState) => {
    if (stopped || next === state) return;
    state = next;
    options.onState(next);
  };

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const schedule = (ms: number) => {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      kick(false);
    }, ms);
  };

  /** Milliseconds until the budget allows another save, or 0. */
  const budgetWait = (): number => {
    if (!options.budget) return 0;
    const t = now();
    while (starts.length && t - starts[0]! >= options.budget.windowMs) starts.shift();
    if (starts.length < options.budget.count) return 0;
    return starts[0]! + options.budget.windowMs - t;
  };

  function kick(force: boolean): Promise<void> {
    if (stopped || held) return Promise.resolve();
    if (inFlight) {
      queued = true;
      return inFlight;
    }
    if (isEqual(latest, lastSaved)) {
      setState(everSaved ? "saved" : "idle");
      return Promise.resolve();
    }
    if (!isOnline()) {
      setState("offline");
      return Promise.resolve();
    }
    const wait = force ? 0 : budgetWait();
    if (wait > 0) {
      schedule(wait);
      return Promise.resolve();
    }
    return run(latest);
  }

  function run(value: T): Promise<void> {
    starts.push(now());
    const own = new AbortController();
    controller = own;
    setState("saving");
    const request = (async () => {
      let conflict = false;
      try {
        await options.save(value, own.signal);
        if (own.signal.aborted) return;
        lastSaved = value;
        everSaved = true;
      } catch (error) {
        if (own.signal.aborted) return;
        if (options.isConflict?.(error)) {
          conflict = true;
        } else {
          setState(options.isOffline?.(error) || !isOnline() ? "offline" : "error");
          return;
        }
      } finally {
        if (controller === own) controller = null;
      }
      if (conflict) {
        try {
          await options.onConflict();
          if (own.signal.aborted) return;
          // The reloaded draft is now the saved one; what the form gives next is checked against it.
          setState("idle");
        } catch {
          if (!own.signal.aborted) setState("error");
        }
        return;
      }
      // A newer value is still to go: this answer does not say "saved".
      if (isEqual(latest, value)) setState("saved");
      else if (!queued && timer === null) setState("idle");
    })();
    inFlight = request.finally(() => {
      inFlight = null;
      if (queued && !stopped && !held) {
        queued = false;
        void kick(false);
      }
    });
    return inFlight;
  }

  return {
    update(value) {
      if (isEqual(value, latest)) return;
      latest = value;
      if (state === "saved") setState("idle");
      if (stopped || held) return;
      schedule(options.delayMs);
    },
    async flush() {
      clearTimer();
      if (inFlight) await inFlight;
      if (!isEqual(latest, lastSaved)) await kick(true);
    },
    async hold() {
      held = true;
      clearTimer();
      queued = false;
      if (inFlight) await inFlight.catch(() => undefined);
    },
    resume() {
      held = false;
      // What the form holds now counts as the starting point; anything newer is saved after a pause.
      if (!isEqual(latest, lastSaved)) schedule(options.delayMs);
    },
    retry() {
      void kick(true);
    },
    stop() {
      stopped = true;
      clearTimer();
      queued = false;
      controller?.abort();
    },
  };
}

/**
 * The hook used by /sell. `value` may be a new object on every render: it is compared by content.
 * Saves are also sent at once when the page is hidden (a phone switching to Gmail may evict the tab),
 * and tried again when the connection comes back.
 */
export function useDebouncedSave<T>(input: {
  value: T;
  delayMs: number;
  save: (v: T, signal: AbortSignal) => Promise<void>;
  onConflict: () => Promise<void>;
  isConflict?: (error: unknown) => boolean;
  isOffline?: (error: unknown) => boolean;
  budget?: { count: number; windowMs: number };
}): { state: SaveState; flush: () => Promise<void>; hold: () => Promise<void>; resume: () => void } {
  const [state, setState] = useState<SaveState>("idle");
  const latest = useRef(input);
  const saverRef = useRef<DebouncedSaver<T> | null>(null);
  useEffect(() => {
    latest.current = input;
  });

  // One saver per mounted screen. It starts from the value the form holds when it mounts.
  useEffect(() => {
    const saver = createDebouncedSaver<T>({
      initial: latest.current.value,
      delayMs: latest.current.delayMs,
      save: (value, signal) => latest.current.save(value, signal),
      onConflict: () => latest.current.onConflict(),
      onState: setState,
      isConflict: (error) => latest.current.isConflict?.(error) ?? false,
      isOffline: (error) => latest.current.isOffline?.(error) ?? false,
      isOnline: () => typeof navigator === "undefined" || navigator.onLine !== false,
      budget: latest.current.budget,
    });
    saverRef.current = saver;
    const online = () => saver.retry();
    const hidden = () => {
      if (document.visibilityState === "hidden") void saver.flush().catch(() => undefined);
    };
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", hidden);
      saver.stop();
      if (saverRef.current === saver) saverRef.current = null;
    };
  }, []);

  useEffect(() => {
    saverRef.current?.update(input.value);
  }, [input.value]);

  return {
    state,
    flush: () => saverRef.current?.flush() ?? Promise.resolve(),
    hold: () => saverRef.current?.hold() ?? Promise.resolve(),
    resume: () => saverRef.current?.resume(),
  };
}
