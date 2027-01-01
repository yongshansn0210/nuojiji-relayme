// Cloudflare D1 drop-in adapter for the Workers KV interface (get / put / delete / list).
// Free tier: 100,000 row writes/day + 5,000,000 row reads/day (100x KV's 1,000 writes/day cap).
// Automatically chunks large values (>400k chars) so multi-MB prompt templates store safely in D1.

const CHUNK_CHARS = 400000;

function escapeLike(prefix) {
    return String(prefix).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export function createD1KvAdapter(db) {
    if (!db) return null;

    return {
        async get(key, opts) {
            const k = String(key);
            const now = Date.now();
            const res = await db
                .prepare('SELECT idx, v, exp FROM kv_store WHERE k = ? ORDER BY idx ASC')
                .bind(k)
                .all();
            const rows = res?.results || [];
            if (rows.length === 0) return null;

            const exp = Number(rows[0].exp) || 0;
            if (exp > 0 && exp <= now) {
                // Lazily ignore expired row (no extra write needed on read)
                return null;
            }

            const raw = rows.length === 1 ? rows[0].v : rows.map((r) => r.v).join('');
            const wantJson = opts === 'json' || opts?.type === 'json';
            if (wantJson) {
                try { return JSON.parse(raw); } catch { return null; }
            }
            return raw;
        },

        async put(key, value, opts) {
            const k = String(key);
            const str = typeof value === 'string' ? value : String(value);
            const ttlSec = Number(opts?.expirationTtl);
            const exp = Number.isFinite(ttlSec) && ttlSec > 0 ? Date.now() + Math.floor(ttlSec * 1000) : 0;

            if (str.length <= CHUNK_CHARS) {
                // Fast path: single-chunk upsert (only 1 row write!)
                // First delete any old extra chunks only if needed — simpler: batch delete >0 + upsert idx=0
                await db.batch([
                    db.prepare('INSERT OR REPLACE INTO kv_store (k, idx, v, exp) VALUES (?, 0, ?, ?)').bind(k, str, exp),
                    db.prepare('DELETE FROM kv_store WHERE k = ? AND idx > 0').bind(k),
                ]);
                return;
            }

            const stmts = [db.prepare('DELETE FROM kv_store WHERE k = ?').bind(k)];
            for (let off = 0, idx = 0; off < str.length; off += CHUNK_CHARS, idx++) {
                stmts.push(
                    db.prepare('INSERT INTO kv_store (k, idx, v, exp) VALUES (?, ?, ?, ?)')
                        .bind(k, idx, str.slice(off, off + CHUNK_CHARS), exp)
                );
            }
            await db.batch(stmts);
        },

        async delete(key) {
            await db.prepare('DELETE FROM kv_store WHERE k = ?').bind(String(key)).run();
        },

        async list(opts = {}) {
            const prefix = opts?.prefix ? String(opts.prefix) : '';
            const limit = Math.min(1000, Math.max(1, Number(opts?.limit) || 1000));
            const offset = Math.max(0, Number(opts?.cursor) || 0);
            const now = Date.now();

            let res;
            if (prefix) {
                const pattern = escapeLike(prefix) + '%';
                res = await db
                    .prepare(
                        "SELECT k FROM kv_store WHERE idx = 0 AND k LIKE ? ESCAPE '\\' AND (exp = 0 OR exp > ?) ORDER BY k ASC LIMIT ? OFFSET ?"
                    )
                    .bind(pattern, now, limit, offset)
                    .all();
            } else {
                res = await db
                    .prepare(
                        'SELECT k FROM kv_store WHERE idx = 0 AND (exp = 0 OR exp > ?) ORDER BY k ASC LIMIT ? OFFSET ?'
                    )
                    .bind(now, limit, offset)
                    .all();
            }

            const rows = res?.results || [];
            const keys = rows.map((r) => ({ name: r.k }));
            const list_complete = rows.length < limit;
            return list_complete
                ? { keys, list_complete: true }
                : { keys, list_complete: false, cursor: String(offset + rows.length) };
        },
    };
}
