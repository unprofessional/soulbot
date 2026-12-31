const { pool } = require('../db/pool.js');
const { RUIN_EVENT, timeoutMinutes } = require('../../features/counting/ruins.js');
const { evaluate, shouldHandle, rolesOf, MAX_ROLES } = require('../../features/counting/domain.js');
const normalize = row => row && ({ ...row, role_ids: rolesOf(row), current_count: Number(row.current_count), record: Number(row.record) });
const SNAPSHOT_KEYS = ['id', 'history_id', 'run_id', 'version', 'state', 'role_ids', 'mistake_policy', 'allow_consecutive', 'free_hand_enabled', 'punishment_effect', 'jailbreak_role_id', 'announcement_channel_id', 'reward_role_id', 'punishment_role_id', 'current_count', 'record', 'last_author_id', 'last_message_id'];
function snapshot(game) {
    return game ? Object.fromEntries(SNAPSHOT_KEYS.map(key => [key, key === 'role_ids' ? rolesOf(game) : game[key] ?? null])) : null;
}
const SELECT_GAME = `SELECT *, COALESCE((SELECT array_agg(r.role_id ORDER BY r.role_id)
    FROM counting_allowed_role r WHERE r.game_id=counting_game.id), ARRAY[]::text[]) AS role_ids FROM counting_game`;
