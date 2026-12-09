import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, putIfChanged } from '../src/app.js';
import { createProactiveStore, makePairKey } from '../src/store/proactiveStore.js';
import { createSubStore } from '../src/store/subStore.js';

const DAY = 24 * 60 * 60 * 1000;
class FakeKv {
    rows = new Map();
    writes = [];
    deletes = [];
    lists = 0;
    async get(key, options) {
        const row = this.rows.get(key);
        if (!row || (row.expiresAt && Date.now() >= row.expiresAt)) return null;
        return options?.type === 'json' ? JSON.parse(row.value) : row.value;
    }
    async getWithMetadata(key, options) {
        const value = await this.get(key, options);
        return { value, metadata: value == null ? null : this.rows.get(key).metadata };
    }
    async put(key, value, options = {}) {
        this.writes.push(key);
        this.rows.set(key, {
            value: String(value), metadata: options.metadata || null,
            expiresAt: options.expirationTtl ? Date.now() + options.expirationTtl * 1000 : 0,
        });
    }
    async delete(key) { this.deletes.push(key); this.rows.delete(key); }
    async list({ prefix = '' } = {}) {
        this.lists++;
        return {
            keys: [...this.rows.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })),
            list_complete: true,
        };
    }
}
function fixture(t) {
    let now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const kv = new FakeKv();
    const env = { OUTBOX: kv, RELAY_SECRET: 'test-only-secret' };
    return { kv, env, advance(ms) { now += ms; } };
}
const registration = {
    inboxId: 'test-inbox', userId: 'test-user', charId: 'test-character',
    promptTemplate: 'Test character context', aiSettings: { mainApiModel: 'test-model' },
    proactiveEnabledAt: 1_799_999_000_000,
    enabled: true,
    recentMessages: [{ sender: 'me', text: 'hello', timestamp: 1_799_999_000_000 }],
    lifeState: { mood: 'neutral', updatedAt: 1 },
};
async function post(app, env, path, body) {
    return app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-only-secret' },
        body: JSON.stringify(body),
    }, env);
}

test('repeated maintenance requests write once per unchanged resource', async (t) => {
    const { kv, env } = fixture(t);
    const app = createApp();
    for (let i = 0; i < 10; i++) {
        const bodies = [
            ['/avatar', { key: 'test-avatar', dataUrl: 'data:image/png;base64,QQ==' }],
            ['/api/push/subscribe', { inboxId: registration.inboxId, subscription: { channel: 'apns', token: 'test-token' } }],
            ['/proactive/register', { ...registration, lifeState: { mood: 'neutral', updatedAt: i } }],
            ['/proactive/sync-messages', { ...registration, lifeState: { mood: 'neutral', updatedAt: i + 1 } }],
        ];
        for (const [path, body] of bodies) {
            const response = await post(app, env, path, body);
            assert.equal(response.status, 200, `${path}: ${await response.text()}`);
        }
    }
    assert.equal(kv.writes.length, 4, 'avatar + push subscription + role + role index');
    assert.equal(kv.lists, 1, 'unchanged push subscriptions do not repeat cleanup scans');
});

test('avatar changes persist immediately and unchanged values refresh their TTL daily', async (t) => {
    const { kv, env, advance } = fixture(t);
    const app = createApp();
    const avatar = { key: 'test-avatar', dataUrl: 'data:image/png;base64,QQ==' };
    assert.equal((await post(app, env, '/avatar', avatar)).status, 200);
    const firstExpiry = kv.rows.get('av:test-avatar').expiresAt;
    advance(DAY - 1);
    assert.equal((await post(app, env, '/avatar', avatar)).status, 200);
    assert.equal(kv.writes.length, 1);
    advance(1);
    assert.equal((await post(app, env, '/avatar', avatar)).status, 200);
    assert.equal(kv.writes.length, 2);
    assert.equal(kv.rows.get('av:test-avatar').expiresAt, firstExpiry + DAY);
    assert.equal((await post(app, env, '/avatar', { ...avatar, dataUrl: 'data:image/png;base64,Qg==' })).status, 200);
    assert.equal(kv.writes.length, 3);
    const response = await app.request('/avatar/test-avatar', {}, env);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'B');
});

test('rotating the push token still saves the new token and removes the old one', async (t) => {
    const { kv, env } = fixture(t);
    const app = createApp();
    for (const token of ['test-old-token', 'test-new-token']) {
        assert.equal((await post(app, env, '/api/push/subscribe', {
            inboxId: 'test-inbox', subscription: { channel: 'apns', token },
        })).status, 200);
    }
    const sub = await createSubStore(env);
    const subscriptions = await sub.list('test-inbox');
    assert.deepEqual(subscriptions, [{ channel: 'apns', token: 'test-new-token' }]);
    assert.ok(kv.deletes.includes('s:test-inbox:test-old-token'));
});

test('real role changes persist, while timestamp-only heartbeats refresh at most daily', async (t) => {
    const { kv, env, advance } = fixture(t);
    const proactive = await createProactiveStore(env);
    await proactive.upsert(registration);
    const initial = kv.writes.length;
    await proactive.upsert({ ...registration, lifeState: { mood: 'neutral', updatedAt: 2 } });
    await proactive.patch('test-inbox', 'test-user', 'test-character', { lifeState: { mood: 'neutral', updatedAt: 3 } });
    assert.equal(kv.writes.length, initial);
    await proactive.patch('test-inbox', 'test-user', 'test-character', { lifeState: { mood: 'happy', updatedAt: 4 } });
    await proactive.patch('test-inbox', 'test-user', 'test-character', { lastInteractionAt: Date.now() });
    assert.equal(kv.writes.length, initial + 2);
    const key = `p:${makePairKey('test-inbox', 'test-user', 'test-character')}`;
    assert.equal(JSON.parse(await kv.get(key)).lifeState.mood, 'happy');
    advance(DAY);
    await proactive.patch('test-inbox', 'test-user', 'test-character', { lifeState: { mood: 'happy', updatedAt: 5 } });
    assert.equal(kv.writes.length, initial + 3);
    assert.equal(JSON.parse(await kv.get(key)).updatedAt, Date.now());
});

test('unchanged role registration repairs a missing index without rewriting the role', async (t) => {
    const { kv, env } = fixture(t);
    const proactive = await createProactiveStore(env);
    await proactive.upsert(registration);
    await kv.delete('pidx');
    const before = kv.writes.length;
    await proactive.upsert(registration);
    assert.equal(kv.writes.length, before + 1);
    assert.equal(kv.writes.at(-1), 'pidx');
    assert.equal((await proactive.listEnabled()).length, 1);
});

test('legacy records are migrated once and preserve unrelated KV metadata', async (t) => {
    const { kv } = fixture(t);
    await kv.put('s:test', 'test-value', { expirationTtl: 60, metadata: { keep: 'existing' } });
    assert.equal(await putIfChanged(kv, 's:test', 'test-value', { expirationTtl: 60 }), true);
    assert.equal(await putIfChanged(kv, 's:test', 'test-value', { expirationTtl: 60 }), false);
    assert.equal(kv.rows.get('s:test').metadata.keep, 'existing');
});

test('protected maintenance endpoints still reject unauthorized requests', async (t) => {
    const { kv, env } = fixture(t);
    const response = await createApp().request('/avatar', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'test', dataUrl: 'data:image/png;base64,QQ==' }),
    }, env);
    assert.equal(response.status, 401);
    assert.equal(kv.writes.length, 0);
});
