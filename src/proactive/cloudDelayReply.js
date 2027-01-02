// 云端无感延迟回复：用户在糯叽机发完消息不点回复直接锁屏/退后台时，
// 糯叽机在几秒内通过 /proactive/sync-messages 同步最新消息到云端；
// 本模块自动在 [minMin, maxMin] 分钟内摇一个随机时间点，到点由云端生成回复并经 outbox + 推送送达。
//
// 安全保证：
// 1. 期间用户补发新消息 → 保留原随机时间点（至少距最新消息 >= 60s），到点时一次看见全部补发消息。
// 2. 期间用户手动点了「回复」或已有 AI 回复 → 立刻取消延迟单，绝不重复回复两条。
// 3. 正在语音通话（presence:client_busy.inCall === true）或线下剧情暂停 → 自动顺延，不打断。
// 4. 不自增 unansweredStreak、不占主动消息 sendCap 额度。

import { createProactiveStore, makePairKey, PROACTIVE_WINDOW_CAP } from '../store/proactiveStore.js';
import { createOutboxStore } from '../store/outboxStore.js';
import { createSubStore } from '../store/subStore.js';
import { resolveLocalHour } from './impulseEngine.js';
import { renderTranscript, windowLatestAt } from './tick.js';
import { buildMemoryContext } from './mcpContext.js';
import { searchCloudVectors } from './cloudVectorMemory.js';
import { renderTimeTokens } from '../util/timeTokens.js';
import { renderRandomSlots } from '../util/randomSlots.js';
import { runGeneration } from '../ai/aiCaller.js';
import { dispatchPush } from '../push/pushSender.js';
import { nowMs, extractPushBodies } from '../util/ids.js';
import {
    RELAY_PACE_PROMPT,
    extractAndStripRelayPace,
    resolveEffectivePace,
    recordCloudDelaySend,
} from './paceControl.js';
import { prepareLifeSparks, recordSparkFeedback } from './lifeSparkEngine.js';
import { fillMissingSurfVars } from './surfFallback.js';

const DELAY_KEY_PREFIX = 'delay:';
const DELAY_TICKET_TTL_SEC = 12 * 3600;
const MIN_GRACE_AFTER_USER_MS = 60_000;
const MAX_STALE_USER_MSG_MS = 6 * 3600_000;

export function delayKey(inboxId, userId, charId) {
    return `${DELAY_KEY_PREFIX}${makePairKey(inboxId, userId, charId)}`;
}

function parseMsgTs(m) {
    const raw = m?.timestamp;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
    if (raw) {
        const parsed = Date.parse(String(raw));
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return 0;
}

function lastNonStateMessage(messages) {
    if (!Array.isArray(messages)) return null;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (!m || m.type === 'state') continue;
        const text = String(m.text || m.content || m.voiceText || '').trim();
        if (!text && !m.type) continue;
        return m;
    }
    return null;
}

function isUserMessage(m) {
    return !!(m && (m.sender === 'me' || m.role === 'user'));
}