const invalid = message => Object.assign(new Error(message), { userFacing: true });
class CountingDAO {
    constructor(db = pool) { this.db = db; }
    async get(guildId, channelId) {
        const result = await this.db.query(`${SELECT_GAME} WHERE guild_id=$1 AND channel_id=$2`, [guildId, channelId]);
        return normalize(result.rows[0]);
    }
    async ruinCount(guildId, memberId, db = this.db) {
        const result = await db.query(`
            SELECT COUNT(*)::text AS total FROM counting_event e
            JOIN counting_game g ON g.id=e.game_id
            WHERE g.guild_id=$1 AND e.author_id=$2 AND ${RUIN_EVENT}
        `, [guildId, memberId]);
        return Number(result.rows[0].total);
    }
    async latestTimeout(guildId, memberId) {
        const result = await this.db.query(`
            SELECT a.state,a.duration_minutes,a.expires_at FROM counting_timeout_action a
            JOIN counting_event e ON e.message_id=a.message_id
            JOIN counting_game g ON g.id=e.game_id
            WHERE g.guild_id=$1 AND e.author_id=$2 ORDER BY e.id DESC LIMIT 1
        `, [guildId, memberId]);
        return result.rows[0];
    }
    async freeHandBalance(gameId, memberId) {
        const { rows } = await this.db.query('SELECT credits FROM counting_free_hand WHERE game_id=$1 AND member_id=$2', [gameId, memberId]);
        return rows[0]?.credits ?? '0';
    }
    async hasDesignatedMuteRole(guildId, roleIds) {
        const result = await this.db.query(`
            SELECT 1 FROM counting_game WHERE guild_id=$1 AND punishment_effect='jailbreak'
                AND state<>'retired' AND jailbreak_role_id=ANY($2::text[]) LIMIT 1
        `, [guildId, roleIds]);
        return result.rowCount > 0;
    }
    async reserveFreeHand(guildId, sourceId, targetId, memberId, roleIds) {
        return this.transaction(guildId, sourceId, async (client, source) => {
            if (!source?.free_hand_enabled || source.state !== 'active' || !rolesOf(source).some(id => roleIds.includes(id))) {
                throw invalid('Use an active free-hand home channel where you have a counting role.');
            }
            const result = await client.query(`
                UPDATE counting_free_hand SET credits=credits-1
                WHERE game_id=$1 AND member_id=$2 AND credits>0 AND EXISTS (
                    SELECT 1 FROM counting_game WHERE guild_id=$3 AND channel_id=$4 AND id<>$1
                        AND state='active' AND free_hand_enabled
                ) RETURNING game_id,generation,credits
            `, [source.id, memberId, guildId, targetId]);
            return result.rows[0];
        });
    }
    async refundFreeHand(reservation, memberId) {
        await this.db.query(`
            UPDATE counting_free_hand SET credits=credits+1 WHERE game_id=$1 AND member_id=$2 AND generation=$3
        `, [reservation.game_id, memberId, reservation.generation]);
    }
    async hasMessageEvent(guildId, channelId, messageId) {
        // Includes accepted entries in archived runs/history and other processed outcomes.
        const result = await this.db.query(`SELECT e.id FROM counting_event e
            JOIN counting_game g ON g.id=e.game_id
            WHERE g.guild_id=$1 AND g.channel_id=$2 AND e.message_id=$3`, [guildId, channelId, messageId]);
        return result.rowCount > 0;
    }
    async list(guildId = null, channelIds = null) {
        const result = await this.db.query(`${SELECT_GAME} WHERE state <> 'retired'
            AND ($1::text IS NULL OR guild_id=$1) AND ($2::text[] IS NULL OR channel_id=ANY($2::text[]))
            ORDER BY channel_id`, [guildId, channelIds]);
        return result.rows.map(normalize);
    }
    async transaction(guildId, channelId, fn) {
        const client = await this.db.connect();
        try {
            await client.query('BEGIN');
            // Serializes setup, configuration, and submissions even when a game does not yet exist.
            await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`counting:${guildId}:${channelId}`]);
            const result = await client.query(`${SELECT_GAME} WHERE guild_id=$1 AND channel_id=$2 FOR UPDATE OF counting_game`, [guildId, channelId]);
            const value = await fn(client, normalize(result.rows[0]));
            await client.query('COMMIT');
            return value;
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally { client.release(); }
    }
    async event(client, game, kind, actor, messageId = null, number = null, detail = {}) {
        await client.query(`INSERT INTO counting_event(game_id,history_id,run_id,version,kind,author_id,message_id,number,detail)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [game.id, game.history_id, game.run_id, game.version, kind, actor, messageId, number, JSON.stringify(detail)]);
    }
    async submit(guildId, channelId, attempt, eligibility) {
        const retry = Symbol('refresh eligibility');
        for (let tries = 0; tries < 3; tries++) {
            const observed = await this.get(guildId, channelId);
            if (!observed) return null;
            // Both the pool query and Discord callback complete before borrowing a transaction
            // connection or acquiring channel/member locks. Recheck deduplication under lock too.
            if (shouldHandle(observed, attempt)) {
                const duplicate = await this.db.query('SELECT id FROM counting_event WHERE message_id=$1', [attempt.messageId]);
                if (duplicate.rowCount) return { outcome: 'duplicate', game: observed };
            }
            const membership = observed.state === 'active' && shouldHandle(observed, attempt) ? await eligibility(observed) : false;
            const result = await this.transaction(guildId, channelId, async (client, game) => {
                if (!game) return null;
                // Recheck under the manager/submission lock: retirement or pause can race intake.
                if (!shouldHandle(game, attempt)) return { outcome: 'ignored', game };
                const duplicate = await client.query('SELECT id FROM counting_event WHERE message_id=$1', [attempt.messageId]);
                if (duplicate.rowCount) return { outcome: 'duplicate', game };
                // Eligibility depends on game identity, active state and allowed roles, not count progress.
                // Re-fetch outside all locks if a manager changed any of those during Discord reads.
                if (game.id !== observed.id || game.state !== observed.state ||
                    JSON.stringify(rolesOf(game)) !== JSON.stringify(rolesOf(observed))) return retry;
                const eligible = typeof membership === 'object' ? membership.eligible : membership;
                const result = evaluate(game, { ...attempt, eligible });
                const ruined = ['reset', 'format', 'alternation'].includes(result.outcome);
                // Serialize a member's ruin tally and role intents across channels before writing.
                if (ruined || game.reward_role_id || game.punishment_role_id) await client.query(
                    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`counting-member:${guildId}:${attempt.authorId}`]);
                if (result.outcome === 'accepted') {
                    await client.query(`UPDATE counting_game SET current_count=$2, record=GREATEST(record,$2),last_author_id=$3,last_message_id=$4 WHERE id=$1`,
                        [game.id, result.number, attempt.authorId, attempt.messageId]);
                } else if (ruined) {
                    await client.query('UPDATE counting_game SET current_count=0,run_id=run_id+1,last_author_id=NULL,last_message_id=NULL WHERE id=$1', [game.id]);
                }
                // Every attempted message is deduplicated, including reset-causing mistakes.
                await this.event(client, game, result.outcome, attempt.authorId, attempt.messageId, result.number, ruined ? { ruined: true } : {});
                let forfeited;
                if (result.outcome === 'accepted' && game.free_hand_enabled) {
                    await client.query(`
                        INSERT INTO counting_free_hand(game_id,member_id,credits) VALUES($1,$2,1)
                        ON CONFLICT(game_id,member_id) DO UPDATE SET credits=counting_free_hand.credits+1
                    `, [game.id, attempt.authorId]);
                } else if (ruined && game.free_hand_enabled) {
                    const bank = await client.query('SELECT credits FROM counting_free_hand WHERE game_id=$1 AND member_id=$2 FOR UPDATE', [game.id, attempt.authorId]);
                    forfeited = bank.rows[0]?.credits;
                    if (forfeited !== undefined) await client.query(`
                        UPDATE counting_free_hand SET credits=0,generation=generation+1 WHERE game_id=$1 AND member_id=$2
                    `, [game.id, attempt.authorId]);
                }
                let ruinCount, timeout = 0;
                if (ruined) {
                    ruinCount = await this.ruinCount(guildId, attempt.authorId, client);
                    timeout = timeoutMinutes(ruinCount);
                    if (timeout) await client.query(`
                        INSERT INTO counting_timeout_action(message_id,ruin_count,duration_minutes,expires_at)
                        VALUES($1,$2,$3,NOW()+($3::integer * INTERVAL '1 minute'))
                    `, [attempt.messageId, ruinCount, timeout]);
                }
                const jailbreak = ruined && game.punishment_effect === 'jailbreak';
                if (jailbreak) await client.query(
                    'INSERT INTO counting_jailbreak_action(message_id,mute_role_id) VALUES($1,$2)',
                    [attempt.messageId, game.jailbreak_role_id]);
                const kind = result.outcome === 'accepted' ? 'reward'
                    : ['wrong', 'reset', 'format', 'ineligible', 'alternation', 'limit'].includes(result.outcome) ? 'punishment' : null;
                const destination = kind && game[`${kind}_role_id`];
                if (destination) {
                    if (!Array.isArray(membership?.roleIds)) throw new Error('Role effect requires a live member role snapshot.');
                    await client.query(`INSERT INTO counting_role_action(game_id,guild_id,channel_id,member_id,kind,to_role_id,trigger_message_id,outcome,role_ids)
                        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                    [game.id, guildId, channelId, attempt.authorId, kind, destination, attempt.messageId, result.outcome,
                        membership.roleIds.filter(id => id !== guildId)]);
                }
                return { ...result, game, ruined, ruinCount, ...(forfeited && forfeited !== '0' && { forfeited }), timeoutMinutes: timeout, ...(jailbreak && { jailbreak }), roleAction: Boolean(destination) };
            });
            if (result !== retry) return result;
        }
        throw invalid('Counting eligibility changed repeatedly. Your number was not counted; check /counting current and retry.');
    }

    async manage(guildId, channelId, actor, action, options = {}) {
        return this.transaction(guildId, channelId, async (client, game) => {
            if (Object.hasOwn(options, 'expected') && JSON.stringify(snapshot(game)) !== JSON.stringify(options.expected)) {
                throw Object.assign(new Error('Game changed. Review the updated preview before confirming.'), { code: 'COUNTING_STALE', userFacing: true });
            }
            if (action === 'setup') {
                if (game) throw new Error('This channel already has a game; configure or resume it instead.');
                const result = await client.query(`INSERT INTO counting_game(guild_id,channel_id,mistake_policy,allow_consecutive)
                    VALUES($1,$2,$3,$4) RETURNING *`, [guildId, channelId, options.policy || 'reject', options.consecutive || false]);
                game = normalize(result.rows[0]);
                if (!options.roleId) throw invalid('Choose the first allowed role for this channel.');
                await client.query('INSERT INTO counting_allowed_role(game_id,role_id) VALUES($1,$2)', [game.id, options.roleId]);
                game.role_ids = [options.roleId];
            } else {
                if (!game) throw invalid('No counting game is configured here.');
                if (['set-announcement-channel', 'unset-announcement-channel'].includes(action)) {
                    const id = action === 'set-announcement-channel' ? options.announcementChannelId : null;
                    if (action === 'set-announcement-channel' && (!id || id === channelId)) throw invalid('Choose a separate announcement channel.');
                    if ((game.announcement_channel_id ?? null) === id) return { unchanged: true };
                    await client.query('UPDATE counting_game SET announcement_channel_id=$2,version=version+1 WHERE id=$1', [game.id, id]);
                } else if (action === 'cancel-effects') {
                    await client.query(`UPDATE counting_role_action SET state='cancelled',updated_at=NOW()
                        WHERE game_id=$1 AND state='failed'`, [game.id]);
                } else if (action === 'retry-effects') {
                    await client.query(`UPDATE counting_role_action SET state='pending',attempts=0,next_attempt_at=NOW(),last_error=NULL,updated_at=NOW()
                        WHERE game_id=$1 AND state='failed'`, [game.id]);
                } else if (action === 'role-add' || action === 'role-remove') {
                    if (!options.roleId) throw invalid('Choose an allowed role to add or remove.');
                    const ids = rolesOf(game);
                    if (action === 'role-add') {
                        if (ids.includes(options.roleId)) return { unchanged: true };
                        if (ids.length >= MAX_ROLES) throw invalid('This channel already allows 10 roles. Remove one with /counting role-remove first.');
                        await client.query('INSERT INTO counting_allowed_role(game_id,role_id) VALUES($1,$2)', [game.id, options.roleId]);
                    } else {
                        if (!ids.includes(options.roleId)) return { unchanged: true };
                        if (ids.length <= 1) throw invalid('Keep at least one allowed role. Add a replacement with /counting role-add before removing the last role.');
                        await client.query('DELETE FROM counting_allowed_role WHERE game_id=$1 AND role_id=$2', [game.id, options.roleId]);
                    }
                    await client.query('UPDATE counting_game SET version=version+1 WHERE id=$1', [game.id]);
                } else if (action === 'configure') {
                    if (options.roleId || options.history) throw invalid('Teams are channels now. Use /counting role-add or role-remove; role changes keep all channel history.');
                    await client.query(`UPDATE counting_game SET mistake_policy=COALESCE($2,mistake_policy),allow_consecutive=COALESCE($3,allow_consecutive),free_hand_enabled=COALESCE($4,free_hand_enabled),version=version+1 WHERE id=$1`,
                        [game.id, options.policy ?? null, options.consecutive ?? null, options.freeHand ?? null]);
                    if (options.freeHand === false && game.free_hand_enabled) await client.query(
                        'UPDATE counting_free_hand SET credits=0,generation=generation+1 WHERE game_id=$1', [game.id]);
                    if (Object.hasOwn(options, 'punishmentEffect')) await client.query(
                        'UPDATE counting_game SET punishment_effect=$2 WHERE id=$1', [game.id, options.punishmentEffect]);
                    if (Object.hasOwn(options, 'jailbreakRoleId')) await client.query(
                        'UPDATE counting_game SET jailbreak_role_id=$2 WHERE id=$1', [game.id, options.jailbreakRoleId]);
                    for (const key of ['reward', 'punishment']) {
                        const option = `${key}RoleId`;
                        if (Object.hasOwn(options, option)) await client.query(
                            `UPDATE counting_game SET ${key}_role_id=$2 WHERE id=$1`, [game.id, options[option]]);
                    }
                } else if (action === 'reset') {
                    await client.query('UPDATE counting_game SET current_count=0,run_id=run_id+1,last_author_id=NULL,last_message_id=NULL,version=version+1 WHERE id=$1', [game.id]);
                } else {
                    const state = { pause: 'paused', resume: 'active', retire: 'retired', suspend: 'suspended' }[action];
                    if (!state) throw new Error('Unknown counting action.');
                    await client.query('UPDATE counting_game SET state=$2,version=version+1 WHERE id=$1', [game.id, state]);
                }
            }
            await this.event(client, game, action, actor, null, null, { before: game, options });
            return true;
        });
    }
    async suspendMissing(guildId, field, id) {
        if (!['role_id', 'channel_id'].includes(field)) throw new Error('Invalid target');
        const result = await this.db.query(field === 'role_id'
            ? `SELECT channel_id FROM counting_game g WHERE g.guild_id=$1 AND
                (g.reward_role_id=$2 OR g.punishment_role_id=$2 OR EXISTS
                    (SELECT 1 FROM counting_allowed_role r WHERE r.game_id=g.id AND r.role_id=$2))`
            : `SELECT channel_id FROM counting_game WHERE guild_id=$1 AND channel_id=$2 AND state <> 'retired'`, [guildId, id]);
        for (const row of result.rows) await this.transaction(guildId, row.channel_id, async (client, game) => {
            if (!game) return;
            if (field === 'role_id') {
                if (game.reward_role_id === id || game.punishment_role_id === id) {
                    await client.query(`UPDATE counting_game SET reward_role_id=CASE WHEN reward_role_id=$2 THEN NULL ELSE reward_role_id END,
                        punishment_role_id=CASE WHEN punishment_role_id=$2 THEN NULL ELSE punishment_role_id END,version=version+1 WHERE id=$1`, [game.id, id]);
                    await this.event(client, game, 'effect-role-deleted', null, null, null, { roleId: id });
                }
                if (!rolesOf(game).includes(id)) return;
                await client.query('DELETE FROM counting_allowed_role WHERE game_id=$1 AND role_id=$2', [game.id, id]);
                const state = rolesOf(game).length === 1 && game.state !== 'retired' ? 'suspended' : game.state;
                await client.query('UPDATE counting_game SET state=$2,version=version+1 WHERE id=$1', [game.id, state]);
                await this.event(client, game, 'role-deleted', null, null, null, { roleId: id, state });
            } else if (game.state !== 'retired' && game.channel_id === id) {
                await client.query("UPDATE counting_game SET state='suspended',version=version+1 WHERE id=$1", [game.id]);
                await this.event(client, game, 'suspend', null, null, null, { missing: field, id });
            }
        });
    }

}
module.exports = { CountingDAO, snapshot };
