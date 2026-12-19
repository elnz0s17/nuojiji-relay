import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createProactiveStore, makePairKey } from '../src/store/proactiveStore.js';
import { runProactiveTick } from '../src/proactive/tick.js';
import { commitmentClaimSlot } from '../src/proactive/commitments.js';

const MINUTE = 60_000;
const PRIVATE_TEXT = 'private-conversation-and-prompt';
const PRIVATE_KEY = 'private-test-api-key';
class FakeKv {
    rows = new Map();
    writes = [];
    deletes = [];
    failWrite = null;
    async get(key, options) {
        const value = this.rows.get(key) ?? null;
        return value && options?.type === 'json' ? JSON.parse(value) : value;
    }
    async put(key, value) {
        if (this.failWrite?.(key)) throw new Error('KV put() limit exceeded for the day.');
        this.writes.push(key);
        this.rows.set(key, String(value));
    }
    async delete(key) { this.deletes.push(key); this.rows.delete(key); }
    async list({ prefix = '' } = {}) {
        return { keys: [...this.rows.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })), list_complete: true };
    }
}
async function fixture(t, roles = [{ charId: 'a' }, { charId: 'b' }]) {
    let now = Date.UTC(2026, 10, 24, 4, 0);
    const logs = [], kv = new FakeKv();
    t.mock.method(Date, 'now', () => now);
    t.mock.method(Math, 'random', () => 0.99);
    for (const level of ['info', 'warn', 'error']) t.mock.method(console, level, (...args) => logs.push(...args));
    const env = { OUTBOX: kv, PROACTIVE_TICK_MINUTES: '10' };
    const store = await createProactiveStore(env);
    for (const role of roles) await store.upsert({
        inboxId: 'inbox', userId: 'user', enabled: true, mode: 'impulse',
        proactiveEnabledAt: now - 60 * MINUTE, lastInteractionAt: now - MINUTE,
        timeSpec: { charName: `角色${role.charId}`, userUtcOffsetSeconds: 8 * 3600 },
        promptTemplate: PRIVATE_TEXT, recentMessages: [{ sender: 'me', text: PRIVATE_TEXT }],
        aiSettings: { mainApiUrl: 'https://example.com/v1', mainApiKey: PRIVATE_KEY,
            mainApiModel: 'test-model', autoRetryEnabled: false, secondaryFallbackEnabled: false },
        lifeState: {}, ...role,
    });
    kv.writes.length = 0;
    return {
        env, kv, store, logs, now,
        advance(ms) { now += ms; },
        entries() { return logs.filter(row => row?.event === 'proactive_check'); },
        seedFire(charId, at = now - MINUTE) { kv.rows.set(`pf:${makePairKey('inbox', charId === 'inbox' ? '_' : 'user', charId)}`, String(at)); },
    };
}
const ready = { lastInteractionAt: Date.UTC(2026, 10, 24, 2, 0),
    proactiveProfile: { weights: { silence: 1 }, silenceSaturationHours: 0.5, threshold: 0.2, quietHours: [0, 0] } };
function fakeGeneration(t, f, { slow = false, aiStatus = 200, pushStatus = 200, content = 'A test message' } = {}) {
    t.mock.method(globalThis, 'fetch', async (url) => {
        if (String(url).includes('/push')) return new Response('{}', { status: pushStatus });
        assert.ok(String(url).startsWith('https://example.com/'));
        if (slow) f.advance(26_000);
        if (aiStatus !== 200) return new Response(`do not log this: ${PRIVATE_KEY} ${PRIVATE_TEXT}`, { status: aiStatus });
        return Response.json({ choices: [{ message: { content } }] });
    });
}
function assertPrivateDataAbsent(f) {
    const text = JSON.stringify(f.logs);
    assert.ok(!text.includes(PRIVATE_TEXT));
    assert.ok(!text.includes(PRIVATE_KEY));
    assert.ok(!text.includes('private-device-token'));
}

