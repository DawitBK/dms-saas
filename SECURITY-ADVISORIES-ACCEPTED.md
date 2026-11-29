# Dependency advisories that remain, and why

Checked with `npm audit --omit=dev` on 2026-11-29 after `npm audit fix` / targeted `npm update` (all three frontends are on Next 16.4.6, which clears the advisory published against 16.0.0 to 16.4.4; DMS and SSO are on zod 4.6.7).
Re-run `npm audit --omit=dev` in `DMS/`, `SSO/backend`, `GMS/backend` and `GMS/frontend` after any dependency change and update this list.

| Package (where) | Severity | Why it is still here | Why it is acceptable now |
|---|---|---|---|
| `uuid` <11.1.1 via `exceljs` and `sequelize` (DMS backend) | moderate | Missing buffer bounds check in v3/v5/v6 **when a buffer is passed**. The only automatic fix is a major downgrade. | Neither library passes a buffer to uuid v3/v5/v6; DMS uses v4 ids. |
| `decode-uri-component` via `query-string` via `minio` (DMS backend) | high | Two denial-of-service advisories on malformed percent-encoded input. No patched path: minio 8.0.7 (latest) still pulls query-string 7; `npm audit fix --force` would DOWNGRADE minio to 7.1.3, which is forbidden here. `tools/audit-gate.mjs` records it with a re-review date of 2026-12-31. | Parses URLs DMS itself builds for its own storage endpoint (not user input); the live server uses local-disk storage and the MinIO driver is not used there. |
| `braces` / `micromatch` / `http-proxy-middleware` (SSO backend, the GMS gateway) | high | Stack exhaustion on deeply nested glob patterns. No fixed release. | The patterns are fixed strings in our own configuration; no user input reaches them. |
| `braces` / `chokidar` / `tailwindcss` / `fast-glob` (GMS frontend) | high | Same `braces` advisory, reached through the build tooling. | Build-time only; nothing from a visitor is matched. |

Fixed on 2026-11-29: `next` (16.4.0 to 16.4.6, in all three frontends), `fast-xml-parser`, `node-forge`, and `zod` (SSO and DMS moved from 3 to 4.6.7; DMS keeps zod 3's behaviour for ids with `z.string().guid()`, because zod 4's `uuid()` also rejects well-formed ids that are not RFC versions, such as the seeded legacy workflow definition `00000000-0000-0000-0000-000000000001`).

Fixed on 2026-10-10: `next` (critical) in all three frontends, `axios`, `compression`, `moment`, `sharp`, `undici`, `nodemailer` (GMS moved from 9 to 10).
