jest.mock('../features/counting/views.js', () => ({ buildView: jest.fn() }));
jest.mock('../features/counting/service.js', () => ({
    dao: { get: jest.fn(), list: jest.fn(), manage: jest.fn(), ruinCount: jest.fn(), latestTimeout: jest.fn() }, isAvailable: jest.fn(() => true),
    track: p => p, serial: (_key, fn) => fn(), validateTarget: jest.fn(), connected: () => true,
    getNotices: () => ({ remember: jest.fn(), status: () => '' }),
}));
const { PermissionFlagsBits: P } = require('discord.js');
const service = require('../features/counting/service.js');
const command = require('../commands/utility/counting.js');
const ui = require('../features/counting/ui.js');
const { buildView } = require('../features/counting/views.js');
const { sessions } = require('../features/counting/sessions.js');
const game = { id: '1', guild_id: 'g', channel_id: 'c', role_id: 'r', history_id: '1', run_id: '1', version: '1', current_count: 3, record: 4, state: 'active', last_author_id: 'u', last_message_id: 'm', mistake_policy: 'reject', allow_consecutive: false };
function interaction(action, management = false, opts = {}) {
    const viewer = { id: 'u', permissions: { has: bit => management && bit === P.ManageGuild }, roles: { cache: new Map([['r', {}]]) } };
    const bot = { id: 'bot' };
    const channel = { id: 'c', guildId: 'g', type: 0, send: jest.fn(), permissionsFor: () => ({ has: () => true }) };
    const roles = new Map([['r', { id: 'r' }], ['new-role', { id: 'new-role' }]]);
    const channels = new Map([['c', channel]]);
    const guild = {
        id: 'g', members: { me: bot, fetch: jest.fn(async () => viewer), fetchMe: jest.fn(async () => bot) },
        channels: { fetch: jest.fn(async () => channels) }, roles: { cache: roles, fetch: jest.fn(async id => id ? roles.get(id) : roles) },
    };
    channel.guild = guild;
    return { guildId: 'g', channelId: 'c', channel, user: { id: 'u' }, guild, memberPermissions: viewer.permissions,
        options: { data: [{ name: action, options: Object.entries(opts).map(([name, value]) => ({ name, value })) }],
            getSubcommand: () => action, getUser: name => opts[name] ? { id: opts[name] } : null, getChannel: name => opts[name] || null,
            getRole: name => opts[name] ? { id: opts[name] } : null, getString: name => opts[name] ?? null,
            getBoolean: name => opts[name] ?? null, getInteger: name => opts[name] ?? null },
        reply: jest.fn(), followUp: jest.fn(), deferReply: jest.fn(), deferUpdate: jest.fn(), editReply: jest.fn(),
    };
}
const text = i => i.editReply.mock.calls.at(-1)[0].embeds.map(e => e.description).join('\n');
function control(i, label) {
    return i.editReply.mock.calls.at(-1)[0].components.flatMap(r => r.toJSON().components).find(b => b.label === label)?.custom_id;
}
function click(i, customId) { return { ...i, options: undefined, customId, isButton: () => true, editReply: jest.fn(), reply: jest.fn(), deferUpdate: jest.fn() }; }
beforeEach(() => {
    jest.clearAllMocks(); sessions.items.clear();
    service.isAvailable.mockReturnValue(true);
    service.dao.get.mockResolvedValue({ ...game }); service.dao.list.mockResolvedValue([{ ...game }]);
    service.dao.manage.mockResolvedValue(true);
    buildView.mockResolvedValue({ content: 'Team standings', page: 1, pages: 1 });
});
afterEach(() => jest.restoreAllMocks());
test('setup has exactly one required role option; existing configure options and public reads remain', () => {
    const json = command.data.toJSON();
    expect(json.default_member_permissions).toBeUndefined();
    expect(json.options.find(o => o.name === 'setup').options.map(o => [o.name, o.required])).toEqual([['role', true]]);
    expect(json.options.find(o => o.name === 'configure').options.map(o => o.name)).toEqual(['channel', 'free-hand', 'punishment-effect', 'jailbreak-mute-role', 'clear-jailbreak-mute-role', 'consecutive', 'reward-role', 'punishment-role', 'clear-reward', 'clear-punishment']);
});
test('current, rules, and status answer different questions without mutations', async () => {
    const current = interaction('current'); await command.execute(current);
    expect(text(current)).toContain('Last: **3** · Next: **4**');
    expect(text(current)).toContain('Another teammate must post **4**');
    const settings = interaction('settings'); await command.execute(settings);
    expect(text(settings)).toContain('reset');
    const status = interaction('status'); await command.execute(status);
    expect(text(status)).toContain('Ready to count');
    expect(service.dao.manage).not.toHaveBeenCalled();
});
test('ordinary members and revoked managers cannot reset', async () => {
    for (const i of [interaction('reset'), interaction('reset', true)]) {
        i.guild.members.fetch.mockResolvedValue({ permissions: { has: () => false } });
        await command.execute(i);
        expect(text(i)).toContain('Manage Server');
    }
    expect(service.dao.manage).not.toHaveBeenCalled();
});
test('private explicit channel never reaches game queries', async () => {
    const i = interaction('current'); i.channel.permissionsFor = () => ({ has: () => false });
    await command.execute(i);
    expect(text(i)).toContain('text channel you can view and read');
    expect(service.dao.get).not.toHaveBeenCalled();
});
test('help discovers only readable channels and explains manager preparation without a store', async () => {
    const i = interaction('help');
    const hidden = { ...i.channel, id: 'secret', permissionsFor: () => ({ has: () => false }) };
    i.guild.channels.fetch.mockResolvedValue(new Map([['c', i.channel], ['secret', hidden]]));
    await command.execute(i);
    expect(service.dao.list).toHaveBeenCalledWith('g', ['c']);
    expect(text(i)).toContain('Your counting channels');
    expect(text(i)).toContain('You counted last'); expect(text(i)).not.toContain('secret');
    service.isAvailable.mockReturnValue(false);
    const manager = interaction('help', true); await command.execute(manager);
    expect(text(manager)).toContain('Channel list temporarily unavailable');
    expect(text(manager)).toContain('at least two humans');
    expect(text(manager)).toContain('/counting setup role:');
    expect(text(manager)).not.toContain('No counting channels are available');
});
test('setup previews the invoking channel and confirms fixed defaults once', async () => {
    let current;
    service.dao.get.mockImplementation(async () => current);
    service.dao.manage.mockImplementation(async (_g, _c, _u, _a, options) => { current = { ...game, current_count: 0, record: 0 }; expect(options).toMatchObject({ roleId: 'r', consecutive: false, expected: null }); });
    const i = interaction('setup', true, { role: 'r' }); await command.execute(i);
    expect(text(i)).toContain('Start counting in <#c>'); expect(text(i)).toContain('reset');
    expect(service.dao.manage).not.toHaveBeenCalled();
    const id = control(i, 'Start counting'); const component = click(i, id);
    await ui.handleComponent(component); await ui.handleComponent(click(i, id));
    expect(service.dao.manage).toHaveBeenCalledTimes(1);
    expect(text(component)).toContain('a different teammate posts **2**');
    expect(text(component)).toContain('setup did not assign roles or change permissions');
});
test('removed setup options and unsupported channel contexts give a retry path', async () => {
    const stale = interaction('setup', true, { role: 'r', mistakes: 'reset' }); await command.execute(stale);
    expect(text(stale)).toContain('Open the target text channel');
    const thread = interaction('setup', true, { role: 'r' }); thread.channel.type = 11; await command.execute(thread);
    expect(text(thread)).toContain('Open the text channel'); expect(service.dao.manage).not.toHaveBeenCalled();
});
test('reset preview cancellation and wrong-owner controls cannot change state', async () => {
    const i = interaction('reset', true); await command.execute(i);
    const confirm = control(i, 'Confirm change'); const cancel = control(i, 'Cancel');
    const wrong = click(i, confirm); wrong.user = { id: 'other' }; await ui.handleComponent(wrong);
    expect(wrong.reply).toHaveBeenCalled(); expect(service.dao.manage).not.toHaveBeenCalled();
    await ui.handleComponent(click(i, cancel)); await ui.handleComponent(click(i, confirm));
    expect(service.dao.manage).not.toHaveBeenCalled();
});
test('stale confirmation shows a fresh preview and needs a new click', async () => {
    const i = interaction('reset', true); await command.execute(i);
    service.dao.manage.mockRejectedValueOnce(Object.assign(Error('changed'), { code: 'COUNTING_STALE' }));
    service.dao.get.mockResolvedValue({ ...game, current_count: 77, last_message_id: 'new' });
    const component = click(i, control(i, 'Confirm change')); await ui.handleComponent(component);
    expect(text(component)).toContain('Last: 77'); expect(component.followUp).toHaveBeenCalled();
    expect(control(component, 'Confirm change')).toBeDefined();
});
test('confirmation rechecks manager membership and channel visibility', async () => {
    const i = interaction('reset', true); await command.execute(i);
    i.guild.members.fetch.mockResolvedValue({ permissions: { has: () => false } });
    const component = click(i, control(i, 'Confirm change')); await ui.handleComponent(component);
    expect(text(component)).toContain('Manage Server'); expect(service.dao.manage).not.toHaveBeenCalled();
});
test('configure with no changes is an editor; irrelevant history is explained', async () => {
    const i = interaction('configure', true); await command.execute(i);
    expect(text(i)).toContain('Change rules:'); expect(service.dao.manage).not.toHaveBeenCalled();
    const bad = interaction('configure', true, { history: 'reset' }); await command.execute(bad);
    expect(text(bad)).toContain('Channels are teams now');
});
test('guide publication failure leaves game untouched with a retry path', async () => {
    const i = interaction('settings', true); await command.execute(i);
    i.channel.send.mockRejectedValue(Error('cannot send'));
    const component = click(i, control(i, 'Post channel guide')); await ui.handleComponent(component);
    expect(text(component)).toContain('guide could not be confirmed'); expect(service.dao.manage).not.toHaveBeenCalled();
});
test('ranking navigation reaches the same read builder without exposing mutations', async () => {
    const i = interaction('top'); buildView.mockResolvedValue({ content: 'Contributors', page: 1, pages: 2, scope: 'lifetime', channelId: 'c' });
    await command.execute(i);
    const component = click(i, control(i, 'Next page')); await ui.handleComponent(component);
    expect(buildView.mock.calls.at(-1)[3]).toMatchObject({ page: 2, channelId: 'c' });
    expect(service.dao.manage).not.toHaveBeenCalled();
});

