# Dependency advisories that remain, and why

Checked with `npm audit --omit=dev` on 2026-11-29 after `npm audit fix` / targeted `npm update` (all three frontends are on Next 16.4.6, which clears the advisory published against 16.0.0 to 16.4.4; DMS and SSO are on zod 4.6.7).
Re-run `npm audit --omit=dev` in `DMS/`, `SSO/backend`, `GMS/backend` and `GMS/frontend` after any dependency change and update this list.

| Package (where) | Severity | Why it is still here | Why it is acceptable now |
|---|---|---|---|
| `uuid` <11.1.1 via `exceljs` and `sequelize` (DMS backend) | moderate | Missing buffer bounds check in v3/v5/v6 **when a buffer is passed**. The only automatic fix is a major downgrade. | Neither library passes a buffer to uuid v3/v5/v6; DMS uses v4 ids. |
| `decode-uri-component` via `query-string` via `minio` (DMS backend) | high | Two denial-of-service advisories on malformed percent-encoded input. Re-reviewed 2026-12-29: 0.5.1 fixes both but is an ES module only, and query-string 7 loads it with `require()`, so an override would break it; minio 8.0.7 (still the latest) pulls query-string 7; `npm audit fix --force` would DOWNGRADE minio to 7.1.3, which is forbidden here. `tools/audit-gate.mjs` records it with a re-review date of 2027-03-24. | The decoder runs only when query-string parses. minio 8.0.7 calls only `stringify` (6 call sites), so no input reaches it, whichever storage driver is used. |
| `braces` / `micromatch` / `http-proxy-middleware` (SSO backend, the GMS gateway) | high | Stack exhaustion on deeply nested glob patterns. No fixed release. | The patterns are fixed strings in our own configuration; no user input reaches them. |
| `braces` / `chokidar` / `tailwindcss` / `fast-glob` (GMS frontend) | high | Same `braces` advisory, reached through the build tooling. | Build-time only; nothing from a visitor is matched. |

**Next is pinned exactly (2026-12-09).** `frontend/package.json` holds `next` and `eslint-config-next` as the exact version `16.4.6` (it was `^16.3.4`, so a fresh install could have landed anywhere in 16.x, and `eslint-config-next` was still resolving to 16.4.0). `tools/check-next-pinned.mjs` (`npm run check:next-pin`, also the first step of `npm run audit:gate`, run by CI) fails on a range, on the two packages differing, on a version below the floor in that file, or on a lockfile that does not hold the pinned version. To move to a newer patched release: change both exact versions, `npm install` at the repository root, build (`build` and `build:mirror`), raise the floor.

Fixed on 2026-12-29: `axios` (1.23.0), `mailparser` (3.15.15, which no longer brings in `html-to-text`, `htmlparser2` or `domutils`), `node-forge` (1.5.0, so its two accepted entries in `tools/audit-gate.mjs` are gone) and `es-toolkit` (1.54.0, through `recharts`). `minio` still has no version without the `decode-uri-component` advisory: 8.0.7 is the latest.

Fixed on 2026-11-29: `next` (16.4.0 to 16.4.6, in all three frontends), `fast-xml-parser`, `node-forge`, and `zod` (SSO and DMS moved from 3 to 4.6.7; DMS keeps zod 3's behaviour for ids with `z.string().guid()`, because zod 4's `uuid()` also rejects well-formed ids that are not RFC versions, such as the seeded legacy workflow definition `00000000-0000-0000-0000-000000000001`).

Fixed on 2026-10-10: `next` (critical) in all three frontends, `axios`, `compression`, `moment`, `sharp`, `undici`, `nodemailer` (GMS moved from 9 to 10).
