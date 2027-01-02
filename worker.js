// Cloudflare Workers 入口（D1 零 KV + 200条滑窗 + BGE-M3 静默云端向量记忆版）。

import { createApp } from './src/app.js';
import { createD1KvAdapter } from './src/store/d1KvAdapter.js';
import { createProactiveStore, PROACTIVE_WINDOW_CAP } from './src/store/proactiveStore.js';
import { runProactiveTick, shouldRunTickNow } from './src/proactive/tick.js';
import { runDelayedReplyTick, getDelayStatus, updateDelayConfig } from './src/proactive/cloudDelayReply.js';
import { getSparksStatus, manageSparkArc } from './src/proactive/lifeSparkEngine.js';
import { runMomentsTick } from './src/moments/momentsTick.js';
import { runJobsTick } from './src/jobs/jobsTick.js';
import { upsertVectorChunks, searchCloudVectorsByQuery } from './src/proactive/cloudVectorMemory.js';
import { countVisibleBubbles } from './src/util/visibleBubbles.js';

export { WechatBridge } from './src/wechat/wechatDO.js';

const app = createApp();

function withD1Outbox(env) {
    if (env && !env.OUTBOX && env.DB) {
        return { ...env, OUTBOX: createD1KvAdapter(env.DB) };
    }
    return env;
}

