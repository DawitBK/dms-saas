import { Worker, Queue } from "bullmq";
import { getRedis } from "../../cache/redis.js";
import { Tenant } from "../../database/index.js";
import { config } from "../../../config/env.js";
import { logger } from "../../../core/logger.js";
import { indexTenant } from "../../../modules/rag/indexer.js";
import { attachErrorLogger, reportJobFailure } from "../queues.js";

const RAG_QUEUE = "RAG_INDEX";

/** Every RAG_INDEX_SECONDS, bring each organisation's search index up to date (modules/rag/indexer.ts). */
async function ragTick() {
  const tenants = await Tenant.findAll({ attributes: ["id"], raw: true });
  for (const t of tenants) {
    try {
      const pass = await indexTenant(t.id);
      if (pass.indexed || pass.removed) logger.info({ tenantId: t.id, ...pass }, "document search index updated");
    } catch (err) {
      logger.error({ err, tenantId: t.id }, "document indexing failed for tenant");
    }
  }
}

export async function createRagIndexWorker() {
  if (!config.RAG_ENABLED) return undefined;
  const connection = getRedis();
  if (!connection) return undefined;

  const queue = new Queue(RAG_QUEUE, { connection });
  attachErrorLogger(queue, RAG_QUEUE);
  await queue
    .upsertJobScheduler("rag-index-tick", { every: config.RAG_INDEX_SECONDS * 1000 }, { name: "rag-index-tick", data: {} })
    .catch((e) => logger.error({ e }, "Failed to schedule document indexing"));

  // Indexing many documents can outlast the default lock.
  const worker = new Worker(RAG_QUEUE, async () => ragTick(), { connection, lockDuration: 600_000 });
  worker.on("failed", (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, "document indexing job failed");
    reportJobFailure(RAG_QUEUE, err, job?.id);
  });
  attachErrorLogger(worker, RAG_QUEUE);
  return worker;
}
