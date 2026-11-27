import { describe, it, expect, vi, beforeEach } from "vitest";
import { deleteUserData } from "@/lib/delete-user";

const { db, withTransaction, stripe, tx, deleteCallCount, cancelCalledWith, setSubscription, setCancelReject, reset } = vi.hoisted(() => {
  let subByUserId = new Map<string, { stripeSubscriptionId: string | null }>();
  let cancelReject = false;
  const cancelCalledWith: string[] = [];
  const deleteCallCount = { n: 0 };

  const notebooks = [
    {
      id: "nb_1",
      ownerId: "u1",
      sources: [
        { id: "src_1", storagePublicId: "pub_1", type: "PDF" },
        { id: "src_2", storagePublicId: null, type: "TEXT" },
      ],
      audioOverviews: [{ id: "au_1", audioPublicId: "au_pub_1" }],
    },
  ];

  const tx = {
    reviewLog: { deleteMany: vi.fn(async () => { deleteCallCount.n++; }) },
    reviewCard: { deleteMany: vi.fn(async () => { deleteCallCount.n++; }) },
    userMemory: { deleteMany: vi.fn(async () => { deleteCallCount.n++; }) },
    creditTransaction: { deleteMany: vi.fn(async () => { deleteCallCount.n++; }) },
    subscription: { deleteMany: vi.fn(async () => { deleteCallCount.n++; }) },
    stripeCustomer: { deleteMany: vi.fn(async () => { deleteCallCount.n++; }) },
    userCredits: { deleteMany: vi.fn(async () => { deleteCallCount.n++; }) },
    notebook: { deleteMany: vi.fn(async () => { deleteCallCount.n++; }) },
  };

  const withTransaction = vi.fn(async (fn: (tx: any) => Promise<void>) => fn(tx));

  const db = {
    notebook: { findMany: vi.fn(async () => notebooks) },
    subscription: { findUnique: vi.fn(async ({ where }: any) => subByUserId.get(where.userId) ?? null) },
    $transaction: withTransaction,
  };

  const stripe = {
    subscriptions: {
      cancel: vi.fn(async (id: string) => {
        cancelCalledWith.push(id);
        if (cancelReject) throw new Error("cancel failed");
      }),
    },
  };

  return {
    db,
    withTransaction,
    stripe,
    tx,
    deleteCallCount: () => deleteCallCount.n,
    cancelCalledWith,
    setSubscription: (userId: string, stripeSubscriptionId: string | null) => {
      subByUserId.set(userId, { stripeSubscriptionId });
    },
    setCancelReject: (v: boolean) => { cancelReject = v; },
    reset: () => {
      subByUserId = new Map();
      cancelReject = false;
      cancelCalledWith.length = 0;
      deleteCallCount.n = 0;
      vi.clearAllMocks();
    },
  };
});

vi.mock("@/lib/db", () => ({ db, withTransaction }));
vi.mock("@/lib/stripe", () => ({ stripe, isStripeConfigured: true }));
vi.mock("@/lib/cloudinary", () => ({ cloudinaryEnabled: vi.fn(() => true), destroyAsset: vi.fn() }));
vi.mock("@/lib/qdrant", () => ({ deleteBySource: vi.fn() }));

describe("deleteUserData", () => {
  beforeEach(() => {
    reset();
  });

  it("calls Stripe cancel before any DB delete and aborts if cancel fails", async () => {
    // Cancel succeeds -> Stripe cancel is called first, then DB deletes run.
    setSubscription("u1", "sub_1");
    await deleteUserData("u1");

    expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
    expect(cancelCalledWith).toEqual(["sub_1"]);
    expect(deleteCallCount()).toBeGreaterThan(0);
    expect(tx.notebook.deleteMany).toHaveBeenCalled();
  });

  it("aborts and deletes nothing when Stripe cancel fails", async () => {
    setSubscription("u1", "sub_1");
    setCancelReject(true);

    await expect(deleteUserData("u1")).rejects.toThrow("cancel failed");

    expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
    expect(deleteCallCount()).toBe(0);
    expect(tx.notebook.deleteMany).not.toHaveBeenCalled();
  });

  it("skips Stripe cancel when there is no subscription, but still deletes", async () => {
    setSubscription("u1", null);
    await deleteUserData("u1");

    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(deleteCallCount()).toBeGreaterThan(0);
  });
});
