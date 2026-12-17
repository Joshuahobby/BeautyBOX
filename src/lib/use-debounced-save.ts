"use client";

import { useEffect, useRef, useState } from "react";

// One save queue for an editable screen (/sell). Saves made while typing and Save and continue go
// through the same queue, so only one request is ever in flight and every request is checked
// against the version the previous one made.
//
// What is still to be saved is never remembered here: `pending()` compares the form with the draft
// the server last acknowledged. So after any save, reload or merge the queue looks again and sends
// what still differs, and "saved" is only shown when nothing does.
//
// A generation number changes whenever the form is replaced from the server (another screen's
// version, a reload, a sign-out). A request started under an older generation never writes its
// result into the screen, and a Save and continue asked for under an older generation is not sent.

export type SaveState = "idle" | "saving" | "saved" | "offline" | "error" | "paused";

export type SaveContext = { signal: AbortSignal; generation: number };

/** How a failed save is handled: reload and merge, wait for the connection, pause, end, or show it. */
export type SaveFailure = "conflict" | "offline" | "paused" | "stopped" | "error";

export type SaveQueueOptions = {
  /** Pause after the last change before a save is sent. */
  delayMs: number;
  /** True while the form holds something autosave may send that the server does not have yet. */
  pending: () => boolean;
  /** Sends what differs now. The body is built when it is sent, never earlier. */
  save: (ctx: SaveContext) => Promise<void>;
  /** Another screen saved first: read the latest draft and merge it. Runs while the queue is held. */
  onConflict: (ctx: SaveContext) => Promise<void>;
  onState: (state: SaveState) => void;
  classify?: (error: unknown) => SaveFailure;
  isOnline?: () => boolean;
  /** How long saving waits after the server said there were too many saves. */
  pauseMs?: number;
};

export type SaveOutcome<T> = { ok: true; value: T } | { ok: false };

export type SaveQueue = {
  /** The form changed: the pause starts again. */
  changed(): void;
  /** Sends what is pending now and waits for it, and for anything already in flight. */
  flush(): Promise<void>;
  /**
   * Runs `task` alone, after what is pending has been flushed. It is not run, and `{ ok: false }` comes
   * back, if the form was replaced in the meantime or the queue was stopped. Errors are thrown.
   */
  run<T>(task: (ctx: SaveContext) => Promise<T>): Promise<SaveOutcome<T>>;
  /**
   * The page is being hidden or closed: `send` is called now, synchronously, so its request leaves
   * before the page goes. If a request is already in flight the two run side by side.
   */
  final(send: (ctx: SaveContext) => Promise<void>): void;
  /** Read after the pending write finishes, before any new automatic flush. */
  reconcile(read: (ctx: SaveContext) => Promise<void>): Promise<void>;
  /** The form was replaced: results of requests already out are dropped, and asked-for saves are not sent. */
  invalidate(): void;
  generation(): number;
  retry(): void;
  stop(): void;
};