test('discovery has distinct empty/ineligible states, multiple teams and valid page controls', async () => {
    const i = interaction('help');
    service.dao.list.mockResolvedValue([]); await command.execute(i);
    expect(text(i)).toContain('No counting channels are available to you');
    const channels = new Map(); const games = [];
    for (let n = 0; n < 6; n++) {
        const id = `team-${n}`; channels.set(id, { ...i.channel, id, name: id });
        games.push({ ...game, channel_id: id, role_id: n === 0 ? 'new-role' : 'r' });
    }
    i.guild.channels.fetch.mockResolvedValue(channels); service.dao.list.mockResolvedValue(games);
    await command.execute(i);
    expect(text(i)).toContain('new-role'); expect(text(i)).toContain('ask a server manager');
    expect(text(i)).not.toContain('team-5');
    const next = click(i, control(i, 'Next teams')); await ui.handleComponent(next);
    expect(text(next)).toContain('team-5'); expect(text(next)).toContain('Page 2/2');
    const descriptions = next.editReply.mock.calls.at(-1)[0].embeds;
    expect(descriptions.reduce((sum, e) => sum + e.description.length, 0)).toBeLessThan(6000);
});
test('unexpected database errors produce a reference without leaking the database message', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    service.dao.get.mockRejectedValue(Error('secret_db_schema_or_credentials'));
    const i = interaction('current'); await command.execute(i);
    expect(text(i)).toContain('reference'); expect(text(i)).not.toContain('secret_db_schema');
    spy.mockRestore();
});


