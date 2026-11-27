import { QdrantClient } from "@qdrant/js-client-rest";
import { serverEnv } from "@/lib/env";
import { describeError } from "@/lib/utils";

const _env = serverEnv.qdrant;
export const COLLECTION = _env.collection;
const EMBEDDING_DIM = 1536;

function normalizeQdrantUrl(url: string): string {
  let normalized = url;
  if (!/^https?:\/\//i.test(normalized)) {
    normalized = `https://${normalized}`;
  }
  return normalized.replace(/\/+$/, "");
}

const qdrantUrl = normalizeQdrantUrl(_env.url);
const globalForQdrant = globalThis as unknown as { qdrant?: QdrantClient };

export const qdrant =
  globalForQdrant.qdrant ??
  new QdrantClient({
    url: qdrantUrl,
    apiKey: _env.apiKey,
  });

if (!serverEnv.isProduction) globalForQdrant.qdrant = qdrant;

let ensured = false;

export async function ensureCollection() {
  if (ensured) return;
  try {
    const collections = await qdrant.getCollections();
    const exists = collections.collections.some((c) => c.name === COLLECTION);

    if (!exists) {
      await qdrant.createCollection(COLLECTION, {
        vectors: { size: EMBEDDING_DIM, distance: "Cosine" },
        optimizers_config: { default_segment_number: 2 },
      });
    }
    for (const field of ["notebookId", "sourceId"]) {
      try {
        await qdrant.createPayloadIndex(COLLECTION, { field_name: field, field_schema: "keyword" });
      } catch (err) {
        if (!(err instanceof Error && /already exist/i.test(err.message))) {
          // eslint-disable-next-line no-console
          console.error("[qdrant] ensureCollection: payload index failed for", field, describeError(err));
          throw err;
        }
      }
    }
    ensured = true;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[qdrant] ensureCollection failed:", describeError(err));
    throw err;
  }
}

export type ChunkPayload = {
  notebookId: string;
  sourceId: string;
  sourceTitle: string;
  sourceType: string;
  chunkId: string;
  index: number;
  content: string;
  page?: number;
  startSec?: number;
  endSec?: number;
  startChar?: number;
  endChar?: number;
  originUrl?: string;
  storagePath?: string;
  storagePublicId?: string;
};

export async function upsertChunks(points: { id: string; vector: number[]; payload: ChunkPayload }[]) {
  await ensureCollection();
  await qdrant.upsert(COLLECTION, { wait: true, points });
}

/** Patches the `sourceTitle` payload field on every chunk belonging to a
 *  source in place (no re-embedding needed) — used when a source is
 *  renamed so future citations/search results show the new title instead
 *  of the one baked in at ingest time. */
export async function updateSourceTitle(sourceId: string, title: string) {
  await ensureCollection();
  await qdrant.setPayload(COLLECTION, {
    wait: true,
    payload: { sourceTitle: title },
    filter: { must: [{ key: "sourceId", match: { value: sourceId } }] },
  });
}

export async function deleteBySource(sourceId: string) {
  await ensureCollection();
  await qdrant.delete(COLLECTION, {
    wait: true,
    filter: { must: [{ key: "sourceId", match: { value: sourceId } }] },
  });
}

/** Deletes Qdrant points for a source but preserves the given ids — used by the
 *  reindex pipeline so new vectors are upserted first, Postgres is swapped
 *  in a transaction, and only then are the old points removed (minus the new
 *  ones). On any mid-reindex failure the previous working index survives. */
export async function deleteBySourceExcept(sourceId: string, exceptIds: string[]) {
  await ensureCollection();
  await qdrant.delete(COLLECTION, {
    wait: true,
    filter: {
      must: [{ key: "sourceId", match: { value: sourceId } }],
      must_not: [{ has_id: exceptIds }],
    },
  });
}