function isInQuietHours(quietHours, hour) {
    if (!Array.isArray(quietHours) || quietHours.length < 2) return false;
    const start = Number(quietHours[0]);
    const end = Number(quietHours[1]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false;
    if (start < end) return hour >= start && hour < end;
    return hour >= start || hour < end;
}

export function normalizeCloudDelay(cfg) {
    if (!cfg || typeof cfg !== 'object') return null;
    const enabled = !!cfg.enabled;
    const minMin = Math.max(1, Math.min(180, Number(cfg.minMin) || 1));
    const maxMin = Math.max(minMin, Math.min(240, Number(cfg.maxMin) || 60));
    return {
        enabled,
        minMin,
        maxMin,
        respectQuietHours: !!cfg.respectQuietHours,
        updatedAt: Number(cfg.updatedAt) || Date.now(),
    };
}

export async function cancelDelayedReply(env, inboxId, userId, charId) {
    if (!env?.OUTBOX || !inboxId || userId == null || charId == null) return false;
    const k = delayKey(inboxId, String(userId), String(charId));
    try {
        const existing = await env.OUTBOX.get(k);
        if (!existing) return false;
        await env.OUTBOX.delete(k);
        return true;
    } catch {
        return false;
    }
}

/**
 * 按「性格 + 心情 + 热聊度 + 当下作息/是否睡觉」动态估算自然回复延迟（始终落在 [minMin, maxMin] 内）。
 * - 刚聊热（距上轮角色回复 < 6 分钟）：手机在手边，偏向快回（1~10 分钟居多）
 * - 普通清醒时段：自然中速（偏向区间前 15%~45%，偶尔忙一下拖到后半段）
 * - 睡眠/免打扰时段（quietHours）：偏慢（偏向区间后 55%~95%，模拟迷糊醒来摸手机）
 * - 性格/心情加成：proactiveProfile.threshold 越低、pendingQuestion 权重越高、moodIntensity 越浓 → 越倾向早回
 */
export function computeHumanDelayMinutes(rec, cfg, now, lastUserTs) {
    const minMin = cfg.minMin;
    const maxMin = cfg.maxMin;
    const span = Math.max(0, maxMin - minMin);
    if (span <= 0) return { delayMin: minMin, bucket: 'fixed' };

    const qh = rec?.quietHours || rec?.proactiveProfile?.quietHours || null;
    const hour = resolveLocalHour({
        now,
        charUtcOffsetSeconds: rec?.charUtcOffsetSeconds ?? null,
        userUtcOffsetSeconds: (typeof rec?.timeSpec?.userUtcOffsetSeconds === 'number')
            ? rec.timeSpec.userUtcOffsetSeconds : null,
    });
    const inQuiet = isInQuietHours(qh, hour);

    // 找最近一条角色自己发的消息时间，判断是不是刚聊得正热
    let lastCharTs = 0;
    const msgs = Array.isArray(rec?.recentMessages) ? rec.recentMessages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m && !isUserMessage(m) && m.type !== 'state') {
            lastCharTs = parseMsgTs(m);
            break;
        }
    }
    const sinceCharMin = lastCharTs > 0 ? Math.max(0, (lastUserTs - lastCharTs) / 60_000) : 999;

    // 性格与心情因子（0.65 ~ 1.25，越小回得越快）
    const profile = rec?.proactiveProfile || {};
    const threshold = Number.isFinite(Number(profile.threshold)) ? Number(profile.threshold) : 0.5;
    const pendingW = Number.isFinite(Number(profile.weights?.pendingQuestion)) ? Number(profile.weights.pendingQuestion) : 0.35;
    const mood = Number.isFinite(Number(rec?.lifeState?.moodIntensity)) ? Number(rec.lifeState.moodIntensity) : 0.5;
    const eagerness = Math.max(0.68, Math.min(1.22,
        1.0 + (threshold - 0.5) * 0.7 - (pendingW - 0.35) * 0.45 - (mood - 0.5) * 0.25
    ));

    // 用两个随机数相乘形成偏态分布（自然贴近真人：多数快/中速，少数真在忙拖久一点）
    const u1 = Math.random();
    const u2 = Math.random();
    const paceMode = resolveEffectivePace(rec?.cloudPace, now);
    let ratio;
    let bucket;

    if (inQuiet) {
        // 睡眠时段：大概率偏慢（55%~98%），小概率正好醒着看手机（20%~45%）
        bucket = 'quiet_hours';
        ratio = Math.random() < 0.15 ? (0.18 + u1 * 0.28) : (0.55 + Math.max(u1, u2) * 0.43);
    } else if (paceMode === 'busy') {
        // 刚说过在忙/录音/出门/陪家人：大幅偏向慢回（45%~95%），偶尔忙里偷闲看一眼（15%~35%）
        bucket = 'busy_pace';
        ratio = Math.random() < 0.15 ? (0.15 + u1 * 0.20) : (0.45 + Math.max(u1, u2) * 0.50);
    } else if (paceMode === 'hot' || sinceCharMin <= 6) {
        // 刚聊热：手机在手里，78% 概率 1~10 分钟内快回，22% 临时有事走开一会儿
        bucket = 'hot_chat';
        ratio = Math.random() < 0.78 ? (u1 * u2 * 0.20) : (0.18 + u1 * 0.42);
    } else if (sinceCharMin <= 30) {
        // 刚聊完不久：中快节奏
        bucket = 'warm_chat';
        ratio = (u1 * u2 * 0.55 + u1 * 0.15) * eagerness;
    } else {
        // 隔了一阵突然找他：看当下忙不忙（多数 10%~55%，少数真忙到 60%~98%）
        bucket = 'normal';
        ratio = Math.random() < 0.22
            ? (0.55 + u1 * 0.43)
            : ((u1 * 0.45 + u1 * u2 * 0.35) * eagerness);
    }

    ratio = Math.max(0, Math.min(1, ratio));
    const delayMin = Number((minMin + ratio * span).toFixed(1));
    return { delayMin, bucket, paceMode, hour, eagerness: Number(eagerness.toFixed(2)) };
}

