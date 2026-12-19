import test from 'node:test';
import assert from 'node:assert/strict';
import { commitmentIdentity, commitmentClaimSlot, dedupePendingCommitments, readCommitmentHistory, COMMITMENT_ONCE_MS } from '../src/proactive/commitments.js';
import { MemoryKvStore } from '../src/store/kvStore.js';

const at = Date.UTC(2026, 11, 19, 0, 15);
const context = { timeSpec: { userUtcOffsetSeconds: 8 * 3600 } };
const task = (id, text, triggerAt = at) => ({ id, triggerAt,
    block: `[PROACTIVE — TIME COMMITMENT]\nPrior commitment: "${text}". Time arrived.\nCompletion instructions.` });

test('identity ignores template instructions, case, spaces and punctuation, but retains the promise', async () => {
    const first = task('42', '确认用户收到材料并提醒开会');
    const second = { ...task('44', ' 确认用户收到材料，并提醒开会！ '), block: task('44', ' 确认用户收到材料，并提醒开会！ ').block + '\nNew instructions' };
    assert.equal(await commitmentClaimSlot('char', first, context), await commitmentClaimSlot('char', second, context));
    assert.notEqual(await commitmentClaimSlot('char', first, context), await commitmentClaimSlot('char', task('45', '提醒吃午饭'), context));
});

test('pending duplicates use their intended local day and keep the earliest time', () => {
    const beforeMidnight = Date.UTC(2026, 11, 18, 15, 50);
    const afterMidnight = Date.UTC(2026, 11, 18, 16, 5);
    const list = [task('late', 'wake up', at), task('first', 'wake up', afterMidnight), task('yesterday', 'wake up', beforeMidnight)];
    assert.deepEqual(dedupePendingCommitments(list, context).map(c => c.id), ['first', 'yesterday']);
    assert.equal(commitmentIdentity(list[1], context).day, '2026-12-19');
    assert.equal(commitmentIdentity(list[2], context).day, '2026-12-18');
});

test('weather, occasions, grouped tasks and content-free legacy tasks keep their original claims', async () => {
    for (const t of [task('weather:2026-12-19', 'hello'), task('occ:anniversary', 'hello'),
        { ...task('grouped', 'hello'), group: 'a-group' }, { id: 'legacy', triggerAt: at }]) {
        assert.equal(commitmentIdentity(t, context), null);
        assert.equal(await commitmentClaimSlot('char', t, context), `char#commit:${t.id}`);
    }
});

test('expired and malformed completion history does not suppress a new promise', async () => {
    const kv = new MemoryKvStore(), key = 'claims';
    await kv.put(key, JSON.stringify([{ id: 'old', slot: 'old', at: at - COMMITMENT_ONCE_MS },
        { id: 'recent', slot: 'recent', at: at - 1 }, null, { id: 'bad', slot: 'bad', at: 'invalid' }]));
    assert.deepEqual(await readCommitmentHistory(kv, key, at), [{ id: 'recent', slot: 'recent', at: at - 1 }]);
    await kv.put(key, 'malformed');
    assert.deepEqual(await readCommitmentHistory(kv, key, at), []);
});
