// Run the actual Express stack and SDK verifier over in-memory HTTP streams.
// No listener, dotenv, provider clients, scheduler or default database adapter.
import express from "express";
import "@shopify/shopify-api/adapters/node";
import * as sdk from "@shopify/shopify-api";
import crypto from "node:crypto";
import http from "node:http";
import stream from "node:stream";
import { fixture, marker, shop, reject } from "./offline.js";

export async function httpFixture(pool = { query: reject }, env = {}) {
    const f = fixture({ adapters: { pool, express, sdk }, env: { OBAN_ONBOARDING: "all", ...env } });
    f.app = (await f.load("app.js")).default;
    f.request = (address, headers = {}, payload = null, method = payload == null ? "GET" : "POST") =>
        new Promise((resolve, reject) => {
            const buffers = [];
            const socket = new stream.Duplex({
                writableHighWaterMark: 2048 * 1024,
                read() {},
                write(chunk, enc, done) { buffers.push(Buffer.from(chunk)); done(); },
            });
            socket.remoteAddress = "127.0.0.1";
            const req = new http.IncomingMessage(socket);
            req.method = method;
            req.url = address;
            req.httpVersion = "1.1";
            req.httpVersionMajor = req.httpVersionMinor = 1;
            const data = payload === null ? "" : typeof payload === "string" ? payload : JSON.stringify(payload);
            req.headers = {
                host: "app.invalid", ...headers,
                ...(payload === null ? {} : {
                    "content-type": "application/json", "content-length": String(Buffer.byteLength(data)),
                }),
            };
            const res = new http.ServerResponse(req);
            res.assignSocket(socket);
            const timer = setTimeout(() => reject(Error("Fixture timeout")), 5000);
            res.on("finish", () => {
                clearTimeout(timer);
                const raw = Buffer.concat(buffers).toString("utf8");
                const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
                let parsed;
                try { parsed = JSON.parse(body); } catch { /* Non-JSON response */ }
                resolve({ status: res.statusCode, headers: res.getHeaders(), body, parsed });
            });
            res.on("error", reject);
            f.app(req, res);
            req.complete = true;
            if (data) req.push(Buffer.from(data));
            req.push(null);
        });
    return f;
}

const encoded = value => Buffer.from(JSON.stringify(value)).toString("base64url");
export function signed(changes = {}, alg = "HS256", secret = marker) {
    const now = Math.floor(Date.now() / 1000);
    const header = encoded({ typ: "JWT", alg });
    const claims = encoded({
        dest: "https://" + shop, iss: "https://" + shop + "/admin", aud: marker,
        sub: "100", iat: now, exp: now + 60, nbf: now - 1, ...changes,
    });
    const data = header + "." + claims;
    return "Bearer " + data + "." + crypto.createHmac("sha256",secret).update(data).digest("base64url");
}
