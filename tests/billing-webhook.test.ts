import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// No real test DB is available (vitest DATABASE_URL is a dummy), so the
// transaction layer is mocked below. Mock env too so STRIPE_WEBHOOK_SECRET is
// visible before billing-config caches serverEnv at import time.
vi.mock("@/lib/env", () => ({
  serverEnv: {
    database: { url: "postgresql://user:pass@host:5432/db", directUrl: "postgresql://user:pass@host:5432/db" },
    clerk: { secretKey: "sk_test", webhookSecret: undefined },
    stripe: {
      enabled: true,
      secretKey: "sk_test_123",
      webhookSecret: "whsec_test",
      prices: { packStarter: undefined, packPro: undefined, packPower: undefined, planPlus: undefined, planPro: undefined },
    },
    credits: { maxPerWindow: 200, windowHours: 6 },
    qdrant: { url: "http://localhost:6333", apiKey: "k", collection: "c", memoryCollection: "m" },
    redis: { url: "redis://localhost:6379" },
    cloudinary: { enabled: false, cloudName: undefined, apiKey: undefined, apiSecret: undefined },
    healthToken: "ht",
    isProduction: false,
    nodeEnv: "test",
  },
}));

const { db, withTransaction, stripe, isStripeConfigured, setShouldGrantFail, setSubscriptionId, processedEvents, creditTransactions, reset } = vi.hoisted(() => {
  const processedEvents = new Set<string>();
  const creditTransactions: any[] = [];
  let shouldGrantFail = false;
  let subscriptionId = "sub_1";
  // Serializes transactions like a real transaction would.
  let previous = Promise.resolve();

  const invoice = { id: "in_1", subscription: subscriptionId };
  const event = { type: "invoice.paid", data: { object: invoice }, id: "evt_webhook" };

  const tx = {
    userCredits: { upsert: vi.fn(async () => {}) },
    $queryRaw: vi.fn(async () => [{ ok: true }]),
    processedStripeEvent: {
      createMany: vi.fn(async ({ data }: any) => {
        const id = data[0].id;
        if (processedEvents.has(id)) {
          return { count: 0 }; // skipDuplicates: duplicate is a no-op, never aborts the tx
        }
        processedEvents.add(id);
        return { count: 1 };
      }),
    },
    creditTransaction: {
      findFirst: vi.fn(async (args: any) => {
        const userTxs = creditTransactions.filter((t) => t.userId === args.where.userId);
        const last = userTxs[userTxs.length - 1];
        return last ? { balanceAfter: last.balanceAfter } : null;
      }),
      create: vi.fn(async ({ data }: any) => {
        if (shouldGrantFail) throw new Error("grant failed");
        const prevTx = creditTransactions.filter((t) => t.userId === data.userId);
        const prev = prevTx.length ? prevTx[prevTx.length - 1].balanceAfter : 0;
        const balanceAfter = prev + data.amount;
        creditTransactions.push({ ...data, balanceAfter });
        return { ...data, balanceAfter };
      }),
    },
    subscription: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.stripeSubscriptionId === subscriptionId) {
          return { id: "s1", userId: "user_1", stripeSubscriptionId: subscriptionId, planId: "plan_plus", status: "ACTIVE" };
        }
        return null;
      }),
    },
  };

  const withTransaction = vi.fn(async (fn: (tx: any) => Promise<any>): Promise<any> => {
    const processedSnapshot = new Set(processedEvents);
    const creditSnapshot = creditTransactions.slice();
    try {
      return await fn(tx);
    } catch (err) {
      // Roll back on failure so a failed grant leaves no processedStripeEvent row.
      processedEvents.clear();
      processedSnapshot.forEach((e) => processedEvents.add(e));
      creditTransactions.length = 0;
      creditSnapshot.forEach((t) => creditTransactions.push(t));
      throw err;
    }
  });

  return {
    db: { $transaction: withTransaction },
    withTransaction,
    stripe: { webhooks: { constructEvent: vi.fn(() => event) } },
    isStripeConfigured: true,
    setShouldGrantFail: (v: boolean) => { shouldGrantFail = v; },
    setSubscriptionId: (id: string) => { subscriptionId = id; },
    processedEvents,
    creditTransactions,
    reset: () => {
      processedEvents.clear();
      creditTransactions.length = 0;
      shouldGrantFail = false;
      subscriptionId = "sub_1";
      previous = Promise.resolve();
    },
  };
});

vi.mock("@/lib/db", () => ({ db, withTransaction }));
vi.mock("@/lib/stripe", () => ({ stripe, isStripeConfigured }));

import { POST } from "@/app/api/billing/webhook/route";

describe("POST /api/billing/webhook", () => {
  beforeEach(() => {
    reset();
  });

  it("returns 500 when the grant fails, leaves no processedStripeEvent row, and the retry grants exactly once", async () => {
    setShouldGrantFail(true);

    const req1 = new NextRequest("http://localhost/api/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": "sig" },
    });
    const res1 = await POST(req1);
    expect(res1.status).toBe(500);
    expect(processedEvents.size).toBe(0);

    // Retry with the same event id — the grant now succeeds exactly once.
    setShouldGrantFail(false);
    const req2 = new NextRequest("http://localhost/api/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": "sig" },
    });
    const res2 = await POST(req2);
    expect(res2.status).toBe(200);
    expect(processedEvents.has("evt_webhook")).toBe(true);
    expect(processedEvents.size).toBe(1);

    const userTxs = creditTransactions.filter((t) => t.userId === "user_1");
    expect(userTxs.length).toBe(1);
    expect(userTxs[0].balanceAfter).toBe(1000); // plan_plus.monthlyCredits
  });

  it("returns 500 when invoice.paid arrives before subscription.created, then grants exactly once on retry", async () => {
    // No subscription row synced yet -> claim commits, then the throw rolls
    // back the tx (undoing the claim), route returns 500, Stripe retries.
    setSubscriptionId("sub_missing");

    const req1 = new NextRequest("http://localhost/api/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": "sig" },
    });
    const res1 = await POST(req1);
    expect(res1.status).toBe(500);
    expect(processedEvents.size).toBe(0);

    // Retry after subscription.created has synced the row.
    setSubscriptionId("sub_1");
    const req2 = new NextRequest("http://localhost/api/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": "sig" },
    });
    const res2 = await POST(req2);
    expect(res2.status).toBe(200);
    expect(processedEvents.has("evt_webhook")).toBe(true);
    expect(processedEvents.size).toBe(1);

    const userTxs = creditTransactions.filter((t) => t.userId === "user_1");
    expect(userTxs.length).toBe(1);
    expect(userTxs[0].balanceAfter).toBe(1000);
  });

  it("treats a duplicate webhook event as a no-op returning 200 (skipDuplicates)", async () => {
    // First delivery claims and grants.
    const req1 = new NextRequest("http://localhost/api/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": "sig" },
    });
    const res1 = await POST(req1);
    expect(res1.status).toBe(200);
    expect(processedEvents.size).toBe(1);

    // Duplicate delivery with the same event id: createMany skipDuplicates
    // returns count 0, handleInvoicePaid returns early, no second grant.
    const req2 = new NextRequest("http://localhost/api/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": "sig" },
    });
    const res2 = await POST(req2);
    expect(res2.status).toBe(200);
    expect(processedEvents.size).toBe(1);

    const userTxs = creditTransactions.filter((t) => t.userId === "user_1");
    expect(userTxs.length).toBe(1);
    expect(userTxs[0].balanceAfter).toBe(1000);
  });
});