export async function syncDelayedReplyOnMessages(env, rec, recentMessages) {
    if (!env?.OUTBOX || !rec?.inboxId || rec.userId == null || rec.charId == null) return null;
    const cfg = normalizeCloudDelay(rec.cloudDelay);
    const k = delayKey(rec.inboxId, String(rec.userId), String(rec.charId));
    if (!cfg || !cfg.enabled) {
        return null;
    }
    const last = lastNonStateMessage(recentMessages);
    if (!last || !isUserMessage(last)) {
        // 最新消息不是用户发的（AI 已回复或无消息）→ 取消任何待发的延迟回复
        try {
            const existing = await env.OUTBOX.get(k);
            if (existing) await env.OUTBOX.delete(k);
        } catch { /* ignore */ }
        return { action: 'cancelled' };
    }

    const now = nowMs();
    const lastUserTs = parseMsgTs(last) || now;
    const handledTs = Number(rec.lastCloudDelayHandledTs || 0);
    if (lastUserTs <= handledTs) return { action: 'already_handled' };
    if (now - lastUserTs > MAX_STALE_USER_MSG_MS) return { action: 'too_old' };

    let existing = null;
    try {
        const raw = await env.OUTBOX.get(k);
        if (raw) existing = JSON.parse(raw);
    } catch { existing = null; }

    if (existing && Number(existing.dueAt) > 0) {
        if (Number(existing.latestUserTs || 0) >= lastUserTs) {
            return { action: 'unchanged', dueAt: existing.dueAt };
        }
        // 用户在等待期间又补发了新消息 → 保留原随机时间点（至少距最新消息留 60s 打字缓冲）
        const nextDue = Math.max(Number(existing.dueAt), now + MIN_GRACE_AFTER_USER_MS);
        const updated = {
            ...existing,
            latestUserTs: lastUserTs,
            dueAt: nextDue,
            updatedAt: now,
        };
        await env.OUTBOX.put(k, JSON.stringify(updated), { expirationTtl: DELAY_TICKET_TTL_SEC });
        return { action: 'extended', dueAt: nextDue };
    }

    const recWithMsgs = { ...rec, recentMessages };
    const { delayMin, bucket, hour, eagerness } = computeHumanDelayMinutes(recWithMsgs, cfg, now, lastUserTs);
    const dueAt = Math.max(now + MIN_GRACE_AFTER_USER_MS, lastUserTs + Math.round(delayMin * 60_000));
    const ticket = {
        pairKey: makePairKey(rec.inboxId, rec.userId, rec.charId),
        inboxId: rec.inboxId,
        userId: String(rec.userId),
        charId: String(rec.charId),
        latestUserTs: lastUserTs,
        scheduledAt: now,
        dueAt,
        delayMin,
        bucket,
        hour,
        eagerness,
        retries: 0,
    };
    await env.OUTBOX.put(k, JSON.stringify(ticket), { expirationTtl: DELAY_TICKET_TTL_SEC });
    return { action: 'scheduled', dueAt, delayMin, bucket };
}

function fillTemplate(template, { transcript, reason, memory }) {
    return String(template || '')
        .replaceAll('{{RECENT_MESSAGES}}', transcript)
        .replaceAll('{{IMPULSE_REASON}}', reason || '')
        .replaceAll('{{MEMORY_CONTEXT}}', memory || '');
}

