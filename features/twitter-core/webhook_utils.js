const { withWebhookProxy } = require('../../lib/webhook_proxy.js');
const { TWITTER_RENDER_VERSION } = require('./render_version.js');
// features/twitter-core/webhook_utils.js

const { toFixupx } = require('./fetch_metadata.js');
const { readFile } = require('node:fs/promises');
const { buildDisplayText } = require('./translation_service.js');
const { collectMedia, getXStatusId, stripQueryParams } = require('./utils.js');
const { embedCommunityNote } = require('./canvas_utils.js');
const { registerPendingRenderOwnership } = require('./render_ownership_registry.js');

function normalizeCommunityNotes(communityNotes) {
    if (!communityNotes) return {};
    if (typeof communityNotes === 'string') return { main: communityNotes };
    return typeof communityNotes === 'object' ? communityNotes : {};
}

function buildCommunityNoteEmbeds(message, communityNotes) {
    const notes = normalizeCommunityNotes(communityNotes);
    const embeds = [
        embedCommunityNote(message, notes.main, 'Community Note:'),
        embedCommunityNote(message, notes.qt, 'QT Community Note:'),
    ].filter(Boolean);

    return embeds;
}

function truncateEmbedText(text, maxLength = 4096) {
    const normalized = String(text || '').trim();
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function buildQuoteTweetEmbed(qtMetadata, quoteUrl) {
    if (!qtMetadata || typeof qtMetadata !== 'object') return undefined;

    const displayName = String(qtMetadata.user_name || 'Unknown').trim();
    const screenName = String(qtMetadata.user_screen_name || '').trim();
    const authorName = truncateEmbedText(
        screenName ? `${displayName} (@${screenName})` : displayName,
        256,
    );
    const description = truncateEmbedText(buildDisplayText(qtMetadata));
    const media = collectMedia(qtMetadata);
    const firstMedia = media[0];
    const imageUrl = firstMedia?.thumbnail_url || (firstMedia?.type === 'image' ? firstMedia.url : null);
    const resolvedUrl = quoteUrl || qtMetadata.tweetURL || (
        qtMetadata.tweetID
            ? `https://x.com/${screenName || 'i'}/status/${qtMetadata.tweetID}`
            : undefined
    );

    if (!description && !resolvedUrl) return undefined;

    return {
        color: 0x1d9bf0,
        author: {
            name: authorName || 'Quoted post',
            ...(qtMetadata.user_profile_image_url && { icon_url: qtMetadata.user_profile_image_url }),
        },
        ...(description && { description }),
        ...(resolvedUrl && { url: resolvedUrl }),
        ...(imageUrl && { image: { url: imageUrl } }),
        footer: { text: 'Quoted post on X' },
    };
}

/**
 * Strips query parameters from Twitter/X URLs and wraps in <angle brackets>.
 */
const trimQueryParamsFromTwitXUrl = (content) => {
    const twitterOrXUrlWithQueryParamPattern = /https?:\/\/(?:twitter\.com|x\.com)\/[a-zA-Z0-9_]+\/status\/\d+(?:\?.*)?/g;
    const matches = content.match(twitterOrXUrlWithQueryParamPattern);

    if (!matches || matches.length === 0) return content;

    const strippedUrl = stripQueryParams(matches[0]);
    const cleaned = content.replace(twitterOrXUrlWithQueryParamPattern, strippedUrl);
    return cleaned.replace(/(https:\/\/\S+)/, '<$1>');
};


/**
 * If the incoming message was a Discord "reply", fetch minimal context
 * about the referenced/original message so we can simulate reply text.
 */
async function getReplyMeta(message) {
    const refId = message?.reference?.messageId;
    if (!refId) return null;
    try {
        const refMsg = await message.fetchReference();
        const targetId = refMsg.author?.id ?? null;
        const targetIsWebhook = Boolean(refMsg.webhookId);
        const targetDisplay =
      refMsg.member?.nickname ||
      refMsg.author?.globalName ||
      refMsg.author?.username ||
      'Unknown';
        return {
            url: refMsg.url,
            targetId,
            targetIsWebhook,
            targetDisplay,
        };
    } catch (e) {
        console.warn('getReplyMeta() failed to fetch reference:', e);
        return null;
    }
}

/**
 * Build the visible "reply" header + quoted body since webhooks can’t attach
 * real message references.
 */
function buildSimulatedReplyText(message, modifiedContent, replyMeta) {
    if (!replyMeta) return modifiedContent;

    const replierId = message.author?.id;
    const replierMention = replierId ? `<@${replierId}>` : '**Someone**';

    // If the original was a webhook, don’t @mention (no real user to ping)
    const targetLabel = replyMeta.targetIsWebhook
        ? `**${replyMeta.targetDisplay}**`
        : (replyMeta.targetId ? `<@${replyMeta.targetId}>` : `**${replyMeta.targetDisplay}**`);

    return `${replierMention} replied to ${targetLabel}'s message: ${replyMeta.url}\n` +
         `>>> ${modifiedContent}`;
}

function extractMentionedUserIds(content) {
    if (!content) return [];

    const mentionedUserIds = new Set();
    const mentionPattern = /<@!?(\d+)>/g;

    for (const match of content.matchAll(mentionPattern)) {
        if (match[1]) {
            mentionedUserIds.add(match[1]);
        }
    }

    return Array.from(mentionedUserIds);
}

function buildAllowedMentions(content, replyMeta) {
    const allowedUserIds = new Set(extractMentionedUserIds(content));

    if (replyMeta && !replyMeta.targetIsWebhook && replyMeta.targetId) {
        allowedUserIds.add(replyMeta.targetId);
    }

    return {
        parse: [],
        users: Array.from(allowedUserIds),
    };
}


/**
 * Sends a message through a webhook with optional files and embeds,
 * impersonating the original user. Deletes the original message and webhook afterward.
 */
const sendWebhookProxyMessageInternal = async (
    message,
    content,
    files = [],
    communityNotes,
    originalLink,
    { preferProvidedContent = false, extraEmbeds = [], preserveLinkEmbeds = false, kind, isolated = false } = {}
) => {
    const embeds = [
        ...(Array.isArray(extraEmbeds) ? extraEmbeds : []),
        ...buildCommunityNoteEmbeds(message, communityNotes),
    ].filter(Boolean);

    try {
        await withWebhookProxy({
            channel: message.channel, user: message.author, member: message.member,
            threadId: message.hasThread ? message.thread?.id : undefined,
        }, async ({ webhook, displayName, threadId, send }) => {
            registerPendingRenderOwnership(webhook.id, {
                owningUserId: message.author.id,
                ownerUsername: message.author.username || null,
                ownerGlobalName: message.author.globalName || null,
                ownerDisplayName: displayName || message.author.globalName || message.author.username || null,
                originalMessageId: message.id,
                originalChannelId: message.channel?.id || null,
                originalLink: originalLink || null,
                threadId: threadId || null,
                renderVersion: TWITTER_RENDER_VERSION,
                kind: kind || (preferProvidedContent ? 'message_replacement' : 'twitter_render'),
            });

            const rawContent = preferProvidedContent
                ? (content || message.content || '')
                : (message.content || content || '');
            const modifiedContent = preserveLinkEmbeds ? rawContent : trimQueryParamsFromTwitXUrl(rawContent);

            // If this was a reply, simulate it with a header + quote
            const replyMeta = isolated ? null : await getReplyMeta(message);
            const finalContent = buildSimulatedReplyText(message, modifiedContent, replyMeta);

            // Allow only explicit user mentions already present in the rendered text.
            // This preserves intentional <@user> wakeups while still blocking
            // @everyone/@here and role mentions from being parsed.
            const allowedMentions = isolated ? { parse: [] } : buildAllowedMentions(finalContent, replyMeta);

            const proxy = await send({
                content: finalContent,
                ...(embeds.length && { embeds }),
                files,
                allowedMentions,
            });
            if (isolated) {
                try { await message.delete(); }
                catch (error) {
                    await webhook.deleteMessage(proxy.id, threadId).catch(() => {});
                    throw error;
                }
            }
            if (!isolated) await message.delete().catch(err => console.warn(`Failed to delete source message: ${err}`));
        });
    } catch (error) {
        console.error('>>> sendWebhookProxyMsg error:', error);
        error.originalLink = originalLink;
        throw error;
    }

};

const sendWebhookProxyMsg = async (
    message,
    content,
    files = [],
    communityNotes,
    originalLink,
    options = {},
) => {
    return sendWebhookProxyMessageInternal(
        message,
        content,
        files,
        communityNotes,
        originalLink,
        { ...options, preferProvidedContent: false }
    );
};

// Deliver a usable link replacement with the same ownership and cleanup as a render.
const sendTwitterFallback = async (message, originalLink, communityNotes) => {
    await message.suppressEmbeds?.(true).catch(() => {});
    const fixupLink = toFixupx(originalLink);
    const source = message.content || originalLink;
    const statusId = getXStatusId(originalLink);
    let replaced = false;
    const replacedContent = source.replace(/<?https?:\/\/[^\s<>]+>?/g, match => {
        if (replaced) return match;
        const url = match.replace(/^<|>$/g, '');
        const samePost = statusId
            ? getXStatusId(url) === statusId
            : stripQueryParams(url) === stripQueryParams(originalLink);
        if (samePost) {
            replaced = true;
            return fixupLink;
        }
        return match;
    });
    const content = replaced ? replacedContent : `${source}\n${fixupLink}`;
    return sendWebhookProxyMessageInternal(message, content, [], communityNotes, originalLink, {
        preferProvidedContent: true,
        preserveLinkEmbeds: true,
        kind: 'twitter_render',
    });
};

const sendWebhookReplacementMsg = async (message, content, files = [], options = {}) => {
    return sendWebhookProxyMessageInternal(
        message,
        content,
        files,
        undefined,
        undefined,
        { ...options, preferProvidedContent: true }
    );
};

const sendWebhookReplacementBatch = async (messages, content, files = []) => {
    const list = Array.isArray(messages) ? messages.filter(Boolean) : [];
    if (list.length === 0) {
        throw new Error('sendWebhookReplacementBatch requires at least one message.');
    }

    const anchorMessage = list[0];
    await withWebhookProxy({
        channel: anchorMessage.channel, user: anchorMessage.author, member: anchorMessage.member,
        threadId: anchorMessage.hasThread ? anchorMessage.thread?.id : undefined,
    }, async ({ webhook, displayName, threadId, send }) => {
        registerPendingRenderOwnership(webhook.id, {
            owningUserId: anchorMessage.author.id,
            ownerUsername: anchorMessage.author.username || null,
            ownerGlobalName: anchorMessage.author.globalName || null,
            ownerDisplayName: displayName || anchorMessage.author.globalName || anchorMessage.author.username || null,
            originalMessageId: anchorMessage.id,
            originalChannelId: anchorMessage.channel?.id || null,
            originalLink: null,
            threadId: threadId || null,
            kind: 'message_replacement_batch',
        });

        const modifiedContent = trimQueryParamsFromTwitXUrl(content || '');
        await send({ content: modifiedContent, files, allowedMentions: buildAllowedMentions(modifiedContent) });
        for (const message of list) {
            await message.delete().catch(err => console.warn(`Failed to delete source message: ${err}`));
        }
    });
};

/**
 * Sends a video as a file attachment via webhook proxy, or falls back on failure.
 * (kept here for convenience since other modules import it from webhook_utils)
 */
const sendVideoReply = async (
    message,
    successFilePath,
    originalLink,
    communityNotes,
    quoteTweet,
) => {
    const files = [{
        attachment: await readFile(successFilePath),
        name: 'video.mp4',
    }];

    const quoteEmbed = buildQuoteTweetEmbed(quoteTweet?.metadata, quoteTweet?.url);
    await sendWebhookProxyMsg(
        message,
        'Here’s the Twitter canvas:',
        files,
        communityNotes,
        originalLink,
        { extraEmbeds: quoteEmbed ? [quoteEmbed] : [] },
    );
};

const sendGifReply = async (
    message,
    successFilePath,
    originalLink,
    communityNotes,
    quoteTweet,
) => {
    const files = [{
        attachment: await readFile(successFilePath),
        name: 'twitter.gif',
    }];

    const quoteEmbed = buildQuoteTweetEmbed(quoteTweet?.metadata, quoteTweet?.url);
    await sendWebhookProxyMsg(
        message,
        'Here’s the Twitter canvas:',
        files,
        communityNotes,
        originalLink,
        { extraEmbeds: quoteEmbed ? [quoteEmbed] : [] },
    );
};

/**
 * Sends arbitrary slash-command content through a short-lived webhook using the
 * invoking member's current server identity when available.
 */
const sendInteractionWebhookProxy = async (interaction, content, { files = [], originalLink } = {}) => {
    const { channel, user } = interaction;
    const member = interaction.guild
        ? await interaction.guild.members.fetch(user.id).catch(() => null)
        : null;
    await withWebhookProxy({ channel, user, member }, async ({ webhook, displayName, threadId, send }) => {
        if (originalLink) {
            registerPendingRenderOwnership(webhook.id, {
                owningUserId: user.id,
                ownerUsername: user.username || null,
                ownerGlobalName: user.globalName || null,
                ownerDisplayName: displayName,
                originalMessageId: null,
                originalChannelId: channel.id,
                originalLink,
                threadId: threadId || null,
                kind: 'twitter_render',
                renderVersion: TWITTER_RENDER_VERSION,
            });
        }
        await send({ content, files });
    });
};

module.exports = {
    buildCommunityNoteEmbeds,
    buildQuoteTweetEmbed,
    buildAllowedMentions,
    sendWebhookReplacementBatch,
    sendWebhookReplacementMsg,
    sendWebhookProxyMsg,
    sendTwitterFallback,
    sendVideoReply,
    sendGifReply,
    sendInteractionWebhookProxy,
};
