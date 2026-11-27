import { db, withTransaction } from "@/lib/db";
import { CREDITS_MAX } from "@/lib/credits";
import { Prisma } from "@prisma/client";
import type { CreditTransactionType } from "@prisma/client";

/**
 * Purchased-credit ledger, ported from sourcelm's lib/credits.ts. This is
 * deliberately a SEPARATE pool from the free-tier fixed-window UserCredits
 * balance (src/lib/credits.ts): that balance resets to CREDITS_MAX every
 * window and would silently wipe out anything paid for, so purchases and
 * subscription grants land here instead, as an append-only, never-expiring
 * balance that `consumeCredits` falls back to once the free window is
 * exhausted (see the wiring in src/lib/credits.ts).
 */

export async function getPurchasedBalance(userId: string): Promise<number> {
  const last = await db.creditTransaction.findFirst({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: { balanceAfter: true },
  });
  return last?.balanceAfter ?? 0;
}

export async function grantCredits(
  params: {
    userId: string;
    amount: number;
    type: CreditTransactionType;
    description: string;
    metadata?: Record<string, unknown>;
  },
  tx?: Prisma.TransactionClient
) {
  const { userId, amount, type, description, metadata } = params;
  const run = async (t: Prisma.TransactionClient) => {
    const now = new Date();
    // Ensure a UserCredits row exists, then lock it so concurrent grants and
    // spends for the same user serialize on the row (same pattern as
    // credits.ts: consumeCredits).
    await t.userCredits.upsert({
      where: { userId },
      create: { userId, balance: CREDITS_MAX, windowStart: now },
      update: {},
    });
    await t.$queryRaw`SELECT 1 FROM "UserCredits" WHERE "userId" = ${userId} FOR UPDATE`;

    const last = await t.creditTransaction.findFirst({
      where: { userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { balanceAfter: true },
    });
    const balanceAfter = (last?.balanceAfter ?? 0) + amount;
    return t.creditTransaction.create({
      data: {
        userId,
        type,
        amount,
        balanceAfter,
        description,
        metadata: (metadata ?? undefined) as Prisma.InputJsonValue,
      },
    });
  };
  if (tx) return run(tx);
  return withTransaction(run);
}

export async function listTransactions(userId: string, limit = 50) {
  return db.creditTransaction.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
}
