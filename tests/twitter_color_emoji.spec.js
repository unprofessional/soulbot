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

test('the video overlay draws the saluting face in color', async () => {
    const { mkdtemp, rm } = require('node:fs/promises');
    const { tmpdir } = require('node:os');
    const { join } = require('node:path');
    const { loadImage } = require('canvas');
    const { createTwitterVideoCanvas } = require('../features/twitter-video/twitter_video_canvas.js');
    const folder = await mkdtemp(join(tmpdir(), 'soulbot-video-emoji-'));
    try {
        const output = join(folder, 'overlay.png');
        await createTwitterVideoCanvas({
            user_name: 'Test author',
            user_screen_name: 'test',
            text: 'God bless our troops 🫡',
            _canvasOutputPath: output,
        });
        const overlay = await loadImage(output);
        const ctx = createCanvas(400, 80).getContext('2d');
        ctx.drawImage(overlay, 0, -75);
        expect(hasColor(ctx)).toBe(true);
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
});
