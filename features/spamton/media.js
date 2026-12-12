const { createHash } = require('node:crypto');

const MAX_BYTES = 100 * 1024 * 1024;
const CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const MEDIA_EXTENSIONS = {
    image: /\.(?:avif|gif|jpe?g|png|webp|bmp|tiff?|svg|heic)$/i,
    video: /\.(?:mp4|webm|mov|m4v|mkv|avi|mpeg|mpg|ogv)$/i,
};

function extensionType(path) {
    return Object.keys(MEDIA_EXTENSIONS).find(type => MEDIA_EXTENSIONS[type].test(path));
}

function directMediaLinks(content) {
    const links = [];
    for (const match of content.matchAll(/https?:\/\/[^\s<>]+/gi)) {
        try {
            const url = new URL(match[0]);
            const type = extensionType(url.pathname);
            if (!type) continue;
            url.hash = '';
            links.push({ type, key: createHash('sha256').update(url.href).digest('hex'), source: match[0] });
        } catch {
            // Ignore malformed links.
        }
    }
    return links;
}

async function attachmentFingerprint(attachment, fetchMedia = fetch) {
    const mimeType = attachment.contentType?.split('/')[0];
    const type = ['image', 'video'].includes(mimeType) ? mimeType : extensionType(attachment.name || '');
    if (!type || attachment.size > MAX_BYTES) return null;
    const url = new URL(attachment.url);
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !CDN_HOSTS.has(url.hostname) || !url.pathname.startsWith('/attachments/')) return null;

    const response = await fetchMedia(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
        await response.body?.cancel();
        return null;
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > MAX_BYTES) return null;
        hash.update(chunk);
    }
    return bytes > 0 && bytes === attachment.size ? { type, key: hash.digest('hex') } : null;
}

module.exports = { attachmentFingerprint, directMediaLinks };
