// Cloudflare Workers 入口（D1 零 KV + 200条滑窗 + BGE-M3 静默云端向量记忆版）。

import { createApp } from './src/app.js';
import { createD1KvAdapter } from './src/store/d1KvAdapter.js';
import { createProactiveStore, PROACTIVE_WINDOW_CAP } from './src/store/proactiveStore.js';
import { runProactiveTick, shouldRunTickNow } from './src/proactive/tick.js';
import { runMomentsTick } from './src/moments/momentsTick.js';
import { runJobsTick } from './src/jobs/jobsTick.js';
import { upsertVectorChunks, searchCloudVectorsByQuery } from './src/proactive/cloudVectorMemory.js';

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

const SKIP_COMMITMENT_RE = /\[\s*SKIP[\s_-]*COMMITMENT|^\s*SKIP[_-]COMMITMENT/i;
const CLIENT_BUSY_TTL_MS = 150_000; // 2.5 min rolling pause while user is in Nuojiji or on a voice call

function countVisibleBubbles(content) {
    if (!content || typeof content !== 'string') return 0;
    const trimmed = content.trim();
    if (!trimmed || SKIP_COMMITMENT_RE.test(trimmed)) return 0;
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
    let visible = 0;
    let sawJson = false;
    for (const line of lines) {
        if (!line.startsWith('{')) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        if (!obj || typeof obj !== 'object') continue;
        sawJson = true;
        const t = obj.t;
        if (t === 'text' && typeof obj.c === 'string' && obj.c.trim()) {
            visible++;
        } else if (
            t === 'voice' || t === 'sticker' || t === 'image' || t === 'sim_img' ||
            t === 'simulated_image' || t === 'video' || t === 'forward' ||
            t === 'transfer' || t === 'gift'
        ) {
            visible++;
        }
    }
    if (visible > 0) return visible;
    // If valid JSON-Lines with zero visible bubbles (e.g. only hidden xinsheng/memory/state), count as 0!
    if (sawJson) return 0;
    return 1;
}

async function handleUnreadSummary(request, env) {
    if (!checkAuth(request, env)) return jsonResp({ ok: false, error: 'unauthorized' }, 401);
    if (!env?.DB) return jsonResp({ ok: false, error: 'no-db' }, 500);
    const now = Date.now();
    const url = new URL(request.url);
    const fg = url.searchParams.get('fg') === '1';
    const inCall = url.searchParams.get('inCall') === '1';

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

    const res = await env.DB
        .prepare("SELECT k, v FROM kv_store WHERE idx = 0 AND k LIKE 'o:%' AND (exp = 0 OR exp > ?)")
        .bind(now)
        .all();
    const rows = res?.results || [];
    let count = 0;
    let messageCount = 0;
    let latestAt = 0;
    let latestId = '';
    const contacts = new Set();
    const sigParts = [];

    for (const r of rows) {
        try {
            const item = JSON.parse(r.v);
            if (item?.error) continue; // Ignore failed API error items
            const bubbles = countVisibleBubbles(item?.content);
            if (bubbles <= 0) continue; // Ignore SKIP_COMMITMENT or hidden-only items
            count++;
            messageCount += bubbles;
            const contactKey = String(item?.charId || item?.id || r.k);
            contacts.add(contactKey);
            const ts = Number(item?.createdAt) || 0;
            const id = String(item?.id || r.k);
            sigParts.push(`${id}:${bubbles}`);
            if (ts >= latestAt) {
                latestAt = ts;
                latestId = id;
            }
        } catch {
            count++;
            messageCount++;
            contacts.add(r.k);
            sigParts.push(`${r.k}:1`);
            if (!latestId) latestId = r.k;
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
        return app.fetch(request, withD1Outbox(env), ctx);
    },
    async scheduled(event, env, ctx) {
        const e = withD1Outbox(env);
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
