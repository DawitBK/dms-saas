/**
 * Index every document now, instead of waiting for the worker: npm run rag:index (add :mirror or :prod through run-with-env).
 * Safe to run again: only missing or changed documents are done. It changes nothing but the two search index tables.
 */
import { initModels, connectDB, sequelize, Tenant } from '../src/infrastructure/database/index.js';
import { indexTenant } from '../src/modules/rag/indexer.js';

initModels();
await connectDB();
const tenants = await Tenant.findAll({ attributes: ['id'], raw: true });
let total = 0;
for (const tenant of tenants) {
  for (;;) {
    const pass = await indexTenant(tenant.id, 50);
    total += pass.indexed;
    if (pass.indexed || pass.removed) console.log(tenant.id, JSON.stringify(pass));
    // Stop when nothing is left, or when the model is down (the same documents would be picked again).
    if (pass.indexed === 0 || pass.meaningFailed) break;
  }
}
console.log(`indexed ${total} documents`);
await sequelize.close();
process.exit(0);