export async function runDelayedReplyTick(env) {
    if (!env?.DB || !env?.OUTBOX) return { checked: 0, fired: 0 };
    const now = nowMs();

    // 1 次轻量 D1 查询：没有到期延迟单时直接 2ms 返回，零写入、零 AI 调用
    let rows = [];
    try {
        const res = await env.DB
            .prepare("SELECT k, v FROM kv_store WHERE k LIKE 'delay:%' AND idx = 0 AND (exp = 0 OR exp > ?)")
            .bind(now)
            .all();
        rows = res?.results || [];
    } catch (e) {
        console.warn('[cloudDelay] list failed:', e?.message);
        return { checked: 0, fired: 0 };
    }
    if (!rows.length) return { checked: 0, fired: 0 };

    const dueTickets = [];
    for (const r of rows) {
        try {
            const t = JSON.parse(r.v);
            if (t && Number(t.dueAt) <= now) dueTickets.push({ key: r.k, ticket: t });
        } catch { /* ignore */ }
    }
    if (!dueTickets.length) return { checked: rows.length, fired: 0 };

    // 语音通话中暂停文本延迟回复（前台非通话不拦，方便用户在看别的页面时照常收到）
    let inCall = false;
    try {
        const busyRow = await env.DB
            .prepare("SELECT v FROM kv_store WHERE k = 'presence:client_busy' AND idx = 0 AND exp > ?")
            .bind(now)
            .first();
        if (busyRow?.v) {
            const b = JSON.parse(busyRow.v);
            inCall = !!b?.inCall;
        }
    } catch { /* ignore */ }
    if (inCall) {
        for (const { key, ticket } of dueTickets) {
            const deferred = { ...ticket, dueAt: now + 3 * 60_000 };
            try { await env.OUTBOX.put(key, JSON.stringify(deferred), { expirationTtl: DELAY_TICKET_TTL_SEC }); } catch { /* ignore */ }
        }
        return { checked: rows.length, fired: 0, deferredInCall: dueTickets.length };
    }

    const proactive = await createProactiveStore(env);
    const outbox = await createOutboxStore(env);
    const sub = await createSubStore(env);
    let fired = 0;

    for (const { key, ticket } of dueTickets) {
        const { inboxId, userId, charId } = ticket;
        try {
            // 先 CAS 抢占并删掉延迟单，彻底防重叠 cron 双发
            const claimed = await proactive.claimFireIfStale(inboxId, userId, `${charId}#delay`, now, 60_000);
            if (!claimed) continue;
            await env.OUTBOX.delete(key).catch(() => {});

            const rec = await proactive.get(inboxId, String(userId), String(charId));
            const cfg = normalizeCloudDelay(rec?.cloudDelay);
            if (!rec || rec.enabled === false || !cfg?.enabled || !rec.aiSettings || !rec.promptTemplate) continue;

            // 线下剧情暂停时顺延 5 分钟
            let paused = false;
            try { paused = (await proactive.getPausedUntil(inboxId)) > now; } catch { paused = false; }
            if (paused) {
                await env.OUTBOX.put(key, JSON.stringify({ ...ticket, dueAt: now + 5 * 60_000 }), { expirationTtl: DELAY_TICKET_TTL_SEC });
                continue;
            }

            // 二次确认滑窗最后一条仍是用户发的，且未超过本次处理标记
            const last = lastNonStateMessage(rec.recentMessages);
            if (!last || !isUserMessage(last)) continue;
            const latestUserTs = parseMsgTs(last) || Number(ticket.latestUserTs) || now;
            if (latestUserTs <= Number(rec.lastCloudDelayHandledTs || 0)) continue;

            // 如果开启了「睡眠时段也顺延」，在免打扰时段内延后 15 分钟
            if (cfg.respectQuietHours) {
                const qh = rec.quietHours || rec.proactiveProfile?.quietHours || null;
                const hour = resolveLocalHour({
                    now,
                    charUtcOffsetSeconds: rec.charUtcOffsetSeconds ?? null,
                    userUtcOffsetSeconds: (typeof rec.timeSpec?.userUtcOffsetSeconds === 'number')
                        ? rec.timeSpec.userUtcOffsetSeconds : null,
                });
                if (isInQuietHours(qh, hour)) {
                    await env.OUTBOX.put(key, JSON.stringify({ ...ticket, dueAt: now + 15 * 60_000 }), { expirationTtl: DELAY_TICKET_TTL_SEC });
                    continue;
                }
            }

            const transcript = renderTranscript(rec.recentMessages, rec.timeSpec);
            let memory = '';
            try {
                memory = await buildMemoryContext(
                    rec.mcpContextServers,
                    rec.recentMessages,
                    { userId: rec.userId, characterId: rec.charId }
                );
            } catch (e) { console.warn('[cloudDelay] mcp memory failed:', e?.message); }
            try {
                const cloudMem = await searchCloudVectors(env, rec.charId, rec.recentMessages, 15);
                if (cloudMem) memory = memory ? `${memory}\n${cloudMem}` : cloudMem;
            } catch (e) { console.warn('[cloudDelay] cloud vector memory failed:', e?.message); }

            const timedTemplate = renderTimeTokens(rec.promptTemplate, rec.timeSpec, now, rec.lastInteractionAt || 0);
            const { text: slotted, picks: randomPicks } = renderRandomSlots(timedTemplate, rec.randomSlots, rec.lastRandomPicks);
            const reason = '对方刚才给你发了新消息，你隔了一会儿看到手机后自然回复对方最新说的话（直接顺着对方刚发的消息自然接话，不要当成久未联系主动搭话）';
            let arcBlock = '';
            try {
                const sp = await prepareLifeSparks(env, rec, { mode: 'delay', now });
                arcBlock = sp?.promptBlock || '';
            } catch (e) { console.warn('[cloudDelay] lifeSpark arc failed:', e?.message); }
            let systemContent = fillTemplate(slotted, { transcript, reason, memory }) + arcBlock + RELAY_PACE_PROMPT;
            try {
                systemContent = await fillMissingSurfVars(env, String(rec.charId), systemContent);
            } catch (e) { console.warn('[cloudDelay] surfFallback failed:', e?.message); }
            const messages = [
                { role: 'system', content: systemContent },
                { role: 'user', content: '请开始回复。' },
            ];

            let content = null, reasoning = null, error = null;
            try {
                ({ content, reasoning } = await runGeneration(rec.aiSettings, messages, rec.aiSettings?.maxTokens || null));
            } catch (e) {
                error = String(e?.message || e);
            }

            if (error || !content) {
                const retries = Number(ticket.retries || 0);
                if (retries < 2) {
                    await env.OUTBOX.put(
                        key,
                        JSON.stringify({ ...ticket, dueAt: now + 3 * 60_000, retries: retries + 1 }),
                        { expirationTtl: DELAY_TICKET_TTL_SEC }
                    );
                }
                console.warn('[cloudDelay] generation failed:', error || 'empty');
                continue;
            }

            // 剥离模型末尾的隐藏节奏标记 {"t":"relay_pace",...}，绝不进入气泡/推送
            const { content: cleanContent, pace: nextPace } = extractAndStripRelayPace(content, now);
            content = cleanContent;
            if (nextPace && (nextPace.usedSpark || nextPace.doneArc)) {
                await recordSparkFeedback(env, String(rec.charId), nextPace, now).catch(() => {});
            }

            const requestId = `delay_${rec.userId}_${rec.charId}_${now}`;
            const item = {
                id: `relay_${requestId}`,
                requestId,
                charId: rec.charId,
                userId: rec.userId,
                roundId: requestId,
                content,
                reasoning: reasoning || null,
                error: null,
                createdAt: nowMs(),
                proactive: true,
                delayedReply: true,
                basisAt: windowLatestAt(rec.recentMessages) || null,
                ...(Object.keys(randomPicks).length ? { randomPicks } : {}),
            };

            let mirroredTo = [];
            try {
                const { mirrorProactiveToWechat } = await import('../wechat/routes.js');
                mirroredTo = (await mirrorProactiveToWechat(env, { inboxId: rec.inboxId, userId: rec.userId, charId: rec.charId, content })) || [];
            } catch (e) { console.warn('[cloudDelay] bridge mirror failed:', e?.message); }

            await outbox.put(rec.inboxId, mirroredTo.length ? { ...item, mirroredTo } : item);

            let nextWindow = Array.isArray(rec.recentMessages) ? rec.recentMessages : [];
            const selfBubbles = extractPushBodies(content)
                .filter(b => b && b !== '有新消息' && b !== '有新消息，点开查看')
                .map(text => ({ sender: 'char', text }));
            if (selfBubbles.length) {
                nextWindow = [...nextWindow, ...selfBubbles].slice(-PROACTIVE_WINDOW_CAP);
            }

            const ls = rec.lifeState || {};
            await proactive.patch(rec.inboxId, rec.userId, rec.charId, {
                lifeState: {
                    ...ls,
                    lastImpulseAt: now,
                    lastProactiveSentAt: now,
                    unansweredStreak: 1,
                    pendingUserQuestion: false,
                },
                recentMessages: nextWindow,
                lastInteractionAt: now,
                lastCloudDelayHandledTs: latestUserTs,
                cloudUnanswered: recordCloudDelaySend(latestUserTs, now),
                ...(nextPace ? { cloudPace: nextPace } : {}),
                ...(Object.keys(randomPicks).length ? { lastRandomPicks: { ...(rec.lastRandomPicks || {}), ...randomPicks } } : {}),
            });
            // 同步刷新主动消息发射槽，防止云端延迟回复刚发完 1-2 分钟内又被主动 tick 撞车连发
            try { await proactive.claimFire(rec.inboxId, rec.userId, rec.charId, now); } catch { /* ignore */ }

            // 推送叫醒（逐气泡节奏，与主动消息一致）
            try {
                const subs = await sub.list(rec.inboxId);
                if (subs.length) {
                    const title = rec.timeSpec?.charName || '糯叽机';
                    const rawBodies = rec.notifPrivacy
                        ? extractPushBodies(content).map(() => '你有一条新消息')
                        : extractPushBodies(content);
                    const bodies = rawBodies.slice(0, 8);
                    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                    let i = 0;
                    for (const body of bodies) {
                        if (i > 0) await sleep(Math.min(4000, 600 + (body?.length || 0) * 120));
                        const payload = {
                            title, body, charId: rec.charId, userId: rec.userId, kind: 'relay-outbox',
                            avatarUrl: rec.avatarUrl || null,
                            senderName: title,
                            conversationId: `${rec.userId}_${rec.charId}`,
                            mutableContent: true,
                        };
                        for (const s of subs) {
                            const res = await dispatchPush(env, s, payload);
                            if (res?.gone) await sub.remove(rec.inboxId, s);
                        }
                        i++;
                    }
                }
            } catch (e) { console.warn('[cloudDelay] push failed:', e?.message); }

            fired++;
        } catch (e) {
            console.warn('[cloudDelay] ticket failed:', e?.message);
        }
    }

    return { checked: rows.length, fired };
}

