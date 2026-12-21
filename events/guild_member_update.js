// events/guild_member_update.js

const { Events } = require('discord.js');
const {
    memberIsControlled,
    getMemberRecord,
    nickNameIsAlreadySet,
} = require('../store/members.js');
const { restoreStickyRolesAfterUpdate } = require('../store/sticky_roles.js');
const { guildIsSupported } = require('../store/guilds.js');

const initializeGuildMemberUpdate = (client) => {
    client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
        try {
            await restoreStickyRolesAfterUpdate(oldMember, newMember);
        } catch (error) {
            console.error('[sticky-roles] Failed to restore roles after member update:', error);
        }

        const guildId = oldMember.guild.id;

        // Hard-coded channel for logging (dev server #general)
        const channel = client.channels.cache.get('1170400835763707946');

        if (!(await guildIsSupported(guildId))) {
            console.log('🚫 Unsupported guild. Ignoring GuildMemberUpdate event.');
            channel?.send('Server is not in the supported list. Ignoring...');
            return;
        }

        console.log('📣 GuildMemberUpdate event fired in supported guild.');

        // Handle nickname changes
        if (oldMember.nickname !== newMember.nickname) {
            const oldNick = oldMember.nickname || oldMember.user.username;
            const newNick = newMember.nickname || newMember.user.username;

            console.log('📝 Nickname change detected.');
            channel?.send(`\`${oldMember.user.username}\` changed nickname from **${oldNick}** to **${newNick}**.`);

            if (!(await memberIsControlled(oldMember.id))) {
                console.log('🛑 Member not controlled. Ignoring nickname enforcement.');
                return;
            }

            const record = await getMemberRecord(oldMember.id);
            const nicknamePrefix = record?.prefix;

            if (!nicknamePrefix) {
                console.warn('⚠️ No prefix found for controlled member. Skipping nickname update.');
                return;
            }

            if (nickNameIsAlreadySet(newNick, nicknamePrefix)) {
                console.log('✅ Nickname already set with prefix. Skipping.');
                return;
            }

            const replacement = `[${nicknamePrefix}] ${newNick}`.substring(0, 31);

            try {
                const member = client.guilds.cache.get(guildId)?.members.cache.get(oldMember.id);
                await member?.setNickname(replacement);
                console.log(`✏️ Updated nickname to: ${replacement}`);
            } catch (err) {
                console.error('❌ Failed to set nickname:', err);
                channel?.send('There was a problem trying to set the nickname for this user.');
            }
        }

        // Handle role changes with side-by-side old → new output
        const oldRoleNames = oldMember.roles.cache
            .filter(r => r.id !== oldMember.guild.id) // exclude @everyone
            .map(r => r.name)
            .sort();

        const newRoleNames = newMember.roles.cache
            .filter(r => r.id !== newMember.guild.id) // exclude @everyone
            .map(r => r.name)
            .sort();

        // Only send if the roles actually changed
        if (oldRoleNames.join(',') !== newRoleNames.join(',')) {
            console.log(`🎭 Roles changed for ${newMember.user.username}`);
            console.log(`   Old: ${oldRoleNames.join(', ') || '(none)'}`);
            console.log(`   New: ${newRoleNames.join(', ') || '(none)'}`);

            channel?.send(
                `\`${newMember.user.username}\` changed roles from **${oldRoleNames.join(', ') || '(none)'}** to **${newRoleNames.join(', ') || '(none)'}**.`
            );
        }
        
    });

    return client;
};

module.exports = { initializeGuildMemberUpdate };
