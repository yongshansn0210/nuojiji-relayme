// Silent built-in Cloudflare Workers AI (@cf/baai/bge-m3) + D1 vector memory engine.
// Automatically injects relevant past memories into {{MEMORY_CONTEXT}} during cloud proactive
// messages & chat bridges — zero MCP configuration required in Nuojiji!

const EMBED_MODEL = '@cf/baai/bge-m3';
const MAX_RETURN_CHARS = 2800;

function normalizeVec(arr) {
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
    const norm = Math.sqrt(sum) || 1;
    const out = new Float32Array(arr.length);
    for (let i = 0; i < arr.length; i++) out[i] = arr[i] / norm;
    return out;
}

function packFloat16Base64(vec) {
    // Store normalized vector as compact Int16 (-32767..32767) base64 -> ~2KB per 1024-dim memory!
    const i16 = new Int16Array(vec.length);
    for (let i = 0; i < vec.length; i++) {
        const v = Math.max(-1, Math.min(1, vec[i]));
        i16[i] = Math.round(v * 32767);
    }
    const bytes = new Uint8Array(i16.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
}

function dotPackedBase64(qVec, b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const i16 = new Int16Array(bytes.buffer);
    const len = Math.min(qVec.length, i16.length);
    let dot = 0;
    for (let i = 0; i < len; i++) dot += qVec[i] * (i16[i] / 32767);
    return dot;
}

function extractBigrams(str) {
    const clean = String(str || '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
    const set = new Set();
    for (let i = 0; i + 1 < clean.length && set.size < 120; i++) {
        set.add(clean.slice(i, i + 2));
    }
    return set;
}

function bigramBoost(qBigrams, text) {
    if (!qBigrams.size) return 0;
    const clean = String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
    let hits = 0;
    for (const bg of qBigrams) {
        if (clean.includes(bg)) hits++;
    }
    return Math.min(0.12, (hits / Math.min(qBigrams.size, 20)) * 0.12);
}

export async function embedTexts(env, texts) {
    if (!env?.AI || !Array.isArray(texts) || texts.length === 0) return [];
    const cleaned = texts.map((t) => String(t || '').trim().slice(0, 2000) || '.');
    const res = await env.AI.run(EMBED_MODEL, { text: cleaned });
    const list = res?.data || [];
    return list.map((v) => normalizeVec(v));
}

function buildSearchQuery(recentMessages) {
    const msgs = Array.isArray(recentMessages) ? recentMessages : [];
    const userParts = [];
    for (let i = msgs.length - 1; i >= 0 && userParts.length < 4; i--) {
        const m = msgs[i];
        if (!m) continue;
        const isUser = m.sender === 'me' || m.role === 'user';
        const txt = String(m.text || m.content || '').trim();
        if (isUser && txt) userParts.unshift(txt);
    }
    const tail = msgs.slice(-6).map((m) => String(m?.text || m?.content || '').trim()).filter(Boolean);
    const combined = userParts.length >= 2 ? userParts.join('\n') : tail.join('\n');
    return combined.slice(0, 1200);
}

export async function searchCloudVectors(env, charId, recentMessages, topK = 6) {
    if (!env?.DB || !env?.AI || !charId) return '';
    const query = buildSearchQuery(recentMessages);
    if (!query) return '';
    return searchCloudVectorsByQuery(env, String(charId), query, topK);
}

export async function searchCloudVectorsByQuery(env, charId, query, topK = 6, rawMode = false) {
    if (!env?.DB || !env?.AI || !charId || !query) return rawMode ? [] : '';
    try {
        const rowsRes = await env.DB
            .prepare('SELECT id, text, vec, ts, source FROM vec_memories WHERE char_id = ?')
            .bind(String(charId))
            .all();
        const rows = rowsRes?.results || [];
        if (rows.length === 0) return rawMode ? [] : '';

        const [qVec] = await embedTexts(env, [query]);
        if (!qVec) return rawMode ? [] : '';
        const qBigrams = extractBigrams(query);

        const scored = [];
        for (const r of rows) {
            if (!r.vec || !r.text) continue;
            const sim = dotPackedBase64(qVec, r.vec);
            const score = sim + bigramBoost(qBigrams, r.text);
            if (score >= 0.34) {
                scored.push({ id: r.id, text: r.text, ts: Number(r.ts) || 0, source: r.source, score, sim });
            }
        }
        scored.sort((a, b) => b.score - a.score);
        const picks = scored.slice(0, Math.max(1, topK));
        if (rawMode) return picks;
        if (picks.length === 0) return '';

        let used = 0;
        const lines = [];
        for (const p of picks) {
            const dStr = p.ts > 0 ? new Date(p.ts).toISOString().slice(0, 10) : '';
            const prefix = dStr ? `[${dStr}] ` : '';
            const entry = `${prefix}${p.text.trim()}`;
            if (used + entry.length > MAX_RETURN_CHARS && lines.length > 0) break;
            lines.push(`- ${entry}`);
            used += entry.length;
        }
        return `\n[Relevant Cloud Vector Memory — recalled from your past chat history with the user]\n${lines.join('\n')}\n`;
    } catch (e) {
        console.warn('[cloudVec] search failed:', e?.message || e);
        return rawMode ? [] : '';
    }
}

export async function upsertVectorChunks(env, charId, chunks) {
    if (!env?.DB || !env?.AI || !charId || !Array.isArray(chunks) || chunks.length === 0) {
        return { inserted: 0 };
    }
    const valid = chunks
        .map((c, idx) => ({
            id: String(c.id || `v_${charId}_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`),
            text: String(c.text || '').trim(),
            ts: Number(c.ts) || Date.now(),
            source: String(c.source || 'import'),
        }))
        .filter((c) => c.text.length >= 6);
    if (valid.length === 0) return { inserted: 0 };

    const vecs = await embedTexts(env, valid.map((c) => c.text));
    const stmts = [];
    for (let i = 0; i < valid.length && i < vecs.length; i++) {
        const c = valid[i];
        const packed = packFloat16Base64(vecs[i]);
        stmts.push(
            env.DB
                .prepare('INSERT OR REPLACE INTO vec_memories (id, char_id, text, vec, ts, source) VALUES (?, ?, ?, ?, ?, ?)')
                .bind(c.id, String(charId), c.text, packed, c.ts, c.source)
        );
    }
    if (stmts.length > 0) {
        await env.DB.batch(stmts);
    }
    return { inserted: stmts.length };
}

export async function archiveEvictedMessages(env, charId, evicted) {
    if (!env?.DB || !env?.AI || !charId || !Array.isArray(evicted) || evicted.length === 0) return;
    // Group evicted messages into ~6-message dialogue snippets
    const chunks = [];
    const STEP = 6;
    for (let i = 0; i < evicted.length; i += STEP) {
        const group = evicted.slice(i, i + STEP);
        const lines = group
            .map((m) => {
                const who = (m?.sender === 'me' || m?.role === 'user') ? 'User' : 'Char';
                const t = String(m?.text || m?.content || '').trim();
                return t ? `${who}: ${t}` : '';
            })
            .filter(Boolean);
        if (lines.length === 0) continue;
        const ts = Number(group[group.length - 1]?.timestamp) || Date.now();
        const text = lines.join('\n').slice(0, 1200);
        // Deterministic ID based on charId + ts + first chars to avoid duplicates
        const id = `auto_${String(charId).slice(0, 12)}_${ts}_${text.length}`;
        chunks.push({ id, text, ts, source: 'auto_evict' });
    }
    if (chunks.length > 0) {
        await upsertVectorChunks(env, charId, chunks).catch((e) =>
            console.warn('[cloudVec] archive evicted failed:', e?.message || e)
        );
    }
}
