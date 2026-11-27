import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { signUpload, cloudinaryEnabled } from "@/lib/cloudinary";
import { z } from "zod";
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from "@/lib/rate-limit";

const querySchema = z.object({
  // A single safe path segment the client may suggest; everything else is
  // ignored. The folder is built server-side so the client can't write
  // outside its own `footnote/<userId>/` subtree.
  subfolder: z.string().regex(/^[a-z0-9_-]+$/).optional(),
  resourceType: z.enum(["image", "video", "raw"]).optional(),
});

export const maxDuration = 10;

/** Returns a Cloudinary upload signature so the browser can POST
 *  directly to Cloudinary without the API secret ever touching the client.
 *  Auth-gated (must be signed in) so anonymous users can't mint signatures.
 *
 *  The folder is built server-side as `footnote/${userId}/<subfolder>` and
 *  client-supplied folder paths and publicId are ignored — Cloudinary assigns
 *  the publicId and returns it in the upload response. */
export async function GET(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  if (!cloudinaryEnabled()) {
    return NextResponse.json({ error: "Cloudinary is not configured" }, { status: 503 });
  }

  // Rate-limit per user — the signature authorizes a direct upload, so cap
  // how often a single user can mint them, same as the other mutation routes.
  const rl = await checkRateLimit(
    `ratelimit:cloudinary-signature:${userId}`,
    RATE_LIMITS.cloudinarySignature.limit,
    RATE_LIMITS.cloudinarySignature.windowSec
  );
  if (!rl.allowed) return rateLimitResponse(rl);

  const { searchParams } = req.nextUrl;
  const parsed = querySchema.safeParse({
    subfolder: searchParams.get("subfolder") ?? undefined,
    resourceType: searchParams.get("resourceType") ?? undefined,
  });

  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const subfolder = parsed.data.subfolder ?? "uploads";
  const folder = `footnote/${userId}/${subfolder}`;

  const signature = signUpload({
    folder,
    resourceType: parsed.data.resourceType,
    // publicId intentionally dropped: Cloudinary assigns one and returns it,
    // which the client uses as storagePublicId.
  });

  return NextResponse.json(signature);
}
