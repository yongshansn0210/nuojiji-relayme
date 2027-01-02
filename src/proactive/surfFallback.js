// 云端冲浪口袋 & 追更日记「缺了才补」兜底模块（零重复注入 + 严格按 charId 隔离）
// 工作逻辑：
// 1. 先检查 systemContent 里是否还残留未展开的占位符 {{getvar::xxx_冲浪口袋}} / {{getvar::xxx_追更日记}} / {{getvar::xxx_想查的事}}。
// 2. 若手机端插件已经成功写入变量（占位符已被糯叽叽展开成真实内容），本模块直接 0ms 返回原文本，绝不多注入一次！
// 3. 若仍有未展开的占位符，再从 D1 私有配置 cfg:surf_tokens 按 charId 取出专属 token（绝不硬编码进仓库），
//    校验 mode(cn/jp) 一致后，带 10 分钟缓存原地替换占位符。

const SURF_CFG_KEY = 'cfg:surf_tokens';
const SURF_CACHE_PREFIX = 'surf_cache:';
const SURF_CACHE_TTL_SEC = 600; // 10 分钟缓存
const SURF_FETCH_TIMEOUT_MS = 3500;

async function loadSurfEntry(env, charId) {
    if (!env?.OUTBOX || !charId) return null;
    try {
        const raw = await env.OUTBOX.get(SURF_CFG_KEY);
        if (!raw) return null;
        const map = JSON.parse(raw);
        return (map && typeof map === 'object') ? (map[String(charId)] || null) : null;
    } catch {
        return null;
    }
}

async function fetchSurfData(env, charId, entry) {
    const cacheKey = `${SURF_CACHE_PREFIX}${charId}`;
    try {
        const cachedRaw = await env.OUTBOX.get(cacheKey);
        if (cachedRaw) {
            const c = JSON.parse(cachedRaw);
            if (c && c.ok) return c;
        }
    } catch { /* ignore */ }

    const base = String(entry.baseUrl || 'https://surf.6174372.xyz').replace(/\/+$/, '');
    const token = String(entry.token || '').trim();
    if (!token) return null;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SURF_FETCH_TIMEOUT_MS);
    try {
        const resp = await fetch(`${base}/pocket/${encodeURIComponent(token)}?limit=5`, {
            method: 'GET',
            headers: { accept: 'application/json' },
            signal: ctrl.signal,
        });
        if (!resp.ok) return null;
        const data = await resp.json().catch(() => null);
        if (!data || !data.ok) return null;
        // 严格防串台：校验云端返回的 mode 必须与该角色绑定模式一致
        if (entry.mode && data.mode && String(data.mode) !== String(entry.mode)) {
            console.warn(`[surfFallback] mode mismatch for ${charId}: expected ${entry.mode}, got ${data.mode}`);
            return null;
        }
        const slim = {
            ok: true,
            mode: data.mode || entry.mode || null,
            text: typeof data.text === 'string' ? data.text : '',
            diaryText: typeof data.diaryText === 'string' ? data.diaryText : '',
            pendingMemos: Array.isArray(data.pendingMemos) ? data.pendingMemos : [],
        };
        try {
            await env.OUTBOX.put(cacheKey, JSON.stringify(slim), { expirationTtl: SURF_CACHE_TTL_SEC });
        } catch { /* ignore */ }
        return slim;
    } catch (e) {
        console.warn('[surfFallback] fetch failed:', e?.message || e);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 严格「缺了才补」：只有当 systemContent 中仍存在未展开的 {{getvar::...}} 占位符时才拉取并原地替换。
 * 若手机插件已写入，则直接原样返回，保证 100% 不重复注入。
 */
export async function fillMissingSurfVars(env, charId, systemContent) {
    if (!systemContent || typeof systemContent !== 'string' || !systemContent.includes('{{getvar::')) {
        return systemContent;
    }
    const entry = await loadSurfEntry(env, charId);
    if (!entry) return systemContent;

    const pocketPlaceholder = `{{getvar::${entry.pocketVar}}}`;
    const diaryPlaceholder = `{{getvar::${entry.diaryVar}}}`;
    const memoPlaceholder = `{{getvar::${entry.memoVar}}}`;

    const needsPocket = systemContent.includes(pocketPlaceholder);
    const needsDiary = systemContent.includes(diaryPlaceholder);
    const needsMemo = systemContent.includes(memoPlaceholder);
    if (!needsPocket && !needsDiary && !needsMemo) {
        return systemContent;
    }

    const data = await fetchSurfData(env, charId, entry);
    if (!data) return systemContent;

    let out = systemContent;
    if (needsPocket && data.text) {
        out = out.replaceAll(pocketPlaceholder, data.text);
    }
    if (needsDiary && data.diaryText) {
        out = out.replaceAll(diaryPlaceholder, data.diaryText);
    }
    if (needsMemo) {
        const memoVal = data.pendingMemos?.length ? data.pendingMemos.join('、') : '暂无';
        out = out.replaceAll(memoPlaceholder, memoVal);
    }
    return out;
}
