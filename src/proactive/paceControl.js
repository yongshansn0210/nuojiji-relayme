// 云端节奏控制：
// 1. 让主模型（如 4h）在同一次回复末尾顺带输出 1 行隐藏 JSON {"t":"relay_pace","mode":"hot|normal|busy","busyMin":0}，
//    中继发出前自动剥离该行（绝不展示给用户/推送），零额外 API 费用精准感知「热聊 / 普通 / 在忙」。
// 2. 云端独立维护未回复三阶梯冷却（不被手机端旧快照回档覆盖）：
//    第 1 轮发完 → 第 2 轮至少间隔 10 分钟 → 第 3 轮至少间隔 30 分钟 → 第 3 轮后硬停发，直到用户发来新消息才清零解锁。
// 3. 保护云端更新的 lifeState.lastProactiveSentAt / lastImpulseAt，避免被手机端旧 lifeState 刷回昨天。

export const UNANSWERED_WAIT_1_MS = 10 * 60 * 1000; // 第 1 次未回 → 至少隔 10 分钟
export const UNANSWERED_WAIT_2_MS = 30 * 60 * 1000; // 第 2 次未回 → 至少隔 30 分钟
export const UNANSWERED_HARD_CAP = 3;               // 第 3 次仍未回 → 停发直到用户回复
const HOT_PACE_TTL_MS = 90 * 60 * 1000;             // 热聊状态 90 分钟无互动自动回落 normal
const BUSY_MIN_WAIT_1_MS = 45 * 60 * 1000;          // 忙碌状态第 1→2 轮至少隔 45 分钟
const BUSY_MIN_WAIT_2_MS = 60 * 60 * 1000;          // 忙碌状态第 2→3 轮至少隔 60 分钟

export const RELAY_PACE_PROMPT = [
    '',
    '【云端节奏内部状态标记（仅中继后台解析，发送前自动剥离，绝不会展示给用户）】',
    '在你输出完所有正常回复 JSON 行之后，请在最后单独追加一行 JSON，根据你刚说的话与当下剧情自行判断接下来的联系节奏：',
    '{"t":"relay_pace","mode":"hot|normal|busy","busyMin":0,"usedSpark":"","doneArc":""}',
    '- "hot"：刚刚聊得很热、撒娇黏人或意犹未尽，很想快点回复或隔一会儿继续找对方。',
    '- "normal"：普通轻松的日常聊天，不急也不忙。',
    '- "busy"：刚刚提到接下来要去忙、录音、工作、学习、出门、陪家人、洗澡或准备睡觉，busyMin 填预计忙多久的分钟数（30~360，其余模式填 0）。',
    '- "usedSpark"：若本轮采用了上面某条灵感签，填其方括号里的 id，否则留空 ""。',
    '- "doneArc"：若对话中已明确交代某个长期进行中事项彻底结束/上线/杀青，填其 id，否则留空 ""。',
].join('\n');

function parseMsgTs(m) {
    const raw = m?.timestamp;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
    if (raw) {
        const parsed = Date.parse(String(raw));
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return 0;
}

function isUserMsg(m) {
    return !!(m && (m.sender === 'me' || m.role === 'user'));
}

export function normalizePaceObj(raw, now = Date.now()) {
    if (!raw || typeof raw !== 'object') return null;
    const mode = String(raw.mode || '').trim().toLowerCase();
    if (mode !== 'hot' && mode !== 'normal' && mode !== 'busy') return null;
    let busyMin = Math.round(Number(raw.busyMin) || 0);
    if (mode === 'busy') {
        busyMin = Math.max(30, Math.min(360, busyMin || 90));
    } else {
        busyMin = 0;
    }
    return {
        mode,
        busyMin,
        busyUntil: mode === 'busy' ? now + busyMin * 60_000 : 0,
        usedSpark: typeof raw.usedSpark === 'string' ? raw.usedSpark.trim() : '',
        doneArc: typeof raw.doneArc === 'string' ? raw.doneArc.trim() : '',
        updatedAt: now,
    };
}

/**
 * 从模型输出中解析并彻底剥离 {"t":"relay_pace",...} 或 [PACE:...] 标记行，
 * 绝不让内部标记流入糯叽机气泡、推送或微信桥接。
 */
export function extractAndStripRelayPace(rawContent, now = Date.now()) {
    if (!rawContent || typeof rawContent !== 'string') {
        return { content: rawContent, pace: null };
    }
    const lines = rawContent.split('\n');
    const kept = [];
    let pace = null;

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
            kept.push(line);
            continue;
        }
        // 1. JSON-Lines 格式：{"t":"relay_pace","mode":"...","busyMin":...}
        if (trimmed.startsWith('{') && trimmed.includes('relay_pace')) {
            try {
                const obj = JSON.parse(trimmed);
                if (obj && obj.t === 'relay_pace') {
                    const parsed = normalizePaceObj(obj, now);
                    if (parsed) pace = parsed;
                    continue; // 剥离这一行
                }
            } catch { /* 不是合法 JSON，按普通行检查 */ }
        }
        // 2. 兜底方括号格式：[PACE:busy:90] / [PACE:hot] / [PACE:normal]
        const tagMatch = trimmed.match(/^\[PACE:(hot|normal|busy)(?::(\d+))?\]$/i);
        if (tagMatch) {
            const parsed = normalizePaceObj({ mode: tagMatch[1], busyMin: Number(tagMatch[2] || 0) }, now);
            if (parsed) pace = parsed;
            continue;
        }
        // 3. 若模型把标记拼在同一行末尾，顺手裁掉
        const inlineCleaned = line.replace(/\s*\[PACE:(hot|normal|busy)(?::(\d+))?\]\s*$/i, (_, m, mins) => {
            const parsed = normalizePaceObj({ mode: m, busyMin: Number(mins || 0) }, now);
            if (parsed) pace = parsed;
            return '';
        });
        kept.push(inlineCleaned);
    }

    const cleaned = kept.join('\n').trim();
    return { content: cleaned || rawContent, pace };
}

