// Second application process. Only a freshly generated fixture can identify
// itself to this worker. No URL or provider configuration is inherited.
import assert from "node:assert/strict";
import pg from "pg";
import { restrictConnections } from "./cluster.js";
import { createOnboarding } from "../../services/onboarding.js";

assert.equal(process.env.NODE_ENV, "test");
process.once("message", async ({ host, port, user, database, password, nonce, shop }) => {
    restrictConnections(host, port);
    assert.match(nonce, /^[a-f0-9]{24}$/);
    assert.equal(user, "fixture_" + nonce);
    assert.equal(database, user);
    const pool = new pg.Pool({ host, port, user, database, password, ssl: false, connectionTimeoutMillis: 3000 });
    let grants = 0;
    try {
        const { rows: [id] } = await pool.query("SELECT current_setting('oban.fixture') AS nonce, current_database() AS database, current_user AS role, host(inet_server_addr()) AS host, inet_server_port() AS port");
        assert.deepEqual(id, { nonce, database, role: user, host, port });
        const service = createOnboarding({
            pool, clientId: "fixture", secret: "mock", apiVersion: "2026-10", requiredScopes: ["read_products"],
            canAcquire: () => true, transport: () => { grants++; throw Error("Unexpected issuance"); },
        });
        await service.ensureOnboarded({ shop, idToken: "synthetic", issuedAt: Date.now() });
        process.send({ status: 200, grants });
    } catch (error) {
        process.send({ status: error.status || 500, grants });
    } finally {
        await pool.end();
        process.disconnect();
    }
});
