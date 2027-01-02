// Count real visible chat bubbles in a relay outbox item (shared by kvOutboxStore & worker.js).
const SKIP_COMMITMENT_RE = /\[\s*SKIP[\s_-]*COMMITMENT|^\s*SKIP[_-]COMMITMENT/i;

export function countVisibleBubbles(content) {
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
    if (sawJson) return 0;
    return 1;
}