for (const path of ['/proactive/register', '/proactive/sync-messages']) {
    test(`a stale App ${path} cannot reactivate the six-hour safety floor after a successful send`, async t => {
        const f = await fixture(t, [{ charId: 'a',
            lastInteractionAt: 0,
            lifeState: { unansweredStreak: 2, moodIntensity: 0.1, lastImpulseAt: 0, lastProactiveSentAt: 0 },
            proactiveProfile: { weights: { silence: 1 }, silenceSaturationHours: 24, threshold: 0.62, quietHours: [0, 0] },
        }]);
        f.env.RELAY_SECRET = 'test-sync-secret';
        const staleClientSnapshot = structuredClone(await f.store.get('inbox', 'user', 'a'));
        fakeGeneration(t, f);
        assert.equal((await runProactiveTick(f.env)).fired, 1);
        const sentAt = Date.now();
        assert.equal(f.entries().at(-1).factors.safetyFloor, true);

        f.advance(10 * MINUTE);
        const response = await createApp().request(path, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-sync-secret' },
            body: JSON.stringify(staleClientSnapshot),
        }, f.env);
        assert.equal(response.status, 200);
        const saved = await f.store.get('inbox', 'user', 'a');
        const writesBefore = f.kv.writes.length;
        assert.equal((await runProactiveTick(f.env)).fired, 0);
        assert.equal(saved.lifeState.lastImpulseAt, sentAt);
        assert.equal(saved.lifeState.lastProactiveSentAt, sentAt);
        assert.equal(saved.lastInteractionAt, sentAt);
        assert.equal(f.entries().at(-1).reasonCode, 'unanswered_limit');
        assert.equal(f.kv.writes.length, writesBefore, 'the following skipped scan adds no KV writes');
        assertPrivateDataAbsent(f);
    });
}

test('two non-triggering roles get distinct explanations with no KV writes or AI calls', async t => {
    const f = await fixture(t);
    t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network request'); });
    assert.deepEqual(await runProactiveTick(f.env), { pairs: 2, processed: 2, fired: 0 });
    const entries = f.entries();
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map(row => row.charId), ['a', 'b']);
    assert.equal(entries[0].tickId, entries[1].tickId);
    for (const row of entries) {
        assert.equal(row.checked, true);
        assert.equal(row.evaluated, true);
        assert.equal(row.reasonCode, 'score_below_threshold');
        assert.ok(row.score < row.threshold);
        assert.match(row.message, /主动检查.*冲动分数/);
    }
    assert.deepEqual(f.kv.writes, []);
    assert.deepEqual(f.kv.deletes, []);
    assertPrivateDataAbsent(f);
});

test('a legacy synced reply clears the effective cap on reads and scans without a migration write', async t => {
    const stamp = Date.UTC(2026, 10, 24, 4, 0);
    const f = await fixture(t, [{ charId: 'a', lifeState: { unansweredStreak: 2,
        lastProactiveSentAt: stamp - 60 * MINUTE, lastImpulseAt: stamp - 60 * MINUTE } }]);
    const key = `p:${makePairKey('inbox', 'user', 'a')}`;
    const raw = JSON.parse(f.kv.rows.get(key));
    raw.recentMessages = [{ sender: 'me', text: PRIVATE_TEXT, timestamp: stamp - MINUTE }];
    raw.lastInteractionAt = stamp - MINUTE;
    f.kv.rows.set(key, JSON.stringify(raw));
    f.kv.writes.length = 0;
    t.mock.method(globalThis, 'fetch', () => { throw new Error('low score must not call AI'); });
    assert.equal((await f.store.get('inbox', 'user', 'a')).lifeState.unansweredStreak, 0);
    assert.equal((await f.store.listEnabled())[0].lifeState.unansweredStreak, 0);
    assert.equal((await f.store.listByInbox('inbox'))[0].lifeState.unansweredStreak, 0);
    assert.equal((await runProactiveTick(f.env)).fired, 0);
    assert.equal(f.entries().at(-1).reasonCode, 'score_below_threshold');
    assert.deepEqual(f.kv.writes, []);
    assertPrivateDataAbsent(f);
});

