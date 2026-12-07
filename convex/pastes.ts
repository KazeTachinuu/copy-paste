import { ConvexError, v } from "convex/values";
import { mutation, query, internalMutation, MutationCtx, QueryCtx } from "./_generated/server";
import { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { rateLimit } from "convex-helpers/server/rateLimit";

const QUICK_PASTE_EXPIRY = 15 * 60 * 1000; // 15 minutes
const SESSION_PASTE_EXPIRY = 60 * 60 * 1000; // 1 hour
const CODE_LENGTH = 4;
const SESSION_CODE_LENGTH = 5;
const MAX_TEXT_LENGTH = 100000;
const MINUTE = 60 * 1000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES = 6;
// No SVG: it can carry script.
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
// An upload must be attached to a paste within this window. Past ORPHAN_AGE, a
// file no paste references can never be attached, so the sweep deletes it.
const IMAGE_ATTACH_WINDOW = 10 * MINUTE;
const ORPHAN_AGE = 60 * MINUTE;

// Per-client rate limit: 10 pastes/min sustained, can burst up to 15
// Session mode averages ~1 paste/min (debounced), so this is generous for normal use
const PER_CLIENT_RATE_LIMIT = {
  kind: "token bucket" as const,
  rate: 10,
  period: MINUTE,
  capacity: 15,
};

// Global rate limit: 300 pastes/min sustained, can burst up to 500
// This is very generous for normal usage - hitting this limit indicates a DDoS attack
// NOTE: Monitor the rateLimits table for "createPaste:global" - set up alerts if sustained >100/min
const GLOBAL_RATE_LIMIT = {
  kind: "token bucket" as const,
  rate: 300,
  period: MINUTE,
  capacity: 500,
};

// Uploads cost storage, so they get a tighter global budget than text pastes.
const UPLOAD_GLOBAL_RATE_LIMIT = {
  kind: "token bucket" as const,
  rate: 60,
  period: MINUTE,
  capacity: 100,
};

async function limit(ctx: MutationCtx, name: string, global: typeof GLOBAL_RATE_LIMIT, clientId?: string) {
  // Global first (protects against distributed attacks), then per client.
  await rateLimit(ctx, { name: `${name}:global`, throws: true, config: global });
  if (clientId && clientId.length > 128) throw new Error("Invalid clientId");
  if (clientId) {
    await rateLimit(ctx, { name: `${name}:client`, key: clientId, throws: true, config: PER_CLIENT_RATE_LIMIT });
  }
}

const CODE_CHARS = '23456789ACDEFGHJKLMNPQRSTUVWXYZ'; // 31 chars, no confusing 0/O/1/I/L/B/8

// Unbiased sampling: 31 = 2^5-1, so mask each random byte with 0x1F and reject the
// one overflow value (31). ponytail: 8 lines of masked rejection beats a nanoid dep.
function generateCode(length: number): string {
  let code = '';
  while (code.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if ((byte & 31) < CODE_CHARS.length) {
        code += CODE_CHARS[byte & 31];
        if (code.length === length) break;
      }
    }
  }
  return code;
}

async function findPasteByCode(
  ctx: QueryCtx | MutationCtx,
  code: string
): Promise<Doc<"pastes"> | null> {
  return await ctx.db
    .query("pastes")
    .withIndex("by_code", (q) => q.eq("code", code))
    .first();
}

export const generateUploadUrl = mutation({
  args: { clientId: v.optional(v.string()) },
  handler: async (ctx, { clientId }) => {
    await limit(ctx, "upload", UPLOAD_GLOBAL_RATE_LIMIT, clientId);
    return await ctx.storage.generateUploadUrl();
  },
});

function findImageRef(ctx: QueryCtx | MutationCtx, storageId: Id<"_storage">) {
  return ctx.db
    .query("imageRefs")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
}

// The upload URL enforces nothing, so validate what actually landed in storage.
// A throw rolls back the whole mutation, so a rejected file can't be deleted
// here: cleanupOrphanFiles sweeps it.
async function attachImage(ctx: MutationCtx, storageId: Id<"_storage">, now: number) {
  const file = await ctx.db.system.get("_storage", storageId);
  if (!file || file._creationTime < now - IMAGE_ATTACH_WINDOW || (await findImageRef(ctx, storageId))) {
    throw new Error("Image not found");
  }
  if (file.size > MAX_IMAGE_BYTES) throw new Error("Image is too large");
  if (!IMAGE_TYPES.includes(file.contentType ?? "")) throw new Error("Unsupported image type");
  await ctx.db.insert("imageRefs", { storageId });
}

async function deletePaste(ctx: MutationCtx, paste: Doc<"pastes">) {
  for (const id of paste.imageIds ?? []) await dropImage(ctx, id);
  await ctx.db.delete(paste._id);
}

