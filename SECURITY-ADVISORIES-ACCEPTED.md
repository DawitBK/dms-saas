# Dependency advisories that remain, and why

Reviewed on **2026-12-24** with `npm audit --omit=dev` in DMS (installed tree), `SSO/backend`, `SSO/frontend`, `GMS`, `GMS/backend` and `GMS/frontend` (lockfiles). **Next review: 2027-03-24** at the latest, and after any dependency change.
Re-run the same command in those folders and update this list. DMS: `npm run audit:gate`.

## DMS: accepted, with the evidence

| Package | Severity | Why there is no upgrade | Why the vulnerable code does not run | Review by |
|---|---|---|---|---|
| `decode-uri-component` 0.2.2 via `query-string` 7 via `minio` | high | Fixed in 0.5.1, an ES module that `query-string` 7 cannot load with `require()`. `minio` 8.0.7 (latest) still asks for `query-string` 7. `npm audit fix --force` would DOWNGRADE minio to 7.1.3: never run it. | The decoder is called only by query-string's parse functions. The minio client calls only `qs.stringify` (`helpers.js:132`, `internal/client.js:840, 935, 973, 1490, 2605`). The live server also uses local-disk storage. | 2027-03-24 |
| `domutils` 3.2.2 via `htmlparser2` 10 via `mailparser` and `html-to-text` (**new**, published 2026-12-22) | high | Fixed in 4.1.0. `htmlparser2` 10 needs `domutils` 3; `mailparser` 3.15.9 and `html-to-text` 10.0.1 (the latest) both use `htmlparser2` 10. npm's "fix" is a downgrade. | This path reads mail from outside (`backend/src/modules/intake/mailboxIntake.ts`), so it was traced function by function: `mailparser` uses `Parser`, `html-to-text` uses `parseDocument`, and neither calls a `domutils` function. `mailparser` also limits HTML nesting. Mail intake is off unless `INTAKE_MAILBOX_HOSTS` is set. | 2027-03-24 |
| `stream-json` 1.9.1 via `minio` | moderate | Fixed in 3.5.0; `minio` asks for 1.x. | Loaded only by `minio/notification.js` (bucket notifications). DMS never listens to bucket notifications. | 2027-03-24 |
| `uuid` 8.3.2 via `exceljs` and `sequelize` | moderate | The latest `exceljs` (4.4.0) and `sequelize` 6 (6.37.8) still use it. | The fault needs a buffer passed to v3, v5 or v6. Neither library does that, and DMS uses v4 ids. | 2027-03-24 |
| `cron-parser` 4.9.0 and `semver` 7.8.0 via `bullmq` 5 | moderate | Fixed by `bullmq` 6, a major version: a planned upgrade, not a hurried one. | Repeat patterns and Redis version strings come from our own code and server, not from users. | 2027-03-24 |
| `semver` 7.5.4 via `umzug` (`@rushstack/*`) | moderate | The latest `umzug` (3.8.3) carries it. | Used by the migration command line only. | 2027-03-24 |

How to repeat the trace, from the DMS root:

```
grep -rnoE "(qs|querystring)\.[a-zA-Z]+" node_modules/minio/dist/main
grep -rnE "domutils|DomUtils|getFeed|htmlparser2|parseDocument" node_modules/mailparser/dist/cjs node_modules/html-to-text/lib
```

The first must list only `stringify`. The second must show only `Parser` and `parseDocument` in use. Anything else means the advisory is reachable: fix it, do not extend the date.

## DMS: fixed in this review

- `axios` 1.20.0 to 1.22.0 (high, GHSA-6746-99mh-37fc and GHSA-26pv-57r2-4g6r), backend and frontend.
- `es-toolkit` 1.47.1 to 1.54.0, through `recharts` (high, GHSA-mc5p-3gj7-h877). Not reachable either: recharts never imports `template`.
- `node-forge` and `@signpdf/signer-p12`: the exception is **removed**. GHSA-86w9-cpqp-85rv is fixed in 1.4.1 and DMS has 1.4.4.

## SSO and GMS, checked the same day

| Where | Result |
|---|---|
| `SSO/backend` | 0 high. The `braces` / `micromatch` / `http-proxy-middleware` entry is gone: npm no longer reports it. 2 low: `koa` through `oidc-provider` 8 (GHSA-hmmp-q352-cg4j), fixed only by `oidc-provider` 9, a major version of the sign-in core. |
| `SSO/frontend` | 0 high. 1 moderate: `semver`; a compatible fix exists. |
| `GMS/backend` | 0 high. 3 moderate: `bullmq` 5 with `cron-parser` and `semver`, as in DMS. |
| `GMS/frontend` | **1 high: `axios` 1.20.0** (the same two advisories), to be fixed in the GMS repository. The `braces` / `tailwindcss` entry is gone. 2 moderate (`postcss-selector-parser`, `semver`) with compatible fixes. |

**Next is pinned exactly (2026-12-09).** `frontend/package.json` holds `next` and `eslint-config-next` as the exact version `16.4.6` (it was `^16.3.4`, so a fresh install could have landed anywhere in 16.x, and `eslint-config-next` was still resolving to 16.4.0). `tools/check-next-pinned.mjs` (`npm run check:next-pin`, also the first step of `npm run audit:gate`, run by CI) fails on a range, on the two packages differing, on a version below the floor in that file, or on a lockfile that does not hold the pinned version. To move to a newer patched release: change both exact versions, `npm install` at the repository root, build (`build` and `build:mirror`), raise the floor.

Fixed on 2026-11-29: `next` (16.4.0 to 16.4.6, in all three frontends), `fast-xml-parser`, `node-forge`, and `zod` (SSO and DMS moved from 3 to 4.6.7; DMS keeps zod 3's behaviour for ids with `z.string().guid()`, because zod 4's `uuid()` also rejects well-formed ids that are not RFC versions, such as the seeded legacy workflow definition `00000000-0000-0000-0000-000000000001`).

Fixed on 2026-10-10: `next` (critical) in all three frontends, `axios`, `compression`, `moment`, `sharp`, `undici`, `nodemailer` (GMS moved from 9 to 10).
