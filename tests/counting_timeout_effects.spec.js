const { timeoutMinutes, durationLabel } = require('../features/counting/ruins.js');
const { CountingTimeouts } = require('../features/counting/timeout_effects.js');

test.each([[0, 0], [1, 0], [2, 10], [3, 20], [4, 40], [13, 20480], [14, 40320], [10000, 40320]])(
    'ruin %i sets a timeout of %i minutes', (ruins, minutes) => expect(timeoutMinutes(ruins)).toBe(minutes),
);
test('expresses the Discord timeout ceiling in days', () => expect(durationLabel(40320)).toBe('28 days'));

function fixture() {
    const member = { moderatable: true, communicationDisabledUntilTimestamp: null };
    member.disableCommunicationUntil = jest.fn(async expires => { member.communicationDisabledUntilTimestamp = expires; });
    const guild = { members: { fetchMe: jest.fn(), fetch: jest.fn(async () => member) } };
    const client = { guilds: { fetch: jest.fn(async () => guild) } };
    const db = { query: jest.fn(async () => ({ rows: [{ state: 'pending' }] })) };
    const action = { guild_id: 'g', author_id: 'u', message_id: 'm', ruin_count: '2', duration_minutes: 10,
        expires_at: new Date(Date.now() + 600000), attempts: 0 };
    return { member, client, db, action, worker: new CountingTimeouts({ db, client }) };
}
test('applies the fixed expiry once and preserves longer moderator timeouts', async () => {
    const { member, db, worker, action } = fixture();
    await worker.execute(action);
    expect(member.disableCommunicationUntil).toHaveBeenCalledWith(action.expires_at.getTime(), expect.stringContaining('Counting ruin #2'));
    await worker.execute(action);
    member.communicationDisabledUntilTimestamp += 600000;
    await worker.execute(action);
    expect(member.disableCommunicationUntil).toHaveBeenCalledTimes(1);
    expect(db.query).toHaveBeenLastCalledWith(expect.any(String), ['m', 'done']);
});
test('expired actions never apply a fresh timeout', async () => {
    const { client, db, worker, action } = fixture();
    action.expires_at = new Date(Date.now() - 1000);
    await worker.execute(action);
    expect(client.guilds.fetch).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenLastCalledWith(expect.any(String), ['m', 'expired']);
});
test('unmoderatable members persist a failure for retry without changing Discord', async () => {
    const { member, db, worker, action } = fixture();
    member.moderatable = false;
    await worker.execute(action);
    expect(member.disableCommunicationUntil).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenLastCalledWith(expect.stringContaining('attempts=attempts+1'), ['m', 2, expect.stringContaining('cannot time out')]);
});