for (const path of ['/proactive/register', '/proactive/sync-messages']) {
    test(`a new user reply in ${path} resets the count even when App lifeState still says two`, async t => {
        const stamp = Date.UTC(2026, 10, 24, 4, 0);
        const f = await fixture(t, [{ charId: 'a', lifeState: { unansweredStreak: 2,
            lastProactiveSentAt: stamp - 60 * MINUTE, lastImpulseAt: stamp - 60 * MINUTE } }]);
        f.env.RELAY_SECRET = 'test-sync-secret';
        const body = { ...(await f.store.get('inbox', 'user', 'a')),
            recentMessages: [{ sender: 'me', text: PRIVATE_TEXT, timestamp: stamp - MINUTE }] };
        const response = await createApp().request(path, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-sync-secret' },
            body: JSON.stringify(body),
        }, f.env);
        assert.equal(response.status, 200);
        const saved = await f.store.get('inbox', 'user', 'a');
        assert.equal(saved.lifeState.unansweredStreak, 0);
        assert.equal(saved.lastUserReplyAt, stamp - MINUTE);
        assertPrivateDataAbsent(f);
    });
}

test('unanswered streak and cooldown are distinguished from unperformed evaluation', async t => {
    const f = await fixture(t, [{ charId: 'a', lifeState: { unansweredStreak: 2 } }, { charId: 'b' }]);
    f.seedFire('b', f.now - 30_000);
    await runProactiveTick(f.env);
    const [a, b] = f.entries();
    assert.equal(a.reasonCode, 'unanswered_limit');
    assert.equal(a.evaluated, true);
    assert.equal(a.factors.streakHardCap, 2);
    assert.equal(b.reasonCode, 'role_cooldown');
    assert.equal(b.evaluated, false);
    assert.equal(b.remainingMinutes, 1);
    assert.deepEqual(f.kv.writes, []);
});

test('paused, stale, and interval-wait roles receive accurate zero-write skip records', async t => {
    const f = await fixture(t, [
        { charId: 'a', inboxId: 'paused' }, { charId: 'b' },
        { charId: 'c', mode: 'interval', interval: 60, intervalUnit: 'minutes' },
    ]);
    f.kv.rows.set('pause:paused', String(f.now + MINUTE));
    const key = `p:${makePairKey('inbox', 'user', 'b')}`;
    const stale = JSON.parse(f.kv.rows.get(key));
    stale.updatedAt = f.now - 8 * 24 * 60 * MINUTE;
    f.kv.rows.set(key, JSON.stringify(stale));
    await runProactiveTick(f.env);
    assert.deepEqual(f.entries().map(row => row.reasonCode), ['inbox_paused', 'stale_registration', 'interval_wait']);
    assert.deepEqual(f.kv.writes, []);
    assertPrivateDataAbsent(f);
});

test('the removed shared inbox cooldown no longer blocks another eligible character', async t => {
    const f = await fixture(t, [{ charId: 'a', ...ready }]);
    f.seedFire('inbox');
    fakeGeneration(t, f);
    await runProactiveTick(f.env);
    const [row] = f.entries();
    assert.equal(row.decisionFire, true);
    assert.equal(row.status, 'generated');
    assert.equal(row.saved, true);
    assert.equal(f.kv.writes.length, 5);
    assert.ok(!f.kv.writes.includes(`pf:${makePairKey('inbox', '_', 'inbox')}`));
    assert.deepEqual(f.kv.deletes, ['tick:lock']);
});

