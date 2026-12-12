import { Worker, Job, Queue } from "bullmq";
import { getRedis } from "../../cache/redis.js";
import { Tenant } from "../../database/index.js";
import { logger } from "../../../core/logger.js";
import { runDailyDigest } from "../../../modules/notifications/dailyDigest.service.js";
import { attachErrorLogger, reportJobFailure } from "../queues.js";

const DAILY_DIGEST_QUEUE = "DAILY_DIGEST";

/**
 * Daily digest tick (modules/notifications/dailyDigest.service.ts). It runs every 15 minutes all day; outside the sending window, or once
 * everybody has been handled for the day, a tick does almost nothing, and digest_log makes a second send for the same person and day
 * impossible. Running all day (rather than once at the hour) is what lets a worker that was down at 07:00 still send the digest when it
 * comes back, inside the window.
 */
async function digestTick() {
  const tenants = await Tenant.findAll({ attributes: ["id"], raw: true });
  const total = { considered: 0, sent: 0, empty: 0, failed: 0 };
  for (const t of tenants) {
    // Per-tenant try/catch: one organisation failing must not starve the others (same reasoning as the SLA sweep).
    try {
      const r = await runDailyDigest(t.id);
      total.considered += r.considered;
      total.sent += r.sent;
      total.empty += r.empty;
      total.failed += r.failed;
    } catch (err) {
      logger.error({ err, tenantId: t.id }, "daily digest tick failed for tenant");
    }
  }
  if (total.sent > 0 || total.failed > 0) logger.info(total, "daily digest tick");
  return total;
}

export async function createDailyDigestWorker() {
  const connection = getRedis();
  if (!connection) {
    logger.warn("Redis not configured; daily digest worker will not start");
    return undefined;
  }

  const queue = new Queue(DAILY_DIGEST_QUEUE, { connection });
  attachErrorLogger(queue, DAILY_DIGEST_QUEUE);
  await queue
    .add("digest-tick", { type: "digest-tick" }, { repeat: { pattern: "*/15 * * * *" }, jobId: "daily-digest-tick" })
    .catch((e) => logger.error({ e }, "Failed to schedule the daily digest tick"));

  const worker = new Worker(DAILY_DIGEST_QUEUE, async (_job: Job) => digestTick(), { connection });
  worker.on("failed", (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, "Daily digest job failed");
    reportJobFailure(DAILY_DIGEST_QUEUE, err, job?.id);
  });
  attachErrorLogger(worker, DAILY_DIGEST_QUEUE);

  logger.info("Daily digest worker started (every 15 min; sends inside the configured window)");
  return worker;
}