function checkAuth(request, env) {
    const secret = env?.RELAY_SECRET || '';
    const auth = request.headers.get('authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (request.headers.get('x-relay-secret') || '').trim();
    return Boolean(secret && token === secret);
}

function jsonResp(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
}

const CLIENT_BUSY_TTL_MS = 150_000; // 2.5 min rolling pause while user is in Nuojiji or on a voice call
const NOTIFY_DELAY_MS = 60_000; // 延迟 60 秒再向小仓鼠上报新消息：配合糯叽机 1 分钟检查，给拉取+打字留足缓冲，且人在前台时不弹窗

async function handleUnreadSummary(request, env) {
    if (!checkAuth(request, env)) return jsonResp({ ok: false, error: 'unauthorized' }, 401);
    if (!env?.DB) return jsonResp({ ok: false, error: 'no-db' }, 500);
    const now = Date.now();
    const url = new URL(request.url);
    const fg = url.searchParams.get('fg') === '1';
    const inCall = url.searchParams.get('inCall') === '1';
    const clearUnseen = url.searchParams.get('clearUnseen') === '1';
    const lastExitTs = Number(url.searchParams.get('lastExitTs')) || 0;

    if (fg || inCall) {
        const until = now + CLIENT_BUSY_TTL_MS;
        try {
            await env.DB
                .prepare("INSERT OR REPLACE INTO kv_store (k, idx, v, exp) VALUES ('presence:client_busy', 0, ?, ?)")
                .bind(JSON.stringify({ until, fg, inCall, updatedAt: now }), until)
                .run();
        } catch (e) {
            console.warn('[presence] record busy failed:', e?.message || e);
        }
    }

    if (fg || clearUnseen) {
        try {
            await env.DB.prepare("DELETE FROM kv_store WHERE k LIKE 'unseen:%'").run();
        } catch { /* ignore */ }
    }

    const res = await env.DB
        .prepare("SELECT k, v FROM kv_store WHERE idx = 0 AND (k LIKE 'o:%' OR k LIKE 'unseen:%') AND (exp = 0 OR exp > ?)")
        .bind(now)
        .all();
    const rows = res?.results || [];

    const merged = new Map(); // id -> { id, contactKey, bubbles, ts, inOutbox }
    const staleUnseenKeys = [];

    // Pass 1: real undrained outbox items (o:*)
    for (const r of rows) {
        if (!r.k.startsWith('o:')) continue;
        try {
            const item = JSON.parse(r.v);
            if (item?.error) continue;
            const bubbles = countVisibleBubbles(item?.content);
            if (bubbles <= 0) continue;
            const id = String(item?.id || r.k);
            merged.set(id, {
                id,
                contactKey: String(item?.charId || id),
                bubbles,
                ts: Number(item?.createdAt) || 0,
                inOutbox: true,
            });
        } catch {
            merged.set(r.k, { id: r.k, contactKey: r.k, bubbles: 1, ts: 0, inOutbox: true });
        }
    }

    // Pass 2: unseen mirror items (survives Nuojiji silent background /ack drains!)
    if (!fg && !clearUnseen) {
        for (const r of rows) {
            if (!r.k.startsWith('unseen:')) continue;
            try {
                const u = JSON.parse(r.v);
                const id = String(u?.id || r.k.slice(7));
                if (merged.has(id)) continue; // already counted from o:*
                const ts = Number(u?.createdAt) || 0;
                const bubbles = Math.max(0, Number(u?.bubbles) || 0);
                if (bubbles <= 0) {
                    staleUnseenKeys.push(r.k);
                    continue;
                }
                // Already drained from o:* AND user stayed in Nuojiji until after this message was created -> already seen!
                if (lastExitTs > 0 && ts > 0 && ts <= lastExitTs) {
                    staleUnseenKeys.push(r.k);
                    continue;
                }
                merged.set(id, {
                    id,
                    contactKey: String(u?.charId || id),
                    bubbles,
                    ts,
                    inOutbox: false,
                });
            } catch {
                staleUnseenKeys.push(r.k);
            }
        }
    }

    if (staleUnseenKeys.length > 0) {
        try {
            const stmts = staleUnseenKeys.map((k) => env.DB.prepare('DELETE FROM kv_store WHERE k = ?').bind(k));
            await env.DB.batch(stmts);
        } catch { /* ignore */ }
    }

    let count = 0;
    let messageCount = 0;
    let latestAt = 0;
    let latestId = '';
    const contacts = new Set();
    const sigParts = [];

    for (const m of merged.values()) {
        if (fg) continue;
        if (m.ts > 0 && (now - m.ts) < NOTIFY_DELAY_MS) continue;
        count++;
        messageCount += m.bubbles;
        contacts.add(m.contactKey);
        sigParts.push(`${m.id}:${m.bubbles}`);
        if (m.ts >= latestAt) {
            latestAt = m.ts;
            latestId = m.id;
        }
    }
    sigParts.sort();
    const contactCount = contacts.size;
    const signature = count > 0 ? `${contactCount}|${messageCount}|${sigParts.join(',')}` : '';
    return jsonResp({
        ok: true,
        count,
        contactCount,
        messageCount,
        latestId,
        latestAt,
        signature,
        busyRecorded: Boolean(fg || inCall),
    });
}

async function handleVecApi(request, env, pathname) {
    if (!checkAuth(request, env)) return jsonResp({ ok: false, error: 'unauthorized' }, 401);
    if (!env?.DB) return jsonResp({ ok: false, error: 'no-db' }, 500);

    if (request.method === 'GET' && pathname === '/api/vec/stats') {
        const rows = await env.DB
            .prepare('SELECT char_id, source, COUNT(*) as cnt FROM vec_memories GROUP BY char_id, source')
            .all();
        const e = withD1Outbox(env);
        const proactive = await createProactiveStore(e);
        const pairs = (await proactive.listEnabled()).map((r) => ({
            charId: r.charId,
            windowLen: (r.recentMessages || []).length,
            windowCap: PROACTIVE_WINDOW_CAP,
        }));
        return jsonResp({ ok: true, vectors: rows?.results || [], pairs });
    }

    if (request.method === 'POST' && pathname === '/api/vec/import') {
        const body = await request.json().catch(() => null);
        if (!body?.charId || !Array.isArray(body.chunks)) {
            return jsonResp({ ok: false, error: 'charId and chunks[] required' }, 400);
        }
        const out = await upsertVectorChunks(env, String(body.charId), body.chunks.slice(0, 40));
        return jsonResp({ ok: true, ...out });
    }

    if (request.method === 'POST' && pathname === '/api/vec/search') {
        const body = await request.json().catch(() => null);
        if (!body?.charId || !body?.query) {
            return jsonResp({ ok: false, error: 'charId and query required' }, 400);
        }
        const out = await searchCloudVectorsByQuery(env, String(body.charId), String(body.query), Number(body.topK) || 15, true);
        return jsonResp({ ok: true, ...out });
    }

    if (request.method === 'POST' && pathname === '/api/vec/seed-window') {
        const body = await request.json().catch(() => null);
        if (!body?.charId || !Array.isArray(body.messages)) {
            return jsonResp({ ok: false, error: 'charId and messages[] required' }, 400);
        }
        const e = withD1Outbox(env);
        const proactive = await createProactiveStore(e);
        const pairs = await proactive.listEnabled();
        const target = pairs.find((p) => String(p.charId) === String(body.charId));
        if (!target) return jsonResp({ ok: false, error: 'character not registered yet' }, 404);
        const existing = Array.isArray(target.recentMessages) ? target.recentMessages : [];
        const seeded = body.messages.slice(-PROACTIVE_WINDOW_CAP);
        // Put seeded history before any newer messages already in existing
        const seedMaxTs = seeded.reduce((mx, m) => Math.max(mx, Number(m?.timestamp) || 0), 0);
        const newer = seedMaxTs > 0 ? existing.filter((m) => (Number(m?.timestamp) || 0) > seedMaxTs) : [];
        const merged = [...seeded, ...newer].slice(-PROACTIVE_WINDOW_CAP);
        await proactive.patch(target.inboxId, String(target.userId), String(target.charId), {
            recentMessages: merged,
        });
        return jsonResp({ ok: true, windowLen: merged.length });
    }

    return jsonResp({ ok: false, error: 'not found' }, 404);
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (request.method === 'GET' && url.pathname === '/api/unread-summary') {
            return handleUnreadSummary(request, env);
        }
        if (url.pathname.startsWith('/api/vec/')) {
            return handleVecApi(request, env, url.pathname);
        }
        if (url.pathname === '/api/delay/status' && request.method === 'GET') {
            if (!checkAuth(request, env)) return jsonResp({ ok: false, error: 'unauthorized' }, 401);
            return jsonResp(await getDelayStatus(withD1Outbox(env)));
        }
        if (url.pathname === '/api/delay/config' && request.method === 'POST') {
            if (!checkAuth(request, env)) return jsonResp({ ok: false, error: 'unauthorized' }, 401);
            let body = {};
            try { body = await request.json(); } catch { return jsonResp({ ok: false, error: 'invalid json' }, 400); }
            return jsonResp(await updateDelayConfig(withD1Outbox(env), body));
        }
        if (url.pathname === '/api/sparks/status' && request.method === 'GET') {
            if (!checkAuth(request, env)) return jsonResp({ ok: false, error: 'unauthorized' }, 401);
            const e = withD1Outbox(env);
            const proactive = await createProactiveStore(e);
            const pairs = await proactive.listEnabled();
            return jsonResp(await getSparksStatus(e, pairs));
        }
        if (url.pathname === '/api/sparks/arc' && request.method === 'POST') {
            if (!checkAuth(request, env)) return jsonResp({ ok: false, error: 'unauthorized' }, 401);
            let body = {};
            try { body = await request.json(); } catch { return jsonResp({ ok: false, error: 'invalid json' }, 400); }
            return jsonResp(await manageSparkArc(withD1Outbox(env), body));
        }
        return app.fetch(request, withD1Outbox(env), ctx);
    },
    async scheduled(event, env, ctx) {
        const e = withD1Outbox(env);
        // ⏱️ 每分钟检查一次云端无感延迟回复（仅 1 次轻量 D1 查询，无到期任务 2ms 返回）
        ctx.waitUntil((async () => {
            await runDelayedReplyTick(e);
        })().catch((err) => console.error('[scheduled] delayed reply tick failed:', err?.message)));
        ctx.waitUntil((async () => {
            if (!(await shouldRunTickNow(e, event?.scheduledTime))) return;
            await runProactiveTick(e);
        })().catch((err) => console.error('[scheduled] proactive tick failed:', err?.message)));
        ctx.waitUntil((async () => {
            if (!(await shouldRunTickNow(e, event?.scheduledTime))) return;
            await runMomentsTick(e);
        })().catch((err) => console.error('[scheduled] moments tick failed:', err?.message)));
        ctx.waitUntil((async () => {
            if (!(await shouldRunTickNow(e, event?.scheduledTime))) return;
            await runJobsTick(e);
        })().catch((err) => console.error('[scheduled] jobs tick failed:', err?.message)));
    },
};
