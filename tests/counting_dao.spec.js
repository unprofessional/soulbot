jest.mock('../store/db/pool.js', () => ({ pool: {} }));
const { CountingDAO } = require('../store/dao/counting.dao.js');
let client, dao;
const game = { id: '1', guild_id: 'g', channel_id: 'c', state: 'active', current_count: '1', record: '1', last_author_id: 'a', history_id: '1', run_id: '1', version: '1', mistake_policy: 'reset' };
beforeEach(() => {
    client = { query: jest.fn(async sql => {
        if (sql.includes('SELECT *')) return { rows: [{ ...game }] };
        if (sql.includes('SELECT id')) return { rowCount: 0 };
        return { rows: [], rowCount: 1 };
    }), release: jest.fn() };
    dao = new CountingDAO({ query: (...args) => client.query(...args), connect: jest.fn(async () => client) });
    jest.spyOn(dao, 'ruinCount').mockResolvedValue(1);
});
const attempt = { authorId: 'b', messageId: 'm', content: '2' };
test('commits acceptance and its deduplication ledger in one locked transaction', async () => {
    const result = await dao.submit('g', 'c', attempt, async () => true);
    expect(result.outcome).toBe('accepted');
    const all = client.query.mock.calls.map(c => c[0]);
    const queries = all.slice(all.indexOf('BEGIN'));
    expect(queries[0]).toBe('BEGIN');
    expect(queries[1]).toContain('pg_advisory_xact_lock');
    expect(queries[2]).toContain('FOR UPDATE');
    expect(queries.some(q => q.includes('INSERT INTO counting_event'))).toBe(true);
    expect(queries.at(-1)).toBe('COMMIT');
    expect(client.release).toHaveBeenCalled();
});
test('duplicate submissions cannot reset or count again', async () => {
    client.query.mockImplementation(async sql => sql.includes('SELECT *') ? { rows: [game] } : { rowCount: 1, rows: [] });
    const eligibility = jest.fn();
    expect((await dao.submit('g', 'c', attempt, eligibility)).outcome).toBe('duplicate');
    expect(eligibility).not.toHaveBeenCalled();
    expect(client.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE'))).toBe(false);
});
test('failure rolls back and releases; no partial count survives', async () => {
    client.query.mockImplementation(async sql => {
        if (sql.includes('SELECT *')) return { rows: [game] };
        if (sql.includes('INSERT INTO counting_event')) throw new Error('disk failure');
        return { rows: [], rowCount: 0 };
    });
    await expect(dao.submit('g', 'c', attempt, async () => true)).rejects.toThrow('disk failure');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.query).not.toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalled();
});
test('reset clears contributor and starts a new run', async () => {
    expect((await dao.submit('g', 'c', { ...attempt, content: '8' }, async () => true)).outcome).toBe('reset');
    expect(client.query.mock.calls.some(([sql]) => sql.includes('run_id=run_id+1,last_author_id=NULL'))).toBe(true);
});
test('role reassignment requires an explicit history choice', async () => {
    await expect(dao.manage('g', 'c', 'admin', 'configure', { roleId: 'new' })).rejects.toThrow('Teams are channels now');
});

test.each([
    ['retired', '2'], ['paused', 'hello'], ['suspended', 'hello'],
])('locked %s state ignores %s without eligibility, ledger or state changes', async (state, content) => {
    client.query.mockImplementation(async sql => sql.includes('SELECT *') ? { rows: [{ ...game, state }] } : { rows: [], rowCount: 0 });
    const eligibility = jest.fn();
    expect((await dao.submit('g', 'c', { ...attempt, content }, eligibility)).outcome).toBe('ignored');
    expect(eligibility).not.toHaveBeenCalled();
    expect(client.query.mock.calls.some(([sql]) => /^(UPDATE|INSERT)/.test(sql))).toBe(false);
    expect(client.query).toHaveBeenCalledWith('COMMIT');
});

