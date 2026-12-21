const { PermissionFlagsBits: P } = require('discord.js');
const StickyRoleDAO = require('../../store/dao/sticky_role.dao.js');
const { isRoleManageableByBot, restoreStickyRoles } = require('../../store/sticky_roles.js');

function removalProblem(role, guild) {
    if (!role || (role.guild?.id || role.guildId) !== guild.id) return 'role is missing or belongs to another server';
    if (role.id === guild.id) return '@everyone cannot be removed';
    if (role.managed) return 'an integration manages this role';
    if (!guild.members.me?.permissions?.has(P.ManageRoles)) return 'Soulbot needs Manage Roles';
    if (!isRoleManageableByBot(role, guild)) return 'move Soulbot’s highest role above this role and check role permissions';
    return null;
}
async function validateEffects(guild, options) {
    if (!['rewardRoleId', 'punishmentRoleId'].some(key => options[key])) return;
    await guild.members.fetchMe({ force: true });
    for (const key of ['rewardRoleId', 'punishmentRoleId']) {
        if (!options[key]) continue;
        const role = await guild.roles.fetch(options[key]);
        const problem = removalProblem(role, guild);
        if (problem) throw Object.assign(new Error(`Cannot use <@&${options[key]}>: Soulbot cannot remove that role because ${problem}. Nothing saved.`), { userFacing: true });
    }
}