test('a slow generation logs the remaining role as deferred and preserves the existing cursor', async t => {
    const f = await fixture(t, [{ charId: 'a', ...ready }, { charId: 'b', ...ready }]);
    fakeGeneration(t, f, { slow: true });
    assert.deepEqual(await runProactiveTick(f.env), { pairs: 2, processed: 1, fired: 1 });
    const a = f.entries().find(row => row.charId === 'a');
    const b = f.entries().find(row => row.charId === 'b');
    assert.equal(a.saved, true);
    assert.equal(a.pushStatus, 'no_subscription');
    assert.equal(b.checked, false);
    assert.equal(b.evaluated, false);
    assert.equal(b.reasonCode, 'tick_time_budget');
    assert.equal(f.kv.rows.get('tick:cursor'), '1');
    // Updated upstream flow: lock + role claim + message/index + role state + cursor.
    assert.equal(f.kv.writes.length, 6);
    assertPrivateDataAbsent(f);
});

test('a held tick lock explains the candidate and every remaining unchecked role', async t => {
    const f = await fixture(t, [{ charId: 'a', ...ready }, { charId: 'b', ...ready }]);
    f.kv.rows.set('tick:lock', String(f.now + MINUTE));
    await runProactiveTick(f.env);
    assert.equal(f.entries().length, 2);
    const a = f.entries().find(row => row.charId === 'a');
    const b = f.entries().find(row => row.charId === 'b');
    assert.equal(a.checked, true);
    assert.equal(a.decisionFire, true);
    assert.equal(b.checked, false);
    assert.ok(f.entries().every(row => row.reasonCode === 'tick_lock'));
    assert.deepEqual(f.kv.writes, ['tick:cursor']);
});

test('AI errors are classified without logging secrets or claiming a message was saved', async t => {
    const f = await fixture(t, [{ charId: 'a', ...ready }]);
    fakeGeneration(t, f, { aiStatus: 401 });
    await runProactiveTick(f.env);
    const [row] = f.entries();
    assert.equal(row.status, 'generation_failed');
    assert.equal(row.reasonCode, 'upstream_auth');
    assert.equal(row.generated, false);
    assert.equal(row.saved, false);
    assertPrivateDataAbsent(f);
});

test('saved messages and failed push delivery are not conflated, with no diagnostic KV writes', async t => {
    const f = await fixture(t, [{ charId: 'a', ...ready }]);
    f.kv.rows.set('s:inbox:test', JSON.stringify({ channel: 'apns', token: 'private-device-token' }));
    fakeGeneration(t, f, { pushStatus: 503 });
    await runProactiveTick(f.env);
    const [row] = f.entries();
    assert.equal(row.status, 'push_failed');
    assert.equal(row.saved, true);
    assert.equal(row.pushAttempted, 1);
    assert.equal(row.pushSucceeded, 0);
    assert.equal(row.pushFailed, 1);
    assert.equal(f.kv.writes.length, 5);
    assertPrivateDataAbsent(f);
});

test('a configured send cap stops generation with a zero-write explanation', async t => {
    const stamp = Date.UTC(2026, 10, 24, 4, 0);
    const f = await fixture(t, [{ charId: 'a', ...ready,
        sendCap: { count: 1, windowMs: 60 * MINUTE }, capSends: [stamp - 10 * MINUTE] }]);
    t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected generation'); });
    await runProactiveTick(f.env);
    assert.equal(f.entries()[0].reasonCode, 'send_cap_reached');
    assert.equal(f.entries()[0].evaluated, false);
    assert.deepEqual(f.kv.writes, []);
});

test('an already claimed commitment is explained without repeating generation', async t => {
    const stamp = Date.UTC(2026, 10, 24, 4, 0);
    const f = await fixture(t, [{ charId: 'a', commitments: [{ id: 'due', triggerAt: stamp - MINUTE }] }]);
    f.kv.rows.set(`pf:${makePairKey('inbox', 'user', 'a#commit:due')}`, String(stamp - MINUTE));
    t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected generation'); });
    await runProactiveTick(f.env);
    assert.equal(f.entries()[0].reasonCode, 'commitment_already_claimed');
    assert.equal(f.entries()[0].saved, false);
    assert.deepEqual(f.kv.writes, []);
});

