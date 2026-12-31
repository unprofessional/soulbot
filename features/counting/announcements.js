const { ChannelType, PermissionFlagsBits: P } = require('discord.js');

function isAnnouncementChannel(channel, guildId) {
    return channel?.guildId === guildId && [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel?.type);
}

function canSendAnnouncement(channel, guild) {
    return isAnnouncementChannel(channel, guild.id) && Boolean(channel.permissionsFor(guild.members.me)?.has([P.ViewChannel, P.SendMessages]));
}

async function sendCountingAnnouncement(guild, countingChannelId, announcementChannelId, content) {
    if (!guild) return;
    if (announcementChannelId) {
        let destination;
        try {
            destination = await guild.channels.fetch(announcementChannelId, { force: true });
        } catch (error) {
            if (![10003, 50001].includes(error.code)) throw error;
        }
        if (canSendAnnouncement(destination, guild)) {
            return destination.send({
                content: `<#${countingChannelId}> · ${content}`,
                allowedMentions: { parse: [] },
            });
        }
    }
    const channel = await guild.channels.fetch(countingChannelId);
    return channel?.send({ content, allowedMentions: { parse: [] } });
}

module.exports = { isAnnouncementChannel, canSendAnnouncement, sendCountingAnnouncement };