/** 计算当下仍然有效的节奏模式（热聊 90 分钟过期、忙碌到 busyUntil 过期） */
export function resolveEffectivePace(cloudPace, now = Date.now()) {
    if (!cloudPace || typeof cloudPace !== 'object') return 'normal';
    const mode = String(cloudPace.mode || 'normal');
    if (mode === 'busy') {
        const until = Number(cloudPace.busyUntil) || 0;
        if (until > now) return 'busy';
        return 'normal';
    }
    if (mode === 'hot') {
        const updatedAt = Number(cloudPace.updatedAt) || 0;
        if (updatedAt > 0 && (now - updatedAt) < HOT_PACE_TTL_MS) return 'hot';
        return 'normal';
    }
    return 'normal';
}

/** 保护云端更新的 lastProactiveSentAt / lastImpulseAt，防止被手机端旧快照回档 */
export function preserveCloudLifeState(prevRec, incomingLifeState) {
    const prevLs = (prevRec?.lifeState && typeof prevRec.lifeState === 'object') ? prevRec.lifeState : {};
    const incLs = (incomingLifeState && typeof incomingLifeState === 'object') ? incomingLifeState : {};
    const merged = { ...prevLs, ...incLs };

    const maxProactiveAt = Math.max(Number(prevLs.lastProactiveSentAt) || 0, Number(incLs.lastProactiveSentAt) || 0);
    if (maxProactiveAt > 0) merged.lastProactiveSentAt = maxProactiveAt;

    const maxImpulseAt = Math.max(Number(prevLs.lastImpulseAt) || 0, Number(incLs.lastImpulseAt) || 0);
    if (maxImpulseAt > 0) merged.lastImpulseAt = maxImpulseAt;

    return merged;
}

function inspectRecentEnds(recentMessages) {
    const list = Array.isArray(recentMessages) ? recentMessages : [];
    let latestUserTs = 0;
    let latestCharTs = 0;
    let lastNonState = null;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.type === 'state') continue;
        const text = String(m.text || m.content || m.voiceText || '').trim();
        if (!text && !m.type) continue;
        lastNonState = m;
        const ts = parseMsgTs(m);
        if (isUserMsg(m)) {
            if (ts > latestUserTs) latestUserTs = ts;
        } else {
            if (ts > latestCharTs) latestCharTs = ts;
        }
    }
    return {
        latestUserTs,
        latestCharTs,
        lastIsUser: isUserMsg(lastNonState),
        hasMessages: !!lastNonState,
    };
}

/**
 * 手机端同步滑窗（/proactive/register 或 /proactive/sync-messages）时更新云端未回复计数：
 * - 只要用户发了比云端上次发送更新的消息 → 立刻清零（count = 0）！
 * - 若最新消息是角色本地回复且比记录更新 → 置为至少 1 轮并更新 lastSentAt。
 * - 旧快照同步绝不重置云端已累计的 count / lastSentAt。
 */
