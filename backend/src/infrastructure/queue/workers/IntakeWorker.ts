import { Worker, Job, Queue } from "bullmq";
import { getRedis } from "../../cache/redis.js";
import { Tenant } from "../../database/index.js";
import { config } from "../../../config/env.js";
import { logger } from "../../../core/logger.js";
import { runIntake } from "../../../modules/intake/intake.service.js";
import { attachErrorLogger, reportJobFailure } from "../queues.js";

const INTAKE_QUEUE = "INTAKE";

/**
 * Mailbox and watched-folder intake tick (modules/intake). Every INTAKE_POLL_SECONDS it polls each enabled source of each organisation.
 * Ticks of one queue do not overlap (one job at a time), so a slow poll delays the next one instead of running beside it; the ledger
 * (intake_items) makes filing exactly-once even if two instances ever did run together.
 */
async function intakeTick() {
  const tenants = await Tenant.findAll({ attributes: ["id"], raw: true });
  const total = { sources: 0, filed: 0, duplicates: 0, rejected: 0, stopped: 0 };
  for (const t of tenants) {
    // Per-tenant try/catch: one organisation failing must not starve the others.
    try {
      const r = await runIntake(t.id);
      total.sources += r.sources;
      total.filed += r.filed;
      total.duplicates += r.duplicates;
      total.rejected += r.rejected;
      total.stopped += r.stopped;
    } catch (err) {
      logger.error({ err, tenantId: t.id }, "intake tick failed for tenant");
    }
  }
  if (total.filed > 0 || total.rejected > 0 || total.stopped > 0) logger.info(total, "intake tick");
  return total;
}

export async function createIntakeWorker() {
  if (!config.INTAKE_ENABLED) {
    logger.info("Intake is switched off (INTAKE_ENABLED=false); the intake worker will not start");
    return undefined;
  }
  const connection = getRedis();
  if (!connection) {
    logger.warn("Redis not configured; intake worker will not start");
    return undefined;
  }

  const queue = new Queue(INTAKE_QUEUE, { connection });
  attachErrorLogger(queue, INTAKE_QUEUE);
  // A scheduler (not a plain repeat job) so changing INTAKE_POLL_SECONDS replaces the old interval instead of adding a second one.
  await queue
    .upsertJobScheduler("intake-tick", { every: config.INTAKE_POLL_SECONDS * 1000 }, { name: "intake-tick", data: { type: "intake-tick" } })
    .catch((e) => logger.error({ e }, "Failed to schedule the intake tick"));

  const worker = new Worker(INTAKE_QUEUE, async (_job: Job) => intakeTick(), { connection });
  worker.on("failed", (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, "Intake job failed");
    reportJobFailure(INTAKE_QUEUE, err, job?.id);
  });
  attachErrorLogger(worker, INTAKE_QUEUE);

  logger.info(`Intake worker started (every ${config.INTAKE_POLL_SECONDS}s)`);
  return worker;
}
