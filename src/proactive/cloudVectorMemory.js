// Silent built-in Cloudflare Workers AI (@cf/baai/bge-m3 + @cf/baai/bge-reranker-base) + D1 vector memory engine.
// Stage 1: BGE-M3 cosine + Chinese bigram hybrid recall -> top 36 candidates
// Stage 2: BGE-Reranker-Base cross-encoder reranking + overlap dedup -> top 15 distinct memories!

const EMBED_MODEL = '@cf/baai/bge-m3';
const RERANK_MODEL = '@cf/baai/bge-reranker-base';
const DEFAULT_TOP_K = 15;
const CANDIDATE_POOL = 24;
const MAX_RETURN_CHARS = 7500;
const EMBED_TIMEOUT_MS = 8000;
const RERANK_TIMEOUT_MS = 6500;
const RERANK_QUERY_MAX_CHARS = 400;
const RERANK_CONTEXT_MAX_CHARS = 450;

function withTimeout(promise, ms, label = 'op') {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}

function normalizeVec(arr) {
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
    const norm = Math.sqrt(sum) || 1;
    const out = new Float32Array(arr.length);
    for (let i = 0; i < arr.length; i++) out[i] = arr[i] / norm;
    return out;
}

function packFloat16Base64(vec) {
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

function isTooSimilarSets(aSet, bSet) {
    if (!aSet.size || !bSet.size) return false;
    let inter = 0;
    for (const x of aSet) if (bSet.has(x)) inter++;
    const overlap = inter / Math.min(aSet.size, bSet.size);
    return overlap > 0.55;
}

export async function embedTexts(env, texts) {
    if (!env?.AI || !Array.isArray(texts) || texts.length === 0) return [];
    const cleaned = texts.map((t) => String(t || '').trim().slice(0, 2000) || '.');
    const res = await withTimeout(
        env.AI.run(EMBED_MODEL, { text: cleaned }),
        EMBED_TIMEOUT_MS,
        'embed'
    );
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

export async function searchCloudVectors(env, charId, recentMessages, topK = DEFAULT_TOP_K) {
    if (!env?.DB || !env?.AI || !charId) return '';
    const query = buildSearchQuery(recentMessages);
    if (!query) return '';
    return searchCloudVectorsByQuery(env, String(charId), query, topK);
}

export async function searchCloudVectorsByQuery(env, charId, query, topK = DEFAULT_TOP_K, rawMode = false) {
    const t0 = Date.now();
    if (!env?.DB || !env?.AI || !charId || !query) {
        return rawMode ? { reranked: false, rerankError: null, elapsedMs: 0, hits: [] } : '';
    }
    try {
        const rowsRes = await env.DB
            .prepare('SELECT id, text, vec, ts, source FROM vec_memories WHERE char_id = ?')
            .bind(String(charId))
            .all();
        const rows = rowsRes?.results || [];
        if (rows.length === 0) {
            return rawMode ? { reranked: false, rerankError: null, elapsedMs: Date.now() - t0, hits: [] } : '';
        }

        // Stage 1: BGE-M3 cosine + Chinese bigram coarse recall
        const [qVec] = await embedTexts(env, [query]);
        if (!qVec) {
            return rawMode ? { reranked: false, rerankError: 'empty_query_vec', elapsedMs: Date.now() - t0, hits: [] } : '';
        }
        const qBigrams = extractBigrams(query);

        const scored = [];
        for (const r of rows) {
            if (!r.vec || !r.text) continue;
            const sim = dotPackedBase64(qVec, r.vec);
            const coarse = sim + bigramBoost(qBigrams, r.text);
            if (coarse >= 0.30) {
                scored.push({ id: r.id, text: r.text, ts: Number(r.ts) || 0, source: r.source, score: coarse, sim });
            }
        }
        scored.sort((a, b) => b.score - a.score);
        const safeTopK = Math.max(1, Number(topK) || DEFAULT_TOP_K);
        const poolSize = Math.min(CANDIDATE_POOL, Math.max(safeTopK + 9, 16));
        const candidates = scored.slice(0, poolSize);
        if (candidates.length === 0) {
            return rawMode ? { reranked: false, rerankError: null, elapsedMs: Date.now() - t0, hits: [] } : '';
        }

        // Stage 2: Cross-Encoder Reranking (@cf/baai/bge-reranker-base) with hard timeout fallback
        let ordered = candidates;
        let reranked = false;
        let rerankError = null;
        try {
            const rr = await withTimeout(
                env.AI.run(RERANK_MODEL, {
                    query: String(query).slice(0, RERANK_QUERY_MAX_CHARS),
                    contexts: candidates.map((c) => ({ text: c.text.slice(0, RERANK_CONTEXT_MAX_CHARS) })),
                    top_k: candidates.length,
                }),
                RERANK_TIMEOUT_MS,
                'rerank'
            );
            const list = Array.isArray(rr?.response) ? rr.response : (Array.isArray(rr) ? rr : []);
            if (list.length > 0) {
                const mapped = [];
                for (const item of list) {
                    const idx = Number(item?.id);
                    if (!Number.isInteger(idx) || idx < 0 || idx >= candidates.length) continue;
                    const rrScore = Number(item?.score) || 0;
                    const base = candidates[idx];
                    mapped.push({ ...base, rerankScore: rrScore, score: rrScore });
                }
                if (mapped.length > 0) {
                    mapped.sort((a, b) => b.rerankScore - a.rerankScore);
                    ordered = mapped;
                    reranked = true;
                }
            }
        } catch (rrErr) {
            rerankError = String(rrErr?.message || rrErr);
            console.warn('[cloudVec] reranker fallback to coarse:', rerankError);
        }

        // Deduplicate overlapping adjacent dialogue windows (precompute bigrams once)
        const picks = [];
        const pickSets = [];
        for (const c of ordered) {
            if (picks.length >= safeTopK) break;
            const cSet = extractBigrams(c.text);
            if (pickSets.some((pSet) => isTooSimilarSets(pSet, cSet))) continue;
            picks.push(c);
            pickSets.push(cSet);
        }

        if (rawMode) {
            return { reranked, rerankError, elapsedMs: Date.now() - t0, hits: picks };
        }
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
        return `\n[Relevant Cloud Vector Memory — ${reranked ? 'reranked' : 'coarse'} top ${lines.length} recalled from past chat history]\n${lines.join('\n')}\n`;
    } catch (e) {
        const msg = String(e?.message || e);
        console.warn('[cloudVec] search failed:', msg);
        return rawMode ? { reranked: false, rerankError: msg, elapsedMs: Date.now() - t0, hits: [] } : '';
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
        const id = `auto_${String(charId).slice(0, 12)}_${ts}_${text.length}`;
        chunks.push({ id, text, ts, source: 'auto_evict' });
    }
    if (chunks.length > 0) {
        await upsertVectorChunks(env, charId, chunks).catch((e) =>
            console.warn('[cloudVec] archive evicted failed:', e?.message || e)
        );
    }
}