export function syncCloudUnansweredOnMessages(prevRec, recentMessages, now = Date.now()) {
    const prev = (prevRec?.cloudUnanswered && typeof prevRec.cloudUnanswered === 'object')
        ? prevRec.cloudUnanswered
        : { count: 0, lastSentAt: 0, lastUserTs: 0 };
    const prevCount = Math.max(0, Number(prev.count) || 0);
    const prevSentAt = Number(prev.lastSentAt) || 0;
    const prevUserTs = Number(prev.lastUserTs) || 0;

    const { latestUserTs, latestCharTs, lastIsUser, hasMessages } = inspectRecentEnds(recentMessages);
    if (!hasMessages) return { count: prevCount, lastSentAt: prevSentAt, lastUserTs: prevUserTs };

    // 用户有比角色最后一次发消息更新的发言 → 解锁并清零
    if (lastIsUser && latestUserTs > prevSentAt) {
        return {
            count: 0,
            lastSentAt: prevSentAt,
            lastUserTs: Math.max(prevUserTs, latestUserTs),
        };
    }

    // 角色在手机本地回复了（时间戳晚于用户最新消息，且晚于云端上次发送时间）
    if (!lastIsUser && latestCharTs > prevSentAt && latestCharTs >= latestUserTs) {
        const hadNewUserBefore = latestUserTs > prevUserTs;
        return {
            count: hadNewUserBefore ? 1 : Math.max(1, prevCount),
            lastSentAt: latestCharTs,
            lastUserTs: Math.max(prevUserTs, latestUserTs),
        };
    }

    return {
        count: prevCount,
        lastSentAt: prevSentAt,
        lastUserTs: Math.max(prevUserTs, latestUserTs),
    };
}

/** 云端延迟回复发完（刚回完用户的一轮）→ 记为第 1 轮未回复 */
export function recordCloudDelaySend(latestUserTs, now = Date.now()) {
    return {
        count: 1,
        lastSentAt: now,
        lastUserTs: Number(latestUserTs) || 0,
    };
}

/** 云端主动消息发完 → 未回复轮数 +1（若期间用户其实回过话则从 1 开始） */
export function recordCloudProactiveSend(prevRec, now = Date.now()) {
    const synced = syncCloudUnansweredOnMessages(prevRec, prevRec?.recentMessages, now);
    const nextCount = Math.min(UNANSWERED_HARD_CAP, (Number(synced.count) || 0) + 1);
    return {
        count: nextCount,
        lastSentAt: now,
        lastUserTs: synced.lastUserTs || 0,
    };
}

/**
 * 主动消息发射前检查「三阶梯未回复冷却 + 停发锁」：
 * - count >= 3：硬停发，直到用户发新消息清零
 * - count === 2：距上次发送至少 30 分钟（busy 时 60 分钟）
 * - count === 1：距上次发送至少 10 分钟（busy 时 45 分钟）
 * - 若最新消息是用户发的且开启了云端延迟回复：让延迟回复先处理，主动不抢跑
 */
export function checkProactivePaceGate(rec, now = Date.now()) {
    const state = syncCloudUnansweredOnMessages(rec, rec?.recentMessages, now);
    const paceMode = resolveEffectivePace(rec?.cloudPace, now);
    const { lastIsUser } = inspectRecentEnds(rec?.recentMessages);

    if (lastIsUser && rec?.cloudDelay?.enabled) {
        return { allowed: false, reason: 'waiting_for_cloud_delay', count: state.count, paceMode };
    }

    if (state.count >= UNANSWERED_HARD_CAP) {
        return { allowed: false, reason: 'unanswered_hard_cap_3', count: state.count, paceMode };
    }

    const lastSentAt = Math.max(
        Number(state.lastSentAt) || 0,
        Number(rec?.lifeState?.lastProactiveSentAt) || 0
    );
    const elapsedMs = lastSentAt > 0 ? Math.max(0, now - lastSentAt) : Number.POSITIVE_INFINITY;

    if (state.count === 1) {
        const minWait = paceMode === 'busy' ? BUSY_MIN_WAIT_1_MS : UNANSWERED_WAIT_1_MS;
        if (elapsedMs < minWait) {
            return { allowed: false, reason: 'wait_10m_step1', count: state.count, paceMode, remainingMs: minWait - elapsedMs };
        }
    } else if (state.count === 2) {
        const minWait = paceMode === 'busy' ? BUSY_MIN_WAIT_2_MS : UNANSWERED_WAIT_2_MS;
        if (elapsedMs < minWait) {
            return { allowed: false, reason: 'wait_30m_step2', count: state.count, paceMode, remainingMs: minWait - elapsedMs };
        }
    }

    // 算出动态主动偏置（bias > 0 更容易触发；bias < 0 更克制）
    let paceBias = 0;
    if (paceMode === 'hot') {
        paceBias = 0.06;
    } else if (paceMode === 'busy') {
        paceBias = -0.22;
    } else {
        // normal 模式：刚聊完不到 90 分钟时微微压住纯时段保底分，避免 8 点一到就机械必发
        const lastAct = Math.max(Number(rec?.lastInteractionAt) || 0, lastSentAt);
        const silentMin = lastAct > 0 ? (now - lastAct) / 60_000 : 999;
        if (silentMin < 90) paceBias = -0.07;
    }

    return { allowed: true, count: state.count, paceMode, paceBias };
}