test('role-add previews eligibility only and refuses duplicates or an eleventh role', async () => {
    const i = interaction('role-add', true, { role: 'new-role' }); await command.execute(i);
    expect(text(i)).toContain('eligibility only'); expect(service.dao.manage).not.toHaveBeenCalled();
    const component = click(i, control(i, 'Confirm change')); await ui.handleComponent(component);
    expect(service.dao.manage).toHaveBeenCalledWith('g', 'c', 'u', 'role-add', expect.objectContaining({ roleId: 'new-role', expected: expect.objectContaining({ role_ids: ['r'] }) }));
    service.dao.manage.mockClear();
    const duplicate = interaction('role-add', true, { role: 'r' }); await command.execute(duplicate);
    expect(text(duplicate)).toContain('already allowed'); expect(service.dao.manage).not.toHaveBeenCalled();
    service.dao.get.mockResolvedValue({ ...game, role_ids: Array.from({ length: 10 }, (_, n) => `r${n}`) });
    const full = interaction('role-add', true, { role: 'new-role' }); await command.execute(full);
    expect(text(full)).toContain('10 roles'); expect(service.dao.manage).not.toHaveBeenCalled();
});
test('role-remove protects the last role and ordinary members cannot edit eligibility', async () => {
    const last = interaction('role-remove', true, { role: 'r' }); await command.execute(last);
    expect(text(last)).toContain('at least one');
    const member = interaction('role-add', false, { role: 'new-role' }); await command.execute(member);
    expect(text(member)).toContain('Manage Server'); expect(service.dao.manage).not.toHaveBeenCalled();
});
test('ten-role discovery stays within Discord embed budget and lists all roles in rules', async () => {
    const i = interaction('help', true); const roles = new Map();
    const ids = Array.from({ length: 10 }, (_, n) => String(1000000000000000000n + BigInt(n)));
    ids.forEach(id => roles.set(id, { id }));
    i.guild.roles.fetch.mockResolvedValue(roles);
    const channels = new Map(); const games = [];
    for (let n = 0; n < 5; n++) { const id = String(2000000000000000000n + BigInt(n)); channels.set(id, { ...i.channel, id }); games.push({ ...game, channel_id: id, role_ids: ids }); }
    i.guild.channels.fetch.mockResolvedValue(channels); service.dao.list.mockResolvedValue(games);
    await command.execute(i);
    const content = i.editReply.mock.calls.at(-1)[0].embeds.map(e => e.description).join('');
    expect(content.length).toBeLessThanOrEqual(6000); expect(content).toContain('more; see Rules');
});

