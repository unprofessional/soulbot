// Opt-in: use ONLY a disposable PostgreSQL database. This test drops counting tables.
const fs = require('node:fs');
const { Pool } = require('pg');
jest.mock('../store/db/pool.js', () => ({ pool: {} }));
const { CountingDAO } = require('../store/dao/counting.dao.js');
const { CountingViewsDAO } = require('../store/dao/counting_views.dao.js');
const suite = process.env.COUNTING_TEST_DATABASE_URL ? describe : describe.skip;
suite('counting PostgreSQL integration (disposable database)', () => {
    let pool, dao;
    beforeAll(async () => {
        pool = new Pool({ connectionString: process.env.COUNTING_TEST_DATABASE_URL });
        dao = new CountingDAO(pool);
        await pool.query('DROP TABLE IF EXISTS counting_jailbreak_action, counting_free_hand, counting_timeout_action, counting_role_action, counting_allowed_role, counting_event, counting_game CASCADE');
        const roleSchema = fs.readFileSync(require.resolve('../store/db/tables/tables.sql'), 'utf8')
            .match(/CREATE TABLE IF NOT EXISTS member_sticky_role \([\s\S]+?\);/)[0];
        await pool.query(roleSchema);
        const schema = fs.readFileSync(require.resolve('../store/db/tables/counting.sql'), 'utf8');
        await pool.query(schema);
        await pool.query(schema); // migration is repeatable
        const viewsSchema = fs.readFileSync(require.resolve('../store/db/tables/counting_views.sql'), 'utf8');
        await pool.query(viewsSchema);
        await pool.query(viewsSchema);
    });
    afterAll(async () => { if (pool) await pool.end(); });
    test('concurrency, duplicate/reset delivery, isolation, and durable rehydration', async () => {
        await dao.manage('g', 'c', 'admin', 'setup', { roleId: 'r', policy: 'reset' });
        await dao.manage('g', 'other', 'admin', 'setup', { roleId: 'r2' });
        const submit = (id, content, author = 'a') => dao.submit('g', 'c', { messageId: id, authorId: author, content }, async () => true);
        const results = await Promise.all(Array.from({ length: 8 }, () => submit('one', '1')));
        expect(results.filter(r => r.outcome === 'accepted')).toHaveLength(1);
        expect(results.filter(r => r.outcome === 'duplicate')).toHaveLength(7);
        expect((await dao.get('g', 'c')).current_count).toBe(1);
        expect((await submit('two', '2', 'b')).outcome).toBe('accepted');
        expect((await submit('mistake', '9', 'a')).outcome).toBe('reset');
        expect((await submit('mistake', '9', 'a')).outcome).toBe('duplicate');
        expect((await submit('new-run', '1')).outcome).toBe('accepted');
        const persisted = await new CountingDAO(pool).get('g', 'c');
        expect(persisted).toMatchObject({ current_count: 1, record: 2, last_author_id: 'a', run_id: '2' });
        expect((await dao.get('g', 'other')).current_count).toBe(0);
        expect(await dao.get('different-guild', 'c')).toBeUndefined();
        const events = await pool.query("SELECT kind FROM counting_event WHERE message_id IS NOT NULL AND game_id IN (SELECT id FROM counting_game WHERE guild_id='g') ORDER BY id");
        expect(events.rows.map(e => e.kind)).toEqual(['accepted', 'accepted', 'reset', 'accepted']);
    });
    test('lifetime ruins include historical resets and serialize penalties across channels', async () => {
        for (const channel of ['a', 'b']) await dao.manage('ruin-g', channel, 'admin', 'setup', { roleId: 'r' });
        const game = await dao.get('ruin-g', 'a');
        await pool.query(`INSERT INTO counting_event(game_id, history_id, run_id, version, kind, author_id, message_id, detail)
            VALUES($1,1,1,1,'reset','member','historic-ruin','{}'),
                ($1,1,1,1,'reset','member',NULL,'{}'),
                ($1,1,1,1,'wrong','member','historic-rejected','{}')`, [game.id]);
        expect(await dao.ruinCount('ruin-g', 'member')).toBe(1);
        expect(await dao.latestTimeout('ruin-g', 'member')).toBeUndefined();
        const submit = (channel, id) => dao.submit('ruin-g', channel, {
            messageId: id, authorId: 'member', content: '99',
        }, async () => true);
        const results = await Promise.all([submit('a', 'ruin-a'), submit('b', 'ruin-b')]);
        expect(results.map(r => r.ruinCount).sort()).toEqual([2, 3]);
        expect(results.map(r => r.timeoutMinutes).sort()).toEqual([10, 20]);
        expect((await submit('a', 'ruin-a')).outcome).toBe('duplicate');
        expect(await dao.ruinCount('ruin-g', 'member')).toBe(3);
        expect(await dao.ruinCount('ruin-g', 'other')).toBe(0);
        expect(await dao.ruinCount('another-guild', 'member')).toBe(0);
        expect(await dao.latestTimeout('ruin-g', 'member')).toMatchObject({ duration_minutes: 20, state: 'pending' });
        const actions = await pool.query("SELECT duration_minutes FROM counting_timeout_action WHERE message_id IN ('ruin-a','ruin-b') ORDER BY duration_minutes");
        expect(actions.rows.map(r => r.duration_minutes)).toEqual([10, 20]);
    });
    test('free-hand credits are earned, spent once, and forfeited only in the ruined team', async () => {
        for (const channel of ['home', 'rival', 'other']) {
            await dao.manage('heckle-g', channel, 'admin', 'setup', { roleId: 'r' });
            await dao.manage('heckle-g', channel, 'admin', 'configure', { freeHand: true });
        }
        const home = await dao.get('heckle-g', 'home');
        const other = await dao.get('heckle-g', 'other');
        const submit = (channel, id, content) => dao.submit('heckle-g', channel, {
            messageId: id, authorId: 'heckler', content,
        }, async () => true);
        await submit('home', 'heckle-h1', '1');
        await submit('home', 'heckle-h1', '1');
        await submit('other', 'heckle-o1', '1');
        const spend = () => dao.reserveFreeHand('heckle-g', 'home', 'rival', 'heckler', ['r']);
        const reservations = (await Promise.all([spend(), spend()])).filter(Boolean);
        expect(reservations).toHaveLength(1);
        await submit('home', 'heckle-ruin', '99');
        await dao.refundFreeHand(reservations[0], 'heckler');
        expect(await dao.freeHandBalance(home.id, 'heckler')).toBe('0');
        expect(await dao.freeHandBalance(other.id, 'heckler')).toBe('1');
        await submit('home', 'heckle-h2', '1');
        const reservation = await spend();
        await dao.refundFreeHand(reservation, 'heckler');
        expect(await dao.freeHandBalance(home.id, 'heckler')).toBe('1');
        await dao.manage('heckle-g', 'home', 'admin', 'configure', { freeHand: false });
        expect(await dao.freeHandBalance(home.id, 'heckler')).toBe('0');
    });
    test('Jailbreak snapshots the configured mute role once per eligible ruin', async () => {
        await dao.manage('jail-g', 'jail-c', 'admin', 'setup', { roleId: 'team' });
        await dao.manage('jail-g', 'jail-c', 'admin', 'configure', { punishmentEffect: 'jailbreak', jailbreakRoleId: 'muted' });
        const submit = (id, content, eligible = true) => dao.submit('jail-g', 'jail-c', {
            messageId: id, authorId: 'member', content,
        }, async () => eligible);
        expect(await dao.hasDesignatedMuteRole('jail-g', ['muted'])).toBe(true);
        expect((await submit('jail-no-role', '99', false)).jailbreak).toBeUndefined();
        expect((await submit('jail-correct', '1')).jailbreak).toBeUndefined();
        expect((await submit('jail-first', '99')).jailbreak).toBe(true);
        expect(await submit('jail-second', '99')).toMatchObject({ jailbreak: true, timeoutMinutes: 10 });
        expect((await submit('jail-second', '99')).outcome).toBe('duplicate');
        await dao.manage('jail-g', 'jail-c', 'admin', 'configure', { punishmentEffect: null, jailbreakRoleId: null });
        expect((await submit('jail-off', '99')).jailbreak).toBeUndefined();
        const actions = await pool.query("SELECT message_id,mute_role_id FROM counting_jailbreak_action ORDER BY message_id");
        expect(actions.rows).toEqual([
            { message_id: 'jail-first', mute_role_id: 'muted' },
            { message_id: 'jail-second', mute_role_id: 'muted' },
        ]);
    });
    test('announcement destinations are scoped to each game and can be unset', async () => {
        for (const channel of ['source', 'other']) await dao.manage('news-g', channel, 'admin', 'setup', { roleId: 'r' });
        await dao.manage('news-g', 'source', 'admin', 'set-announcement-channel', { announcementChannelId: 'news' });
        expect((await dao.get('news-g', 'source')).announcement_channel_id).toBe('news');
        expect((await dao.get('news-g', 'other')).announcement_channel_id).toBeNull();
        await dao.manage('news-g', 'source', 'admin', 'unset-announcement-channel');
        expect((await dao.get('news-g', 'source')).announcement_channel_id).toBeNull();
    });
    test('roles can participate in multiple channel teams and edits preserve history', async () => {
        await dao.manage('g', 'shared-role-channel', 'admin', 'setup', { roleId: 'r' });
        await expect(dao.manage('g', 'c', 'admin', 'setup', { roleId: 'r' })).rejects.toThrow('already has a game');
        const before = await dao.get('g', 'c');
        await dao.manage('g', 'c', 'admin', 'pause');
        expect((await dao.submit('g', 'c', { messageId: 'paused', authorId: 'b', content: '2' }, async () => true)).outcome).toBe('paused');
        await dao.manage('g', 'c', 'admin', 'role-add', { roleId: 'new-role' });
        await dao.manage('g', 'c', 'admin', 'role-remove', { roleId: 'r' });
        const after = await dao.get('g', 'c');
        for (const key of ['history_id', 'run_id', 'current_count', 'record', 'last_author_id']) expect(after[key]).toBe(before[key]);
        expect(after.role_ids).toEqual(['new-role']);
        await dao.manage('g', 'c', 'admin', 'resume');
        await dao.suspendMissing('g', 'role_id', 'new-role');
        expect((await dao.get('g', 'c')).state).toBe('suspended');
        expect((await dao.get('g', 'c')).role_ids).toEqual([]);
    });
    test('views count accepted ledger entries across runs, ties, pages, privacy and reassignment', async () => {
        const views = new CountingViewsDAO(pool);
        await dao.manage('views-g', 'team-a', 'admin', 'setup', { roleId: 'role-a', consecutive: true });
        const submit = (channel, id, author, content) => dao.submit('views-g', channel, {
            messageId: `view-${id}`, authorId: author, content: String(content),
        }, async () => true);
        for (let n = 1; n <= 12; n++) {
            expect((await submit('team-a', n, `user-${String(n).padStart(2, '0')}`, n)).outcome).toBe('accepted');
        }
        await submit('team-a', '13', 'user-01', 13);
        await submit('team-a', 'wrong', 'user-01', 99);
        await submit('team-a', '13', 'user-01', 13); // duplicate, not a second contribution
        await dao.manage('views-g', 'team-a', 'admin', 'reset');
        await submit('team-a', 'new-run', 'user-02', 1);
        let result = await views.top('views-g', 'team-a');
        expect(result.total).toBe('12');
        expect(result.entries.slice(0, 3)).toEqual([
            { author_id: 'user-01', contributions: '2', place: '1' },
            { author_id: 'user-02', contributions: '2', place: '1' },
            { author_id: 'user-03', contributions: '1', place: '3' },
        ]);
        const secondPage = await views.top('views-g', 'team-a', 'lifetime', 2);
        expect(secondPage.entries.map(e => e.author_id)).toEqual(['user-11', 'user-12']);
        expect((await views.top('views-g', 'team-a', 'lifetime', 3)).entries).toEqual([]);
        expect((await views.top('views-g', 'team-a', 'run')).entries).toEqual([{ author_id: 'user-02', contributions: '1', place: '1' }]);
        expect(await views.top('other-guild', 'team-a')).toBeUndefined();
        await dao.manage('views-g', 'team-b', 'admin', 'setup', { roleId: 'role-b' });
        await submit('team-b', 'b-1', 'user-10', 1);
        await dao.manage('views-g', 'team-b', 'admin', 'pause');
        await dao.manage('views-g', 'hidden', 'admin', 'setup', { roleId: 'role-hidden' });
        await submit('hidden', 'hidden-1', 'user-10', 1);
        const board = await views.leaderboard('views-g', ['team-a', 'team-b']);
        expect(board.total).toBe('2');
        expect(board.entries.map(e => [e.channel_id, e.place, e.current_count, e.record])).toEqual([
            ['team-a', '1', '1', '13'], ['team-b', '1', '1', '1'],
        ]);
        expect((await views.leaderboard('views-g', [])).total).toBe('0');
        expect((await views.leaderboard('other-guild', ['team-a'])).total).toBe('0');
        await dao.manage('views-g', 'team-b', 'admin', 'retire');
        expect((await views.leaderboard('views-g', ['team-a', 'team-b'])).total).toBe('1');
        expect((await views.top('views-g', 'team-b')).entries).toHaveLength(1); // readable archived game
        await dao.manage('views-g', 'team-a', 'admin', 'role-add', { roleId: 'retained-role' });
        expect((await views.top('views-g', 'team-a')).total).toBe('12');
        await dao.manage('views-g', 'team-a', 'admin', 'role-remove', { roleId: 'role-a' });
        result = await views.top('views-g', 'team-a');
        expect(result.total).toBe('12');
        expect(result.entries).toHaveLength(10);
    });

    test('confirmation snapshots reject counts/resets/reassignments made after the preview', async () => {
        const { snapshot } = require('../store/dao/counting.dao.js');
        await dao.manage('confirm-g', 'channel', 'admin', 'setup', { roleId: 'team', consecutive: true, expected: null });
        const before = await dao.get('confirm-g', 'channel');
        await dao.submit('confirm-g', 'channel', { messageId: 'confirmation-race', authorId: 'member', content: '1' }, async () => true);
        await expect(dao.manage('confirm-g', 'channel', 'admin', 'reset', { expected: snapshot(before) })).rejects.toMatchObject({ code: 'COUNTING_STALE' });
        expect((await dao.get('confirm-g', 'channel')).current_count).toBe(1);
        const fresh = await dao.get('confirm-g', 'channel');
        await dao.manage('confirm-g', 'channel', 'admin', 'reset', { expected: snapshot(fresh) });
        await expect(dao.manage('confirm-g', 'channel', 'admin', 'reset', { expected: snapshot(fresh) })).rejects.toMatchObject({ code: 'COUNTING_STALE' });
        const reassignment = snapshot(await dao.get('confirm-g', 'channel'));
        await dao.manage('confirm-g', 'channel', 'admin', 'role-add', { roleId: 'other-team' });
        await expect(dao.manage('confirm-g', 'channel', 'admin', 'retire', { expected: reassignment })).rejects.toMatchObject({ code: 'COUNTING_STALE' });
        expect((await dao.get('confirm-g', 'channel')).state).toBe('active');
    });

    test('concurrent additions stop at ten, duplicates are idempotent and the final role is protected', async () => {
        await dao.manage('cap-g', 'cap-c', 'admin', 'setup', { roleId: 'initial' });
        const outcomes = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => dao.manage('cap-g', 'cap-c', 'admin', 'role-add', { roleId: `r${i}` })));
        expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(9);
        let game = await dao.get('cap-g', 'cap-c'); expect(game.role_ids).toHaveLength(10);
        await dao.manage('cap-g', 'cap-c', 'admin', 'role-add', { roleId: 'initial' });
        for (const roleId of game.role_ids.filter(id => id !== 'initial')) await dao.manage('cap-g', 'cap-c', 'admin', 'role-remove', { roleId });
        await expect(dao.manage('cap-g', 'cap-c', 'admin', 'role-remove', { roleId: 'initial' })).rejects.toThrow('at least one');
        game = await dao.get('cap-g', 'cap-c'); expect(game.role_ids).toEqual(['initial']);
        await dao.manage('race-g', 'race-c', 'admin', 'setup', { roleId: 'a' });
        await dao.manage('race-g', 'race-c', 'admin', 'role-add', { roleId: 'b' });
        const removals = await Promise.allSettled(['a', 'b'].map(roleId => dao.manage('race-g', 'race-c', 'admin', 'role-remove', { roleId })));
        expect(removals.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect((await dao.get('race-g', 'race-c')).role_ids).toHaveLength(1);
    });


    test('role action outbox is atomic, replay-safe, ordered, recoverable and independent of standings', async () => {
        const { RoleEffects } = require('../features/counting/role_effects.js');
        await dao.manage('effects-g', 'effects-c', 'admin', 'setup', { roleId: 'team', consecutive: true });
        await dao.manage('effects-g', 'effects-c', 'admin', 'configure', { rewardRoleId: 'reward', punishmentRoleId: 'punishment' });
        const submit = (id, content, channel = 'effects-c') => dao.submit('effects-g', channel,
            { messageId: id, authorId: 'member', content }, async () => ({ eligible: true, roleIds: ['effects-g', 'team', 'mod'] }));
        const results = await Promise.all(Array.from({ length: 8 }, () => submit('effect-one', '1')));
        expect(results.filter(r => r.outcome === 'accepted')).toHaveLength(1);
        expect((await pool.query("SELECT * FROM counting_role_action WHERE guild_id='effects-g'")).rows).toHaveLength(1);
        const before = await dao.get('effects-g', 'effects-c');
        await pool.query(`CREATE FUNCTION reject_counting_test_action() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'injected outbox failure'; END $$`);
        await pool.query(`CREATE TRIGGER reject_counting_test_action BEFORE INSERT ON counting_role_action
            FOR EACH ROW EXECUTE FUNCTION reject_counting_test_action()`);
        try { await expect(submit('effect-rollback', '2')).rejects.toThrow('injected outbox failure'); }
        finally {
            await pool.query('DROP TRIGGER reject_counting_test_action ON counting_role_action');
            await pool.query('DROP FUNCTION reject_counting_test_action()');
        }
        expect(await dao.get('effects-g', 'effects-c')).toEqual(before);
        expect(await dao.hasMessageEvent('effects-g', 'effects-c', 'effect-rollback')).toBe(false);
        await dao.manage('effects-g', 'effects-other', 'admin', 'setup', { roleId: 'team' });
        await dao.manage('effects-g', 'effects-other', 'admin', 'configure', { punishmentRoleId: 'punishment' });
        await submit('effect-two', 'hello', 'effects-other');
        const actions = (await pool.query("SELECT * FROM counting_role_action WHERE guild_id='effects-g' ORDER BY id")).rows;
        expect(actions.map(a => a.kind)).toEqual(['reward', 'punishment']);
        expect(actions[1].role_ids).toEqual(['team', 'mod']);
        const worker = new RoleEffects({ db: pool, client: { isReady: () => true } });
        worker.apply = jest.fn(async action => { if (action.id === actions[0].id) throw Error('lost hierarchy'); });
        for (let i = 0; i < 5; i++) {
            await pool.query("UPDATE counting_role_action SET next_attempt_at=NOW() WHERE guild_id='effects-g'");
            await worker.drain();
        }
        expect((await pool.query('SELECT state,attempts FROM counting_role_action WHERE id=$1', [actions[0].id])).rows[0]).toEqual({ state: 'failed', attempts: 5 });
        expect(worker.apply).toHaveBeenCalledTimes(5); // second channel/member action blocked
        expect(await worker.status(before.id)).toContain('1 failed');
        await dao.manage('effects-g', 'effects-c', 'admin', 'retry-effects');
        worker.apply.mockResolvedValue(undefined);
        await worker.drain(); await worker.drain();
        expect((await pool.query("SELECT state FROM counting_role_action WHERE guild_id='effects-g' ORDER BY id")).rows.map(a => a.state)).toEqual(['done', 'done']);
        expect((await pool.query("SELECT kind FROM counting_event WHERE kind IN ('reward','punishment') AND game_id IN (SELECT id FROM counting_game WHERE guild_id='effects-g') ORDER BY id")).rows.map(a => a.kind)).toEqual(['reward', 'punishment']);
        expect((await dao.get('effects-g', 'effects-c')).current_count).toBe(1);
        expect((await new CountingViewsDAO(pool).top('effects-g', 'effects-c')).entries[0].contributions).toBe('1');
        await dao.suspendMissing('effects-g', 'role_id', 'reward');
        expect(await dao.get('effects-g', 'effects-c')).toMatchObject({ state: 'active', reward_role_id: null, punishment_role_id: 'punishment' });
        await dao.manage('effects-g', 'effects-c', 'admin', 'configure', { punishmentRoleId: null });
        expect((await dao.get('effects-g', 'effects-c')).punishment_role_id).toBeNull();
    });


    test('punishment checkpoints survive worker restart and cancellation unblocks later actions', async () => {
        const { RoleEffects } = require('../features/counting/role_effects.js');
        const guild = { id: 'recover-g', members: {}, roles: {} };
        const roles = new Map(['team', 'mod', 'destination'].map(id => [id, { id, guild, position: 1 }]));
        const member = { user: { bot: false }, roles: { cache: new Map(roles) } };
        member.roles.remove = jest.fn(async id => member.roles.cache.delete(id));
        member.roles.add = jest.fn().mockRejectedValueOnce(Error('injected role add failure'))
            .mockImplementation(async id => member.roles.cache.set(id, roles.get(id)));
        guild.members = { me: { permissions: { has: () => true }, roles: { highest: { position: 10 } } },
            fetchMe: jest.fn(), fetch: async () => member };
        guild.roles = { cache: roles, fetch: async id => id ? roles.get(id) : roles };
        const client = { isReady: () => true, guilds: { fetch: async () => guild } };
        await dao.manage(guild.id, 'recover-c', 'admin', 'setup', { roleId: 'team', consecutive: true });
        await dao.manage(guild.id, 'recover-c', 'admin', 'configure', { punishmentRoleId: 'destination' });
        const submit = id => dao.submit(guild.id, 'recover-c', { messageId: id, authorId: 'member', content: 'hello' },
            async () => ({ eligible: true, roleIds: [...member.roles.cache.keys()] }));
        await submit('recover-one');
        await new RoleEffects({ db: pool, client }).drain();
        let action = (await pool.query("SELECT * FROM counting_role_action WHERE trigger_message_id='recover-one'")).rows[0];
        expect(action).toMatchObject({ state: 'pending', planned: true, progress: { team: 'done', mod: 'done', destination: 'done' } });
        member.roles.cache.set('mod', roles.get('mod'));
        await pool.query('UPDATE counting_role_action SET next_attempt_at=NOW() WHERE id=$1', [action.id]);
        member.roles.remove.mockClear(); await new RoleEffects({ db: pool, client }).drain();
        expect(member.roles.remove).not.toHaveBeenCalled(); expect(member.roles.cache.has('mod')).toBe(true);
        expect(member.roles.cache.has('destination')).toBe(true);
        await submit('recover-failed'); await submit('recover-later');
        await pool.query("UPDATE counting_role_action SET state='failed' WHERE trigger_message_id='recover-failed'");
        await dao.manage(guild.id, 'recover-c', 'admin', 'cancel-effects');
        action = (await pool.query("SELECT * FROM counting_role_action WHERE trigger_message_id='recover-failed'")).rows[0];
        expect(action.state).toBe('cancelled');
        await new RoleEffects({ db: pool, client }).drain();
        expect((await pool.query("SELECT state FROM counting_role_action WHERE trigger_message_id='recover-later'")).rows[0].state).toBe('done');
        expect((await dao.get(guild.id, 'recover-c')).current_count).toBe(0);
    });

    test('reward removes roles before adding destination and resumes after restart without wiping later grants', async () => {
        const { RoleEffects } = require('../features/counting/role_effects.js');
        const guild = { id: 'reward-replace-g', members: {}, roles: {} };
        const roles = new Map(['team', 'mod', 'reward'].map(id => [id, { id, guild, position: 1 }]));
        const member = { user: { bot: false }, roles: { cache: new Map(roles) } }; // already holds reward
        member.roles.remove = jest.fn(async id => member.roles.cache.delete(id));
        member.roles.add = jest.fn().mockRejectedValueOnce(Error('injected reward add failure'))
            .mockImplementation(async id => member.roles.cache.set(id, roles.get(id)));
        guild.members = { me: { permissions: { has: () => true }, roles: { highest: { position: 10 } } },
            fetchMe: jest.fn(), fetch: async () => member };
        guild.roles = { cache: roles, fetch: async id => id ? roles.get(id) : roles };
        const client = { isReady: () => true, guilds: { fetch: async () => guild } };
        await dao.manage(guild.id, 'reward-c', 'admin', 'setup', { roleId: 'team' });
        await dao.manage(guild.id, 'reward-c', 'admin', 'configure', { rewardRoleId: 'reward' });
        expect((await dao.submit(guild.id, 'reward-c', { messageId: 'reward-replace-one', authorId: 'member', content: '1' },
            async () => ({ eligible: true, roleIds: [...member.roles.cache.keys()] }))).outcome).toBe('accepted');
        await new RoleEffects({ db: pool, client }).drain();
        expect(member.roles.remove.mock.calls.map(c => c[0])).toEqual(['team', 'mod', 'reward']);
        const action = (await pool.query("SELECT * FROM counting_role_action WHERE trigger_message_id='reward-replace-one'")).rows[0];
        expect(action).toMatchObject({ kind: 'reward', planned: true, state: 'pending', progress: { team: 'done', mod: 'done', reward: 'done' } });
        member.roles.cache.set('mod', roles.get('mod')); member.roles.remove.mockClear();
        await pool.query('UPDATE counting_role_action SET next_attempt_at=NOW() WHERE id=$1', [action.id]);
        await new RoleEffects({ db: pool, client }).drain();
        expect(member.roles.remove).not.toHaveBeenCalled();
        expect([...member.roles.cache.keys()]).toEqual(['mod', 'reward']);
        expect((await pool.query('SELECT state FROM counting_role_action WHERE id=$1', [action.id])).rows[0].state).toBe('done');
        expect((await dao.get(guild.id, 'reward-c')).current_count).toBe(1);
        expect((await new CountingViewsDAO(pool).top(guild.id, 'reward-c')).entries[0].contributions).toBe('1');
    });

    test.each(['reward', 'punishment'])('%s preserves destination-first membership through retry exhaustion and cancellation', async kind => {
        const { RoleEffects } = require('../features/counting/role_effects.js');
        const guild = { id: `destination-last-${kind}`, members: {}, roles: {} };
        const roles = new Map(['destination', 'team'].map(id => [id, { id, guild, position: 1 }]));
        const member = { user: { bot: false }, roles: { cache: new Map(roles) } };
        member.roles.remove = jest.fn(async id => {
            if (id === 'team') throw Object.assign(Error('injected hierarchy race'), { status: 403 });
            member.roles.cache.delete(id);
        });
        member.roles.add = jest.fn();
        guild.members = { me: { permissions: { has: () => true }, roles: { highest: { position: 10 } } },
            fetchMe: jest.fn(), fetch: async () => member };
        guild.roles = { cache: roles, fetch: async id => id ? roles.get(id) : roles };
        const client = { isReady: () => true, guilds: { fetch: async () => guild } };
        await dao.manage(guild.id, 'destination-c', 'admin', 'setup', { roleId: 'team' });
        await dao.manage(guild.id, 'destination-c', 'admin', 'configure', { [`${kind}RoleId`]: 'destination' });
        const messageId = `destination-last-${kind}`;
        await dao.submit(guild.id, 'destination-c', { messageId, authorId: 'member', content: kind === 'reward' ? '1' : 'hello' },
            async () => ({ eligible: true, roleIds: [...member.roles.cache.keys()] }));
        const worker = new RoleEffects({ db: pool, client });
        for (let i = 0; i < 5; i++) {
            await pool.query('UPDATE counting_role_action SET next_attempt_at=NOW() WHERE trigger_message_id=$1', [messageId]);
            await worker.drain();
        }
        const action = (await pool.query('SELECT * FROM counting_role_action WHERE trigger_message_id=$1', [messageId])).rows[0];
        expect(action).toMatchObject({ state: 'failed', attempts: 5, planned: true, role_ids: ['team', 'destination'] });
        expect(member.roles.remove.mock.calls.map(c => c[0])).toEqual(Array(5).fill('team'));
        expect(member.roles.add).not.toHaveBeenCalled();
        expect(member.roles.cache.has('destination')).toBe(true);
        await dao.manage(guild.id, 'destination-c', 'admin', 'cancel-effects');
        expect((await pool.query('SELECT state FROM counting_role_action WHERE id=$1', [action.id])).rows[0].state).toBe('cancelled');
        expect(member.roles.cache.has('destination')).toBe(true);
    });

    test('unresolved eligibility holds no channel, row, or cross-channel member lock', async () => {
        await dao.manage('lookup-g', 'lookup-c', 'admin', 'setup', { roleId: 'old' });
        await dao.manage('lookup-g', 'lookup-c', 'admin', 'configure', { rewardRoleId: 'reward' });
        let finish, entered;
        const waiting = new Promise(resolve => { entered = resolve; });
        const eligibility = jest.fn(observed => {
            if (eligibility.mock.calls.length === 1) {
                entered(); return new Promise(resolve => { finish = resolve; });
            }
            return Promise.resolve({ eligible: observed.role_ids.includes('new'), roleIds: ['new'] });
        });
        const work = dao.submit('lookup-g', 'lookup-c', { messageId: 'lookup-count', authorId: 'member', content: '1' }, eligibility);
        await waiting;
        const probe = await pool.connect();
        try {
            await probe.query('BEGIN');
            const locks = await probe.query(`SELECT
                pg_try_advisory_xact_lock(hashtextextended('counting:lookup-g:lookup-c',0)) AS channel,
                pg_try_advisory_xact_lock(hashtextextended('counting-member:lookup-g:member',0)) AS member`);
            expect(locks.rows[0]).toEqual({ channel: true, member: true });
            await probe.query("SELECT id FROM counting_game WHERE guild_id='lookup-g' AND channel_id='lookup-c' FOR UPDATE NOWAIT");
            await probe.query('ROLLBACK');
            await dao.manage('lookup-g', 'lookup-c', 'admin', 'role-add', { roleId: 'new' });
            await dao.manage('lookup-g', 'lookup-c', 'admin', 'role-remove', { roleId: 'old' });
        } finally {
            await probe.query('ROLLBACK'); probe.release();
            finish({ eligible: false, roleIds: ['new'] });
        }
        expect((await work).outcome).toBe('accepted'); // refreshed against the changed allowed roles
        expect(eligibility).toHaveBeenCalledTimes(2);
        expect((await pool.query("SELECT COUNT(*)::int AS n FROM counting_role_action WHERE trigger_message_id='lookup-count'")).rows[0].n).toBe(1);
    });

    test('legacy upgrade is atomic, repeatable and preserves existing game/event identities', async () => {
        const client = await pool.connect();
        try {
            await client.query('CREATE SCHEMA counting_legacy_test');
            await client.query('SET search_path TO counting_legacy_test');
            await client.query(fs.readFileSync(require.resolve('./assets/sql/counting_legacy.sql'), 'utf8'));
            await client.query(`INSERT INTO counting_game(guild_id,channel_id,role_id,current_count,record,history_id,run_id,version,last_author_id,last_message_id,state)
                VALUES('legacy-g','legacy-c','legacy-role',42,52,3,4,8,'member','old-message','paused')`);
            await client.query(`INSERT INTO counting_event(game_id,history_id,run_id,version,kind,author_id,message_id,number)
                SELECT id,history_id,run_id,version,'accepted','member','old-message',42 FROM counting_game`);
            const before = (await client.query('SELECT * FROM counting_game')).rows[0];
            const events = (await client.query('SELECT * FROM counting_event')).rows;
            const schema = fs.readFileSync(require.resolve('../store/db/tables/counting.sql'), 'utf8');
            await expect(client.query(schema + '; SELECT nonexistent_counting_test_function();')).rejects.toBeDefined();
            expect((await client.query('SELECT role_id FROM counting_game')).rows[0].role_id).toBe('legacy-role');
            await client.query(schema); await client.query(schema);
            const upgraded = await new CountingDAO(client).get('legacy-g', 'legacy-c');
            expect(upgraded).toMatchObject({ id: before.id, current_count: 42, record: 52, history_id: '3', run_id: '4', version: '8', last_author_id: 'member', last_message_id: 'old-message', state: 'paused', role_ids: ['legacy-role'] });
            expect(upgraded.role_id).toBeUndefined();
            expect((await client.query('SELECT * FROM counting_event')).rows).toEqual(events);
            const board = await new CountingViewsDAO(client).leaderboard('legacy-g', ['legacy-c']);
            expect(board.entries[0]).toMatchObject({ channel_id: 'legacy-c', current_count: '42', record: '52' });
            expect((await client.query('SELECT COUNT(*)::int AS n FROM counting_allowed_role')).rows[0].n).toBe(1);
            await client.query('DELETE FROM counting_allowed_role');
            await client.query(schema);
            expect((await client.query('SELECT COUNT(*)::int AS n FROM counting_allowed_role')).rows[0].n).toBe(0); // Never resurrect a deleted legacy role.
        } finally {
            await client.query('SET search_path TO public');
            await client.query('DROP SCHEMA IF EXISTS counting_legacy_test CASCADE');
            client.release();
        }
    });

});
