import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { rateLimitTables } from "convex-helpers/server/rateLimit";

export default defineSchema({
  ...rateLimitTables,
  pastes: defineTable({
    code: v.string(),
    text: v.string(),
    type: v.union(v.literal("quick"), v.literal("session")),
    expiresAt: v.number(),
    createdAt: v.number(),
    imageIds: v.optional(v.array(v.id("_storage"))),
    // Quick pastes only: lets the creating device update its paste in place.
    editKey: v.optional(v.string()),
  })
    .index("by_code", ["code"])
    .index("by_expiration", ["expiresAt"]),
  // One row per stored file that a paste currently holds. Tells the orphan sweep
  // what is still in use and keeps a file from being attached to two pastes.
  imageRefs: defineTable({ storageId: v.id("_storage") }).index("by_storage", ["storageId"]),
});
