// Dedicated, short-lived local PostgreSQL. This runner deliberately accepts no
// connection string, port, external endpoint or existing cluster from a caller.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import pg from "pg";

function reservePort() {
    return new Promise((resolve, reject) => {
        const socket = net.createServer();
        socket.on("error", reject);
        socket.listen(0, "127.0.0.1", () => {
            const { port } = socket.address();
            socket.close(() => resolve(port));
        });
    });
}

export function restrictConnections(host, port) {
    assert.equal(host, "127.0.0.1");
    assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535);
    const connect = net.Socket.prototype.connect;
    const deny = () => { throw Error("Network denied in PostgreSQL fixture"); };
    net.Socket.prototype.connect = function (...args) {
        const target = Array.isArray(args[0]) ? args[0][0] : args[0];
        if (typeof target === "object" ? target?.host !== host || target.port !== port || target.path
            : target !== port || args[1] !== host) deny();
        return connect.apply(this, args);
    };
    globalThis.fetch = deny;
    return connect;
}

export async function withCluster(run) {
    if (process.env.NODE_ENV !== "test" || Object.keys(process.env).some(k =>
        /^(PG|DATABASE|SHOPIFY|RESEND|RAILWAY|CRON|NODE_OPTIONS)/i.test(k))) {
        throw Error("Isolated runner environment required");
    }
    const bin = process.platform === "win32"
        ? "C:/Program Files/PostgreSQL/17/bin" : "/usr/lib/postgresql/17/bin";
    const port = await reservePort();
    const nonce = randomBytes(12).toString("hex");
    const name = "fixture_" + nonce;
    const password = randomBytes(24).toString("hex");
    const tmp = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(tmp, "oban-pg-"));
    const data = path.join(root, "data");
    const file = path.join(root, "password");
    const host = "127.0.0.1";
    const connect = restrictConnections(host, port);
    const command = (program, args) => {
        const exe = path.join(bin, program + (process.platform === "win32" ? ".exe" : ""));
        const result = spawnSync(exe, args, { cwd: root, windowsHide: true, encoding: "utf8", timeout: 35000 });
        if (result.status !== 0) {
            const message = (result.stderr || result.stdout || "").replaceAll(password, "[redacted]").slice(-350);
            throw Error(program + " failed " + (result.error?.code || result.status) + " " + message);
        }
    };
    const pools = [];
    let started = false;
    try {
        fs.writeFileSync(file, password, { flag: "wx", mode: 0o600 });
        command("initdb", ["-D", data, "-U", "bootstrap_" + nonce, "-A", "scram-sha-256",
            "--pwfile", file, "--no-locale", "-E", "UTF8", "--no-sync"]);
        fs.unlinkSync(file);
        command("pg_ctl", ["-D", data, "-l", path.join(root, "server.log"), "-w", "-t", "20",
            "-o", "-h 127.0.0.1 -p " + port + " -c oban.fixture=" + nonce +
                " -c log_parameter_max_length_on_error=0 -c log_min_error_statement=panic", "start"]);
        started = true;
        async function ownedPool(admin = false) {
            const user = admin ? "bootstrap_" + nonce : name;
            const database = admin ? "postgres" : name;
            const pool = new pg.Pool({ host, port, user, password, database, ssl: false,
                connectionTimeoutMillis: 3000, max: 8 });
            pools.push(pool);
            const { rows: [identity] } = await pool.query(
                "SELECT current_setting('oban.fixture') AS sentinel, current_database() AS db, current_user AS role, host(inet_server_addr()) AS host, inet_server_port() AS port");
            assert.deepEqual(identity, { sentinel: nonce, db: database, role: user, host, port });
            return pool;
        }
        const bootstrap = await ownedPool(true);
        // Identifiers and password are generated hex only, never supplied by callers.
        await bootstrap.query("CREATE ROLE " + name + " LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '" + password + "'");
        await bootstrap.query("CREATE DATABASE " + name + " OWNER " + name);
        const a = await ownedPool();
        const b = await ownedPool();
        process.stdout.write("Verified disposable PostgreSQL 17, loopback, role, database and run sentinel.\n");
        await run(a, b, { host, port, user: name, password, database: name, nonce });
    } finally {
        await Promise.all(pools.map(pool => pool.end()));
        if (started) command("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
        net.Socket.prototype.connect = connect;
        // Only remove the freshly generated directory after verifying its absolute parent.
        const target = fs.realpathSync(root);
        if (target === root && path.dirname(target) === tmp && /^oban-pg-[a-zA-Z0-9]+$/.test(path.basename(target))
            && !fs.existsSync(path.join(data, "postmaster.pid"))) {
            fs.rmSync(target, { recursive: true, force: false });
        }
    }
}
