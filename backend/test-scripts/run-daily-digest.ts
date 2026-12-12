/**
 * Runs one daily-digest pass for one organisation as if it were `instant`, exactly as DailyDigestWorker does on a tick (the service decides
 * from the instant whether it is inside the sending window). Dev only; used by e2e/cases-copies-absence-digest-flows.spec.ts, which passes an
 * instant on a future working day so the real "today" is left unclaimed.
 *
 *   npx tsx test-scripts/run-daily-digest.ts [tenant] [ISO instant]
 *
 * Prints one line: DIGEST {"considered":n,"sent":n,"empty":n,"failed":n}
 */
import "../src/config/env.js";
import { initModels, sequelize } from "../src/infrastructure/database/index.js";
import { runDailyDigest } from "../src/modules/notifications/dailyDigest.service.js";

if (process.env.NODE_ENV !== "development") {
  console.error("dev only");
  process.exit(2);
}
const tenant = process.argv[2] || "qa-lab";
const now = process.argv[3] ? new Date(process.argv[3]) : new Date();
if (Number.isNaN(now.getTime())) {
  console.error("the instant is not a date");
  process.exit(2);
}
initModels();
await sequelize.authenticate();
const result = await runDailyDigest(tenant, now);
console.log(`DIGEST ${JSON.stringify(result)}`);
await sequelize.close();
process.exit(0);
