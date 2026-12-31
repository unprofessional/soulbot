const { SlashCommandBuilder, ChannelType } = require('discord.js');
const ui = require('../../features/counting/ui.js');
const descriptions = {
    help: 'Find your teams, learn to play, or set up a competition.',
    milestones: 'See this team’s next milestone and the announcement schedule.',
    current: 'See the next number and whether it is your turn.',
    settings: 'Read this team’s rules and learn how to change them.',
    status: 'Check whether counting works and how to fix a problem.',
    setup: 'Start a team game here using the default rules; preview before activation.',
    configure: 'Change counting rules; omitted options keep current settings.',
    'set-announcement-channel': 'Choose where a counting team posts announcements.',
    'unset-announcement-channel': 'Send a counting team’s announcements back to its counting channel.',
    'role-add': 'Allow another role to count here (maximum 10); progress stays.',
    'role-remove': 'Remove an allowed role here; keep at least one. Progress stays.',
    'cancel-effects': 'Cancel failed role actions here; completed role changes are not undone.',
    'retry-effects': 'Retry failed role actions here after fixing role permissions.',
    pause: 'Stop counting temporarily while keeping progress.',
    resume: 'Continue a saved game after checking its role and access.',
    reset: 'Preview restarting at 1; best count and lifetime totals stay.',
    retire: 'Preview removing this game from standings; history stays.',
    leaderboard: 'Compare the current counts and records of teams you can read.',
    top: 'See who posted the most accepted numbers in a channel.',
    heckle: 'Spend a free-hand credit to post in another counting channel.',
    'free-hand': 'Check your free-hand credits in this counting channel.',
    ruins: 'See your lifetime ruined counts and next timeout in this server.',
};
const data = new SlashCommandBuilder().setName('counting').setDescription('Find a team, count together, and manage counting games.').setDMPermission(false);
for (const [action, description] of Object.entries(descriptions)) {
    data.addSubcommand(sub => {
        sub.setName(action).setDescription(description);
        if (['setup', 'role-add', 'role-remove'].includes(action)) return sub.addRoleOption(o => o.setName('role').setDescription('Existing role allowed to count here; members must already hold it.').setRequired(true));
        if (['set-announcement-channel', 'unset-announcement-channel'].includes(action)) {
            sub.addChannelOption(o => o.setName('counting-channel').setDescription('Channel with a saved counting game.')
                .addChannelTypes(ChannelType.GuildText).setRequired(true));
            if (action === 'set-announcement-channel') sub.addChannelOption(o => o.setName('announcement-channel')
                .setDescription('Where this team’s announcements should appear.')
                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true));
            return sub;
        }
        if (action === 'heckle') return sub
            .addChannelOption(o => o.setName('channel').setDescription('Rival counting channel.').addChannelTypes(ChannelType.GuildText).setRequired(true))
            .addStringOption(o => o.setName('message').setDescription('Your free-hand message.').setMaxLength(500).setRequired(true));
        if (action === 'free-hand') return sub;
        if (action === 'ruins') return sub.addUserOption(o => o.setName('member').setDescription('Server managers can check another member; default is yourself.'));
        if (action !== 'leaderboard') sub.addChannelOption(o => o.setName('channel').setDescription('Counting text channel; leave empty to use this channel.').addChannelTypes(ChannelType.GuildText));
        if (['help', 'leaderboard', 'top'].includes(action)) sub.addIntegerOption(o => o.setName('page').setDescription(action === 'help' ? 'Your teams page (5 per page); default 1.' : 'Results page (10 per page); default 1.').setMinValue(1).setMaxValue(1000000));
        if (action === 'top') sub.addStringOption(o => o.setName('scope').setDescription('Default: all accepted contributions for the current team history.').addChoices({ name: 'All team history (survives ordinary resets)', value: 'lifetime' }, { name: 'Since the last restart at 1 (current run)', value: 'run' }));
        if (action === 'configure') {
            sub.addBooleanOption(o => o.setName('free-hand').setDescription('Enable earning and receiving heckles. Disabling clears the team’s banks.'));
            sub.addStringOption(o => o.setName('punishment-effect').setDescription('Server-wide effect when an eligible member ruins this count.')
                .addChoices({ name: 'Jailbreak', value: 'jailbreak' }, { name: 'Off', value: 'off' }));
            sub.addRoleOption(o => o.setName('jailbreak-mute-role').setDescription('Optional server mute role that Jailbreak removes.'));
            sub.addBooleanOption(o => o.setName('clear-jailbreak-mute-role').setDescription('True: Jailbreak clears Discord timeouts only.'));
            sub.addBooleanOption(o => o.setName('consecutive').setDescription('True: allow consecutive turns. False: teammates take turns.'));
            sub.addRoleOption(o => o.setName('reward-role').setDescription('Correct count: remove ALL removable roles except sticky roles, then add this role.'));
            sub.addRoleOption(o => o.setName('punishment-role').setDescription('Any counting mistake: remove ALL removable roles except sticky roles, then add this role.'));
            sub.addBooleanOption(o => o.setName('clear-reward').setDescription('True: disable rewards here. Omitted options preserve settings.'));
            sub.addBooleanOption(o => o.setName('clear-punishment').setDescription('True: disable punishments here. Already queued actions still run.'));
        }
        return sub;
    });
}
module.exports = { data, execute: ui.execute };
