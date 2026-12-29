import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Cart, CartLine } from "@/lib/types";

// The real CartProvider, driven through a fake transport that behaves like the cart API:
// every write must carry the version the server holds, and every accepted write raises it.

type Sent = { path: string; method: string; body: Record<string, unknown> };

const server = vi.hoisted(() => ({
  pwaCart: false,
  version: 1,
  quantities: {} as Record<string, number>,
  sent: [] as { path: string; method: string; body: Record<string, unknown> }[],
  /** Called for each write just before the server answers; lets a test delay or fail one. */
  beforeAnswer: null as
    | null
    | ((
        sent: { path: string; body: Record<string, unknown> },
        index: number,
      ) => Promise<void>),
  writes: 0,
}));

function line(variantId: string, quantity: number): CartLine {
  return {
    variantId,
    productSlug: variantId,
    title: variantId,
    sku: variantId,
    attributes: {},
    quantity,
    unitPriceRwf: 5000,
    regularUnitPriceRwf: null,
    offerPercentOff: null,
    previousUnitPriceRwf: null,
    bundleSavingRwf: 0,
    bundleNames: [],
    lineTotalRwf: 5000 * quantity,
    availableQuantity: 10,
    issues: [],
  };
}

function serverCart(): Cart {
  const lines = Object.entries(server.quantities)
    .filter(([, quantity]) => quantity > 0)
    .map(([variantId, quantity]) => line(variantId, quantity));
  return {
    id: "cart-1",
    version: server.version,
    lines,
    subtotalRwf: lines.reduce((sum, l) => sum + l.lineTotalRwf, 0),
    currency: "RWF",
    expiresAt: "2027-01-31T00:00:00Z",
    canCheckout: true,
    paymentPending: false,
    checkoutId: null,
    savedForLater: null,
  };
}

vi.mock("@/components/pwa/context", () => ({
  useMobile: () => ({ config: { pwaCart: server.pwaCart }, lang: "en" }),
}));

vi.mock("@/pwa/storage", () => ({
  retainedBasket: async () => undefined,
  rememberCart: async () => undefined,
  basket: async () => ({ cartId: "cart-1", edits: [] }),
  displayedLines: () => [ { id: "a" } ],
  queueEdit: vi.fn(async () => ({ edits: [{}] })),
  asPendingCart: () => serverCart(),
}));

import { queueEdit } from "@/pwa/storage";

vi.mock("@/lib/api-client", async (original) => {
  const actual = await original<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    ensureGuestSession: async () => undefined,
    api: async (
      path: string,
      options: { method?: string; body?: Record<string, unknown> } = {},
    ) => {
      const method = options.method ?? "GET";
      if (method === "GET") return serverCart();
      const body = options.body ?? {};
      const sent: Sent = { path, method, body };
      server.sent.push(sent);
      const index = server.writes++;
      // The server reads the version when the request arrives, as the real one does under its lock.
      const stale = body.expectedVersion !== server.version;
      await server.beforeAnswer?.(sent, index);
      if (stale)
        throw new actual.ApiError(
          409,
          "VERSION_CONFLICT",
          "Your cart changed in another window. We've loaded the latest version.",
        );
      if (path === "/cart/lines") {
        server.quantities[String(body.variantId)] = Number(body.quantity);
      } else if (path.startsWith("/cart/lines/") && method === "DELETE") {
        delete server.quantities[path.slice("/cart/lines/".length)];
      }
      server.version += 1;
      return serverCart();
    },
  };
});

import { ApiError } from "@/lib/api-client";
import { BAG_DROP_EVENT, type BagDropPayload } from "@/lib/bag-drop";
import {
  CartProvider,
  createCartWriteQueue,
  useCart,
} from "@/components/cart/CartProvider";

type CartApi = ReturnType<typeof useCart>;

const dispatched: Event[] = [];

/** Render the provider once (no browser needed) and hand back what useCart() gives a caller. */
function mountCart(): CartApi {
  let captured: CartApi | null = null;
  function Probe() {
    captured = useCart();
    return null;
  }
  renderToStaticMarkup(createElement(CartProvider, null, createElement(Probe)));
  if (!captured) throw new Error("CartProvider did not render");
  return captured;
}

