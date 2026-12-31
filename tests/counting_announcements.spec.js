const { sendCountingAnnouncement } = require('../features/counting/announcements.js');

test('posts to the configured announcement channel and identifies the source without pinging', async () => {
    const send = jest.fn();
    const guild = { id: 'g', members: { me: {} }, channels: { fetch: jest.fn(async () => ({
        guildId: 'g', type: 5, permissionsFor: () => ({ has: () => true }), send,
    })) } };
    await sendCountingAnnouncement(guild, 'source', 'news', 'Jailbreak!');
    expect(guild.channels.fetch).toHaveBeenCalledWith('news', { force: true });
    expect(send).toHaveBeenCalledWith({ content: '<#source> · Jailbreak!', allowedMentions: { parse: [] } });
});

test('a deleted destination falls back to the counting channel', async () => {
    const send = jest.fn();
    const fetch = jest.fn().mockRejectedValueOnce(Object.assign(Error('Unknown Channel'), { code: 10003 }))
        .mockResolvedValueOnce({ send });
    await sendCountingAnnouncement({ channels: { fetch } }, 'source', 'deleted', 'Jailbreak!');
    expect(fetch).toHaveBeenLastCalledWith('source');
    expect(send).toHaveBeenCalledWith({ content: 'Jailbreak!', allowedMentions: { parse: [] } });
});
