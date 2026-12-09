# Draft: `pikku dev` / `pikku serve` and the standalone build open Postgres through different drivers

Not filed. No patch: learner binds JSON driver-safely instead (CLEANUP #34). On @pikku/cli 0.12.221,
@pikku/deploy-standalone 0.12.36, @pikku/kysely-postgres 0.12.33.

## What happens

- `pikku dev` and `pikku serve` build the injected `kysely` in `dist/src/functions/db/local-db.js` `createKysely`: for a
  `DATABASE_URL` it is `new PostgresDialect({ pool: new Pool(...) })`, node-postgres.
- The standalone build's generated entry (`@pikku/deploy-standalone` `adapter.js`) builds it with
  `new PikkuKysely(logger, DATABASE_URL, ...)`, postgres.js through `kysely-postgres-js`.

The two disagree on json/jsonb parameters. Measured with `select jsonb_typeof(<cast>)`:

| Bound value | `$1::jsonb`, node-postgres | `$1::jsonb`, postgres.js | `$1::text::jsonb`, both |
|---|---|---|---|
| `'["a","b"]'` (a JSON string) | array | **string** (double-encoded) | array |
| `{ a: 1 }` | object | object | object |
| `['a', 'b']` | error (Postgres array literal) | array | error |

An uncast parameter into a jsonb column behaves like `$1::jsonb`. So an app developed and tested on `pikku dev` that
writes `JSON.stringify(x)` into jsonb (the idiom node-postgres needs for arrays) stores JSON strings once released,
with no error anywhere. `@pikku/kysely-postgres`'s own `jsonbText` comment describes the postgres.js half.

## Suggested fix

Open the same driver in all three. The release's (`PikkuKysely`) is the natural one, since `@pikku/kysely-postgres` and
its helpers are built for it. Until then, document `jsonbValue` / `jsonbText` as the only way to bind JSON.

## What learner does

Tests and scripts open the release's connection, with a json serializer that throws on a JavaScript string, so a
double-encoding write fails the suite. Raw SQL binds JSON as `$n::text::jsonb`; the query builder through `jsonbValue`.
