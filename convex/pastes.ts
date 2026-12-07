import { v } from "convex/values";
import { mutation, query, internalMutation, MutationCtx, QueryCtx } from "./_generated/server";
import { Doc } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { rateLimit } from "convex-helpers/server/rateLimit";

const QUICK_PASTE_EXPIRY = 15 * 60 * 1000; // 15 minutes
const SESSION_PASTE_EXPIRY = 60 * 60 * 1000; // 1 hour
const CODE_LENGTH = 4;
const SESSION_CODE_LENGTH = 5;
const MAX_TEXT_LENGTH = 100000;
const MINUTE = 60 * 1000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// No SVG: it can carry script.
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
// An upload must be attached to a paste within this window, so no stored file
// outlives ATTACH_WINDOW + QUICK_PASTE_EXPIRY and the orphan sweep can go by age alone.
const IMAGE_ATTACH_WINDOW = 10 * MINUTE;
const FILE_MAX_AGE = 60 * MINUTE;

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

export const createPaste = mutation({
  args: {
    text: v.string(),
    customCode: v.optional(v.string()),
    clientId: v.optional(v.string()),
    imageId: v.optional(v.id("_storage")),
  },
  handler: async (ctx, { text, customCode, clientId, imageId }) => {
    if (!text.trim() && !imageId) throw new Error("Text is required");
    if (text.length > MAX_TEXT_LENGTH) {
      throw new Error(`Text exceeds maximum length of ${MAX_TEXT_LENGTH} characters`);
    }
    if (imageId && customCode !== undefined) {
      throw new Error("Images are not supported in sessions");
    }

    await limit(ctx, "createPaste", GLOBAL_RATE_LIMIT, clientId);

    const now = Date.now();

    if (imageId) {
      // One paste per image: the unguessable storage id doubles as the edit token,
      // so re-saving with it updates the caption and keeps the same code.
      const existing = await ctx.db
        .query("pastes")
        .withIndex("by_image", (q) => q.eq("imageId", imageId))
        .first();
      if (existing) {
        if (existing.expiresAt < now) throw new Error("Paste not found or expired");
        await ctx.db.patch(existing._id, { text });
        return { code: existing.code, text, expiresAt: existing.expiresAt, type: existing.type, createdAt: existing.createdAt };
      }

      // The upload URL enforces nothing, so validate what actually landed in storage.
      // A throw rolls back the whole mutation, so a rejected file can't be deleted
      // here: cleanupOrphanFiles sweeps it.
      const file = await ctx.db.system.get("_storage", imageId);
      if (!file || file._creationTime < now - IMAGE_ATTACH_WINDOW) throw new Error("Image not found");
      if (file.size > MAX_IMAGE_BYTES) throw new Error("Image is too large");
      if (!IMAGE_TYPES.includes(file.contentType ?? "")) throw new Error("Unsupported image type");
    }

    let code: string;
    let expiresAt: number;
    let type: "quick" | "session";

    if (customCode !== undefined) {
      code = customCode.toUpperCase();
      if (!/^[23456789ACDEFGHJKLMNPQRSTUVWXYZ]{5}$/.test(code)) {
        throw new Error("Custom code must be 5 characters from the allowed set");
      }
      type = "session";
      expiresAt = now + SESSION_PASTE_EXPIRY;

      const existing = await findPasteByCode(ctx, code);
      if (existing) {
        await ctx.db.patch(existing._id, { text, expiresAt });
        return { code, text, expiresAt, type, createdAt: existing.createdAt };
      }
    } else {
      let attempts = 0;
      do {
        code = generateCode(CODE_LENGTH);
        if (++attempts > 10) throw new Error("Failed to generate unique code");
      } while (await findPasteByCode(ctx, code));

      type = "quick";
      expiresAt = now + QUICK_PASTE_EXPIRY;
    }

    await ctx.db.insert("pastes", {
      code,
      text,
      type,
      expiresAt,
      createdAt: now,
      imageId,
    });

    return { code, text, expiresAt, type, createdAt: now };
  },
});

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
    if (!paste || paste.expiresAt < Date.now()) {
      throw new Error("Paste not found or expired");
    }

    return {
      text: paste.text,
      type: paste.type,
      expiresAt: paste.expiresAt,
      createdAt: paste.createdAt,
      imageUrl: paste.imageId ? await ctx.storage.getUrl(paste.imageId) : null,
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
    };
  },
});

export const cleanupExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const expired = await ctx.db
      .query("pastes")
      .withIndex("by_expiration", (q) => q.lt("expiresAt", now))
      .take(500);

    for (const paste of expired) {
      if (paste.imageId) await ctx.storage.delete(paste.imageId);
      await ctx.db.delete(paste._id);
    }

    if (expired.length === 500) {
      await ctx.scheduler.runAfter(0, internal.pastes.cleanupExpired, {});
    }

    return { deleted: expired.length };
  },
});

// Cron job: delete stored files nothing can reference anymore (uploads never
// attached, or rejected by createPaste). Age alone decides, see FILE_MAX_AGE.
export const cleanupOrphanFiles = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - FILE_MAX_AGE;
    const oldest = await ctx.db.system.query("_storage").order("asc").take(200);
    const stale = oldest.filter((f) => f._creationTime < cutoff);

    for (const file of stale) {
      await ctx.storage.delete(file._id);
    }

    if (stale.length === 200) {
      await ctx.scheduler.runAfter(0, internal.pastes.cleanupOrphanFiles, {});
    }

    return { deleted: stale.length };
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
