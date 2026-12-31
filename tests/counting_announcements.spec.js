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

test.each([10003, 50001, 50013])('falls back when Discord rejects the destination send with %i', async code => {
    const fallback = jest.fn();
    const destination = {
        guildId: 'g', type: 5, permissionsFor: () => ({ has: () => true }),
        send: jest.fn().mockRejectedValue(Object.assign(Error('Destination unavailable'), { code })),
    };
    const fetch = jest.fn().mockResolvedValueOnce(destination).mockResolvedValueOnce({ send: fallback });
    await sendCountingAnnouncement({ id: 'g', members: { me: {} }, channels: { fetch } }, 'source', 'news', 'Jailbreak!');
    expect(fallback).toHaveBeenCalledWith({ content: 'Jailbreak!', allowedMentions: { parse: [] } });
});

test('an ambiguous send failure does not post a second announcement', async () => {
    const error = Error('Connection lost');
    const fetch = jest.fn().mockResolvedValue({
        guildId: 'g', type: 0, permissionsFor: () => ({ has: () => true }),
        send: jest.fn().mockRejectedValue(error),
    });
    await expect(sendCountingAnnouncement({ id: 'g', members: { me: {} }, channels: { fetch } }, 'source', 'news', 'Jailbreak!')).rejects.toBe(error);
    expect(fetch).toHaveBeenCalledTimes(1);
});

test('a mirrored ruin never sends a second copy to the counting channel', async () => {
    const fetch = jest.fn().mockRejectedValue(Object.assign(Error('Unknown Channel'), { code: 10003 }));
    await sendCountingAnnouncement({ id: 'g', channels: { fetch } }, 'source', 'deleted', 'Ruin', { fallback: false });
    expect(fetch).toHaveBeenCalledTimes(1);
});