export async function getDelayStatus(env) {
    const proactive = await createProactiveStore(env);
    const pairs = await proactive.listEnabled();
    let pending = [];
    if (env?.DB) {
        const now = nowMs();
        const res = await env.DB
            .prepare("SELECT k, v FROM kv_store WHERE k LIKE 'delay:%' AND idx = 0 AND (exp = 0 OR exp > ?)")
            .bind(now)
            .all();
        pending = (res?.results || []).map(r => { try { return JSON.parse(r.v); } catch { return { key: r.k }; } });
    }
    return {
        ok: true,
        pairs: pairs.map(r => ({
            charId: r.charId,
            charName: r.timeSpec?.charName || null,
            cloudDelay: r.cloudDelay || null,
            cloudPace: r.cloudPace || null,
            cloudUnanswered: r.cloudUnanswered || null,
            lastCloudDelayHandledTs: r.lastCloudDelayHandledTs || 0,
        })),
        pending,
    };
}

export async function updateDelayConfig(env, body) {
    const charId = String(body?.charId || '').trim();
    if (!charId) return { ok: false, error: 'charId required' };
    const proactive = await createProactiveStore(env);
    const pairs = await proactive.listEnabled();
    const target = pairs.find(r => String(r.charId) === charId);
    if (!target) return { ok: false, error: 'charId not registered' };

    const cfg = normalizeCloudDelay(body);
    await proactive.patch(target.inboxId, String(target.userId), String(target.charId), {
        cloudDelay: cfg,
    });
    let syncRes = null;
    if (cfg?.enabled) {
        const fresh = await proactive.get(target.inboxId, String(target.userId), String(target.charId));
        syncRes = await syncDelayedReplyOnMessages(env, fresh, fresh?.recentMessages);
    } else {
        await cancelDelayedReply(env, target.inboxId, String(target.userId), String(target.charId));
        syncRes = { action: 'disabled' };
    }
    return { ok: true, charId, charName: target.timeSpec?.charName || null, cloudDelay: cfg, syncRes };
}
