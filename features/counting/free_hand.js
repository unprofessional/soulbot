const { MessageFlags, PermissionFlagsBits: P } = require('discord.js');
const { withWebhookProxy } = require('../../lib/webhook_proxy.js');
const { target } = require('./permissions.js');

async function handleFreeHand(i, action, params, context, dao, connected) {
    const source = target(context, i.guildId, i.channelId);
    const game = await dao.get(i.guildId, source.id);
    const reply = content => i.editReply({ content, allowedMentions: { parse: [] } });
    if (!game?.free_hand_enabled) return reply('Free-hand is off in this channel.');
    if (action === 'free-hand') {
        const credits = await dao.freeHandBalance(game.id, i.user.id);
        return reply(`Free-hand credits here: **${credits}**. Each correct count earns one. Ruining the count clears your bank here. Use /counting heckle to spend one in another opted-in counting channel.`);
    }
    const rival = target(context, i.guildId, params.channelId);
    if (rival.id === source.id) return reply('Choose a different counting channel.');
    const { viewer } = context;
    const roleIds = [...viewer.roles.cache.keys()];
    if (viewer.isCommunicationDisabled() || !source.permissionsFor(viewer)?.has(P.SendMessages)) {
        return reply('You need permission to send in your home channel to use a free-hand credit.');
    }
    if (await dao.hasDesignatedMuteRole(i.guildId, roleIds)) return reply('Muted members cannot spend free-hand credits.');
    if (!connected(i.guildId, source.id) || !connected(i.guildId, rival.id)) return reply('Counting is reconnecting. Try again shortly.');
    if (!rival.permissionsFor(i.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.ManageWebhooks])) {
        return reply('Soulbot needs View Channel, Send Messages, and Manage Webhooks in the rival channel.');
    }
    const message = params.heckle.trim();
    if (!message || message.length > 500) return reply('Enter a heckle between 1 and 500 characters.');
    const reservation = await dao.reserveFreeHand(i.guildId, source.id, rival.id, i.user.id, roleIds);
    if (!reservation) return reply('You need a free-hand credit and an active rival channel with free-hand enabled.');
    let sendStarted = false;
    try {
        await withWebhookProxy({ channel: rival, user: i.user, member: viewer }, ({ send }) => {
            sendStarted = true;
            return send({ content: `**Free-hand heckle**\n${message}`, flags: MessageFlags.SuppressEmbeds });
        });
    } catch (error) {
        if (!sendStarted || (error.status >= 400 && error.status < 500)) {
            await dao.refundFreeHand(reservation, i.user.id);
            return reply('Discord rejected the heckle. Your credit was returned unless your bank was cleared in the meantime.');
        }
        console.error('[counting free-hand] Delivery could not be confirmed:', error.message);
        return reply('Discord did not confirm delivery. Check the rival channel. The credit was used to prevent duplicate posts.');
    }
    return reply(`Heckle posted in <#${rival.id}>. Check /counting free-hand for your balance.`);
}

module.exports = { handleFreeHand };
