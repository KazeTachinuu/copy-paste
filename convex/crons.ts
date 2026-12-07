import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval(
  "cleanup expired pastes",
  { minutes: 30 },
  internal.pastes.cleanupExpired
);

crons.interval(
  "cleanup orphan files",
  { hours: 1 },
  internal.pastes.cleanupOrphanFiles,
  {}
);

crons.interval(
  "cleanup stale rate limits",
  { hours: 1 },
  internal.pastes.cleanupStaleRateLimits
);

crons.interval(
  "monitor rate limit",
  { minutes: 5 },
  internal.pastes.monitorRateLimit
);

export default crons;
