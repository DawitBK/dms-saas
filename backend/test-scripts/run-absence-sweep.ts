/**
 * Runs one out-of-office sweep for one organisation now, exactly as ApprovalSlaWorker does every 15 minutes (the service inside the tenant's
 * worker context). Dev only; used by e2e/cases-copies-absence-digest-flows.spec.ts.
 *
 *   npx tsx test-scripts/run-absence-sweep.ts [tenant] [ISO instant]
 *
 * Prints one line: SWEEP {"periods":n,"handed":n,"skipped":n}
 */
import "../src/config/env.js";
import { initModels, sequelize } from "../src/infrastructure/database/index.js";
import { withWorkerTenantContext } from "../src/shared/workerTenantContext.js";
import { sweepAbsences } from "../src/modules/absences/absences.service.js";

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
const result = await withWorkerTenantContext(tenant, () => sweepAbsences(tenant, now));
console.log(`SWEEP ${JSON.stringify(result)}`);
await sequelize.close();
process.exit(0);
