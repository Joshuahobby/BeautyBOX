import { describe, expect, it } from "vitest";
import { heldEarnings, heldPart, type PayoutRecord } from "@/modules/returns/holds";

// What open return requests hold back from a shop's payouts (Phase 2 M4b, DR-203), without a database. Nobody
// knows which orders a payout paid, so the hold must be enough whichever they were.

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const sum = (values: Iterable<number>) => [...values].reduce((n, value) => n + value, 0);

describe("the hold for open return requests", () => {
  it("keeps the first order's money held when a second request opens (the case of the review)", () => {
    const first: PayoutRecord = { balanceLeft: 10_000, earnings: { X: 10_000, B: 10_000 } };
    expect(heldEarnings([first], first.earnings, ["X"])).toBe(10_000);
    expect(heldEarnings([first], first.earnings, ["X", "B"])).toBe(10_000);
    // C earns 5,000, which is paid out while X is held.
    const earnings = { ...first.earnings, C: 5_000 };
    const payouts = [first, { balanceLeft: 10_000, earnings }];
    expect(heldEarnings(payouts, earnings, ["X"])).toBe(10_000);
    expect(heldEarnings(payouts, earnings, ["X", "B"])).toBe(10_000);
    // The money left may as well be B's: too much is held rather than too little.
    expect(heldEarnings(payouts, earnings, ["B"])).toBe(10_000);
  });

  it("holds nothing that is gone, and in full what no payout has seen", () => {
    const payouts: PayoutRecord[] = [{ balanceLeft: 0, earnings: { X: 9_000 } }];
    expect(heldEarnings(payouts, { X: 9_000, B: 4_000 }, ["X"])).toBe(0);
    expect(heldEarnings(payouts, { X: 9_000, B: 4_000 }, ["X", "B"])).toBe(4_000);
    // More of X's earning matured later, or an order that has been charged more than it earned.
    expect(heldEarnings(payouts, { X: 9_500 }, ["X"])).toBe(500);
    // At most 2,000 of X was left, and a return then took 500 of it.
    expect(heldEarnings([{ balanceLeft: 2_000, earnings: { X: 9_000 } }], { X: 8_500 }, ["X"])).toBe(1_500);
    expect(heldEarnings([], { X: -500 }, ["X", "unknown"])).toBe(0);
    expect([heldPart(10n, 4n), heldPart(3n, 4n), heldPart(-3n, 4n)]).toEqual([4n, 3n, 0n]);
  });

  it("is safe over 1,000 random histories", () => {
    for (let seed = 1; seed <= 1_000; seed += 1) {
      const next = random(seed);
      const upTo = (n: number) => Math.floor(next() * (n + 1));
      // In every third history returns also charge for money that was paid out: then nobody can say what is left of an order.
      const debts = seed % 3 === 0;
      const earned = new Map<string, number>(); // each order's part, as the ledger counts it
      const there = new Map<string, number>(); // what is really left of it
      const open = new Set<string>();
      let payouts: PayoutRecord[] = [];
      let balance = 0;
      let undo: (() => void) | null = null;
      const held = () => Number(heldPart(BigInt(balance), BigInt(heldEarnings(payouts, Object.fromEntries(earned), [...open]))));
      const any = (ids: string[]) => ids[Math.floor(next() * ids.length)];
      const log: string[] = [];
      /** Takes its money from these orders at random; returns what they could not give. */
      const take = (amount: number, from: string[]) => {
        const taken: [string, number][] = [];
        for (const id of from.map((id) => [next(), id] as const).sort(([a], [b]) => a - b).map(([, id]) => id)) {
          const part = Math.min(amount, there.get(id)!);
          there.set(id, there.get(id)! - part);
          taken.push([id, part]);
          amount -= part;
        }
        return { short: amount, back: () => taken.forEach(([id, part]) => there.set(id, there.get(id)! + part)) };
      };

      for (let step = 0; step < 25; step += 1) {
        const action = next();
        const was = held();
        const why = () => `${seed}: ${log.join(", ")}`;
        if (action < 0.25 || earned.size === 0) {
          const [id, amount] = [`o${earned.size}`, 1 + upTo(20)];
          earned.set(id, amount);
          there.set(id, amount);
          balance += amount;
          log.push(`${id} earns ${amount}`);
        } else if (action < 0.4) {
          const id = any([...earned.keys()])!;
          const amount = upTo(debts ? 10 : there.get(id)!);
          earned.set(id, earned.get(id)! - amount);
          there.set(id, Math.max(0, there.get(id)! - amount));
          balance -= amount;
          log.push(`${id} gives back ${amount}`);
        } else if (action < 0.55) {
          const id = any([...earned.keys()].filter((order) => !open.has(order)));
          if (id === undefined) continue;
          open.add(id);
          log.push(`${id} opens`);
          expect(held(), why()).toBeGreaterThanOrEqual(was);
        } else if (action < 0.68) {
          const id = any([...open]);
          if (id === undefined) continue;
          open.delete(id);
          log.push(`${id} closes`);
          expect(held(), why()).toBeLessThanOrEqual(was);
        } else if (action < 0.76 && undo) {
          // Only the last payout can still fail.
          undo();
          undo = null;
          log.push("the payout fails");
        } else if (action < 0.8 && balance > 0) {
          // The build before M4b knows no holds and leaves no record.
          const amount = 1 + upTo(balance - 1);
          const { back } = take(amount, [...there.keys()]);
          balance -= amount;
          undo = () => { back(); balance += amount; };
          log.push(`the earlier build pays ${amount}`);
        } else {
          const payable = Math.max(0, balance) - was;
          expect(payable, why()).toBeGreaterThanOrEqual(0);
          if (payable === 0) continue;
          const amount = next() < 0.4 ? payable : 1 + upTo(payable - 1);
          const { short, back } = take(amount, [...there.keys()].filter((id) => !open.has(id)));
          log.push(`pays ${amount}`);
          if (!debts) expect(short, `${why()}, which needs held money`).toBe(0);
          balance -= amount;
          const before = payouts;
          payouts = [...payouts, { balanceLeft: balance, earnings: Object.fromEntries([...earned].filter(([, value]) => value > 0)) }];
          undo = () => { back(); balance += amount; payouts = before; };
          expect(held(), why()).toBe(was);
        }
        if (!debts) expect(held(), why()).toBeGreaterThanOrEqual(sum([...open].map((id) => there.get(id)!)));
        expect(held(), why()).toBeLessThanOrEqual(sum([...open].map((id) => Math.max(0, earned.get(id)!))));
        expect(held(), why()).toBeLessThanOrEqual(Math.max(0, balance));
      }
    }
  });
});