async function dropImage(ctx: MutationCtx, storageId: Id<"_storage">) {
  const ref = await findImageRef(ctx, storageId);
  if (ref) await ctx.db.delete(ref._id);
  // storage.delete throws on a missing file, which would wedge the cleanup cron.
  if (await ctx.db.system.get("_storage", storageId)) await ctx.storage.delete(storageId);
}

// Thrown as ConvexError: production strips the message of a plain Error, and the
// client needs to tell "gone" apart from "failed".
const notFound = () => new ConvexError({ kind: "NotFound" });

export const createPaste = mutation({
  args: {
    text: v.string(),
    customCode: v.optional(v.string()),
    clientId: v.optional(v.string()),
    // Changes to the paste's images, as deltas so two devices editing a session
    // at once can't overwrite each other's.
    addImages: v.optional(v.array(v.id("_storage"))),
    removeImages: v.optional(v.array(v.id("_storage"))),
    // Update the quick paste this device created earlier instead of making a new one.
    edit: v.optional(v.object({ code: v.string(), key: v.string() })),
  },
  handler: async (ctx, { text, customCode, clientId, addImages = [], removeImages = [], edit }) => {
    if (text.length > MAX_TEXT_LENGTH) {
      throw new Error(`Text exceeds maximum length of ${MAX_TEXT_LENGTH} characters`);
    }
    if (addImages.length > MAX_IMAGES || removeImages.length > MAX_IMAGES) {
      throw new Error(`A paste holds at most ${MAX_IMAGES} images`);
    }

    await limit(ctx, "createPaste", GLOBAL_RATE_LIMIT, clientId);

    const now = Date.now();
    const type = customCode !== undefined ? "session" : "quick";
    let existing: Doc<"pastes"> | null = null;

    if (customCode !== undefined) {
      customCode = customCode.toUpperCase();
      if (!/^[23456789ACDEFGHJKLMNPQRSTUVWXYZ]{5}$/.test(customCode)) {
        throw new Error("Custom code must be 5 characters from the allowed set");
      }
      existing = await findPasteByCode(ctx, customCode);
      if (existing && existing.expiresAt < now) {
        // Readers already see it as gone: start the session over instead of reviving it.
        await deletePaste(ctx, existing);
        existing = null;
      }
    } else if (edit) {
      existing = await findPasteByCode(ctx, edit.code.toUpperCase());
      if (!existing?.editKey || existing.editKey !== edit.key || existing.expiresAt < now) throw notFound();
    }

    const before = existing?.imageIds ?? [];
    const added = [...new Set(addImages)].filter((id) => !before.includes(id));
    const imageIds = before.filter((id) => !removeImages.includes(id)).concat(added);
    if (imageIds.length > MAX_IMAGES) throw new Error(`A paste holds at most ${MAX_IMAGES} images`);

    for (const id of added) await attachImage(ctx, id, now);
    for (const id of before) if (!imageIds.includes(id)) await dropImage(ctx, id);

    if (existing) {
      // Anyone holding a session code may edit it, and each edit keeps it alive.
      // A quick paste keeps its original expiry.
      const expiresAt = type === "session" ? now + SESSION_PASTE_EXPIRY : existing.expiresAt;
      await ctx.db.patch(existing._id, { text, expiresAt, imageIds });
      return { code: existing.code, text, expiresAt, type, createdAt: existing.createdAt };
    }

    if (!text.trim() && !imageIds.length) throw new Error("Text is required");

    let code = customCode;
    for (let attempts = 0; !code; ) {
      if (++attempts > 10) throw new Error("Failed to generate unique code");
      const candidate = generateCode(CODE_LENGTH);
      if (!(await findPasteByCode(ctx, candidate))) code = candidate;
    }

    const expiresAt = now + (type === "session" ? SESSION_PASTE_EXPIRY : QUICK_PASTE_EXPIRY);
    const editKey = type === "quick" ? generateCode(24) : undefined;
    await ctx.db.insert("pastes", { code, text, type, expiresAt, createdAt: now, imageIds, editKey });

    return { code, text, expiresAt, type, createdAt: now, editKey };
  },
});

// Session images carry their storage id so any participant can send back an
// edited list. Quick pastes are read-only to everyone but their creator.
async function imagesOf(ctx: QueryCtx, paste: Doc<"pastes">) {
  const images = await Promise.all(
    (paste.imageIds ?? []).map(async (id) => ({
      url: await ctx.storage.getUrl(id),
      id: paste.type === "session" ? id : undefined,
    }))
  );
  return images.filter((image) => image.url);
}

