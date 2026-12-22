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
            SELECT a.*,g.guild_id,g.channel_id,e.author_id
            FROM counting_timeout_action a JOIN counting_event e ON e.message_id=a.message_id
            JOIN counting_game g ON g.id=e.game_id
            WHERE a.state='pending' AND a.next_attempt_at<=NOW()
            ORDER BY e.id LIMIT 20
        `);
        for (const action of rows) {
            if (this.stopped || !this.accepting() || !this.client.isReady()) break;
            await this.execute(action);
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
