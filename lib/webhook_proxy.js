function webhookDestination(channel, threadId) {
    if (!channel) throw new Error('Webhook destination unavailable.');
    const isThread = channel.isThread();
    const parent = isThread ? channel.parent : channel;
    if (!parent) throw new Error('Unable to resolve parent channel for webhook send.');
    return { parent, threadId: threadId || (isThread ? channel.id : undefined) };
}

async function withWebhookProxy({ channel, user, member, threadId }, operation) {
    const destination = webhookDestination(channel, threadId);
    const displayName = member?.nickname || user.globalName || user.username;
    const avatarURL = member?.displayAvatarURL?.({ dynamic: true }) || user.displayAvatarURL({ dynamic: true });
    const webhook = await destination.parent.createWebhook({ name: displayName, avatar: avatarURL });
    try {
        return await operation({
            webhook, displayName, threadId: destination.threadId,
            send: payload => webhook.send({
                allowedMentions: { parse: [] },
                ...payload,
                username: displayName,
                avatarURL,
                ...(destination.threadId && { threadId: destination.threadId }),
            }),
        });
    } finally {
        await webhook.delete().catch(error => console.warn('Failed to delete proxy webhook:', error));
    }
}

module.exports = { withWebhookProxy };
