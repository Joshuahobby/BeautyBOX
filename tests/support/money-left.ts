// What is really left of each order's earnings on a shop's balance, for the random histories that check what open
// return requests hold back (src/modules/returns/holds.ts). A payout is not tied to orders, so here it takes its
// money from orders at random: the hold must be enough whichever they were.

/** The same numbers for the same seed. */
export const randomOf = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};

export class MoneyLeft {
  /** Earnings that have not matured, and what returns have charged those orders already. */
  readonly pending = new Map<string, { pending: number; charged: number }>();
  private readonly there = new Map<string, number>();
  /** Charged, while nothing was left to take it from. */
  private debt = 0;
  private back: (() => void) | null = null;

  constructor(private readonly next: () => number) {}

  earns(id: string, amount: number) {
    this.pending.set(id, { pending: amount, charged: 0 });
  }

  matures(id: string) {
    const { pending, charged } = this.pending.get(id)!;
    this.pending.delete(id);
    this.there.set(id, Math.max(0, pending - charged));
    this.owes(0);
  }

  /** A return: from the order's own money first, and only what that lacks from the others. */
  charges(id: string, amount: number) {
    const wait = this.pending.get(id);
    if (!wait) return this.owes(this.take(amount, [id]).short);
    this.owes(Math.max(0, wait.charged + amount - Math.max(wait.pending, wait.charged)));
    wait.charged += amount;
  }

  /** A payout that must leave these orders alone. Returns what the others could not give. */
  pays(amount: number, leave: Iterable<string> = []): number {
    const kept = new Set(leave);
    const { short, back } = this.take(amount, [...this.there.keys()].filter((id) => !kept.has(id)));
    this.back = back;
    return short;
  }

  /** The last payout failed. False when nobody can say whose money comes back, because a return took from others since. */
  fails(): boolean {
    this.back?.();
    const known = this.back !== null;
    this.back = null;
    return known;
  }

  /** What is left of an order that has matured, or can still be charged to one that has not. */
  of(id: string): number {
    const wait = this.pending.get(id);
    return wait ? Math.max(0, wait.pending - wait.charged) : this.there.get(id) ?? 0;
  }

  /** What is left of these orders, as far as they have matured. */
  left(ids: Iterable<string>): number {
    return [...ids].reduce((sum, id) => sum + (this.there.get(id) ?? 0), 0);
  }

  private owes(amount: number) {
    if (this.debt + amount === 0) return;
    this.back = null;
    this.debt = this.take(this.debt + amount, [...this.there.keys()]).short;
  }

  private take(amount: number, from: string[]) {
    const taken: [string, number][] = [];
    for (const id of from.map((id) => [this.next(), id] as const).sort(([a], [b]) => a - b).map(([, id]) => id)) {
      const part = Math.min(amount, this.there.get(id)!);
      this.there.set(id, this.there.get(id)! - part);
      taken.push([id, part]);
      amount -= part;
    }
    return { short: amount, back: () => taken.forEach(([id, part]) => this.there.set(id, this.there.get(id)! + part)) };
  }
}