// A single leader-owned worker handles effects serially. A shared member advisory lock
// also orders transactions from different channels against Discord execution.
class RoleEffects {
    constructor({ db, client, accepting = () => true, schedule = setTimeout }) {
        Object.assign(this, { db, client, accepting, schedule });
        this.running = null; this.timer = null; this.stopped = false;
    }
    start() { this.stopped = false; this.kick(); }
    kick() {
        if (this.stopped || !this.accepting() || this.running || !this.client.isReady()) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.running = this.drain().catch(error => console.error('[counting effects]', error.message)).finally(() => {
            this.running = null;
            if (!this.stopped && this.accepting()) {
                this.timer = this.schedule(() => { this.timer = null; this.kick(); }, 2000);
                this.timer?.unref?.();
            }
        });
    }
    async stop() {
        this.stopped = true;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        await this.running;
    }
    async status(gameId) {
        const result = await this.db.query(`SELECT state,COUNT(*)::int AS n FROM counting_role_action WHERE game_id=$1 GROUP BY state`, [gameId]);
        const recent = await this.db.query(`SELECT kind,state,member_id,last_error,exceptions FROM counting_role_action
            WHERE game_id=$1 AND (state='failed' OR exceptions <> '{}') ORDER BY id DESC LIMIT 3`, [gameId]);
        const counts = Object.fromEntries(result.rows.map(row => [row.state, row.n]));
        return `Role actions: ${counts.pending || 0} pending · ${counts.failed || 0} failed.`
            + (counts.failed ? ' Failed actions block later actions for the same member. Fix permissions, then /counting retry-effects in the failed action’s channel. If the action cannot be completed (e.g. deleted destination), use /counting cancel-effects there to cancel failed actions.' : '')
            + recent.rows.map(row => `\n${row.kind} for <@${row.member_id}> (${row.state}): ${row.last_error || Object.values(row.exceptions).slice(0, 5).map(value => String(value).slice(0, 120)).join('; ') + (Object.keys(row.exceptions).length > 5 ? '; more retained roles in the action audit' : '')}`).join('');
    }
    async drain() {
        const candidates = await this.db.query(`SELECT a.* FROM counting_role_action a
            WHERE a.state='pending' AND a.next_attempt_at<=NOW() AND NOT EXISTS
            (SELECT 1 FROM counting_role_action earlier WHERE earlier.guild_id=a.guild_id AND earlier.member_id=a.member_id
                AND earlier.id<a.id AND earlier.state IN ('pending','failed')) ORDER BY a.id LIMIT 20`);
        for (const action of candidates.rows) {
            if (this.stopped || !this.accepting() || !this.client.isReady()) break;
            await this.execute(action);
        }
    }
    async execute(candidate) {
        const db = await this.db.connect();
        const key = `counting-member:${candidate.guild_id}:${candidate.member_id}`;
        let locked = false;
        try {
            locked = (await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [key])).rows[0].locked;
            if (!locked) return;
            // Recheck after acquiring the member lock (an intake transaction may have committed).
            const action = (await db.query(`SELECT *,next_attempt_at<=NOW() AS due FROM counting_role_action WHERE guild_id=$1 AND member_id=$2
                AND state IN ('pending','failed') ORDER BY id LIMIT 1`, [candidate.guild_id, candidate.member_id])).rows[0];
            if (!action || action.id !== candidate.id || action.state !== 'pending' || !action.due) return;
            if (this.stopped || !this.accepting()) return;
            // All earlier member intents are now visible. Release before any Discord I/O;
            // counting transactions must never wait for slow role API requests.
            await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]);
            locked = false;
            try {
                await db.query('UPDATE counting_role_action SET attempts=attempts+1,updated_at=NOW() WHERE id=$1', [action.id]);
                await this.apply(action, db);
                await db.query('BEGIN');
                await db.query(`INSERT INTO counting_event(game_id,history_id,run_id,version,kind,author_id,detail)
                    SELECT e.game_id,e.history_id,e.run_id,e.version,$2,$3,$4 FROM counting_event e WHERE e.message_id=$1`,
                [action.trigger_message_id, action.kind, action.member_id, JSON.stringify({ action_id: action.id,
                    to_role: action.to_role_id, trigger_message_id: action.trigger_message_id, outcome: action.outcome,
                    progress: action.progress, exceptions: action.exceptions })]);
                await db.query("UPDATE counting_role_action SET state='done',last_error=NULL,updated_at=NOW() WHERE id=$1", [action.id]);
                await db.query('COMMIT');
            } catch (error) {
                await db.query('ROLLBACK');
                await db.query(`UPDATE counting_role_action SET state=CASE WHEN attempts>=5 THEN 'failed' ELSE 'pending' END,
                    last_error=$2,next_attempt_at=NOW()+($3 * INTERVAL '1 second'),updated_at=NOW() WHERE id=$1`,
                [action.id, String(error.message).slice(0, 500), Math.min(300, 2 ** (action.attempts + 1))]);
            }
        } finally {
            let releaseError;
            try { if (locked) await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]); }
            catch (error) { releaseError = error; console.error('[counting effects] Member lock release failed:', error.message); }
            finally { db.release(releaseError); }
        }
    }
    async checkpoint(action, db) {
        await db.query('UPDATE counting_role_action SET progress=$2,exceptions=$3,role_ids=$4,planned=$5,updated_at=NOW() WHERE id=$1',
            [action.id, JSON.stringify(action.progress), JSON.stringify(action.exceptions), action.role_ids, action.planned || false]);
    }
    async apply(action, db) {
        const guild = await this.client.guilds.fetch(action.guild_id);
        await guild.members.fetchMe({ force: true });
        await guild.roles.fetch();
        const member = await guild.members.fetch({ user: action.member_id, force: true });
        if (member.user.bot) throw new Error('Bot members cannot receive counting effects.');
        const destination = await guild.roles.fetch(action.to_role_id);
        const problem = removalProblem(destination, guild);
        if (problem) throw new Error(`Destination role unavailable: ${problem}`);
        const reason = `Counting ${action.kind} in channel ${action.channel_id} (${action.outcome}; message ${action.trigger_message_id})`;
        const stickyDAO = new StickyRoleDAO(db);
        const sticky = new Set(await stickyDAO.getAssignments(action.guild_id, action.member_id));
        const captured = action.planned ? action.role_ids : [...member.roles.cache.keys()].filter(id => id !== guild.id);
        // Strip other roles first: a later refusal must not strand an already-held destination.
        // Normalize old frozen plans too, without expanding their role set or resetting progress.
        const ordered = [...captured.filter(id => id !== action.to_role_id), ...captured.filter(id => id === action.to_role_id)];
        if (!action.planned || ordered.some((id, index) => id !== action.role_ids[index])) {
            action.role_ids = ordered;
            action.planned = true;
            await this.checkpoint(action, db);
        }
        for (const id of action.role_ids) {
            if (action.progress[id] === 'done') continue;
            if (sticky.has(id)) {
                action.progress[id] = 'done';
                await this.checkpoint(action, db);
                continue;
            }
            if (!member.roles.cache.has(id)) { action.progress[id] = 'done'; await this.checkpoint(action, db); continue; }
            const role = guild.roles.cache.get(id);
            const cannotRemove = removalProblem(role, guild);
            if (cannotRemove || action.progress[id] === 'started') {
                // An interrupted API request may already have removed a role later re-granted.
                // Never strip it again on an ambiguous retry; expose the retained exception.
                action.exceptions[id] = `Role ${id} retained: ${cannotRemove || 'previous removal outcome uncertain; manager review needed'}`;
                action.progress[id] = 'done';
                await this.checkpoint(action, db);
                continue;
            }
            action.progress[id] = 'started';
            await this.checkpoint(action, db);
            try { await member.roles.remove(id, reason); }
            catch (error) {
                // A definitive Discord refusal made no mutation; it is safe to retry.
                if (error.status >= 400 && error.status < 500 && error.status !== 429) {
                    delete action.progress[id];
                    await this.checkpoint(action, db);
                }
                throw error;
            }
            action.progress[id] = 'done';
            await this.checkpoint(action, db);
        }
        // Always ensure-add: the destination may have been held and removed above.
        await member.roles.add(action.to_role_id, reason);
        if (sticky.size) {
            const current = await guild.members.fetch({ user: action.member_id, force: true });
            await restoreStickyRoles(current, await stickyDAO.getAssignments(action.guild_id, action.member_id));
        }
    }
}
module.exports = { RoleEffects, removalProblem, validateEffects };
