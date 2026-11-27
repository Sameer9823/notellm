import { db, withTransaction } from "@/lib/db";
import { stripe, isStripeConfigured } from "@/lib/stripe";
import { cloudinaryEnabled, destroyAsset } from "@/lib/cloudinary";
import { deleteBySource, deleteMemoriesByUser } from "@/lib/qdrant";
import { describeError } from "@/lib/utils";

type CloudinaryResourceType = "image" | "video" | "raw";

/** True when a Stripe cancel can be treated as success: the subscription is
 *  already cancelled or no longer exists, so there is nothing to abort on. */
function isCancelAlreadyHandledError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | undefined;
  const code = e?.code;
  const message = (e?.message ?? "").toLowerCase();
  if (code === "resource_missing") return true; // Stripe: no such subscription
  if (/already (canceled|cancelled)/.test(message)) return true;
  if (/no such subscription/.test(message)) return true;
  return false;
}

/** Deletes ALL user data irreversibly.
 *
 * Order matters:
 *  1. Cancel the Stripe subscription first — never delete data while billing
 *     is still active. If the cancel fails we abort before touching anything.
 *     A subscription that is already cancelled (or already gone) is not an
 *     error — deletion proceeds.
 *  2. Collect source/audio IDs, then strip Qdrant vectors and Cloudinary
 *     assets (best-effort) before the Postgres rows go away, mirroring the
 *     single-notebook/source delete routes.
 *  3. DB deletes in dependency order (children first), notebooks last.
 */
export async function deleteUserData(userId: string): Promise<void> {
  // 1. Cancel Stripe subscription before any data deletion.
  if (isStripeConfigured && stripe) {
    const sub = await db.subscription.findUnique({
      where: { userId },
      select: { stripeSubscriptionId: true, status: true },
    });
    if (sub?.stripeSubscriptionId && sub.status !== "CANCELED") {
      try {
        await stripe.subscriptions.cancel(sub.stripeSubscriptionId);
      } catch (err) {
        if (isCancelAlreadyHandledError(err)) {
          // Already cancelled / no such subscription — treat as success.
        } else {
          throw new Error(
            `Refusing to delete user data: could not cancel Stripe subscription ${sub.stripeSubscriptionId} (${describeError(err)})`
          );
        }
      }
    }
  }

  // 2. Collect what needs external cleanup before the notebook rows go away.
  const notebooks = await db.notebook.findMany({
    where: { ownerId: userId },
    include: {
      sources: { select: { id: true, storagePublicId: true, type: true } },
      audioOverviews: { select: { audioPublicId: true } },
    },
  });

  const sourceIds: string[] = [];
  const storageAssets: { publicId: string; resourceType: CloudinaryResourceType }[] = [];
  const audioPublicIds: string[] = [];

  for (const notebook of notebooks) {
    for (const source of notebook.sources) {
      sourceIds.push(source.id);
      if (source.storagePublicId) {
        storageAssets.push({
          publicId: source.storagePublicId,
          resourceType: source.type === "IMAGE" ? "image" : "raw",
        });
      }
    }
    for (const audio of notebook.audioOverviews) {
      if (audio.audioPublicId) audioPublicIds.push(audio.audioPublicId);
    }
  }

  // External cleanup (best-effort) before Postgres deletes. Every failure is
  // logged with context but never aborts deletion.
  const cloudinaryOps = [
    ...storageAssets.map(({ publicId, resourceType }) => ({
      label: "cloudinary asset",
      id: publicId,
      promise: destroyAsset(publicId, resourceType),
    })),
    ...audioPublicIds.map((publicId) => ({
      label: "cloudinary audio",
      id: publicId,
      promise: destroyAsset(publicId, "video"),
    })),
  ];
  if (cloudinaryEnabled()) {
    const settled = await Promise.allSettled(cloudinaryOps.map((o) => o.promise));
    settled.forEach((result, i) => {
      if (result.status === "rejected") {
        // eslint-disable-next-line no-console
        console.error(
          `[delete-user] cleanup failed for ${cloudinaryOps[i].label} ${cloudinaryOps[i].id}:`,
          describeError(result.reason)
        );
      }
    });
  }
  const qdrantSettled = await Promise.allSettled(
    sourceIds.map((sourceId) => deleteBySource(sourceId))
  );
  qdrantSettled.forEach((result, i) => {
    if (result.status === "rejected") {
      // eslint-disable-next-line no-console
      console.error(
        `[delete-user] cleanup failed for qdrant source ${sourceIds[i]}:`,
        describeError(result.reason)
      );
    }
  });

  // Remove the user's memory vectors from Qdrant before Postgres deletes.
  try {
    await deleteMemoriesByUser(userId);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[delete-user] cleanup failed for qdrant memories ${userId}:`, describeError(err));
  }

  // 3. DB deletes in dependency order (children first), notebooks last.
  await withTransaction(async (tx) => {
    await tx.reviewLog.deleteMany({ where: { userId } });
    await tx.reviewCard.deleteMany({ where: { userId } });
    await tx.userMemory.deleteMany({ where: { userId } });
    await tx.creditTransaction.deleteMany({ where: { userId } });
    await tx.subscription.deleteMany({ where: { userId } });
    await tx.stripeCustomer.deleteMany({ where: { userId } });
    await tx.userCredits.deleteMany({ where: { userId } });
    await tx.notebook.deleteMany({ where: { ownerId: userId } });
  });
}
