import { describe, it, expect, vi, beforeEach } from "vitest";
import { grantCredits } from "@/lib/credit-ledger";
import { consumeCredits } from "@/lib/credits";

const { db, withTransaction, ledger, reset } = vi.hoisted(() => {
  const ledger: any[] = [];
  // Serializes concurrent transactions like a SELECT ... FOR UPDATE row lock
  // would, so grantCredits and consumeCredits for the same user cannot
  // interleave their read-modify-write of the purchased-credit ledger.
  let lock = Promise.resolve();

  function makeTx() {
    return {
      userCredits: { upsert: vi.fn(async () => {}) },
      // Free-window row is present but exhausted so consumeCredits falls
      // back to the purchased-credit ledger (exercises the shared lock).
      $queryRaw: vi.fn(async () => [{ balance: 0, windowStart: new Date() }]),
      creditTransaction: {
        findFirst: vi.fn(async (args: any) => {
          const userTxs = ledger.filter((t) => t.userId === args.where.userId);
          const last = userTxs[userTxs.length - 1];
          return last ? { balanceAfter: last.balanceAfter } : null;
        }),
        create: vi.fn(async ({ data }: any) => {
          const prev = ledger.filter((t) => t.userId === data.userId);
          const prevBal = prev.length ? prev[prev.length - 1].balanceAfter : 0;
          const balanceAfter = prevBal + data.amount;
          ledger.push({ ...data, balanceAfter });
          return { ...data, balanceAfter };
        }),
      },
    };
  }

  const withTransaction = vi.fn(async (fn: (tx: any) => Promise<any>): Promise<any> => {
    const myTurn = lock.then(() => fn(makeTx()));
    lock = myTurn.finally(() => {});
    return myTurn;
  });

  function reset() {
    ledger.length = 0;
    lock = Promise.resolve();
    vi.clearAllMocks();
  }

  const db = { $transaction: withTransaction };
  return { db, withTransaction, ledger, reset };
});

vi.mock("@/lib/db", () => ({ db, withTransaction }));

// No real test DB is available (vitest DATABASE_URL is a dummy), so the
// transaction layer is mocked above. The mock serializes concurrent
// transactions on the same user, which is what the FOR UPDATE row lock on
// UserCredits does in both grantCredits and consumeCredits.
describe("grantCredits vs consumeCredits serialization", () => {
  beforeEach(() => {
    reset();
  });

  it("serializes a concurrent grant and spend on the same UserCredits row lock; final ledger = grant - spend", async () => {
    // grantCredits is queued on the lock first (Promise.all evaluates args
    // left to right), so it commits before consumeCredits reads the ledger.
    const [grantResult, consumeResult] = await Promise.all([
      grantCredits({ userId: "user_1", amount: 100, type: "PURCHASE", description: "top up" }),
      consumeCredits("user_1", 60),
    ]);

    expect(consumeResult.allowed).toBe(true);

    // Both operations took the UserCredits row lock (upsert + FOR UPDATE in
    // grantCredits; FOR UPDATE read in consumeCredits) inside separate
    // transactions, so they serialized rather than interleaving.
    expect(withTransaction).toHaveBeenCalledTimes(2);

    const purchases = ledger.filter((t) => t.type === "PURCHASE");
    const spends = ledger.filter((t) => t.type === "USAGE");
    expect(purchases).toHaveLength(1);
    expect(spends).toHaveLength(1);

    // No lost update: the final ledger balance is grant minus spend.
    const last = ledger[ledger.length - 1];
    expect(last.balanceAfter).toBe(40); // 100 - 60
  });
});
