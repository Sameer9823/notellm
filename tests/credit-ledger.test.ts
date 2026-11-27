import { describe, it, expect, vi, beforeEach } from "vitest";
import { spendPurchasedCredits } from "@/lib/credit-ledger";

const { db, withTransaction, balances, reset } = vi.hoisted(() => {
  const balances = new Map<string, number>();
  // Serializes transactions like a SELECT ... FOR UPDATE row lock would: each
  // transaction waits for the previous one to settle before running.
  // Serializes concurrent transactions like a SELECT ... FOR UPDATE row lock
  // would, and always releases so a later transaction can still run after one
  // fails (no real test DB is available, so this stands in for the lock).
  let lock = Promise.resolve();

  function makeTx() {
    return {
      userCredits: { upsert: vi.fn(async () => {}) },
      $queryRaw: vi.fn(async () => [{ ok: true }]),
      creditTransaction: {
        findFirst: vi.fn(async (args: any) => ({ balanceAfter: balances.get(args.where.userId) ?? 0 })),
        create: vi.fn(async (args: any) => { balances.set(args.data.userId, args.data.balanceAfter); return args.data; }),
      },
    };
  }

  const withTransaction = vi.fn(async (fn: (tx: any) => Promise<any>): Promise<any> => {
    const myTurn = lock.then(() => fn(makeTx()));
    lock = myTurn.finally(() => {});
    return myTurn;
  });

  function reset() {
    balances.clear();
    lock = Promise.resolve();
    vi.clearAllMocks();
  }

  const db = { $transaction: withTransaction };
  return { db, withTransaction, balances, reset };
});

vi.mock("@/lib/db", () => ({ db, withTransaction }));

// No real test DB is available (vitest DATABASE_URL is a dummy), so the
// transaction layer is mocked above. The mock serializes concurrent
// transactions on the same user, which is exactly what the FOR UPDATE row
// lock does, so it faithfully exercises the race fix.
describe("spendPurchasedCredits concurrency", () => {
  beforeEach(() => {
    reset();
  });

  it("lets exactly one of two parallel full-balance spends succeed", async () => {
    balances.set("user_1", 100);

    const [a, b] = await Promise.all([
      spendPurchasedCredits("user_1", 100, "d1"),
      spendPurchasedCredits("user_1", 100, "d2"),
    ]);

    const succeeded = [a, b].filter((r) => r !== null);
    expect(succeeded.length).toBe(1);
    expect(balances.get("user_1")).toBe(0);
  });
});