export const getPaste = query({
  args: { code: v.string() },
  handler: async (ctx, { code }) => {
    code = code.toUpperCase();

    if (code.length !== CODE_LENGTH && code.length !== SESSION_CODE_LENGTH) {
      throw new Error(`Code must be ${CODE_LENGTH} or ${SESSION_CODE_LENGTH} characters`);
    }
    if (!/^[23456789ACDEFGHJKLMNPQRSTUVWXYZ]+$/.test(code)) {
      throw new Error("Code contains invalid characters");
    }

    const paste = await findPasteByCode(ctx, code);
    if (!paste || paste.expiresAt < Date.now()) throw notFound();

    return {
      text: paste.text,
      type: paste.type,
      expiresAt: paste.expiresAt,
      createdAt: paste.createdAt,
      images: await imagesOf(ctx, paste),
    };
  },
});

export const watchPaste = query({
  args: { code: v.string() },
  handler: async (ctx, { code }) => {
    code = code.toUpperCase();
    if (code.length !== CODE_LENGTH && code.length !== SESSION_CODE_LENGTH) {
      return null;
    }
    if (!/^[23456789ACDEFGHJKLMNPQRSTUVWXYZ]+$/.test(code)) {
      return null;
    }
    const paste = await findPasteByCode(ctx, code);

    if (!paste || paste.expiresAt < Date.now()) {
      return null;
    }

    return {
      text: paste.text,
      type: paste.type,
      expiresAt: paste.expiresAt,
      images: await imagesOf(ctx, paste),
    };
  },
});

// Small batches: each paste costs a few reads per image, and a run that hits
// the transaction limits would roll back and retry the same rows forever.
const CLEANUP_BATCH = 50;
export const cleanupExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const expired = await ctx.db
      .query("pastes")
      .withIndex("by_expiration", (q) => q.lt("expiresAt", Date.now()))
      .take(CLEANUP_BATCH);

    for (const paste of expired) await deletePaste(ctx, paste);

    if (expired.length === CLEANUP_BATCH) {
      await ctx.scheduler.runAfter(0, internal.pastes.cleanupExpired, {});
    }

    return { deleted: expired.length };
  },
});

// Cron job: delete stored files no paste references (uploads never attached, or
// rejected by createPaste). Live session images can be old, so age alone isn't enough.
export const cleanupOrphanFiles = internalMutation({
  args: { after: v.optional(v.number()) },
  handler: async (ctx, { after }) => {
    const cutoff = Date.now() - ORPHAN_AGE;
    const batch = await ctx.db.system
      .query("_storage")
      .withIndex("by_creation_time", (q) => q.gt("_creationTime", after ?? 0).lt("_creationTime", cutoff))
      .take(200);

    let deleted = 0;
    for (const file of batch) {
      if (await findImageRef(ctx, file._id)) continue;
      await ctx.storage.delete(file._id);
      deleted++;
    }

    if (batch.length === 200) {
      await ctx.scheduler.runAfter(0, internal.pastes.cleanupOrphanFiles, {
        after: batch[batch.length - 1]._creationTime,
      });
    }

    return { deleted };
  },
});

// Cron job: Clean up stale per-client rate limit rows
const RATE_LIMIT_STALE_THRESHOLD = 60 * MINUTE; // 1 hour
export const cleanupStaleRateLimits = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - RATE_LIMIT_STALE_THRESHOLD;
    const staleRows = [];
    for (const name of ["createPaste:client", "upload:client"]) {
      staleRows.push(...await ctx.db
        .query("rateLimits")
        .withIndex("name", (q) => q.eq("name", name))
        .filter((q) => q.lt(q.field("ts"), cutoff))
        .take(250));
    }

    for (const row of staleRows) {
      await ctx.db.delete(row._id);
    }

    if (staleRows.length >= 250) {
      await ctx.scheduler.runAfter(0, internal.pastes.cleanupStaleRateLimits, {});
    }

    return { deleted: staleRows.length };
  },
});

// Cron job: Monitor rate limit and log warnings
export const monitorRateLimit = internalMutation({
  args: {},
  handler: async (ctx) => {
    const globalLimit = await ctx.db
      .query("rateLimits")
      .withIndex("name", (q) => q.eq("name", "createPaste:global"))
      .first();

    if (!globalLimit) return;

    const percentage = (globalLimit.value / GLOBAL_RATE_LIMIT.capacity) * 100;
    const tokens = Math.round(globalLimit.value);

    if (percentage < 20) {
      console.warn(`CRITICAL: Rate limit at ${Math.round(percentage)}% (${tokens}/${GLOBAL_RATE_LIMIT.capacity}) - Possible DDoS`);
    } else if (percentage < 50) {
      console.warn(`WARNING: Rate limit at ${Math.round(percentage)}% (${tokens}/${GLOBAL_RATE_LIMIT.capacity})`);
    }
  },
});
