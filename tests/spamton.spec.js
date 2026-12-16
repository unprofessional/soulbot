jest.mock('../store/db/pool.js', () => ({ pool: { query: jest.fn() } }));
jest.mock('../features/twitter-core/webhook_utils.js', () => ({ sendWebhookReplacementMsg: jest.fn() }));
const { pool } = require('../store/db/pool.js');
const { sendWebhookReplacementMsg } = require('../features/twitter-core/webhook_utils.js');
const { handleSpamton } = require('../features/spamton/service.js');
const { attachmentFingerprint } = require('../features/spamton/media.js');

beforeEach(() => jest.clearAllMocks());

test('same attachment bytes hash identically and arbitrary attachment hosts are never fetched', async () => {
    const fetchMedia = jest.fn(async () => new Response('abc'));
    const attachment = { name: 'a.mp4', size: 3, url: 'https://cdn.discordapp.com/attachments/1/2/a.mp4' };
    const first = await attachmentFingerprint(attachment, fetchMedia);
    const second = await attachmentFingerprint({ ...attachment, url: attachment.url + '?sig=123' }, fetchMedia);
    expect(first).toEqual(second);
    expect(first.key).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    await expect(attachmentFingerprint({ ...attachment, url: 'https://example.test/attachments/a.mp4' }, fetchMedia)).resolves.toBeNull();
    expect(fetchMedia).toHaveBeenCalledTimes(2);
});

test.each([['2', ' Last: https://discord.com/channels/1/2/3'], ['8', '']])(
    'a server duplicate from channel %s includes the original link only in the same channel', async (originalChannel, link) => {
        const message = {
            guildId: '1', channelId: '2', id: '4', author: { id: '5' },
            member: { roles: { cache: [{ name: 'spamton' }] } },
            content: 'https://example.test/movie.MP4?file=1', attachments: new Map(), deletable: true,
        };
        pool.query.mockImplementation(async (sql, args) => {
            expect(sql).toContain('ON CONFLICT (guild_id, user_id, fingerprint)');
            return { rows: [{ fingerprint: args[4][0], channel_id: originalChannel, original_message_id: '3', times: '2' }] };
        });
        expect(await handleSpamton(message)).toBe(true);
        expect(sendWebhookReplacementMsg).toHaveBeenCalledWith(message,
            `This user posted the same video 2 times now.${link}`,
            [], expect.objectContaining({ isolated: true }));
        expect(await handleSpamton({ ...message, member: null })).toBe(false);
        expect(pool.query).toHaveBeenCalledTimes(1);
    });