export function createSaveQueue(options: SaveQueueOptions): SaveQueue {
  const classify = options.classify ?? (() => "error" as const);
  const isOnline = options.isOnline ?? (() => true);
  const pauseMs = options.pauseMs ?? 60_000;
  const stopper = new AbortController();
  let state: SaveState = "idle";
  let everSaved = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  let autoQueued: Promise<void> | null = null;
  let pausedUntil = 0;
  let stopped = false;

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
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void enqueueAuto();
    }, ms);
  };
  const ctx = (): SaveContext => ({ signal: stopper.signal, generation });

  /** One task at a time, in the order asked. */
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = tail.then(fn);
    tail = result.catch(() => undefined);
    return result;
  }

  /** Says what is true now, and plans the next save if the form still differs from the server. */
  function settle() {
    if (stopped) return;
    if (pausedUntil > Date.now()) {
      setState("paused");
      if (timer === null && !autoQueued) schedule(pausedUntil - Date.now());
      return;
    }
    if (options.pending()) {
      if (timer === null && !autoQueued) schedule(options.delayMs);
      setState("idle");
    } else {
      setState(everSaved ? "saved" : "idle");
    }
  }

  async function failed(error: unknown) {
    if (stopped) return;
    const kind = classify(error);
    if (kind === "stopped") {
      queue.stop();
      return;
    }
    if (kind === "conflict") {
      // The form is about to be replaced: nothing asked for before this point is sent.
      generation++;
      try {
        await options.onConflict(ctx());
      } catch {
        setState("error");
        return;
      }
      // A Save and continue asked for while the latest draft was being read was built from the old
      // form: it is not sent either.
      generation++;
      settle();
      return;
    }
    if (kind === "offline") {
      setState("offline");
      return;
    }
    if (kind === "paused") {
      pausedUntil = Date.now() + pauseMs;
      settle();
      return;
    }
    setState("error");
  }

  async function autoNow() {
    if (stopped) return;
    if (!options.pending()) {
      settle();
      return;
    }
    if (!isOnline()) {
      setState("offline");
      return;
    }
    if (pausedUntil > Date.now()) {
      settle();
      return;
    }
    const asked = generation;
    setState("saving");
    try {
      await options.save(ctx());
      if (stopped) return;
      if (asked === generation) everSaved = true;
      settle();
    } catch (error) {
      await failed(error);
    }
  }

  function enqueueAuto(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (autoQueued) return autoQueued;
    const queued = exclusive(async () => {
      autoQueued = null;
      await autoNow();
    });
    autoQueued = queued;
    return queued;
  }

  const queue: SaveQueue = {
    changed() {
      if (stopped) return;
      if (state === "saved") setState("idle");
      if (pausedUntil > Date.now()) return;
      schedule(options.delayMs);
    },
    async flush() {
      clearTimer();
      await enqueueAuto();
    },
    async run<T>(task: (ctx: SaveContext) => Promise<T>): Promise<SaveOutcome<T>> {
      if (stopped) return { ok: false };
      const asked = generation;
      clearTimer();
      // What is waiting goes first, so this save is checked against the version it made.
      await enqueueAuto();
      return exclusive(async (): Promise<SaveOutcome<T>> => {
        if (stopped || generation !== asked) return { ok: false };
        try {
          return { ok: true, value: await task(ctx()) };
        } finally {
          // Whatever happened, the status says what is true now and what still differs is planned.
          settle();
        }
      });
    },
    reconcile(read) {
      const asked = generation;
      return exclusive(async () => {
        if (!stopped && asked === generation) await read(ctx());
      });
    },
    final(send) {
      if (stopped || !options.pending()) return;
      clearTimer();
      const asked = generation;
      const request = send(ctx());
      const finished = request.then(
        () => {
          if (asked === generation) everSaved = true;
        },
        () => undefined,
      );
      void finished.then(settle);
      // It has already left, but every later queued task waits for this answer too.
      void exclusive(() => finished);
    },
    invalidate() {
      generation++;
      clearTimer();
    },
    generation: () => generation,
    retry() {
      if (stopped || state === "saving") return;
      void enqueueAuto();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      generation++;
      clearTimer();
      stopper.abort();
    },
  };
  return queue;
}

/**
 * The hook used by /sell. The queue lives as long as the screen; the functions passed in may be new
 * on every render (the latest ones are used). The form calls `changed()` when its saveable values
 * change. A lost connection is retried as soon as the browser is online again.
 */
export function useSaveQueue(input: Omit<SaveQueueOptions, "onState">): { state: SaveState } & SaveQueue {
  const [state, setState] = useState<SaveState>("idle");
  const latest = useRef(input);
  const queueRef = useRef<SaveQueue | null>(null);
  useEffect(() => {
    latest.current = input;
  });

  useEffect(() => {
    const queue = createSaveQueue({
      delayMs: latest.current.delayMs,
      pauseMs: latest.current.pauseMs,
      pending: () => latest.current.pending(),
      save: (ctx) => latest.current.save(ctx),
      onConflict: (ctx) => latest.current.onConflict(ctx),
      onState: setState,
      classify: (error) => latest.current.classify?.(error) ?? "error",
      isOnline: () => typeof navigator === "undefined" || navigator.onLine !== false,
    });
    queueRef.current = queue;
    const online = () => queue.retry();
    window.addEventListener("online", online);
    return () => {
      window.removeEventListener("online", online);
      queue.stop();
      if (queueRef.current === queue) queueRef.current = null;
    };
  }, []);

  const [api] = useState<SaveQueue>(() => ({
    changed: () => queueRef.current?.changed(),
    flush: () => queueRef.current?.flush() ?? Promise.resolve(),
    run: <T,>(task: (ctx: SaveContext) => Promise<T>) => queueRef.current?.run(task) ?? Promise.resolve({ ok: false } as SaveOutcome<T>),
    reconcile: (read) => queueRef.current?.reconcile(read) ?? Promise.resolve(),
    final: (send) => queueRef.current?.final(send),
    invalidate: () => queueRef.current?.invalidate(),
    generation: () => queueRef.current?.generation() ?? -1,
    retry: () => queueRef.current?.retry(),
    stop: () => queueRef.current?.stop(),
  }));
  return { state, ...api };
}
