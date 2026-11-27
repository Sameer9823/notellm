import { db, withTransaction } from "@/lib/db";
import { stripe } from "@/lib/stripe";
import { CREDIT_PACKS, SUBSCRIPTION_PLANS, findPlanByPriceId } from "@/lib/billing-config";
import { grantCredits, getPurchasedBalance } from "@/lib/credit-ledger";
import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";

function requireStripe(): Stripe {
  if (!stripe) {
    throw new Error("Stripe is not configured. Set STRIPE_SECRET_KEY to enable billing.");
  }
  return stripe;
}

export async function getOrCreateStripeCustomerId(userId: string, email: string, name: string): Promise<string> {
  const client = requireStripe();
  const existing = await db.stripeCustomer.findUnique({ where: { userId } });
  if (existing) return existing.stripeCustomerId;

  const customer = await client.customers.create({ email, name, metadata: { userId } });
  await db.stripeCustomer.create({ data: { userId, stripeCustomerId: customer.id } });
  return customer.id;
}

export async function createCheckoutSession(params: {
  userId: string;
  email: string;
  name: string;
  kind: "pack" | "subscription";
  id: string;
  appUrl: string;
}) {
  const { userId, email, name, kind, id, appUrl } = params;

  const item = kind === "pack" ? CREDIT_PACKS.find((p) => p.id === id) : SUBSCRIPTION_PLANS.find((p) => p.id === id);
  if (!item) throw new Error("Unknown plan or pack");
  if (!item.stripePriceId) {
    throw new Error(`Stripe price id not configured for ${id}. Set the matching env var.`);
  }

  const customerId = await getOrCreateStripeCustomerId(userId, email, name);

  const client = requireStripe();
  const session = await client.checkout.sessions.create(
    {
      customer: customerId,
      mode: kind === "pack" ? "payment" : "subscription",
      line_items: [{ price: item.stripePriceId, quantity: 1 }],
      success_url: `${appUrl}/dashboard/billing?checkout=success`,
      cancel_url: `${appUrl}/dashboard/billing?checkout=cancelled`,
      metadata: { userId, kind, planId: id },
      payment_intent_data: kind === "pack" ? { metadata: { userId, planId: id } } : undefined,
      subscription_data: kind === "subscription" ? { metadata: { userId, planId: id } } : undefined,
    },
    { idempotencyKey: `footnote-${kind}-${userId}-${id}-${Date.now()}` }
  );

  return session;
}

export async function createBillingPortalSession(userId: string, appUrl: string) {
  const client = requireStripe();
  const customer = await db.stripeCustomer.findUnique({ where: { userId } });
  if (!customer) throw new Error("No billing account yet");

  const portal = await client.billingPortal.sessions.create({
    customer: customer.stripeCustomerId,
    return_url: `${appUrl}/dashboard/billing`,
  });

  return portal;
}

/** Idempotently marks a webhook event as processed. Returns true if this
 *  delivery was the first to claim the event, false if it was already
 *  handled. Uses createMany(skipDuplicates) so a duplicate never aborts the
 *  surrounding Postgres transaction (unlike create + P2002 catch). */
async function claimEvent(tx: Prisma.TransactionClient, eventId: string): Promise<boolean> {
  const r = await tx.processedStripeEvent.createMany({ data: [{ id: eventId }], skipDuplicates: true });
  return r.count === 1;
}

export async function handleCheckoutCompleted(
  session: Stripe.Checkout.Session,
  eventId: string,
  tx?: Prisma.TransactionClient
) {
  const c = tx ?? db;
  if (!(await claimEvent(c, eventId))) return;

  const userId = session.metadata?.userId;
  const kind = session.metadata?.kind;
  const planId = session.metadata?.planId;
  if (!userId || kind !== "pack" || !planId) return;

  const pack = CREDIT_PACKS.find((p) => p.id === planId);
  if (!pack) return;

  await grantCredits(
    {
      userId,
      amount: pack.credits,
      type: "PURCHASE",
      description: `Purchased ${pack.name}`,
      metadata: { stripeSessionId: session.id, packId: pack.id },
    },
    c
  );
}

