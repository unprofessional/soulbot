const { Image } = require('canvas');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const index = require('../../../fonts/truetype/noto/NotoColorEmoji.index.json');

const segmenter = new Intl.Segmenter();
const emojiPresentation = /\p{Emoji_Presentation}|\uFE0F|\u20E3/u;
const images = new Map();
let font;

function bitmap(segment) {
    if (!emojiPresentation.test(segment) || segment.includes('\uFE0E')) return null;
    const key = segment.replaceAll('\uFE0F', '');
    if (!Object.hasOwn(index, key)) return null;
    if (!images.has(key)) {
        font ??= readFileSync(path.join(__dirname, '../../../fonts/truetype/noto/NotoColorEmoji.ttf'));
        const image = new Image();
        image.src = font.subarray(...index[key]);
        if (images.size >= 256) images.delete(images.keys().next().value);
        images.set(key, image);
    }
    return images.get(key);
}

function* graphemes(text) {
    for (const { segment } of segmenter.segment(text)) yield segment;
}

function layout(ctx, text, x = 0, y = 0, draw = false) {
    const start = x;
    if (!emojiPresentation.test(text)) {
        if (draw) return ctx.fillText(text, x, y);
        return ctx.measureText(text).width;
    }
    const size = Number(/([\d.]+)px/.exec(ctx.font)?.[1]) || 24;
    let plain = '';
    function flush() {
        if (!plain) return;
        if (draw) ctx.fillText(plain, x, y);
        x += ctx.measureText(plain).width;
        plain = '';
    }

    for (const segment of graphemes(text)) {
        const image = bitmap(segment);
        if (!image?.width) {
            plain += segment;
            continue;
        }
        flush();
        const scale = size / 109;
        if (draw) {
            const top = ctx.textBaseline === 'top' ? y : y - size * 0.92;
            ctx.drawImage(image, x, top, image.width * scale, image.height * scale);
        }
        x += image.width * scale;
    }
    flush();
    return x - start;
}

const textWidth = (ctx, text) => layout(ctx, text);
const drawText = (ctx, text, x, y) => layout(ctx, text, x, y, true);
module.exports = { textWidth, drawText, graphemes };
