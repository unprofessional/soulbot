const { runJailbreak } = require('./jailbreak.js');
const { durationLabel } = require('./ruins.js');

class CountingTimeouts {
    constructor({ db, client, accepting = () => true, schedule = setTimeout }) {
        Object.assign(this, { db, client, accepting, schedule });
        this.running = null;
        this.timer = null;
        this.stopped = true;
    }
    start() { this.stopped = false; this.kick(); }
    kick() {
        if (this.stopped || !this.accepting() || this.running || !this.client.isReady()) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.running = this.drain().catch(error => console.error('[counting timeouts]', error.message)).finally(() => {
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
    async drain() {
        const { rows } = await this.db.query(`
            SELECT tasks.*,g.guild_id,g.channel_id,g.announcement_channel_id,e.author_id,e.created_at
            FROM (
                SELECT message_id, 'timeout' AS kind, expires_at, ruin_count, duration_minutes, attempts, NULL::text AS mute_role_id
                FROM counting_timeout_action WHERE state='pending' AND next_attempt_at<=NOW()
                UNION ALL
                SELECT message_id, 'jailbreak', NULL, NULL, NULL, NULL, mute_role_id
                FROM counting_jailbreak_action WHERE state='pending'
            ) tasks JOIN counting_event e ON e.message_id=tasks.message_id
            JOIN counting_game g ON g.id=e.game_id
            ORDER BY e.id, tasks.kind LIMIT 20
        `);
        for (const action of rows) {
            if (this.stopped || !this.accepting() || !this.client.isReady()) break;
            if (action.kind === 'jailbreak') await runJailbreak(this, action);
            else await this.execute(action);
        }
    }
    async execute(action) {
        let state;
        try {
            const expires = new Date(action.expires_at).getTime();
            if (expires <= Date.now()) state = 'expired';
            else {
                const guild = await this.client.guilds.fetch(action.guild_id);
                await guild.members.fetchMe({ force: true });
                const member = await guild.members.fetch({ user: action.author_id, force: true });
                if (expires <= Date.now()) state = 'expired';
                else {
                    // A completed or longer moderator timeout satisfies this request.
                    // Never shorten it or extend it again after an uncertain API result.
                    if ((member.communicationDisabledUntilTimestamp || 0) < expires) {
                        if (!member.moderatable) throw Error('Soulbot cannot time out this member (check Moderate Members, administrator status and role hierarchy).');
                        await member.disableCommunicationUntil(expires,
                            `Counting ruin #${action.ruin_count}: ${durationLabel(action.duration_minutes)} (message ${action.message_id})`);
                    }
                    state = 'done';
                }
            }
        } catch (error) {
            const result = await this.db.query(`
                UPDATE counting_timeout_action SET attempts=attempts+1,
                    state=CASE WHEN expires_at<=NOW() THEN 'expired' WHEN attempts>=4 THEN 'failed' ELSE 'pending' END,
                    next_attempt_at=NOW()+($2 * INTERVAL '1 second'),last_error=$3
                WHERE message_id=$1 RETURNING state
            `, [action.message_id, Math.min(300, 2 ** (action.attempts + 1)), String(error.message).slice(0, 500)]);
            const status = result.rows[0]?.state;
            if (status !== 'pending') console.error('[counting timeouts]', status, action.message_id, error.message);
            return;
        }
        await this.db.query('UPDATE counting_timeout_action SET state=$2,attempts=attempts+1,last_error=NULL WHERE message_id=$1',
            [action.message_id, state]);
    }
}

module.exports = { CountingTimeouts };