const promiseBlock = text => `[PROACTIVE — TIME COMMITMENT]\nPrior commitment: "${text}". Time arrived.\nIf done, output [SKIP_COMMITMENT:DONE].`;
const promise = (id, at, text = PRIVATE_TEXT) => ({ id, triggerAt: at, block: promiseBlock(text), reason: 'a time commitment is due' });

for (const path of ['/proactive/register', '/proactive/sync-messages']) {
    test(`a renumbered completed promise from ${path} never generates or writes again`, async t => {
        const stamp = Date.UTC(2026, 10, 24, 4, 0);
        const f = await fixture(t, [{ charId: 'a', commitments: [promise('42', stamp - MINUTE)],
            lifeState: { unansweredStreak: 2 } }]);
        f.env.RELAY_SECRET = 'test-sync-secret';
        const stale = structuredClone(await f.store.get('inbox', 'user', 'a'));
        fakeGeneration(t, f);
        assert.equal((await runProactiveTick(f.env)).fired, 1, 'a due promise still bypasses the ordinary streak cap');
        const first = f.entries().at(-1);
        assert.equal(first.triggerSource, 'commitment');
        assert.equal(first.commitmentId, '42');
        assert.match(first.message, /到点任务 42/);
        assert.equal(f.kv.writes.length, 6, 'the history replaces the original claim; no added per-send write');
        assert.equal(f.kv.writes.filter(k => k.startsWith('pc:')).length, 1);
        assert.ok(!f.kv.rows.get(`pc:${makePairKey('inbox', 'user', 'a')}`).includes(PRIVATE_TEXT));

        for (const id of ['44', '45', '46']) {
            f.advance(15 * MINUTE);
            const response = await createApp().request(path, {
                method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-sync-secret' },
                body: JSON.stringify({ ...stale, commitments: [promise(id, Date.now() - MINUTE, ` ${PRIVATE_TEXT.toUpperCase()}！ `)] }),
            }, f.env);
            assert.equal(response.status, 200);
            const writesBefore = f.kv.writes.length;
            t.mock.method(globalThis, 'fetch', () => { throw new Error('duplicate must never call AI or push'); });
            assert.equal((await runProactiveTick(f.env)).fired, 0);
            assert.equal(f.entries().at(-1).reasonCode, 'commitment_duplicate_content');
            assert.equal(f.kv.writes.length, writesBefore, 'duplicate scans add zero KV writes');
        }
        assertPrivateDataAbsent(f);
    });
}

test('a completed task ID remains protected if the App rewrites its description', async t => {
    const stamp = Date.UTC(2026, 10, 24, 4, 0);
    const f = await fixture(t, [{ charId: 'a', commitments: [promise('42', stamp - MINUTE)] }]);
    fakeGeneration(t, f);
    await runProactiveTick(f.env);
    f.advance(15 * MINUTE);
    await f.store.patch('inbox', 'user', 'a', { commitments: [promise('42', Date.now() - MINUTE, 'a rewritten description')] });
    const writesBefore = f.kv.writes.length;
    assert.equal((await runProactiveTick(f.env)).fired, 0);
    assert.equal(f.entries().at(-1).reasonCode, 'commitment_already_claimed');
    assert.equal(f.kv.writes.length, writesBefore);
});

test('distinct promises and the next local day remain eligible', async t => {
    const stamp = Date.UTC(2026, 10, 24, 4, 0);
    const f = await fixture(t, [{ charId: 'a', commitments: [promise('42', stamp - MINUTE)] }]);
    fakeGeneration(t, f);
    assert.equal((await runProactiveTick(f.env)).fired, 1);
    f.advance(15 * MINUTE);
    await f.store.patch('inbox', 'user', 'a', { commitments: [promise('43', Date.now() - MINUTE, 'a genuinely different promise')] });
    assert.equal((await runProactiveTick(f.env)).fired, 1);
    f.advance(24 * 60 * MINUTE);
    await f.store.patch('inbox', 'user', 'a', { commitments: [promise('44', Date.now() - MINUTE)] });
    assert.equal((await runProactiveTick(f.env)).fired, 1);
});

