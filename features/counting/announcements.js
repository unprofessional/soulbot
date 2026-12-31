const { ChannelType, PermissionFlagsBits: P } = require('discord.js');

function isAnnouncementChannel(channel, guildId) {
    return channel?.guildId === guildId && [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel?.type);
}

function canSendAnnouncement(channel, guild) {
    return isAnnouncementChannel(channel, guild.id) && Boolean(channel.permissionsFor(guild.members.me)?.has([P.ViewChannel, P.SendMessages]));
}

async function sendCountingAnnouncement(guild, countingChannelId, announcementChannelId, content, { fallback = true } = {}) {
    if (!guild) return;
    if (announcementChannelId) {
        try {
            const destination = await guild.channels.fetch(announcementChannelId, { force: true });
            if (canSendAnnouncement(destination, guild)) {
                return await destination.send({
                    content: `<#${countingChannelId}> · ${content}`,
                    allowedMentions: { parse: [] },
                });
            }
        } catch (error) {
            // Discord explicitly rejected delivery. Ambiguous failures must not post twice.
            if (![10003, 50001, 50013].includes(error.code)) throw error;
        }
    }
    if (!fallback) return;
    const channel = await guild.channels.fetch(countingChannelId);
    return channel?.send({ content, allowedMentions: { parse: [] } });
}

module.exports = { isAnnouncementChannel, canSendAnnouncement, sendCountingAnnouncement };
