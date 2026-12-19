import test from "node:test";
import assert from "node:assert/strict";
import { fixture, fault, reject, marker, shop, access, clean } from "./offline.js";

const auth = "middleware/auth.js";
const telemetry = "utils/telemetry.js";
const verify = async (f, input) => f.call(auth, "", "", input, { handler: (await f.load(auth)).verifyRequest });
const uuid = /^[a-f0-9-]{36}$/;

test("parallel verified shops have separate references and broken response metadata cannot replay next", async () => {
    const f = fixture();
    const { requestContext, bindVerifiedShop, record } = await f.load(telemetry);
    const ids = [];
    let calls = 0;
    const run = async (name, failHeader) => requestContext({}, {
        setHeader(_, id) {
            if (failHeader) throw fault();
            ids.push(id);
        },
    }, async () => {
        calls++;
        bindVerifiedShop(name);
        await new Promise(resolve => setImmediate(resolve));
        record("identity.verify", "ok");
    });
    await Promise.all([run(shop), run("other-" + shop), run(shop.toUpperCase(), true)]);
    assert.equal(calls, 3);
    const events = f.events();
    const first = events.find(e => e.requestId === ids[0]);
    const other = events.find(e => e.requestId === ids[1]);
    assert.ok(first.shopRef && other.shopRef && first.shopRef !== other.shopRef);
    assert.equal(events.find(e => !ids.includes(e.requestId)).shopRef, first.shopRef);
    record("server.ready", "ok");
    assert.equal(f.events().at(-1).shopRef, undefined);
    assert.equal(f.events().at(-1).requestId, undefined);
});

test("test entry points deny every destination before dotenv, construction or startup", async () => {
    for (const env of [
        {}, { DATABASE_URL: "postgres://prod.invalid/live" }, { DATABASE_URL: "not-a-url" },
        { DATABASE_URL: "postgres://test.invalid/wrong", NODE_ENV: "production", NODE_TEST_CONTEXT: "child-v8" },
        { NODE_ENV: "", JEST_WORKER_ID: "1" }, { NODE_ENV: "", VITEST: "true" },
    ]) {
        for (const file of ["index.js", "utils/db.js", "utils/email.js", "jobs/weeklyReports.js", auth]) {
            const f = fixture({ guard: true, env });
            await assert.rejects(f.load(file), /Live adapters disabled/);
            assert.deepEqual([f.dotenv, f.pools, f.mailClients, f.sdkLoggers.length, f.job], [0, 0, 0, 0, undefined]);
            assert.equal(f.logs.length, 0);
        }
    }
    const f = fixture();
    await assert.rejects(f.load("node:net"), /Unmocked import denied/);
    await assert.rejects(f.load("node:fs"), /Unmocked import denied/);
});

test("closed event vocabulary discards free text, arbitrary fields, getters and SDK messages", async () => {
    const f = fixture({ env: { NODE_ENV: marker, RAILWAY_GIT_COMMIT_SHA: marker } });
    await f.load("index.js");
    const { record, failure } = await f.load(telemetry);
    assert.equal(f.sdkLoggers.length, 2);
    for (const logger of f.sdkLoggers) {
        assert.equal(logger.httpRequests, false);
        logger.log(0, marker, fault());
        logger.log(1, marker, { authorization: access });
    }
    const n = f.logs.length;
    record(marker, "ok");
    record("offers.create", marker);
    assert.equal(f.logs.length, n);
    const err = fault();
    err.circular = err;
    record("offers.create", "failed", {
        error: err, status: 401, upstreamId: marker, shopRef: marker, requestId: marker,
        body: err, headers: { token: marker }, message: marker, stack: marker, nested: err,
    });
    const event = f.events().at(-1);
    assert.deepEqual(Object.keys(event).sort(),
        ["environment", "errorClass", "outcome", "sqlState", "stage", "status", "timestamp", "version"]);
    assert.equal(event.sqlState, "23505");
    assert.equal(event.environment, "unknown");
    assert.equal(event.status, 401);
    let evaluated = false;
    failure("http.error", { get code() { evaluated = true; return marker; } });
    assert.equal(evaluated, false);
    failure("http.error", { code: marker });
    assert.equal(f.events().at(-1).errorClass, "operation");
    failure("http.error", { code: "ECONNRESET" });
    assert.equal(f.events().at(-1).errorClass, "network");
    f.uncaughtException(fault());
    assert.equal(f.exit, 1);
    assert.equal(f.stages().at(-1), "server.fatal/failed");
});

