import { randomUUID } from "node:crypto";
import { conflict, pending, unavailable } from "./identity.js";

// The durable claim covers the interval between two short transactions.
// Never keep a pooled transaction or a session advisory lock across Shopify I/O.
export function credentialStore(pool, appKey) {
    async function transaction(work) {
        const db = await pool.connect();
        let discard = false;
        try {
            await db.query("BEGIN");
            await db.query("SET LOCAL lock_timeout = '2s'");
            await db.query("SET LOCAL statement_timeout = '5s'");
            const result = await work(db);
            await db.query("COMMIT");
            return result;
        } catch (error) {
            try { await db.query("ROLLBACK"); } catch { discard = true; }
            throw error;
        } finally {
            db.release(discard);
        }
    }

    async function lock(db, shop) {
        await db.query(`INSERT INTO merchant_onboarding (shop,app_key)
            VALUES ($1,$2) ON CONFLICT (shop) DO NOTHING`, [shop, appKey]);
        const { rows: [state] } = await db.query(`SELECT *, clock_timestamp() AS db_time
            FROM merchant_onboarding WHERE shop=$1 FOR UPDATE`, [shop]);
        if (!state || state.app_key !== appKey) throw conflict();
        return state;
    }

    async function snapshot(shop, db = pool) {
        const { rows: [row] } = await db.query(`SELECT (s.shop IS NOT NULL) AS registered,
            t.access_token, t.refresh_token, t.access_token_expires_at, t.refresh_token_expires_at,
            t.token_type, m.status, m.app_key, m.verified_at, m.owner_id, m.shop_gid,
            m.installation_gid, m.installation_started, m.version, m.credential_version, m.generation, m.last_uninstall,
            m.retry_after, m.last_commit
            FROM (SELECT $1::text AS shop) i
            LEFT JOIN shops s USING(shop) LEFT JOIN shop_tokens t USING(shop)
            LEFT JOIN merchant_onboarding m USING(shop)`, [shop]);
        if (!row || (row.app_key && row.app_key !== appKey)) throw conflict();
        return row;
    }

    async function claim(shop, decide) {
        const result = await transaction(async db => {
            const state = await lock(db, shop);
            if (state.owner_id) {
                if (state.lease_until > state.db_time) throw pending();
                // A vanished holder may already have sent a grant. Fence it and
                // require a later authorised launch to reconcile, never a cron retry.
                await db.query(`UPDATE merchant_onboarding SET owner_id=NULL, lease_until=NULL,
                    version=version+1, status='uncertain', retry_after=now()+interval '30 seconds'
                    WHERE shop=$1`, [shop]);
                return null;
            }
            if (state.retry_after > state.db_time)
                throw pending(Math.ceil((state.retry_after - state.db_time) / 1000));
            const row = await snapshot(shop, db);
            const action = decide(row);
            if (action === "reuse") {
                if (state.retry_after) await db.query("UPDATE merchant_onboarding SET retry_after=NULL WHERE shop=$1", [shop]);
                return { row, action };
            }
            const owner = randomUUID();
            await db.query(`UPDATE merchant_onboarding SET owner_id=$2,
                lease_until=clock_timestamp()+interval '45 seconds', retry_after=NULL WHERE shop=$1`,
            [shop, owner]);
            return { owner, row, action };
        });
        if (!result) throw pending(30);
        return result;
    }

    // Called before every external grant, including a replacement after rejection.
    async function assertOwner(shop, { owner, row }) {
        const result = await pool.query(`SELECT 1 FROM merchant_onboarding
            WHERE shop=$1 AND owner_id=$2 AND version=$3 AND generation=$4
            AND lease_until > clock_timestamp()+interval '13 seconds'`,
        [shop, owner, row.version, row.generation]);
        if (result.rowCount !== 1) throw conflict();
    }

    async function abandon(shop, { owner, row }, status, delay) {
        await pool.query(`UPDATE merchant_onboarding SET owner_id=NULL, lease_until=NULL,
            status=COALESCE($4,status), retry_after=clock_timestamp()+$5 * interval '1 second'
            WHERE shop=$1 AND owner_id=$2 AND version=$3`,
        [shop, owner, row.version, status, delay]);
    }

    async function commit(shop, { owner, row }, pair, identity, replace) {
        return transaction(async db => {
            const state = await lock(db, shop);
            if (state.last_commit === owner && state.status === "active") return;
            if (state.owner_id !== owner || state.version !== row.version ||
                state.generation !== row.generation || state.credential_version !== row.credential_version ||
                state.lease_until <= state.db_time)
                throw conflict();
            const changed = state.installation_gid !== identity.installationId;
            if ((state.shop_gid && state.shop_gid !== identity.shopId) ||
                (state.last_uninstall && identity.started <= state.last_uninstall.getTime()) ||
                (changed && state.installation_started && identity.started <= state.installation_started.getTime()) ||
                (state.status === "uninstalled" && !changed)) throw conflict();

            // Never update an existing install timestamp or grandfathering entitlement.
            if (!row.registered) {
                const inserted = await db.query(`INSERT INTO shops (shop,isgrandfathered) VALUES ($1,true)
                    ON CONFLICT (shop) DO NOTHING`, [shop]);
                if (inserted.rowCount !== 1) throw conflict();
            } else {
                const exists = await db.query("SELECT 1 FROM shops WHERE shop=$1 FOR KEY SHARE", [shop]);
                if (!exists.rowCount) throw conflict();
            }
            if (replace) {
                if (!(pair.access_token_expires_at > state.db_time && pair.refresh_token_expires_at > state.db_time))
                    throw unavailable();
                const write = await db.query(`INSERT INTO shop_tokens
                    (shop,access_token,refresh_token,scope,access_token_expires_at,
                     refresh_token_expires_at,token_type,migrated_at,updated_at)
                    VALUES ($1,$2,$3,$4,$5,$6,'expiring_offline',now(),now())
                    ON CONFLICT (shop) DO UPDATE SET access_token=EXCLUDED.access_token,
                    refresh_token=EXCLUDED.refresh_token, scope=EXCLUDED.scope,
                    access_token_expires_at=EXCLUDED.access_token_expires_at,
                    refresh_token_expires_at=EXCLUDED.refresh_token_expires_at,
                    token_type=EXCLUDED.token_type, migrated_at=COALESCE(shop_tokens.migrated_at,now()),
                    updated_at=now()`, [shop, pair.access_token, pair.refresh_token, identity.scope,
                    pair.access_token_expires_at, pair.refresh_token_expires_at]);
                if (write.rowCount !== 1) throw unavailable();
            }
            const finish = await db.query(`UPDATE merchant_onboarding SET
                credential_version=credential_version+CASE WHEN $6::boolean THEN 1 ELSE 0 END,
                generation=generation+CASE WHEN installation_gid IS DISTINCT FROM $4 THEN 1 ELSE 0 END,
                shop_gid=$3, installation_gid=$4, installation_started=$5,
                status='active', verified_at=clock_timestamp(), last_commit=$2, version=version+1,
                owner_id=NULL, lease_until=NULL, retry_after=NULL
                WHERE shop=$1 AND owner_id=$2 AND lease_until>clock_timestamp()`,
            [shop, owner, identity.shopId, identity.installationId, new Date(identity.started), replace]);
            if (finish.rowCount !== 1) throw conflict();
        });
    }

    async function uninstall(shop, shopId, eventId, triggeredAt) {
        return transaction(async db => {
            const state = await lock(db, shop);
            if (state.shop_gid && state.shop_gid !== shopId) throw conflict();
            if (state.last_event === eventId || (triggeredAt && state.last_uninstall && triggeredAt <= state.last_uninstall) ||
                (triggeredAt && state.installation_started && triggeredAt < state.installation_started)) return false;
            // Keep the prior pair fenced rather than destroying a later installation
            // on ambiguous delivery. Only a new verified grant can reactivate it.
            const reliable = triggeredAt && triggeredAt < state.db_time &&
                (!state.installation_started || triggeredAt > state.installation_started);
            await db.query(`UPDATE merchant_onboarding SET status=$2, version=version+1,
                last_uninstall=COALESCE($3,last_uninstall), last_event=$4, shop_gid=$5,
                retry_after=CASE WHEN owner_id IS NULL THEN NULL ELSE lease_until END,
                owner_id=NULL, lease_until=NULL WHERE shop=$1`,
            [shop, reliable ? "uninstalled" : "held", reliable ? triggeredAt : null, eventId, shopId]);
            return true;
        });
    }

    return { snapshot, claim, assertOwner, abandon, commit, uninstall };
}
