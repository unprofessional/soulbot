const { withWebhookProxy } = require('../lib/webhook_proxy.js');

test('uses the explicit thread destination and disables mentions by default', async () => {
    const webhook = { send: jest.fn(async () => 'sent'), delete: jest.fn(async () => {}) };
    const parent = { createWebhook: jest.fn(async () => webhook) };
    const channel = { isThread: () => true, parent, id: 'thread' };
    const user = { username: 'global' };
    const member = { nickname: 'local', displayAvatarURL: () => 'avatar' };
    await expect(withWebhookProxy({ channel, user, member }, ({ send }) => send({ content: 'hi' }))).resolves.toBe('sent');
    expect(webhook.send).toHaveBeenCalledWith({
        content: 'hi', threadId: 'thread', allowedMentions: { parse: [] }, username: 'local', avatarURL: 'avatar',
    });
    expect(webhook.delete).toHaveBeenCalledTimes(1);
});

test('cleans up its own webhook when a caller fails', async () => {
    const webhook = { delete: jest.fn(async () => {}) };
    const channel = { isThread: () => false, createWebhook: jest.fn(async () => webhook) };
    const user = { username: 'name', displayAvatarURL: () => 'avatar' };
    await expect(withWebhookProxy({ channel, user }, () => { throw Error('send failed'); })).rejects.toThrow('send failed');
    expect(webhook.delete).toHaveBeenCalledTimes(1);
});