test('management preview guards count and last-entry state under the transaction lock', async () => {
    const { snapshot } = require('../store/dao/counting.dao.js');
    const expected = snapshot({ ...game, current_count: 1, record: 1 });
    // Config version stays unchanged while another count is accepted.
    client.query.mockImplementation(async sql => {
        if (sql.includes('SELECT *')) return { rows: [{ ...game, current_count: '2', last_message_id: 'new-count' }] };
        return { rows: [], rowCount: 0 };
    });
    await expect(dao.manage('g', 'c', 'admin', 'reset', { expected })).rejects.toMatchObject({ code: 'COUNTING_STALE' });
    expect(client.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE'))).toBe(false);
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
});
test('setup preview cannot replace a game created by another manager', async () => {
    await expect(dao.manage('g', 'c', 'admin', 'setup', { roleId: 'r', expected: null })).rejects.toMatchObject({ code: 'COUNTING_STALE' });
    expect(client.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO counting_game'))).toBe(false);
});


test('role limit and last-role removal are enforced under the channel lock', async () => {
    client.query.mockImplementation(async sql => sql.includes('SELECT *') ? { rows: [{ ...game, role_ids: Array.from({ length: 10 }, (_, n) => `r${n}`) }] } : { rows: [], rowCount: 1 });
    await expect(dao.manage('g', 'c', 'admin', 'role-add', { roleId: 'extra' })).rejects.toThrow('10 roles');
    client.query.mockImplementation(async sql => sql.includes('SELECT *') ? { rows: [{ ...game, role_ids: ['only'] }] } : { rows: [], rowCount: 1 });
    await expect(dao.manage('g', 'c', 'admin', 'role-remove', { roleId: 'only' })).rejects.toThrow('at least one');
});
test('role edits change eligibility/version without resetting channel progress or history', async () => {
    client.query.mockImplementation(async sql => sql.includes('SELECT *') ? { rows: [{ ...game, role_ids: ['r'] }] } : { rows: [], rowCount: 1 });
    await dao.manage('g', 'c', 'admin', 'role-add', { roleId: 'other' });
    const updates = client.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE')).map(([sql]) => sql);
    expect(updates).toEqual(['UPDATE counting_game SET version=version+1 WHERE id=$1']);
    expect(client.query).toHaveBeenCalledWith('INSERT INTO counting_allowed_role(game_id,role_id) VALUES($1,$2)', ['1', 'other']);
});
test('role order cannot invalidate a preview but changed membership does', () => {
    const { snapshot } = require('../store/dao/counting.dao.js');
    expect(snapshot({ ...game, role_ids: ['b', 'a'] })).toEqual(snapshot({ ...game, role_ids: ['a', 'b'] }));
    expect(snapshot({ ...game, role_ids: ['a'] })).not.toEqual(snapshot({ ...game, role_ids: ['a', 'b'] }));
});

test('message-event lookup checks the scoped ledger without excluding old accepted history', async () => {
    const db = { query: jest.fn(async () => ({ rowCount: 1 })) };
    expect(await new CountingDAO(db).hasMessageEvent('g', 'c', 'accepted-old')).toBe(true);
    expect(db.query.mock.calls[0][1]).toEqual(['g', 'c', 'accepted-old']);
    expect(db.query.mock.calls[0][0]).toContain('g.guild_id=$1 AND g.channel_id=$2 AND e.message_id=$3');
    db.query.mockResolvedValue({ rowCount: 0 }); expect(await new CountingDAO(db).hasMessageEvent('g', 'c', 'unknown')).toBe(false);
});

describe('optional role actions', () => {
    const membership = async () => ({ eligible: true, roleIds: ['g', 'team', 'mod'] });
    function effects(overrides = {}) {
        client.query.mockImplementation(async sql => sql.includes('SELECT *') ? { rows: [{ ...game,
            reward_role_id: 'reward', punishment_role_id: 'punishment', ...overrides }] } : { rows: [], rowCount: 0 });
    }
    test.each([
        ['accepted', '2', {}, true], ['reset', '9', { mistake_policy: 'reject' }, true],
        ['reset', '9', {}, true], ['format', 'hello', {}, true],
        ['alternation', '2', { last_author_id: 'b' }, true],
        ['ineligible', '2', {}, false], ['limit', '2', { current_count: Number.MAX_SAFE_INTEGER }, true],
    ])('%s creates exactly one durable intent with the message ledger', async (outcome, content, changes, eligible) => {
        effects(changes);
        expect((await dao.submit('g', 'c', { ...attempt, content }, async () => ({ ...(await membership()), eligible }))).outcome).toBe(outcome);
        const insert = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO counting_role_action'));
        expect(client.query.mock.calls.some(([sql]) => sql.includes('SET current_count=0'))).toBe(['reset', 'format', 'alternation'].includes(outcome));
        expect(insert[1].slice(3, 8)).toEqual(['b', outcome === 'accepted' ? 'reward' : 'punishment', outcome === 'accepted' ? 'reward' : 'punishment', 'm', outcome]);
        expect(insert[1][8]).toEqual(['team', 'mod']);
        expect(client.query.mock.calls.at(-1)[0]).toBe('COMMIT');
    });
    test.each(['paused', 'suspended', 'retired'])('%s creates no role action', async state => {
        effects({ state }); await dao.submit('g', 'c', attempt, membership);
        expect(client.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO counting_role_action'))).toBe(false);
    });
    test('outbox failure rolls back the count, and replay never queues another action', async () => {
        effects(); const original = client.query.getMockImplementation();
        client.query.mockImplementation(async (sql, args) => {
            if (sql.includes('INSERT INTO counting_role_action')) throw Error('outbox unavailable');
            return original(sql, args);
        });
        await expect(dao.submit('g', 'c', attempt, membership)).rejects.toThrow('outbox unavailable');
        expect(client.query).toHaveBeenCalledWith('ROLLBACK');
        expect(client.query).not.toHaveBeenCalledWith('COMMIT');
        effects(); const impl = client.query.getMockImplementation();
        client.query.mockImplementation(async (sql, args) => sql.includes('SELECT id') ? { rowCount: 1 } : impl(sql, args));
        expect((await dao.submit('g', 'c', attempt, membership)).outcome).toBe('duplicate');
    });
    test('explicit clear preserves other settings and effect edits invalidate previews', async () => {
        effects();
        await dao.manage('g', 'c', 'admin', 'configure', { rewardRoleId: null });
        expect(client.query).toHaveBeenCalledWith('UPDATE counting_game SET reward_role_id=$2 WHERE id=$1', ['1', null]);
        expect(client.query.mock.calls.some(([sql]) => sql.includes('SET punishment_role_id=$2'))).toBe(false);
        const { snapshot } = require('../store/dao/counting.dao.js');
        expect(snapshot({ ...game, reward_role_id: 'x' })).not.toEqual(snapshot({ ...game, reward_role_id: 'y' }));
    });
});

test('unresolved Discord eligibility borrows no transaction connection and holds no database locks', async () => {
    let finish, entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const work = dao.submit('g', 'c', attempt, () => { entered(); return new Promise(resolve => { finish = resolve; }); });
    await waiting;
    expect(dao.db.connect).not.toHaveBeenCalled();
    expect(client.query.mock.calls.some(([sql]) => /BEGIN|advisory|FOR UPDATE/.test(sql))).toBe(false);
    finish(true); expect((await work).outcome).toBe('accepted');
});
test('changed allowed roles refresh eligibility outside locks before evaluating the current game', async () => {
    let current = { ...game, role_ids: ['old'], reward_role_id: 'reward', punishment_role_id: 'punishment' };
    client.query.mockImplementation(async sql => sql.includes('SELECT *') ? { rows: [{ ...current }] } : { rows: [], rowCount: 0 });
    const eligibility = jest.fn(async observed => {
        // Neither callback may run while a transaction connection is checked out.
        expect(dao.db.connect.mock.calls.length).toBe(client.release.mock.calls.length);
        if (observed.role_ids.includes('old')) {
            current = { ...current, role_ids: ['new'] };
            return { eligible: true, roleIds: ['old'] };
        }
        return { eligible: false, roleIds: ['old'] };
    });
    const result = await dao.submit('g', 'c', attempt, eligibility);
    expect(result.outcome).toBe('ineligible'); expect(eligibility).toHaveBeenCalledTimes(2);
    expect(client.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO counting_event'))).toHaveLength(1);
    expect(client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO counting_role_action'))[1][4]).toBe('punishment');
});
test('progress changes during the unlocked lookup use the current count without another Discord read', async () => {
    let current = { ...game };
    client.query.mockImplementation(async sql => sql.includes('SELECT *') ? { rows: [{ ...current }] } : { rows: [], rowCount: 0 });
    const eligibility = jest.fn(async () => { current = { ...current, current_count: '2' }; return true; });
    expect((await dao.submit('g', 'c', attempt, eligibility)).outcome).toBe('reset');
    expect(eligibility).toHaveBeenCalledTimes(1);
});
test('repeated eligibility edits stop without recording or punishing the attempt', async () => {
    let current = { ...game, role_ids: ['a'] };
    client.query.mockImplementation(async sql => sql.includes('SELECT *') ? { rows: [{ ...current }] } : { rows: [], rowCount: 0 });
    await expect(dao.submit('g', 'c', attempt, async () => {
        current = { ...current, role_ids: [current.role_ids[0] === 'a' ? 'b' : 'a'] }; return true;
    })).rejects.toThrow('Your number was not counted');
    expect(client.query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
});