test('effect configuration previews whole-role replacement for rewards and punishments before saving', async () => {
    const i = interaction('configure', true, { 'reward-role': 'new-role', 'punishment-role': 'r' });
    const roles = await i.guild.roles.fetch();
    for (const role of roles.values()) Object.assign(role, { guild: i.guild, position: 1 });
    i.guild.members.me.permissions = { has: () => true };
    i.guild.members.me.roles = { highest: { position: 10 } };
    await command.execute(i);
    expect(text(i)).toContain('Reward: correct count removes ALL removable roles except sticky roles, then adds <@&new-role>');
    expect(text(i)).toContain('Punishment: any counting mistake removes ALL removable roles');
    expect(text(i)).not.toContain('keep existing roles');
    const confirm = i.editReply.mock.calls.at(-1)[0].components[0].toJSON().components[0];
    expect(confirm.style).toBe(4);
    expect(service.dao.manage).not.toHaveBeenCalled();
    await ui.handleComponent(click(i, control(i, 'Confirm change')));
    expect(service.dao.manage).toHaveBeenCalledWith('g', 'c', 'u', 'configure', expect.objectContaining({ rewardRoleId: 'new-role', punishmentRoleId: 'r' }));
});
test('unmanageable effect roles warn with reason and are refused without saving', async () => {
    const i = interaction('configure', true, { 'punishment-role': 'r' });
    const role = await i.guild.roles.fetch('r'); Object.assign(role, { guild: i.guild, managed: true });
    await command.execute(i);
    expect(text(i)).toContain('cannot remove'); expect(text(i)).toContain('integration'); expect(text(i)).toContain('<@&r>');
    expect(service.dao.manage).not.toHaveBeenCalled();
});
test('setup/role-add warn about unremovable eligibility roles without refusing selection', async () => {
    service.dao.get.mockResolvedValue(undefined);
    const i = interaction('setup', true, { role: 'r' });
    const role = await i.guild.roles.fetch('r'); Object.assign(role, { guild: i.guild, position: 20 });
    i.guild.members.me.permissions = { has: () => true }; i.guild.members.me.roles = { highest: { position: 10 } };
    await command.execute(i);
    expect(text(i)).toContain('cannot remove <@&r>'); expect(control(i, 'Start counting')).toBeTruthy();
});
test('explicit clearing and conflicting options are explained without accidental edits', async () => {
    const clear = interaction('configure', true, { 'clear-punishment': true }); await command.execute(clear);
    expect(text(clear)).toContain('Punishment: off');
    await ui.handleComponent(click(clear, control(clear, 'Confirm change')));
    expect(service.dao.manage).toHaveBeenCalledWith('g', 'c', 'u', 'configure', expect.objectContaining({ punishmentRoleId: null }));
    service.dao.manage.mockClear();
    const conflict = interaction('configure', true, { 'clear-reward': true, 'reward-role': 'r' }); await command.execute(conflict);
    expect(text(conflict)).toContain('not both'); expect(service.dao.manage).not.toHaveBeenCalled();
});
test.each(['retry-effects', 'cancel-effects'])('%s requires management permission and explicit confirmation', async action => {
    const denied = interaction(action); await command.execute(denied); expect(text(denied)).toContain('Manage Server');
    const allowed = interaction(action, true); await command.execute(allowed); expect(control(allowed, 'Confirm change')).toBeTruthy();
    expect(service.dao.manage).not.toHaveBeenCalled();
    await ui.handleComponent(click(allowed, control(allowed, 'Confirm change')));
    expect(service.dao.manage).toHaveBeenCalledWith('g', 'c', 'u', action, expect.anything());
});

