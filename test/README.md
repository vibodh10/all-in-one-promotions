# Oban local onboarding and privacy verification

Use the locked dependencies already installed at the root and in `frontend`. Run with a clean process environment and no Node preloads. Never use the shared development database, Shopify CLI preview or real Shopify, email, billing or scheduler credentials for this suite.

## Offline requests and privacy

Run `node scripts/test-privacy.js` or `npm run test:privacy`. The runner starts four named test files with a minimal environment. The VM fixture injects fake configuration, network, database, email, scheduler and console adapters. Unknown imports fail closed. Some cases use the installed Shopify SDK and real Express stack over in-memory HTTP streams. Native startup runs separately with fake configuration and blocked DNS, database, network and listener functions. The source checks use the parser supplied by ESLint and the local frontend compiler.

The runtime no longer loads dotenv. The live adapter guard requires a production process with a database URL and refuses recognised test and CI contexts. Neither a VM nor a process guard provides a network security boundary. Keep the runtime disconnected from production during testing.

## PostgreSQL transactions and concurrency

Run `node scripts/test-onboarding-db.js` or `npm run test:onboarding:db` as an unprivileged user. The runner requires PostgreSQL 17 binaries in the standard Windows or Debian location. It accepts no database URL, service profile or host. It creates its own temporary cluster using SCRAM and a generated password, listens on loopback on a new port, restricts worker sockets and verifies the server address, port, database, role and unique run sentinel. A separate non-superuser role owns the disposable database. A second process verifies the same identity before competing for a claim.

The runner creates synthetic baseline tables, applies only `database/migrations/001_merchant_onboarding.sql`, injects failures and checks the resulting rows. The runner stops the cluster and removes its generated directory on normal completion or test failure. If interrupted, identify any remaining test cluster by its exact generated path and process. Never reset an unknown target or direct this suite to an existing database. The old `database/schema.sql` is not a deployment migration.

## Compiled browser smoke

Run `node test/compiled-browser.cjs` with `NODE_ENV=test`, a locally installed Playwright on the Node module search path and `OBAN_LOCAL_CHROMIUM` pointing to the local Chromium executable. This optional check runs headlessly with a disposable profile, offline mode, blocked service workers, a disabled resolver and a loopback discard proxy. Only the checked-in compiled assets, a synthetic App Bridge script and mocked API responses are served. The test clears the optional start date before saving the draft because of existing date validation.

## External testing requires separate approval

Use a separate app, disposable stores, a separately built frontend using that app's public client ID, an isolated HTTPS host, an isolated database and a dedicated webhook destination. Keep the current Shopify configuration unchanged. Do not reuse production credentials, store data, project links or environment files. Deny unrelated egress and disable real billing, email and scheduled jobs. No test runner above can establish real Shopify installation, actual scopes, webhook delivery or checkout behaviour.
