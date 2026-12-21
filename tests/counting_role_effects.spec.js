jest.mock('../store/db/pool.js', () => ({ pool: {} }));
const { RoleEffects, removalProblem, validateEffects } = require('../features/counting/role_effects.js');
function fixture() {
    const guild = { id: 'g', members: {}, roles: {} };
    const roles = new Map(['g', 'team', 'mod', 'destination', 'later', 'managed', 'high'].map(id => [id, {
        id, guild, position: id === 'high' ? 20 : 1, managed: id === 'managed',
    }]));
    guild.roles = { cache: roles, fetch: jest.fn(async id => id ? roles.get(id) : roles) };
    const member = { user: { bot: false }, roles: { cache: new Map(['g', 'team', 'mod', 'destination', 'managed', 'high'].map(id => [id, roles.get(id)])) } };
    member.roles.remove = jest.fn(async id => { member.roles.cache.delete(id); });
    member.roles.add = jest.fn(async id => { member.roles.cache.set(id, roles.get(id)); });
    guild.members = { me: { permissions: { has: () => true }, roles: { highest: { comparePositionTo: role => 10 - role.position } } },
        fetchMe: jest.fn(), fetch: jest.fn(async () => member) };
    const action = { id: '1', guild_id: 'g', channel_id: 'c', member_id: 'u', to_role_id: 'destination',
        kind: 'punishment', outcome: 'format', trigger_message_id: 'm', role_ids: ['team', 'mod', 'destination', 'managed', 'high'],
        planned: true, progress: {}, exceptions: {}, state: 'pending', due: true, attempts: 0, next_attempt_at: new Date(0) };
    const db = { query: jest.fn(async sql => {
        if (sql.includes('AS locked')) return { rows: [{ locked: true }] };
        if (sql.includes('SELECT *')) return { rows: [action] };
        return { rows: [] };
    }), release: jest.fn() };
    const client = { isReady: () => true, guilds: { fetch: jest.fn(async () => guild) } };
    const worker = new RoleEffects({ db: { connect: async () => db, query: db.query }, client });
    return { worker, guild, member, action, db, roles, client };
}
test.each(['reward', 'punishment'])('%s strips unrelated/mod roles, then adds destination, retaining immutable roles explicitly', async kind => {
    const { worker, action, member, db } = fixture(); action.kind = kind;
    await worker.apply(action, db);
    expect(member.roles.remove.mock.calls.map(c => c[0])).toEqual(['team', 'mod', 'destination']);
    expect(member.roles.add).toHaveBeenCalledWith('destination', expect.stringContaining('format; message m'));
    expect(member.roles.add.mock.invocationCallOrder[0]).toBeGreaterThan(member.roles.remove.mock.invocationCallOrder.at(-1));
    expect([...member.roles.cache.keys()]).toEqual(['g', 'managed', 'high', 'destination']);
    expect(action.exceptions).toEqual({ managed: expect.stringContaining('integration'), high: expect.stringContaining('highest role') });
    expect(Object.values(action.progress)).toEqual(['done', 'done', 'done', 'done', 'done']);
});
test.each(['reward', 'punishment'])('%s destination-add failure preserves removal checkpoints; retries do not strip later grants', async kind => {
    const { worker, action, member, db, roles } = fixture(); action.kind = kind;
    member.roles.add.mockRejectedValueOnce(new Error('API down'));
    await expect(worker.apply(action, db)).rejects.toThrow('API down');
    expect(action.progress.mod).toBe('done');
    member.roles.cache.set('mod', roles.get('mod')); member.roles.cache.set('later', roles.get('later'));
    member.roles.remove.mockClear();
    await worker.apply(action, db);
    expect(member.roles.remove).not.toHaveBeenCalled();
    expect(member.roles.cache.has('mod')).toBe(true); expect(member.roles.cache.has('later')).toBe(true);
});
test.each(['reward', 'punishment'])('%s crash during removal never blindly strips a potentially re-granted role', async kind => {
    const { worker, action, member, db } = fixture(); action.kind = kind; action.progress.team = 'started';
    await worker.apply(action, db);
    expect(member.roles.remove.mock.calls.map(c => c[0])).not.toContain('team');
    expect(action.exceptions.team).toContain('uncertain');
});
test('API removal failure persists started checkpoint before the write and reports retained ambiguity on retry', async () => {
    const { worker, action, member, db } = fixture(); member.roles.remove.mockRejectedValueOnce(new Error('timeout'));
    await expect(worker.apply(action, db)).rejects.toThrow('timeout');
    expect(action.progress.team).toBe('started');
    expect(db.query.mock.invocationCallOrder[0]).toBeLessThan(member.roles.remove.mock.invocationCallOrder[0]);
    await worker.apply(action, db); expect(action.exceptions.team).toContain('uncertain');
});
test.each(['managed', 'high', 'g', 'missing'])('unmanageable destination %s refuses configuration and execution before removal', async id => {
    const { worker, action, guild, member, db } = fixture(); action.to_role_id = id;
    await expect(validateEffects(guild, { punishmentRoleId: id })).rejects.toMatchObject({ userFacing: true });
    await expect(worker.apply(action, db)).rejects.toThrow('Destination role');
    expect(member.roles.remove).not.toHaveBeenCalled();
});
test('missing Manage Roles, cross-guild roles and bot members are rejected', async () => {
    const { worker, action, member, guild, db, roles } = fixture();
    guild.members.me.permissions.has = () => false;
    expect(removalProblem(roles.get('team'), guild)).toContain('Manage Roles');
    expect(removalProblem({ id: 'foreign', guild: { id: 'other' } }, guild)).toContain('another server');
    guild.members.me.permissions.has = () => true; member.user.bot = true;
    await expect(worker.apply(action, db)).rejects.toThrow('Bot members');
    expect(member.roles.remove).not.toHaveBeenCalled();
});
test('worker commits completion and audit atomically, unlocking before Discord I/O', async () => {
    const { worker, action, db } = fixture();
    worker.apply = jest.fn(async () => {
        expect(db.query.mock.calls.some(([sql]) => sql.includes('pg_advisory_unlock'))).toBe(true);
    });
    await worker.execute(action);
    expect(db.query.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining(['BEGIN', 'COMMIT']));
    expect(db.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO counting_event'))).toBe(true);
    expect(db.release).toHaveBeenCalled();
});
test('role failure is retried with backoff and bounded attempt exhaustion', async () => {
    const { worker, action, db } = fixture(); worker.apply = jest.fn(async () => { throw Error('lost permission'); });
    await worker.execute(action);
    expect(db.query.mock.calls.some(([sql, args]) => sql.includes('attempts>=5') && args[1] === 'lost permission' && args[2] === 2)).toBe(true);
    expect(db.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO counting_event'))).toBe(false);
});
test('busy member, failed earlier action, draining, or newer candidate does not execute', async () => {
    for (const mode of ['busy', 'failed', 'draining', 'newer']) {
        const { worker, action, db } = fixture(); worker.apply = jest.fn();
        if (mode === 'busy') db.query.mockResolvedValue({ rows: [{ locked: false }] });
        if (mode === 'failed') action.state = 'failed';
        if (mode === 'draining') worker.stopped = true;
        await worker.execute(mode === 'newer' ? { ...action, id: '2' } : action);
        expect(worker.apply).not.toHaveBeenCalled(); expect(db.release).toHaveBeenCalled();
    }
});
test('startup waits for Discord readiness; stop waits for in-flight work and suppresses new work', async () => {
    const { worker, client } = fixture(); client.isReady = () => false; worker.drain = jest.fn();
    worker.start(); expect(worker.drain).not.toHaveBeenCalled();
    client.isReady = () => true;
    let finish; worker.drain.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    worker.kick(); const stopped = worker.stop();
    finish(); await stopped; worker.kick(); expect(worker.drain).toHaveBeenCalledTimes(1); expect(worker.timer).toBeNull();
});


test.each(['reward', 'punishment'])('%s first execution captures roles from earlier effects before freezing its removal plan', async kind => {
    const { worker, action, member, db, roles } = fixture(); action.kind = kind;
    action.planned = false; action.role_ids = ['team']; member.roles.cache.set('later', roles.get('later'));
    await worker.apply(action, db);
    expect(action.planned).toBe(true); expect(action.role_ids).toContain('later');
    expect(member.roles.remove.mock.calls.map(c => c[0])).toContain('later');
});


test('definitive Discord refusal retries the unfinished removal after permissions recover', async () => {
    const { worker, action, member, db } = fixture();
    member.roles.remove.mockRejectedValueOnce(Object.assign(Error('Missing Permissions'), { status: 403 }));
    await expect(worker.apply(action, db)).rejects.toThrow('Missing Permissions');
    expect(action.progress.team).toBeUndefined();
    await worker.apply(action, db); expect(member.roles.cache.has('team')).toBe(false);
    expect(action.exceptions.team).toBeUndefined();
});

test.each([true, false])('retry eligibility uses database due=%s rather than the bot host clock', async due => {
    const { worker, action } = fixture();
    action.due = due;
    action.next_attempt_at = new Date(due ? '2100-01-01T00:00:00Z' : '1970-01-01T00:00:00Z');
    worker.apply = jest.fn(); await worker.execute(action);
    expect(worker.apply).toHaveBeenCalledTimes(due ? 1 : 0);
});


test('an old queued unplanned reward captures current roles even with an empty original role list', async () => {
    const { worker, action, member, db } = fixture();
    action.kind = 'reward'; action.planned = false; action.role_ids = [];
    await worker.apply(action, db);
    expect(member.roles.remove.mock.calls.map(c => c[0])).toEqual(['team', 'mod', 'destination']);
    expect(member.roles.add).toHaveBeenCalledWith('destination', expect.stringContaining('Counting reward'));
    expect(action.planned).toBe(true);
});

test.each([
    ['reward', false], ['punishment', false], ['reward', true], ['punishment', true],
])('%s keeps a destination-first role through persistent later refusal (already planned: %s)', async (kind, planned) => {
    const { worker, action, member, db, roles } = fixture();
    action.kind = kind; action.planned = planned;
    action.role_ids = planned ? ['destination', 'team'] : [];
    member.roles.cache = new Map(['destination', 'team'].map(id => [id, roles.get(id)]));
    member.roles.remove.mockImplementation(async id => {
        if (id === 'team') throw Object.assign(Error('hierarchy raced'), { status: 403 });
        member.roles.cache.delete(id);
    });
    for (let attempt = 0; attempt < 5; attempt++) await expect(worker.apply(action, db)).rejects.toThrow('hierarchy raced');
    expect(action.role_ids).toEqual(['team', 'destination']);
    expect(member.roles.cache.has('destination')).toBe(true);
    expect(member.roles.remove.mock.calls.map(c => c[0])).toEqual(Array(5).fill('team'));
    expect(member.roles.add).not.toHaveBeenCalled();
    const savedPlan = db.query.mock.calls.find(([sql]) => sql.includes('SET progress='));
    expect(savedPlan[1][3]).toEqual(['team', 'destination']);
    expect(savedPlan[1][4]).toBe(true);
    expect(db.query.mock.invocationCallOrder[0]).toBeLessThan(member.roles.remove.mock.invocationCallOrder[0]);
    member.roles.remove.mockImplementation(async id => { member.roles.cache.delete(id); });
    member.roles.remove.mockClear();
    await worker.apply(action, db);
    expect(member.roles.remove.mock.calls.map(c => c[0])).toEqual(['team', 'destination']);
    expect([...member.roles.cache.keys()]).toEqual(['destination']);
    expect(member.roles.add).toHaveBeenCalledWith('destination', expect.stringContaining(`Counting ${kind}`));
});

test.each(['reward', 'punishment'])('%s retains assigned sticky roles and restores missing assignments', async kind => {
    const { worker, action, member, guild, db, roles } = fixture();
    action.kind = kind;
    member.guild = guild;
    member.user.id = 'u';
    const originalQuery = db.query.getMockImplementation();
    db.query.mockImplementation(async (...args) => args[0].includes('FROM member_sticky_role')
        ? { rows: [{ role_id: 'mod' }, { role_id: 'later' }] }
        : originalQuery(...args));
    await worker.apply(action, db);
    expect(member.roles.remove.mock.calls.map(call => call[0])).not.toContain('mod');
    expect(member.roles.cache.has('mod')).toBe(true);
    expect(member.roles.cache.has('later')).toBe(true);
    expect(member.roles.cache.has('destination')).toBe(true);
    expect(member.roles.cache.has('team')).toBe(false);
    expect(member.roles.cache.get('mod')).toBe(roles.get('mod'));
});