export async function searchNotebook(notebookId: string, vector: number[], limit = 8, sourceId?: string | null) {
  await ensureCollection();
  const must: Record<string, unknown>[] = [{ key: "notebookId", match: { value: notebookId } }];
  if (sourceId) must.push({ key: "sourceId", match: { value: sourceId } });
  try {
     const res = await qdrant.query(COLLECTION, {
       query: vector,
       limit,
       filter: { must },
       with_payload: true,
     });
     return ((res as unknown as { points?: unknown }).points ?? []) as { id: string; score: number; payload: ChunkPayload }[];
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[qdrant] searchNotebook failed:", describeError(err));
    throw err;
  }
}

/** Retrieves the already-computed embedding vectors for a specific set of
 *  point ids (== chunk ids). Used by the roadmap pipeline to cluster chunk
 *  embeddings across a set of linked videos without re-embedding anything. */
export async function retrieveVectors(ids: string[]): Promise<Map<string, number[]>> {
  await ensureCollection();
  const out = new Map<string, number[]>();
  const BATCH = 200;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const points = await qdrant.retrieve(COLLECTION, { ids: batch, with_vector: true, with_payload: false });
    for (const p of points) {
      if (Array.isArray(p.vector)) out.set(String(p.id), p.vector as number[]);
    }
  }
  return out;
}

// --- User memory collection ---
// Kept as a separate Qdrant collection from `notebook_chunks` above: the
// payload shape is completely different (a user-scoped fact, not a
// notebook-scoped source chunk), and isolating it means memory retrieval
// never has to filter past millions of RAG chunk vectors, or risk a
// notebookId/userId filter mismatch leaking one user's chunks into
// another's memory context (or vice versa).
export const MEMORY_COLLECTION = _env.memoryCollection;
let memoryCollectionEnsured = false;

async function ensureMemoryCollection() {
  if (memoryCollectionEnsured) return;
  try {
    const collections = await qdrant.getCollections();
    const exists = collections.collections.some((c) => c.name === MEMORY_COLLECTION);
    if (!exists) {
      await qdrant.createCollection(MEMORY_COLLECTION, {
        vectors: { size: EMBEDDING_DIM, distance: "Cosine" },
        optimizers_config: { default_segment_number: 1 },
      });
    }
    try {
      await qdrant.createPayloadIndex(MEMORY_COLLECTION, { field_name: "userId", field_schema: "keyword" });
    } catch (err) {
      if (!(err instanceof Error && /already exist/i.test(err.message))) {
        // eslint-disable-next-line no-console
        console.error("[qdrant] ensureMemoryCollection: payload index failed:", describeError(err));
        throw err;
      }
    }
    memoryCollectionEnsured = true;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[qdrant] ensureMemoryCollection failed:", describeError(err));
    throw err;
  }
}

export type MemoryPayload = { userId: string; memory: string; source: "MANUAL" | "LEARNED" };

export async function upsertMemoryVector(id: string, vector: number[], payload: MemoryPayload) {
  await ensureMemoryCollection();
  await qdrant.upsert(MEMORY_COLLECTION, { wait: true, points: [{ id, vector, payload }] });
}

export async function deleteMemoryVector(id: string) {
  await ensureMemoryCollection();
  await qdrant.delete(MEMORY_COLLECTION, { wait: true, points: [id] });
}

/** Deletes every memory vector for a user from the memory collection. */
export async function deleteMemoriesByUser(userId: string) {
  await ensureMemoryCollection();
  await qdrant.delete(MEMORY_COLLECTION, {
    wait: true,
    filter: { must: [{ key: "userId", match: { value: userId } }] },
  });
}

/** Semantic search over a single user's memories, seeded by the current
 *  chat turn's embedding — replaces a flat recency window so older-but-
 *  relevant facts don't fall out of context once a user has many memories. */
export async function searchMemories(userId: string, vector: number[], limit = 8) {
  await ensureMemoryCollection();
   const res = await qdrant.query(MEMORY_COLLECTION, {
     query: vector,
     limit,
     filter: { must: [{ key: "userId", match: { value: userId } }] },
     with_payload: true,
   });
    return ((res as unknown as { points?: unknown }).points ?? []) as { id: string; score: number; payload: MemoryPayload }[];
}