test("Express errors, malformed bodies, unknown paths and partial responses never echo input", async () => {
    const f = fixture();
    const app = (await f.load("index.js")).default;
    const error = app.middleware.at(-1)[0];
    for (const status of [400, 413, 500, marker, 900]) {
        const err = Object.assign(fault(), { status, body: access });
        const r = await f.call("index.js", "", "", {}, { handler: (req, res) => error(err, req, res) });
        assert.equal(r.statusCode, [400, 413].includes(status) ? status : 500);
        assert.equal(r.body.code, "REQUEST_FAILED");
        assert.match(r.body.supportId, uuid);
        assert.equal(r.body.supportId, r.getHeader("X-Oban-Request-Id"));
        assert.equal(r.body.supportId, f.events().at(-1).requestId);
    }
    const partial = await f.call("index.js", "", "", {}, {
        handler: (req, res) => error(fault(), req, Object.assign(res, { headersSent: true })),
    });
    assert.equal(partial.destroyed, true);
    const missing = await f.call("index.js", "", "", { url: "/" + marker }, { handler: app.middleware.at(-2)[0] });
    assert.equal(missing.statusCode, 404);
});

test("root, deep links and retired callbacks do not require records or expose credentials", async () => {
    const f = fixture();
    for (const url of ["/", "/frontend", "/frontend/", "/frontend/offers/new", "/analytics"]) {
        const result = await f.call("app.js", "get", url);
        assert.equal(result.statusCode, 200);
        assert.match(result.path, /index.html$/);
        assert.equal(result.getHeader("cache-control"), "no-store");
        assert.equal(result.getHeader("location"), undefined);
    }
    for (const url of ["/auth", "/auth/callback", "/auth/callback"]) {
        assert.equal((await f.call("app.js", "get", url)).statusCode, 410);
    }
    assert.ok(f.events().every(e => !e.shopRef));
});

const bootstrap = (f, input) => f.call("routes/admin.js", "post", "/ensure", input);

test("session validation precedes shop correlation and an authorised launch does not expose access", async () => {
    const f = fixture();
    let calls = 0;
    f.ensure = async request => {
        assert.equal(request.shop, shop);
        assert.equal(request.idToken, marker);
        assert.equal(request.bootstrap, true);
        calls++;
        return access;
    };
    assert.equal((await bootstrap(f, { query: { shop: "wrong.myshopify.com" } })).statusCode, 401);
    assert.ok(f.events().every(e => !e.shopRef));
    const r = await bootstrap(f);
    assert.equal(r.body.ready, true);
    clean(r.body);
    assert.equal(r.body.supportId, r.getHeader("X-Oban-Request-Id"));
    assert.ok(f.events().at(-1).shopRef);
    assert.equal(calls, 1);
});

test("SDK and storage errors have bounded responses and request IDs", async () => {
    const f = fixture();
    const r = await bootstrap(f);
    assert.equal(r.statusCode, 503);
    assert.match(r.body.supportId, uuid);
    f.sdk.session.decodeSessionToken = reject;
    assert.equal((await bootstrap(f)).statusCode, 401);
    assert.ok(f.stages().includes("identity.verify/failed"));
});

test("logger outage cannot replay bootstrap or a business request", async () => {
    const f = fixture();
    f.sink.error = f.sink.info = () => { throw fault(); };
    let count = 0;
    f.ensure = async () => { count++; return access; };
    assert.equal((await bootstrap(f)).statusCode, 200);
    assert.equal((await verify(f)).next, true);
    assert.equal(count, 2);
});

test("private requests reject missing sessions, separate pending from credentials and verify once", async () => {
    const f = fixture();
    for (const authorization of [undefined, "", "Basic " + marker, "Bearer ", "Bearer bad format"]) {
        assert.equal((await verify(f, { headers: { authorization } })).statusCode, 401);
    }
    const { pending } = await f.load("services/identity.js");
    f.ensure = async () => { throw pending(); };
    assert.equal((await verify(f)).statusCode, 503);
    assert.equal((await bootstrap(f)).statusCode, 202);
    let calls = 0;
    f.ensure = async opts => { calls++; assert.equal(opts.bootstrap, false); return access; };
    assert.equal((await verify(f)).next, true);
    assert.equal(calls, 1);
});
