const { sendCountingAnnouncement } = require('./announcements.js');
const StickyRoleDAO = require('../../store/dao/sticky_role.dao.js');
const { removalProblem } = require('./role_effects.js');

async function releaseMute(member, roleId, sticky, reason) {
    const problem = removalProblem(member.guild.roles.cache.get(roleId), member.guild);
    if (problem || !member.manageable) throw Error(problem || 'Soulbot cannot manage this member');
    const { id, guild } = member;
    const wasSticky = await sticky.removeAssignment(guild.id, id, roleId);
    try {
        await member.roles.remove(roleId, reason);
    } catch (error) {
        if (wasSticky) await sticky.addAssignment(guild.id, id, roleId);
        throw error;
    }
}

async function runJailbreak({ db, client, accepting }, action) {
    const claim = await db.query(`
        UPDATE counting_jailbreak_action SET state=CASE
            WHEN $2::timestamptz < NOW()-INTERVAL '2 minutes' THEN 'expired' ELSE 'running' END
        WHERE message_id=$1 AND state='pending' RETURNING state
    `, [action.message_id, action.created_at]);
    if (claim.rows[0]?.state !== 'running') return;

    const reason = `Counting Jailbreak (message ${action.message_id})`;
    const sticky = new StickyRoleDAO(db);
    const released = new Set();
    const failed = new Set();
    let interrupted = false;
    let guild;
    try {
        guild = await client.guilds.fetch(action.guild_id);
        await guild.members.fetchMe({ force: true });
        const members = await guild.members.fetch({ time: 15000 });
        for (const candidate of members.values()) {
            if (!accepting() || !client.isReady()) {
                interrupted = true;
                break;
            }
            if (candidate.id === action.author_id) continue;
            const timeout = candidate.communicationDisabledUntilTimestamp;
            const muted = action.mute_role_id && candidate.roles.cache.has(action.mute_role_id);
            if (!(timeout > Date.now()) && !muted) continue;
            try {
                const member = await guild.members.fetch({ user: candidate.id, force: true });
                if (timeout > Date.now() && member.communicationDisabledUntilTimestamp === timeout) {
                    if (member.moderatable) {
                        try {
                            await member.disableCommunicationUntil(null, reason);
                            released.add(member.id);
                        } catch (error) {
                            failed.add(member.id);
                            console.warn('[counting Jailbreak] Timeout release failed:', member.id, error.message);
                        }
                    } else failed.add(member.id);
                }
                if (muted && member.roles.cache.has(action.mute_role_id)) {
                    await releaseMute(member, action.mute_role_id, sticky, reason);
                    released.add(member.id);
                }
            } catch (error) {
                failed.add(candidate.id);
                console.warn('[counting Jailbreak] Member release failed:', candidate.id, error.message);
            }
        }
    } catch (error) {
        interrupted = true;
        console.error('[counting Jailbreak] Scan failed:', action.message_id, error.message);
    }
    await db.query('UPDATE counting_jailbreak_action SET state=$2,released=$3,failed=$4 WHERE message_id=$1',
        [action.message_id, interrupted ? 'interrupted' : 'done', released.size, failed.size]);
    try {
        const content = `🔓 **Jailbreak${interrupted ? ' interrupted' : ''}!** Released **${released.size}** member(s).${failed.size ? ` **${failed.size}** had a restriction Soulbot could not remove.` : ''}`;
        await sendCountingAnnouncement(guild, action.channel_id, action.announcement_channel_id, content);
    } catch (error) { console.warn('[counting Jailbreak] Announcement failed:', error.message); }
}

module.exports = { runJailbreak };
