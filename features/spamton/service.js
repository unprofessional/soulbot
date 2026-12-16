const { pool } = require('../../store/db/pool.js');
const { shouldAcceptWork, registerDrainHandler } = require('../../app/lifecycle.js');
const { sendWebhookReplacementMsg } = require('../twitter-core/webhook_utils.js');
const { attachmentFingerprint, directMediaLinks } = require('./media.js');

const pending = new Set();
const MAX_PENDING = 12;
const queues = new Map();

async function inspect(message, links) {
    const media = new Map(links.map(link => [`url:${link.key}`, link.type]));
    let uncheckedAttachment = false;
    for (const attachment of message.attachments.values()) {
        const fingerprint = await attachmentFingerprint(attachment).catch(() => null);
        if (fingerprint) media.set(`file:${fingerprint.key}`, fingerprint.type);
        else uncheckedAttachment = true;
    }
    if (!media.size || !shouldAcceptWork()) return false;

    const { rows } = await pool.query(`
        WITH receipt AS (
            INSERT INTO spamton_message (message_id) VALUES ($4)
            ON CONFLICT DO NOTHING RETURNING message_id
        )
        INSERT INTO spamton_server_media AS saved (guild_id, channel_id, user_id, fingerprint, original_message_id)
        SELECT $1, $2, $3, fingerprint, receipt.message_id
        FROM receipt CROSS JOIN unnest($5::text[]) AS media(fingerprint)
        ON CONFLICT (guild_id, user_id, fingerprint)
        DO UPDATE SET times = saved.times + 1
        RETURNING fingerprint, channel_id, original_message_id, times
    `, [message.guildId, message.channelId, message.author.id, message.id, [...media.keys()]]);

    // Leave mixed posts intact so we do not delete new or unchecked media.
    if (uncheckedAttachment || rows.length !== media.size || rows.some(row => Number(row.times) === 1) ||
        message.stickers?.size || message.poll || !message.deletable || !shouldAcceptWork()) return false;
    const notices = rows.map(row => {
        const notice = `This user posted the same ${media.get(row.fingerprint)} ${row.times} times now.`;
        // Readers here may lack access to the original channel or thread.
        return row.channel_id === message.channelId
            ? `${notice} Last: https://discord.com/channels/${message.guildId}/${row.channel_id}/${row.original_message_id}`
            : notice;
    });
    let caption = message.content;
    for (const link of links) caption = caption.replaceAll(link.source, '');
    const content = [caption.trim(), ...notices].filter(Boolean).join('\n');
    if (content.length > 2000) return false;
    await sendWebhookReplacementMsg(message, content, [], {
        kind: 'spamton', isolated: true,
    });
    return true;
}

async function handleSpamton(message) {
    if (!message.guildId || message.author.bot || message.webhookId || !shouldAcceptWork() ||
        !message.member?.roles.cache.some(role => role.name.toLowerCase() === 'spamton')) return false;
    const links = directMediaLinks(message.content);
    if ((!links.length && !message.attachments.size) || pending.size >= MAX_PENDING) return false;

    const key = `${message.guildId}:${message.author.id}`;
    const work = (queues.get(key) || Promise.resolve()).then(() => inspect(message, links)).catch(error => {
        console.error('[spamton] Media check failed:', error.code || error.name);
        return false;
    });
    queues.set(key, work);
    pending.add(work);
    try {
        return await work;
    } finally {
        pending.delete(work);
        if (queues.get(key) === work) queues.delete(key);
    }
}

function registerSpamtonDrain() {
    registerDrainHandler('finish Spamton media checks', () => Promise.allSettled(pending));
}

module.exports = { handleSpamton, registerSpamtonDrain };
