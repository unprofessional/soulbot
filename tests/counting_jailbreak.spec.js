const { CountingTimeouts } = require('../features/counting/timeout_effects.js');

test('Jailbreak frees other current timeouts before the triggering member receives theirs', async () => {
    const future = Date.now() + 600000;
    const calls = [];
    const member = (id, expires) => ({
        id, communicationDisabledUntilTimestamp: expires, moderatable: true,
        roles: { cache: new Map() },
        disableCommunicationUntil: jest.fn(async until => calls.push([id, until])),
    });
    const offender = member('offender', null);
    const manual = member('manual', future);
    const changed = member('changed', future);
    const members = new Map([[offender.id, offender], [manual.id, manual], [changed.id, changed]]);
    const send = jest.fn(async () => {});
    const guild = {
        members: {
            fetchMe: jest.fn(),
            fetch: jest.fn(async ({ user }) => user === changed.id
                ? { ...changed, communicationDisabledUntilTimestamp: future + 1000 }
                : user ? members.get(user) : members),
        },
        channels: { fetch: jest.fn(async () => ({ send })) },
    };
    const job = { message_id: 'ruin', guild_id: 'g', channel_id: 'c', author_id: offender.id, created_at: new Date() };
    const db = { query: jest.fn()
        .mockResolvedValueOnce({ rows: [
            { ...job, kind: 'jailbreak' },
            { ...job, kind: 'timeout', expires_at: new Date(future), ruin_count: 2, duration_minutes: 10 },
        ] })
        .mockResolvedValueOnce({ rows: [{ state: 'running' }] })
        .mockResolvedValue({ rows: [] }) };
    const client = { isReady: () => true, guilds: { fetch: jest.fn(async () => guild) } };
    const worker = new CountingTimeouts({ db, client });
    worker.stopped = false;
    await worker.drain();
    expect(calls).toEqual([['manual', null], ['offender', future]]);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('Released **1**') }));
    expect(db.query).toHaveBeenCalledWith(expect.any(String), ['ruin', 'done', 1, 0]);
});
