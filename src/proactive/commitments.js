// App task IDs can change when the same promise is extracted again. Match the
// promise itself within its intended local day, independently of App snapshots.
// Occasions/weather retain their existing IDs and cross-character group rules.
function promiseText(commitment) {
    const block = String(commitment?.block || '');
    const match = block.match(/Prior commitment:\s*"([\s\S]*?)"\s*\.\s*Time arrived\./i);
    return (match ? match[1] : block).normalize('NFKC').toLowerCase()
        .replace(/[\p{P}\p{Z}\p{C}\s]/gu, '');
}

export function commitmentIdentity(commitment, context = {}) {
    const id = String(commitment?.id || '');
    if (/^(occ:|weather:)/.test(id) || commitment?.group) return null;
    const text = promiseText(commitment);
    const at = Number(commitment?.triggerAt);
    if (!text || !Number.isFinite(at)) return null;
    const offset = context.charUtcOffsetSeconds ?? context.timeSpec?.charUtcOffsetSeconds
        ?? context.timeSpec?.userUtcOffsetSeconds ?? 0;
    const date = new Date(at + (Number(offset) || 0) * 1000);
    if (!Number.isFinite(date.getTime())) return null;
    return { day: date.toISOString().slice(0, 10), text };
}

export function dedupePendingCommitments(list, context = {}) {
    const pending = [], identities = new Map();
    for (const commitment of list) {
        const identity = commitmentIdentity(commitment, context);
        const key = identity ? JSON.stringify(identity) : null;
        if (key == null || !identities.has(key)) {
            if (key != null) identities.set(key, pending.length);
            pending.push(commitment);
        } else {
            const index = identities.get(key);
            if (commitment.triggerAt < pending[index].triggerAt) pending[index] = commitment;
        }
    }
    return pending;
}

// Hash only for compact private identities; no task text is logged or stored
// in the completion history. Keep both ID and content checks across App syncs.
export async function commitmentClaimSlot(charId, commitment, context = {}) {
    const identity = commitmentIdentity(commitment, context);
    if (!identity) return `${charId}#commit:${commitment.id}`;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity.text));
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return `${charId}#commit-content:${identity.day}:${hash}`;
}

export const COMMITMENT_ONCE_MS = 3 * 24 * 60 * 60 * 1000;

export async function readCommitmentHistory(kv, key, now) {
    const raw = await kv.get(key);
    let history;
    try { history = JSON.parse(raw || '[]'); } catch { history = []; }
    return (Array.isArray(history) ? history : []).filter(c => c
        && typeof c.id === 'string' && typeof c.slot === 'string'
        && Number.isFinite(c.at) && now - c.at < COMMITMENT_ONCE_MS).slice(-512);
}

export function commitmentWasClaimed(history, commitment, slot) {
    if (history.some(c => c.id === String(commitment.id))) return 'id';
    if (history.some(c => c.slot === slot)) return 'content';
    return null;
}
