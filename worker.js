// Cloudflare Workers 入口（D1 零 KV 改造版）。
// 使用 Cloudflare D1（免费版 100,000 次写入/天 + 5,000,000 次读取/天）完全替代 KV，
// 100% 兼容糯叽机 App 的全部云端中继接口，并附带轻量 /api/unread-summary 供手机小仓鼠通知插件轮询。

import { createApp } from './src/app.js';
import { createD1KvAdapter } from './src/store/d1KvAdapter.js';
import { runProactiveTick, shouldRunTickNow } from './src/proactive/tick.js';
import { runMomentsTick } from './src/moments/momentsTick.js';
import { runJobsTick } from './src/jobs/jobsTick.js';

// 微信桥接的 Durable Object 类
export { WechatBridge } from './src/wechat/wechatDO.js';

const app = createApp();

function withD1Outbox(env) {
    if (env && !env.OUTBOX && env.DB) {
        return { ...env, OUTBOX: createD1KvAdapter(env.DB) };
    }
    return env;
}

async function handleUnreadSummary(request, env) {
    const secret = env?.RELAY_SECRET || '';
    const auth = request.headers.get('authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (request.headers.get('x-relay-secret') || '').trim();
    if (!secret || token !== secret) {
        return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
        });
    }
    if (!env?.DB) {
        return new Response(JSON.stringify({ ok: false, error: 'no-db' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
        });
    }
    const now = Date.now();
    const res = await env.DB
        .prepare("SELECT k, v FROM kv_store WHERE idx = 0 AND k LIKE 'o:%' AND (exp = 0 OR exp > ?)")
        .bind(now)
        .all();
    const rows = res?.results || [];
    let latestAt = 0;
    let latestId = '';
    for (const r of rows) {
        try {
            const item = JSON.parse(r.v);
            const ts = Number(item?.createdAt) || 0;
            const id = String(item?.id || r.k);
            if (ts >= latestAt) {
                latestAt = ts;
                latestId = id;
            }
        } catch {
            if (!latestId) latestId = r.k;
        }
    }
    return new Response(JSON.stringify({
        ok: true,
        count: rows.length,
        latestId,
        latestAt,
    }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (request.method === 'GET' && url.pathname === '/api/unread-summary') {
            return handleUnreadSummary(request, env);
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