export async function handleInvoicePaid(
  invoice: Stripe.Invoice,
  eventId: string,
  tx?: Prisma.TransactionClient
) {
  if (!(await claimEvent(tx ?? db, eventId))) return;

  let subscriptionId: string | undefined;
  const subscription = (invoice as Stripe.Invoice & { subscription?: string | Stripe.Subscription }).subscription;
  if (typeof subscription === "string") {
    subscriptionId = subscription;
  } else if (subscription && typeof subscription === "object" && "id" in subscription) {
    subscriptionId = subscription.id;
  } else if (
    "parent" in invoice &&
    invoice.parent &&
    typeof invoice.parent === "object" &&
    "subscription_details" in invoice.parent &&
    invoice.parent.subscription_details &&
    typeof invoice.parent.subscription_details.subscription === "string"
  ) {
    subscriptionId = invoice.parent.subscription_details.subscription;
  }

  if (!subscriptionId) return;

  const sub = await (tx ?? db).subscription.findUnique({ where: { stripeSubscriptionId: subscriptionId } });
  if (!sub) throw new Error("subscription not synced yet"); // webhook retries until subscription.created fires

  const plan = SUBSCRIPTION_PLANS.find((p) => p.id === sub.planId);
  if (!plan) return;

  await grantCredits(
    {
      userId: sub.userId,
      amount: plan.monthlyCredits,
      type: "SUBSCRIPTION_GRANT",
      description: `${plan.name} monthly renewal`,
      metadata: { invoiceId: invoice.id },
    },
    tx ?? db
  );
}

/** Marks a subscription canceled without ever creating a row. Used for
 *  customer.subscription.deleted so a deleted account's subscription can't
 *  be recreated by a late-arriving webhook after the user's data is gone.
 *  If no row matches, this is a no-op. */
export async function markSubscriptionCanceled(subscription: Stripe.Subscription) {
  await db.subscription.updateMany({
    where: { stripeSubscriptionId: subscription.id },
    data: { status: "CANCELED", cancelAtPeriodEnd: subscription.cancel_at_period_end },
  });
}

export async function upsertSubscriptionFromStripe(subscription: Stripe.Subscription) {
  const userId = subscription.metadata?.userId;
  const planId = subscription.metadata?.planId;
  const priceId = subscription.items.data[0]?.price.id;
  if (!userId) return;

  const resolvedPlanId = planId ?? findPlanByPriceId(priceId ?? "")?.id ?? "unknown";
  const currentPeriodEnd = subscription.items.data[0]?.current_period_end;

  await db.subscription.upsert({
    where: { stripeSubscriptionId: subscription.id },
    create: {
      userId,
      stripeSubscriptionId: subscription.id,
      stripePriceId: priceId ?? "",
      planId: resolvedPlanId,
      status: mapStripeStatus(subscription.status),
      currentPeriodEnd: currentPeriodEnd ? new Date(currentPeriodEnd * 1000) : new Date(),
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
    },
    update: {
      status: mapStripeStatus(subscription.status),
      currentPeriodEnd: currentPeriodEnd ? new Date(currentPeriodEnd * 1000) : undefined,
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
    },
  });
}

function mapStripeStatus(
  status: Stripe.Subscription.Status
): "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELED" | "INCOMPLETE" | "UNPAID" {
  switch (status) {
    case "active":
      return "ACTIVE";
    case "trialing":
      return "TRIALING";
    case "past_due":
      return "PAST_DUE";
    case "canceled":
      return "CANCELED";
    case "unpaid":
      return "UNPAID";
    default:
      return "INCOMPLETE";
  }
}

export async function getBillingSummary(userId: string) {
  const [purchasedBalance, subscription] = await Promise.all([
    getPurchasedBalance(userId),
    db.subscription.findUnique({ where: { userId } }),
  ]);

  return { purchasedBalance, subscription };
}