function deferred() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  server.pwaCart = false;
  server.version = 1;
  server.quantities = {};
  server.sent = [];
  server.beforeAnswer = null;
  server.writes = 0;
  dispatched.length = 0;
  vi.stubGlobal("window", {
    dispatchEvent: (event: Event) => {
      dispatched.push(event);
      return true;
    },
    setTimeout: (run: () => void) => {
      run();
      return 0;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createCartWriteQueue", () => {
  it("starts each task only after the one before it has settled", async () => {
    const enqueue = createCartWriteQueue();
    const first = deferred();
    const order: string[] = [];
    const a = enqueue(async () => {
      order.push("a starts");
      await first.wait;
      order.push("a ends");
      return "a";
    });
    const b = enqueue(async () => {
      order.push("b starts");
      return "b";
    });
    await settle();
    expect(order).toEqual(["a starts"]);
    first.release();
    await expect(a).resolves.toBe("a");
    await expect(b).resolves.toBe("b");
    expect(order).toEqual(["a starts", "a ends", "b starts"]);
  });

  it("runs the next task after a failed one, and only the failed caller sees the error", async () => {
    const enqueue = createCartWriteQueue();
    const a = enqueue(async () => {
      throw new Error("first failed");
    });
    const b = enqueue(async () => "second");
    await expect(a).rejects.toThrow("first failed");
    await expect(b).resolves.toBe("second");
  });
});

describe("CartProvider queues cart writes", () => {
  it("lets two overlapping setLine calls both succeed when the first answer is slow", async () => {
    const cart = mountCart();
    await cart.refresh();
    const slow = deferred();
    server.beforeAnswer = async (_sent, index) => {
      if (index === 0) await slow.wait;
    };

    const first = cart.setLine("lip-hue", 1);
    const second = cart.setLine("sun-cream", 2);
    await settle();
    // The second write waits its turn instead of being sent with the version the first one used.
    expect(server.sent).toHaveLength(1);

    slow.release();
    const [afterFirst, afterSecond] = await Promise.all([first, second]);

    expect(afterFirst.version).toBe(2);
    expect(afterSecond.version).toBe(3);
    expect(server.sent.map((s) => s.body.expectedVersion)).toEqual([1, 2]);
    expect(server.quantities).toEqual({ "lip-hue": 1, "sun-cream": 2 });
    expect(
      Object.fromEntries(
        afterSecond.lines.map((l) => [l.variantId, l.quantity]),
      ),
    ).toEqual({ "lip-hue": 1, "sun-cream": 2 });
  });

  it("does not fail the second write when the first one is rejected", async () => {
    const cart = mountCart();
    await cart.refresh();
    const slow = deferred();
    server.beforeAnswer = async (_sent, index) => {
      if (index !== 0) return;
      await slow.wait;
      throw new ApiError(
        409,
        "INSUFFICIENT_STOCK",
        "Only 0 available right now.",
      );
    };

    const first = cart.setLine("lip-hue", 1);
    const second = cart.setLine("sun-cream", 1);
    const firstOutcome = first.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    slow.release();

    await expect(firstOutcome).resolves.toBe("Only 0 available right now.");
    const after = await second;
    expect(server.quantities).toEqual({ "sun-cream": 1 });
    expect(after.lines.map((l) => l.variantId)).toEqual(["sun-cream"]);
  });

  it.each(["increase", "remove"])(
    "refuses a stale %s after an overlapping add to the same line",
    async (operation) => {
      server.quantities.a = 1;
      const cart = mountCart();
      await cart.refresh();
      const add = cart.addToCart({
        lines: [{ variantId: "a", item: { title: "a", imageUrl: null } }],
      });
      const edit = operation === "increase" ? cart.setLine("a", 2) : cart.removeLine("a");
      await add;
      await expect(edit).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      expect(server.sent).toHaveLength(1);
      expect(server.quantities).toEqual({ a: 2 });
    },
  );
});

describe("CartProvider addToCart", () => {
  const item = (title: string) => ({ title, imageUrl: null });

  it("adds to the quantity the cart really holds when two adds of one product overlap", async () => {
    const cart = mountCart();
    await cart.refresh();
    const slow = deferred();
    server.beforeAnswer = async (_sent, index) => {
      if (index === 0) await slow.wait;
    };

    const first = cart.addToCart({
      lines: [{ variantId: "lip-hue", item: item("Lip Hue") }],
    });
    const second = cart.addToCart({
      lines: [{ variantId: "lip-hue", item: item("Lip Hue") }],
    });
    slow.release();
    await Promise.all([first, second]);

    expect(server.quantities).toEqual({ "lip-hue": 2 });
    const drops = dispatched
      .filter((event) => event.type === BAG_DROP_EVENT)
      .map((event) => (event as CustomEvent<BagDropPayload>).detail);
    expect(drops).toHaveLength(2);
    // Each bag carries the quantity that was there just before its own add, so Undo is exact.
    expect(drops.map((d) => d.undo)).toEqual([
      [{ variantId: "lip-hue", previousQuantity: 0 }],
      [{ variantId: "lip-hue", previousQuantity: 1 }],
    ]);
    expect(drops.every((d) => d.pending === false)).toBe(true);
  });

  it("emits no bag when a single add fails", async () => {
    const cart = mountCart();
    await cart.refresh();
    server.beforeAnswer = async () => {
      throw new ApiError(
        409,
        "INSUFFICIENT_STOCK",
        "Only 0 available right now.",
      );
    };

    const result = await cart.addToCart({
      lines: [{ variantId: "lip-hue", item: item("Lip Hue") }],
    });

    expect(result.added).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect((result.error as Error).message).toBe("Only 0 available right now.");
    expect(
      dispatched.filter((event) => event.type === BAG_DROP_EVENT),
    ).toHaveLength(0);
  });
});

describe("grouped cart additions and undo", () => {
  const request = {
    lines: ["a", "b", "c"].map((variantId) => ({
      variantId,
      item: { title: variantId, imageUrl: null },
    })),
  };
  function lastDrop() {
    return (
      dispatched
        .filter((e) => e.type === BAG_DROP_EVENT)
        .at(-1) as CustomEvent<BagDropPayload>
    ).detail;
  }
  it("reports the committed prefix and only retries the missing units", async () => {
    const cart = mountCart();
    server.beforeAnswer = async (_, i) => {
      if (i === 1) throw new ApiError(409, "INSUFFICIENT_STOCK", "Unavailable");
    };
    const result = await cart.addToCart(request);
    expect(lastDrop()).toMatchObject({
      addedCount: 1,
      failedTitles: ["b", "c"],
    });
    expect(result.failed).toEqual(request.lines.slice(1));
    await cart.addToCart({ lines: result.failed });
    expect(server.quantities).toEqual({ a: 1, b: 1, c: 1 });
  });
  it("emits one group and restores existing quantities once", async () => {
    server.quantities.a = 2;
    const cart = mountCart();
    await cart.addToCart(request);
    expect(dispatched.filter((e) => e.type === BAG_DROP_EVENT)).toHaveLength(1);
    expect(lastDrop().addedCount).toBe(3);
    const undo = lastDrop().undo!;
    expect(await cart.undoBag(undo)).toBe(true);
    expect(server.quantities).toEqual({ a: 2 });
    expect(await cart.undoBag(undo)).toBe(false);
  });
  it.each([0, 1])("never queues an offline undo of an add to %i existing units", async (quantity) => {
    server.pwaCart = true;
    server.quantities.a = quantity;
    vi.stubGlobal("navigator", { onLine: true });
    const cart = mountCart();
    await cart.addToCart({ lines: request.lines.slice(0, 1) });
    vi.stubGlobal("navigator", { onLine: false });
    expect(await cart.undoBag(lastDrop().undo!)).toBe(false);
    expect(queueEdit).not.toHaveBeenCalled();
    expect(server.quantities.a).toBe(quantity + 1);
  });

  it("refuses an undo that would overwrite later changes", async () => {
    const cart = mountCart();
    await cart.addToCart(request);
    const undo = lastDrop().undo!;
    await cart.setLine("a", 3);
    expect(await cart.undoBag(undo)).toBe(false);
    expect(server.quantities.a).toBe(3);
  });
});
