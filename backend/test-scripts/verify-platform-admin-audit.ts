/**
 * LIVE check (real database, development only): the audit trail shows nothing of the platform administrator to anybody else.
 *
 * Inserts two audit rows for a scratch tenant, one marked `restricted` (how writeAuditLog records the platform administrator) and one ordinary,
 * INSIDE a transaction that is always rolled back (the audit chain is never touched), and reads them through the real restrictAuditToVisibleActors.
 *   - an ordinary viewer gets only the ordinary row;
 *   - the platform administrator would get both (proved here by the filter with a viewer id that the real platform-admin lookup reports as one, when the
 *     dev database holds a platform administrator; otherwise reported as "not proved here", the rule itself is covered by tests/platformAdmin.audit.test.ts).
 *
 *   cd DMS/backend && npx tsx test-scripts/verify-platform-admin-audit.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import "../src/config/env.js";
import { sequelize } from "../src/infrastructure/database/sequelize.js";
import { initModels, AuditLog } from "../src/infrastructure/database/index.js";
import { getPlatformAdminUserIds, restrictAuditToVisibleActors } from "../src/shared/platformAdmin.js";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? "  -> " + detail : ""}`);
  if (!ok) failed++;
};

(async () => {
  if (process.env.NODE_ENV === "production") throw new Error("development only");
  await (initModels as unknown as () => Promise<void> | void)?.();
  const column = await sequelize.query<{ data_type: string; column_default: string; is_nullable: string }>(
    `SELECT data_type, column_default, is_nullable FROM information_schema.columns WHERE table_name = 'audit_logs' AND column_name = 'restricted'`,
    { type: "SELECT" as never },
  );
  check("the column exists, boolean, NOT NULL, default false", column.length === 1 && column[0]!.data_type === "boolean" && column[0]!.is_nullable === "NO" && /false/i.test(column[0]!.column_default), JSON.stringify(column[0] ?? null));

  const tenantId = `verify-pa-audit-${process.pid}`;
  const tx = await sequelize.transaction();
  try {
    const base = { tenantId, userId: null, userRole: null, sourceIp: null, sessionId: null, actionDetails: "{}", isSuccess: true } as const;
    await AuditLog.create({ ...base, eventType: "VERIFY_ORDINARY", restricted: false } as never, { transaction: tx });
    await AuditLog.create({ ...base, eventType: "VERIFY_MASKED", restricted: true } as never, { transaction: tx });

    const all = await AuditLog.findAll({ where: { tenantId }, transaction: tx, raw: true });
    check("both rows are stored", all.length === 2, `${all.length} rows`);

    const ordinaryWhere = await restrictAuditToVisibleActors<Record<string | symbol, unknown>>({ tenantId }, "00000000-0000-4000-8000-000000000001");
    const seenByOrdinary = await AuditLog.findAll({ where: ordinaryWhere, transaction: tx, raw: true });
    check("an ordinary viewer is shown only the ordinary row", seenByOrdinary.length === 1 && (seenByOrdinary[0] as { eventType: string }).eventType === "VERIFY_ORDINARY", seenByOrdinary.map((r) => (r as { eventType: string }).eventType).join(","));
    const counted = await AuditLog.count({ where: ordinaryWhere, transaction: tx });
    check("the count an ordinary viewer gets leaves it out too", counted === 1, String(counted));

    const admins = await getPlatformAdminUserIds();
    if (admins.length > 0) {
      const asAdmin = await restrictAuditToVisibleActors<Record<string | symbol, unknown>>({ tenantId }, admins[0]!);
      const seenByAdmin = await AuditLog.findAll({ where: asAdmin, transaction: tx, raw: true });
      check("the platform administrator is shown both rows", seenByAdmin.length === 2, String(seenByAdmin.length));
      // Migration 20261205000030: an earlier row that names the platform administrator only by its identity-provider subject (no actor) is hidden; a row naming an ordinary person's subject is not.
      // CI's throwaway platform administrator has no identity-provider subject: give it one inside this transaction (rolled back), so the check does not depend on the data.
      const pa = await sequelize.query<{ external_sub: string | null }>(`SELECT external_sub FROM users WHERE id = :id`, { replacements: { id: admins[0] }, type: "SELECT" as never, transaction: tx });
      let sub = pa[0]?.external_sub ?? null;
      if (!sub) {
        sub = `verify-subject-${process.pid}-00000000`;
        await sequelize.query(`UPDATE users SET external_sub = :sub WHERE id = :id`, { replacements: { sub, id: admins[0] }, transaction: tx });
      }
      if (sub) {
        const t2 = `${tenantId}-subject`;
        const b2 = { tenantId: t2, userId: null, userRole: null, sourceIp: null, sessionId: null, isSuccess: true } as const;
        await AuditLog.create({ ...b2, eventType: "VERIFY_SUBJECT_PA", restricted: false, actionDetails: JSON.stringify({ via: "idp-backchannel-logout", externalSub: sub }) } as never, { transaction: tx });
        await AuditLog.create({ ...b2, eventType: "VERIFY_SUBJECT_ORDINARY", restricted: false, actionDetails: JSON.stringify({ via: "idp-backchannel-logout", externalSub: "00000000-ordinary-person-subject" }) } as never, { transaction: tx });
        await sequelize.query(readFileSync(join(process.cwd(), "migrations", "20261205000030-audit-hide-rows-naming-platform-subject.sql"), "utf8"), { transaction: tx });
        const marked = await sequelize.query<{ event_type: string; restricted: boolean }>(`SELECT event_type, restricted FROM audit_logs WHERE tenant_id = :t`, { replacements: { t: t2 }, type: "SELECT" as never, transaction: tx });
        check("a row naming only the platform administrator's subject is hidden by the migration", marked.find((r) => r.event_type === "VERIFY_SUBJECT_PA")?.restricted === true);
        check("a row naming an ordinary person's subject is left as it was", marked.find((r) => r.event_type === "VERIFY_SUBJECT_ORDINARY")?.restricted === false);
      } else {
        check("the platform administrator has a subject to test the migration with", false, "no external_sub on the dev platform administrator");
      }
    } else {
      console.log("NOTE no platform administrator exists on this database (it cannot be made outside the vault): 'the administrator sees both' is covered by tests/platformAdmin.audit.test.ts only");
    }
  } finally {
    await tx.rollback();
  }
  const left = await sequelize.query<{ n: string }>(`SELECT count(*) AS n FROM audit_logs WHERE tenant_id LIKE 'verify-pa-audit-%'`, { type: "SELECT" as never });
  check("nothing was left in the audit trail (rolled back)", Number(left[0]!.n) === 0, left[0]!.n);
  await sequelize.close();
  console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