test('the same promise from another character is not suppressed', async t => {
    const stamp = Date.UTC(2026, 10, 24, 4, 0);
    const f = await fixture(t, [{ charId: 'a', commitments: [promise('42', stamp - MINUTE)] },
        { charId: 'b', commitments: [promise('42', stamp - MINUTE)] }]);
    fakeGeneration(t, f);
    assert.equal((await runProactiveTick(f.env)).fired, 2);
});

test('the App receives only one pending copy of a promise with multiple IDs', async t => {
    const stamp = Date.UTC(2026, 10, 24, 4, 0);
    const f = await fixture(t, [{ charId: 'a' }]);
    f.env.RELAY_SECRET = 'test-sync-secret';
    const response = await createApp().request('/proactive/sync-messages', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-sync-secret' },
        body: JSON.stringify({ inboxId: 'inbox', userId: 'user', charId: 'a',
            commitments: [promise('45', stamp + 30 * MINUTE), promise('44', stamp + MINUTE), promise('46', stamp + 45 * MINUTE)] }),
    }, f.env);
    assert.equal(response.status, 200);
    const saved = await f.store.get('inbox', 'user', 'a');
    assert.deepEqual(saved.commitments.map(c => c.id), ['44']);
});

test('a one-time completion backfill also blocks an already queued renumbered promise', async t => {
    const stamp = Date.UTC(2026, 10, 24, 4, 0);
    const queued = promise('45', stamp - MINUTE);
    const f = await fixture(t, [{ charId: 'a', commitments: [queued] }]);
    const rec = await f.store.get('inbox', 'user', 'a');
    const slot = await commitmentClaimSlot('a', queued, rec);
    f.kv.rows.set(`pc:${makePairKey('inbox', 'user', 'a')}`,
        JSON.stringify([{ id: '44', slot, at: stamp - 45 * MINUTE }]));
    t.mock.method(globalThis, 'fetch', () => { throw new Error('must not send the already completed reminder'); });
    assert.equal((await runProactiveTick(f.env)).fired, 0);
    assert.equal(f.entries().at(-1).reasonCode, 'commitment_duplicate_content');
    assert.deepEqual(f.kv.writes, []);
});

test('a cancelled commitment saves its marker without a false failure log or notification', async t => {
    const stamp = Date.UTC(2026, 10, 24, 4, 0);
    const f = await fixture(t, [{ charId: 'a', commitments: [{ id: 'due', triggerAt: stamp - MINUTE }] }]);
    fakeGeneration(t, f, { content: '[SKIP_COMMITMENT]' });
    await runProactiveTick(f.env);
    assert.equal(f.entries()[0].status, 'commitment_skipped');
    assert.equal(f.entries()[0].saved, true);
    assert.equal(f.entries()[0].pushAttempted, 0);
    assert.deepEqual((await f.store.get('inbox', 'user', 'a')).commitments, []);
    assertPrivateDataAbsent(f);
});

test('write quota failures identify the stage and preserve whether a message was already saved', async t => {
    const f = await fixture(t, [{ charId: 'a', ...ready }]);
    fakeGeneration(t, f);
    f.kv.failWrite = key => key.startsWith('p:');
    await runProactiveTick(f.env);
    const [row] = f.entries();
    assert.equal(row.status, 'saved_with_error');
    assert.equal(row.reasonCode, 'kv_write_quota');
    assert.equal(row.stage, 'update_context');
    assert.equal(row.saved, true);
    assert.equal(row.pushAttempted, 0);
    assert.equal(f.logs.find(row => row?.phase === 'end').saved, 1);
    assertPrivateDataAbsent(f);
});
