const { createCanvas } = require('canvas');
const { drawDescriptionLines } = require('../features/twitter-core/canvas/misc_draw.js');
const { drawAuthorName } = require('../features/twitter-core/canvas/verified_badge.js');
const { textWidth } = require('../features/twitter-core/canvas/emoji_text.js');

function hasColor(ctx) {
    const { data } = ctx.getImageData(0, 0, 400, 80);
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] && (data[i] !== data[i + 1] || data[i + 1] !== data[i + 2])) return true;
    }
    return false;
}

test.each([
    ['God bless our troops 🫡', (ctx, text) => drawDescriptionLines(ctx, [text], 5, 55)],
    ['🎅🏻 HO-HO-HO-Ping 🎅', (ctx, text) => drawAuthorName(ctx, { authorUsername: text }, 5, 55, 390)],
])('renders color emoji in %s', (text, draw) => {
    const ctx = createCanvas(400, 80).getContext('2d');
    ctx.font = 'bold 24px sans-serif';
    ctx.fillStyle = 'white';
    draw(ctx, text);
    expect(hasColor(ctx)).toBe(true);
    expect(textWidth(ctx, '1234567890')).toBe(ctx.measureText('1234567890').width);
});