test('reward-only configuration warns about removing all roles and uses a danger confirmation', async () => {
    const i = interaction('configure', true, { 'reward-role': 'new-role' });
    const role = await i.guild.roles.fetch('new-role'); Object.assign(role, { guild: i.guild, position: 1 });
    i.guild.members.me.permissions = { has: () => true }; i.guild.members.me.roles = { highest: { position: 10 } };
    await command.execute(i);
    expect(text(i)).toContain('correct count removes ALL removable roles except sticky roles, then adds <@&new-role>');
    expect(text(i)).not.toContain('keep existing roles');
    expect(i.editReply.mock.calls.at(-1)[0].components[0].toJSON().components[0].style).toBe(4);
    expect(service.dao.manage).not.toHaveBeenCalled();
});

test('ruins shows personal lifetime tally and next penalty, with manager-only access to other members', async () => {
    service.dao.ruinCount.mockResolvedValue(3);
    service.dao.latestTimeout.mockResolvedValue({ duration_minutes: 20, state: 'done' });
    const own = interaction('ruins');
    await command.execute(own);
    expect(text(own)).toContain('Your lifetime ruins in this server: 3');
    expect(text(own)).toContain('40 minutes timeout');
    const denied = interaction('ruins', false, { member: 'other' });
    await command.execute(denied);
    expect(text(denied)).toContain('Manage Server');
    expect(service.dao.ruinCount).toHaveBeenCalledTimes(1);
    const manager = interaction('ruins', true, { member: 'other' });
    await command.execute(manager);
    expect(service.dao.ruinCount).toHaveBeenLastCalledWith('g', 'other');
});

test('announcement routing uses required native pickers and can be set or unset from another channel', async () => {
    const config = command.data.toJSON().options;
    for (const [action, fields] of [
        ['set-announcement-channel', ['counting-channel', 'announcement-channel']],
        ['unset-announcement-channel', ['counting-channel']],
    ]) {
        expect(config.find(option => option.name === action).options.map(option => [option.name, option.required])).toEqual(fields.map(name => [name, true]));
    }
    const i = interaction('set-announcement-channel', true, {
        'counting-channel': { id: 'c' }, 'announcement-channel': { id: 'news' },
    });
    i.channelId = 'general';
    const channels = await i.guild.channels.fetch();
    channels.set('news', { ...i.channel, id: 'news', type: 5 });
    await command.execute(i);
    expect(service.dao.manage).toHaveBeenCalledWith('g', 'c', 'u', 'set-announcement-channel', { announcementChannelId: 'news' });
    expect(text(i)).toContain('will go to <#news>');
    const unset = interaction('unset-announcement-channel', true, { 'counting-channel': { id: 'c' } });
    unset.channelId = 'general';
    await command.execute(unset);
    expect(service.dao.manage).toHaveBeenLastCalledWith('g', 'c', 'u', 'unset-announcement-channel', {});
});

test('announcement routing rejects non-managers and destinations Soulbot cannot post in', async () => {
    const opts = { 'counting-channel': { id: 'c' }, 'announcement-channel': { id: 'news' } };
    const denied = interaction('set-announcement-channel', false, opts);
    await command.execute(denied);
    expect(text(denied)).toContain('Manage Server');
    const manager = interaction('set-announcement-channel', true, opts);
    const channels = await manager.guild.channels.fetch();
    channels.set('news', { ...manager.channel, id: 'news', permissionsFor: member => ({ has: () => member.id !== 'bot' }) });
    await command.execute(manager);
    expect(text(manager)).toContain('Soulbot needs View Channel and Send Messages');
    expect(service.dao.manage).not.toHaveBeenCalled();
});

test('milestones shows the next magnitude step in a private embed and offers three navigation buttons', async () => {
    service.dao.get.mockResolvedValue({ ...game, current_count: 1000 });
    const i = interaction('milestones');
    await command.execute(i);
    expect(i.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(text(i)).toContain('Next milestone: **2,000**');
    expect(i.editReply.mock.calls.at(-1)[0].components[0].toJSON().components).toHaveLength(3);
    expect(service.dao.manage).not.toHaveBeenCalled();
});
