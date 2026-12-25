import { describe, expect, it } from "vitest";
import { heldEarnings, heldPart, mostLeft, type PayoutRecord } from "@/modules/returns/holds";
import { MoneyLeft, randomOf } from "../support/money-left";

// What open return requests hold back from a shop's payouts (Phase 2 M4b, DR-203), without a database. Nobody
// knows which orders a payout paid, so the hold must be enough whichever they were.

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

  it("keeps the money that a return took before its own earning matured (the case of the second review)", () => {
    // X has 20,000. W's 10,000 has not matured when W is returned, so its charge comes out of X's money for now.
    const paid: PayoutRecord = { balanceLeft: mostLeft(0, [{ pending: 10_000, charged: 10_000 }]), earnings: { X: 20_000 } };
    expect(heldEarnings([paid], { X: 20_000 }, ["X"])).toBe(10_000);
    // Only what its own earning will give back: the rest of a charge is gone for good, and so is one that matured.
    expect(mostLeft(3_000, [{ pending: 10_000, charged: 12_000 }, { pending: 8_000, charged: 1_500 }, { pending: 5_000, charged: 0 }])).toBe(14_500);
    expect(mostLeft(3_000, [])).toBe(3_000);
  });

  it("does not hold a limit of two orders twice when a third one gives money back", () => {
    // The first payout left 10,000 of A and B together. C earns, a payout takes none of the three, and half of C is returned.
    const payouts: PayoutRecord[] = [{ balanceLeft: 10_000, earnings: { A: 10_000, B: 10_000 } }, { balanceLeft: 20_000, earnings: { A: 10_000, B: 10_000, C: 10_000 } }];
    const earned = { A: 10_000, B: 10_000, C: 5_000 };
    expect(heldEarnings(payouts, earned, ["A", "B"])).toBe(10_000);
    expect(heldEarnings(payouts, earned, ["A", "B", "C"])).toBe(15_000);
  });

  it("holds exactly the most that can be left, over 3,000 small histories where every way to pay is tried", () => {
    const ids = ["A", "B", "C", "D"];
    for (let seed = 1; seed <= 3_000; seed += 1) {
      const next = randomOf(seed);
      const upTo = (n: number) => Math.floor(next() * (n + 1));
      const earnings: Record<string, number> = {};
      const payouts: PayoutRecord[] = [];
      let left = new Map<string, number[]>([["0,0,0,0", [0, 0, 0, 0]]]); // everything that can be left of each order
      const step = (ways: (rest: number[]) => number[][]) => { left = new Map([...left.values()].flatMap(ways).map((rest) => [rest.join(), rest])); };
      const change = () => ids.forEach((id, i) => {
        if (next() < 0.4) return;
        const by = Math.max(-(earnings[id] ?? 0), upTo(5) - 2);
        earnings[id] = (earnings[id] ?? 0) + by;
        step((rest) => [rest.map((value, j) => (j === i ? Math.max(0, value + by) : value))]);
      });
      for (let round = upTo(3); round >= 0; round -= 1) {
        change();
        const balanceLeft = upTo(6);
        payouts.push({ balanceLeft, earnings: Object.fromEntries(Object.entries(earnings).filter(([, value]) => value > 0)) });
        step((rest) => {
          let ways: number[][] = [[]];
          for (const value of rest) ways = ways.flatMap((way) => Array.from({ length: value + 1 }, (_, keep) => [...way, keep]));
          return ways.filter((way) => way.reduce((a, b) => a + b, 0) <= balanceLeft);
        });
      }
      change();
      for (const waiting of [ids, ids.slice(0, 3), ids.slice(1), ["B"]]) {
        const most = Math.max(...[...left.values()].map((rest) => rest.reduce((n, value, i) => (waiting.includes(ids[i]!) ? n + value : n), 0)));
        expect(heldEarnings(payouts, earnings, waiting), `${seed}: ${waiting} ${JSON.stringify({ payouts, earnings })}`).toBe(most);
      }
    }
  });

  it("stays quick and never holds too little when very many waiting orders gave money back", () => {
    const ids = Array.from({ length: 40 }, (_, i) => `o${i}`);
    const all = (value: number) => Object.fromEntries(ids.map((id) => [id, value]));
    const payouts = Array.from({ length: 200 }, (): PayoutRecord => ({ balanceLeft: 300, earnings: all(10) }));
    const held = heldEarnings(payouts, all(5), ids);
    // 300 were left of 400, so 30 orders can have 5 left each. Never less than that, nor more than 5 of all 40.
    expect(held).toBeGreaterThanOrEqual(150);
    expect(held).toBeLessThanOrEqual(200);
  });

  it("is safe over 1,000 random histories", () => {
    for (let seed = 1; seed <= 1_000; seed += 1) {
      const next = randomOf(seed);
      const upTo = (n: number) => Math.floor(next() * (n + 1));
      // In every third history returns also charge more than what is left of the order.
      const debts = seed % 3 === 0;
      const really = new MoneyLeft(next);
      const earned = new Map<string, number>(); // each order's part, as the ledger counts it: a charge at once, an earning when it matures
      const open = new Set<string>();
      let payouts: PayoutRecord[] = [];
      let balance = 0;
      let last: { amount: number; before: PayoutRecord[] } | null = null;
      const heldInAll = () => heldEarnings(payouts, Object.fromEntries(earned), [...open]);
      const held = () => Number(heldPart(BigInt(balance), BigInt(heldInAll())));
      const any = (ids: string[]) => ids[Math.floor(next() * ids.length)];
      const log: string[] = [];
      const matures = (id: string) => {
        const { pending } = really.pending.get(id)!;
        really.matures(id);
        earned.set(id, earned.get(id)! + pending);
        balance += pending;
        log.push(`${id} matures`);
      };

      for (let step = 0; step < 30; step += 1) {
        const action = next();
        const was = held();
        const why = () => `${seed}: ${log.join(", ")}`;
        if (action < 0.22 || earned.size === 0) {
          const [id, amount] = [`o${earned.size}`, 1 + upTo(20)];
          earned.set(id, 0);
          really.earns(id, amount);
          log.push(`${id} earns ${amount}`);
          // Without a hold at once; otherwise later, and not always in the order of delivery (48 or 168 hours).
          if (next() < 0.4) matures(id);
        } else if (action < 0.34) {
          const id = any([...really.pending.keys()]);
          if (id === undefined) continue;
          matures(id);
        } else if (action < 0.46) {
          const id = any([...earned.keys()])!;
          const amount = upTo(debts ? 10 : really.of(id));
          earned.set(id, earned.get(id)! - amount);
          balance -= amount;
          really.charges(id, amount);
          log.push(`${id} gives back ${amount}`);
        } else if (action < 0.58) {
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
        } else if (action < 0.75 && last) {
          // Only the last payout can still fail.
          log.push("the payout fails");
          balance += last.amount;
          payouts = last.before;
          last = null;
          // From here on nobody could say what is left of each order.
          if (!really.fails()) break;
        } else if (action < 0.79 && balance > 0) {
          // The build before M4b knows no holds and leaves no record.
          const amount = 1 + upTo(balance - 1);
          really.pays(amount);
          balance -= amount;
          last = { amount, before: payouts };
          log.push(`the earlier build pays ${amount}`);
        } else {
          const payable = Math.max(0, balance) - was;
          expect(payable, why()).toBeGreaterThanOrEqual(0);
          if (payable === 0) continue;
          const amount = next() < 0.4 ? payable : 1 + upTo(payable - 1);
          log.push(`pays ${amount}`);
          expect(really.pays(amount, open), `${why()}, which needs held money`).toBe(0);
          balance -= amount;
          last = { amount, before: payouts };
          const earnings = Object.fromEntries([...earned].filter(([, value]) => value > 0));
          payouts = [...payouts, { balanceLeft: mostLeft(balance, [...really.pending.values()]), earnings }];
          expect(held(), why()).toBe(was);
        }
        // Enough, however much of it is on the balance now: the rest comes back when a returned order's earning matures.
        expect(heldInAll(), why()).toBeGreaterThanOrEqual(really.left(open));
        expect(held(), why()).toBeLessThanOrEqual([...open].reduce((sum, id) => sum + Math.max(0, earned.get(id)!), 0));
        expect(held(), why()).toBeLessThanOrEqual(Math.max(0, balance));
      }
    }
  });
});
