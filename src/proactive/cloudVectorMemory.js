// Silent built-in Cloudflare Workers AI (@cf/baai/bge-m3 + @cf/baai/bge-reranker-base) + D1 vector memory engine.
// Stage 1: BGE-M3 cosine + Chinese bigram hybrid recall -> top 50 candidates
// Stage 2: BGE-Reranker-Base cross-encoder reranking + overlap dedup -> top 15 distinct memories!

const EMBED_MODEL = '@cf/baai/bge-m3';
const RERANK_MODEL = '@cf/baai/bge-reranker-base';
const DEFAULT_TOP_K = 15;
const CANDIDATE_POOL = 50;
const MAX_RETURN_CHARS = 7500;
const EMBED_TIMEOUT_MS = 8000;
const RERANK_TIMEOUT_MS = 10000;
const RERANK_QUERY_MAX_CHARS = 400;
const RERANK_CONTEXT_MAX_CHARS = 450;
const ARCHIVE_CHUNK_TARGET_CHARS = 320;
const ARCHIVE_CHUNK_MAX_CHARS = 350;
const ARCHIVE_OVERLAP_CHARS = 50;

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

function extractQueryKeywords(query) {
    const raw = String(query || '').toLowerCase();
    const parts = raw.split(/[\s\p{P}\p{S}]+/u).map((s) => s.trim()).filter((s) => s.length >= 2);
    return Array.from(new Set(parts)).slice(0, 24);
}

function extractBestRerankWindow(text, qBigrams, qKeywords, maxChars = RERANK_CONTEXT_MAX_CHARS) {
    const src = String(text || '');
    if (src.length <= maxChars) return src;
    if ((!qBigrams || qBigrams.size === 0) && (!qKeywords || qKeywords.length === 0)) {
        return src.slice(0, maxChars);
    }

    const maxStart = src.length - maxChars;
    const step = Math.max(40, Math.floor(maxChars / 5));
    const starts = [];
    for (let pos = 0; pos < maxStart; pos += step) starts.push(pos);
    starts.push(maxStart);

    let bestStart = 0;
    let bestScore = -1;
    for (const st of starts) {
        const win = src.slice(st, st + maxChars);
        const clean = win.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
        let sc = 0;
        if (qBigrams) {
            for (const bg of qBigrams) {
                if (clean.includes(bg)) sc += 2;
            }
        }
        if (qKeywords) {
            const lowerWin = win.toLowerCase();
            for (const kw of qKeywords) {
                if (lowerWin.includes(kw)) sc += 3;
            }
        }
        if (sc > bestScore) {
            bestScore = sc;
            bestStart = st;
        }
    }
    return src.slice(bestStart, bestStart + maxChars);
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
        const poolSize = CANDIDATE_POOL;
        const candidates = scored.slice(0, poolSize);
        if (candidates.length === 0) {
            return rawMode ? { reranked: false, rerankError: null, elapsedMs: Date.now() - t0, hits: [] } : '';
        }

        // Stage 2: Cross-Encoder Reranking (@cf/baai/bge-reranker-base) with dynamic window + hard timeout fallback
        const qKeywords = extractQueryKeywords(query);
        let ordered = candidates;
        let reranked = false;
        let rerankError = null;
        try {
            const rr = await withTimeout(
                env.AI.run(RERANK_MODEL, {
                    query: String(query).slice(0, RERANK_QUERY_MAX_CHARS),
                    contexts: candidates.map((c) => ({
                        text: extractBestRerankWindow(c.text, qBigrams, qKeywords, RERANK_CONTEXT_MAX_CHARS),
                    })),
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

    const units = [];
    for (const m of evicted) {
        const who = (m?.sender === 'me' || m?.role === 'user') ? 'User' : 'Char';
        const t = String(m?.text || m?.content || '').trim();
        if (!t) continue;
        const ts = Number(m?.timestamp) || Date.now();
        const prefix = `${who}: `;
        const fullLine = `${prefix}${t}`;
        if (fullLine.length <= ARCHIVE_CHUNK_MAX_CHARS) {
            units.push({ line: fullLine, ts });
        } else {
            const bodyCap = Math.max(120, ARCHIVE_CHUNK_TARGET_CHARS - prefix.length);
            const stride = Math.max(80, bodyCap - ARCHIVE_OVERLAP_CHARS);
            for (let off = 0; off < t.length; off += stride) {
                const slice = t.slice(off, off + bodyCap);
                units.push({ line: `${prefix}${slice}`, ts });
                if (off + bodyCap >= t.length) break;
            }
        }
    }
    if (units.length === 0) return;

    const chunks = [];
    let i = 0;
    let idx = 0;
    let carryOverlap = '';
    while (i < units.length) {
        const lines = [];
        let totalLen = 0;
        let lastTs = units[i].ts;
        let endIdx = i;

        if (carryOverlap) {
            lines.push(carryOverlap);
            totalLen += carryOverlap.length;
            carryOverlap = '';
        }

        while (endIdx < units.length) {
            const u = units[endIdx];
            const addLen = (lines.length ? 1 : 0) + u.line.length;
            if (lines.length > 0 && totalLen + addLen > ARCHIVE_CHUNK_MAX_CHARS) break;
            lines.push(u.line);
            totalLen += addLen;
            lastTs = u.ts || lastTs;
            endIdx++;
            if (totalLen >= ARCHIVE_CHUNK_TARGET_CHARS) break;
        }

        if (endIdx === i) {
            // Safety progress guard if carryOverlap filled budget
            lines.length = 0;
            lines.push(units[i].line.slice(0, ARCHIVE_CHUNK_MAX_CHARS));
            lastTs = units[i].ts;
            endIdx = i + 1;
        }

        const text = lines.join('\n').slice(0, ARCHIVE_CHUNK_MAX_CHARS);
        const id = `auto_${String(charId).slice(0, 12)}_${lastTs}_${idx}_${text.length}`;
        chunks.push({ id, text, ts: lastTs, source: 'auto_evict' });
        idx++;

        if (endIdx >= units.length) break;
        const consumed = endIdx - i;
        const lastUnitLine = units[endIdx - 1]?.line || '';
        if (consumed >= 2 && lastUnitLine.length <= 90) {
            i = endIdx - 1;
        } else {
            carryOverlap = lastUnitLine.length > ARCHIVE_OVERLAP_CHARS
                ? `…${lastUnitLine.slice(-ARCHIVE_OVERLAP_CHARS)}`
                : lastUnitLine;
            i = endIdx;
        }
    }

    if (chunks.length > 0) {
        await upsertVectorChunks(env, charId, chunks).catch((e) =>
            console.warn('[cloudVec] archive evicted failed:', e?.message || e)
        );
    }
}
