const { nextMilestone, formatCount } = require('./milestones.js');
const { isAnnouncementChannel, canSendAnnouncement } = require('./announcements.js');
const { handleFreeHand } = require('./free_hand.js');
const { randomBytes } = require('node:crypto');
const { PermissionFlagsBits: P, ChannelType } = require('discord.js');
const service = require('./service.js');
const { refresh, target, canRead } = require('./permissions.js');
const copy = require('./presentation.js');
const { buildView } = require('./views.js');
const { rolesOf, MAX_ROLES } = require('./domain.js');
const { snapshot } = require('../../store/dao/counting.dao.js');
const { sessions, ownerOf, button, row, ButtonStyle } = require('./sessions.js');
const { removalProblem, validateEffects } = require('./role_effects.js');
const { TIMEOUT_RULE, timeoutMinutes, durationLabel } = require('./ruins.js');
const ANNOUNCEMENT_ACTIONS = new Set(['set-announcement-channel', 'unset-announcement-channel']);
const READ = new Set(['help', 'current', 'settings', 'status', 'leaderboard', 'top', 'ruins', 'milestones']);
function userError(message) { return Object.assign(new Error(message), { userFacing: true }); }
function payload(text, components = []) {
    // Embeds keep mobile responses scannable without exceeding Discord's 2,000-character message limit.
    const chunks = []; let current = '';
    for (const line of text.split('\n')) {
        if (current.length + line.length > 3800) { chunks.push({ description: current }); current = ''; }
        current += `${line}\n`;
    }
    if (current) chunks.push({ description: current.trimEnd() });
    return { content: '', embeds: chunks, components, allowedMentions: { parse: [] } };
}
function nav(i, channelId) {
    const links = [['Find teams', 'help'], ['Next number', 'current'], ['Rules', 'settings'], ['Teams', 'leaderboard'], ['Contributors', 'top']];
    return row(...links.filter(([, action]) => channelId || ['help', 'leaderboard'].includes(action)).map(([label, action]) => button(i, label, { action, channelId })));
}
function manager(context) { return context.viewer.permissions.has(P.ManageGuild); }
async function contextFor(i) { return refresh(i.guild, i.user.id); }
async function help(i, params = {}) {
    let context, games, unavailable = false;
    const requested = params.page || 1;
    try {
        context = await contextFor(i);
        if (!service.isAvailable()) throw Error('Counting unavailable');
        const visible = [...context.channels.values()].filter(c => canRead(c, context.viewer, i.guildId)).map(c => c.id);
        games = await service.dao.list(i.guildId, visible);
    } catch (error) { unavailable = true; console.error('[counting] Help discovery unavailable:', error.message); }
    const isManager = context ? manager(context) : Boolean(i.memberPermissions?.has(P.ManageGuild));
    const pages = Math.max(1, Math.ceil((games?.length || 0) / 5));
    const page = Math.min(Math.max(1, requested), pages);
    const selected = games?.slice((page - 1) * 5, page * 5) || [];
    const entries = selected.map(game => {
        const channel = context.channels.get(game.channel_id);
        return `**Team <#${channel.id}>**\nAllowed roles: ${copy.roleLabel(game, context.roles, 3)}\n${copy.participation(game, channel, i.guild, context.roles, context.viewer, service.connected(i.guildId, channel.id))}\n${copy.example('current', channel.id)}`;
    });
    let text = `**Your counting channels**\n${unavailable ? 'Channel list temporarily unavailable. Retry /counting help; managers can check /counting status.' : entries.join('\n\n') || 'No counting channels are available to you. Ask a server manager, or use the setup steps below if you manage this server.'}`;
    if (!unavailable) text += `\n${requested > pages ? `Page ${requested} is unavailable; showing last page. ` : ''}Page ${page}/${pages}.${page < pages ? ` Next: /counting help page:${page + 1}.` : ''}${page > 1 ? ` Previous: /counting help page:${page - 1}.` : ''}`;
    text += '\n\n**How to play**\nCount together: 1, 2, 3… Post only the next number. ✅ means accepted. Your channel’s rules decide whether teammates take turns and that eligible members’ mistakes reset the count to 0. Use /counting current before posting; /counting settings explains active rules. Offline posts may be missed. See /counting milestones for the next milestone.';
    const channelId = params.channelId;
    text += `\n${TIMEOUT_RULE}`;
    if (channelId && context) {
        const game = games?.find(g => g.channel_id === channelId);
        if (game) text += `\n\n**Selected channel: <#${channelId}>**\n${copy.rules(game)}`;
        else if (!canRead(context.channels.get(channelId), context.viewer, i.guildId)) text += '\nThe requested channel is not available to you.';
    }
    if (isManager) text += `\n\n${copy.managerSteps}\nUse /counting set-announcement-channel to route a team’s Jailbreak results to another channel.`;
    const controls = [nav(i, null)];
    if (selected.length) controls.push(row(...selected.map(game => button(i, `Next: #${copy.safe(context.channels.get(game.channel_id).name || game.channel_id)}`.slice(0, 40), { action: 'current', channelId: game.channel_id }))));
    if (!unavailable && pages > 1) controls.push(row(
        button(i, 'Previous teams', { action: 'help', page: page - 1 }, ButtonStyle.Secondary).setDisabled(page <= 1),
        button(i, 'Next teams', { action: 'help', page: page + 1 }).setDisabled(page >= pages),
    ));
    return i.editReply(payload(text, controls));
}
async function read(i, action, params, context) {
    if (action === 'ruins') {
        const memberId = params.memberId || i.user.id;
        if (memberId !== i.user.id && !manager(context)) throw userError('Manage Server is required to check another member’s ruin total.');
        const [count, latest] = await Promise.all([
            service.dao.ruinCount(i.guildId, memberId),
            service.dao.latestTimeout(i.guildId, memberId),
        ]);
        const next = timeoutMinutes(count + 1);
        const label = memberId === i.user.id ? 'Your' : `<@${memberId}>’s`;
        const last = latest ? `\nLast counting timeout: ${durationLabel(latest.duration_minutes)} (${latest.state === 'done' ? 'processed' : latest.state}).` : '';
        return i.editReply(payload(`**${label} lifetime ruins in this server: ${count}**\nNext ruin: ${next ? durationLabel(next) + ' timeout' : 'warning' }.${last}\n${TIMEOUT_RULE}`, [nav(i, null)]));
    }

    const channelId = params.channelId || i.channelId || i.channel?.id;
    if (['leaderboard', 'top'].includes(action)) {
        const view = await buildView(i, context.viewer, action, { ...params, channelId });
        const controls = [nav(i, action === 'top' || params.channelId ? channelId : null)];
        controls.push(row(
            button(i, 'Previous page', { ...params, action, channelId, page: Math.max(1, view.page - 1) }).setDisabled(view.page <= 1 || view.page > view.pages),
            button(i, view.page > view.pages ? 'Last valid page' : 'Next page', { ...params, action, channelId, page: view.page > view.pages ? view.pages : view.page + 1 }).setDisabled(view.page === view.pages),
            ...(action === 'top' ? [button(i, view.scope === 'run' ? 'All team history' : 'Since restart at 1', { action, channelId, page: 1, scope: view.scope === 'run' ? 'lifetime' : 'run' })] : []),
        ));
        return i.editReply(payload(view.content, controls));
    }
    const channel = target(context, i.guildId, channelId);
    const game = await service.dao.get(i.guildId, channel.id);
    if (!game) return i.editReply(payload(`**<#${channel.id}> has no counting game.**\n${manager(context) ? 'Open this channel and run /counting setup role:… after preparing an allowed role and access.' : 'Use /counting help to find a team, or ask a server manager to set one up.'}`, [nav(i, null)]));
    if (action === 'milestones') {
        const next = nextMilestone(game.current_count);
        const destination = context.channels.get(game.announcement_channel_id);
        const route = !game.announcement_channel_id ? 'Announcements appear in this counting channel.'
            : destination?.permissionsFor(context.viewer)?.has(P.ViewChannel) ? `Announcements go to <#${destination.id}>.`
                : 'Announcements have a separate channel.';
        const upcoming = next === null ? 'This count has passed the last supported milestone.'
            : `Next milestone: **${formatCount(next)}** · **${formatCount(next - game.current_count)}** to go.`;
        return i.editReply(payload(`**Milestones for <#${channel.id}>**\n${upcoming}\n${route}\n\nEvery 100 through 1,000, then every 1,000 through 10,000, then every 10,000 through 100,000. Each new power of ten increases the interval tenfold. Milestones repeat when a new run reaches them.`, [row(
            button(i, 'Next number', { action: 'current', channelId: channel.id }),
            button(i, 'Rules', { action: 'settings', channelId: channel.id }),
            button(i, 'Find teams', { action: 'help' }),
        )]));
    }
    let effectStatus = '';
    if (action === 'status' && manager(context) && service.getRoleEffects?.()) {
        try { effectStatus = await service.getRoleEffects().status(game.id); }
        catch { effectStatus = 'Role action status unavailable; retry /counting status.'; }
    }
    if (action === 'status' && manager(context)) {
        if (!i.guild.members.me?.permissions?.has(P.ModerateMembers)) effectStatus += '\nAutomatic counting timeouts need Moderate Members and sufficient role hierarchy.';
        for (const key of ['reward', 'punishment']) {
            const id = game[`${key}_role_id`];
            const problem = id && removalProblem(context.roles.get(id), i.guild);
            if (problem) effectStatus += `\n${key === 'reward' ? 'Reward' : 'Punishment'} unavailable: <@&${id}> — ${problem}. Fix role permissions or clear this setting.`;
        }
    }
    let announcementStatus = '';
    if (['settings', 'status', 'configure'].includes(action)) {
        const destination = context.channels.get(game.announcement_channel_id);
        const visible = destination?.permissionsFor(context.viewer)?.has(P.ViewChannel);
        const line = !game.announcement_channel_id ? 'Announcements appear in this counting channel.'
            : visible ? `Announcements go to <#${destination.id}>.`
                : 'Announcements have a separate channel.';
        const warning = manager(context) && game.announcement_channel_id && !canSendAnnouncement(destination, i.guild)
            ? ' Soulbot cannot post there. Update the channel or use /counting unset-announcement-channel.' : '';
        announcementStatus = `\n${line}${warning}`;
    }
    const controls = [nav(i, channel.id)];
    const actions = [button(i, 'Milestones', { action: 'milestones', channelId: channel.id })];
    if (manager(context) && game.state !== 'retired') actions.push(button(i, 'Post channel guide', { action: 'guide', channelId: channel.id }));
    controls.push(row(...actions));
    return i.editReply(payload(copy.readView(action, game, channel, i.guild, context, service.connected(i.guildId, channel.id), service.getNotices()?.status(i.guildId, channel.id)) + (effectStatus ? `\n${effectStatus}` : '') + announcementStatus, controls));
}
function preview(i, action, channel, game, options, roleId) {
    let description;
    if (action === 'setup') description = `**Start counting in <#${channel.id}> for <@&${roleId}>?**\nStart at **1**. Teammates take turns. Counting mistakes reset the count to 0. Change rules later with /counting configure.\nMembers need that role already; setup does not assign it or change channel access. Only counting posts belong here while active; mistakes stay visible with a ❌.\n${TIMEOUT_RULE}`;
    else if (action === 'cancel-effects') description = '**Cancel failed role actions in this channel?**\nOnly failed actions are cancelled. Already completed role changes are not undone. Later actions for those members can proceed.';
    else if (action === 'retry-effects') description = '**Retry failed role actions in this channel?**\nFix role permissions first. Previously committed actions keep their original destination and removal plan. Later actions for the same member wait until earlier failures are resolved.';
    else if (action === 'reset') description = `**Restart <#${channel.id}> at 1?**\nLast: ${game.current_count}. Best ${game.record} and all accepted contributions for this team history are preserved. The current run and last-turn restriction are cleared.`;
    else if (action === 'retire') description = `**Retire <#${channel.id}>?**\nRemove it from team standings and allow normal chat. Saved progress and contribution history remain. A manager can use ${copy.example('resume', channel.id)} to reactivate it.`;
    else if (action === 'role-add' || action === 'role-remove') description = `**${action === 'role-add' ? 'Allow' : 'Remove'} <@&${options.roleId}> ${action === 'role-add' ? 'in' : 'from'} team <#${channel.id}>?**\nMembers need any one allowed role. The channel keeps its shared count, best, turns, and contributor history; this changes eligibility only. Channel permissions are unchanged.`;
    else description = `**Change rules in <#${channel.id}>?**\n${copy.rules({ ...game, allow_consecutive: options.consecutive ?? game.allow_consecutive, free_hand_enabled: options.freeHand ?? game.free_hand_enabled, punishment_effect: Object.hasOwn(options, 'punishmentEffect') ? options.punishmentEffect : game.punishment_effect, jailbreak_role_id: Object.hasOwn(options, 'jailbreakRoleId') ? options.jailbreakRoleId : game.jailbreak_role_id, reward_role_id: Object.hasOwn(options, 'rewardRoleId') ? options.rewardRoleId : game.reward_role_id, punishment_role_id: Object.hasOwn(options, 'punishmentRoleId') ? options.punishmentRoleId : game.punishment_role_id })}\nOmitted settings stay unchanged.${options.freeHand === false && game.free_hand_enabled ? '\nDisabling free-hand clears everyone’s credits in this team.' : ''}`;

    const group = { used: false };
    const data = { action: 'confirm', managementAction: action, channelId: channel.id, options, expected: snapshot(game), group };
    return i.editReply(payload(`${description}${options.roleWarning ? `\n⚠️ ${options.roleWarning}` : ''}\nConfirm within two minutes or cancel.`, [row(
        button(i, action === 'setup' ? 'Start counting' : 'Confirm change', data, action === 'reset' || action === 'retire' || Boolean(options.punishmentRoleId || options.rewardRoleId || options.punishmentEffect || options.jailbreakRoleId) ? ButtonStyle.Danger : ButtonStyle.Primary),
        button(i, 'Cancel', { action: 'cancel', group }),
    )]));
}
async function validate(guild, channel, roleId) {
    try { await service.validateTarget(guild, channel, roleId); }
    catch (error) {
        if (!error.code) throw userError(error.message);
        throw error;
    }
}
async function roleWarning(guild, roleId) {
    await guild.members.fetchMe({ force: true });
    const role = await guild.roles.fetch(roleId);
    const problem = removalProblem(role, guild);
    return problem ? `Soulbot cannot remove <@&${roleId}> because ${problem}. Counting rewards and punishments cannot strip this role or its access.` : null;
}
async function validateJailbreak(guild, game, options) {
    if (!Object.hasOwn(options, 'punishmentEffect') && !Object.hasOwn(options, 'jailbreakRoleId')) return;
    const effect = Object.hasOwn(options, 'punishmentEffect') ? options.punishmentEffect : game.punishment_effect;
    const roleId = Object.hasOwn(options, 'jailbreakRoleId') ? options.jailbreakRoleId : game.jailbreak_role_id;
    if (!effect) return;
    const bot = await guild.members.fetchMe({ force: true });
    if (!bot.permissions?.has(P.ModerateMembers)) throw userError('Soulbot needs Moderate Members to enable Jailbreak.');
    if (roleId) {
        const problem = removalProblem(await guild.roles.fetch(roleId), guild);
        if (problem) throw userError(`Soulbot cannot remove the Jailbreak mute role because ${problem}.`);
    }
}

async function manage(i, action, params, context) {
    if (!manager(context)) throw userError('You need Manage Server to manage games. Use /counting help to find a team you can play in.');
    const channelId = ['setup', 'role-add', 'role-remove'].includes(action) ? (i.channelId || i.channel?.id) : params.channelId || i.channelId || i.channel?.id;
    if (action === 'setup' && context.channels.get(channelId)?.type !== ChannelType.GuildText) throw userError('Open the text channel you want to use, then run /counting setup role:…');
    const channel = target(context, i.guildId, channelId);
    const game = await service.dao.get(i.guildId, channel.id);
    if (ANNOUNCEMENT_ACTIONS.has(action)) {
        if (!game) throw userError('Choose a channel with a saved counting game.');
        const setting = action === 'set-announcement-channel';
        const destination = context.channels.get(params.announcementChannelId);
        if (setting) {
            if (!isAnnouncementChannel(destination, i.guildId) || !destination.permissionsFor(context.viewer)?.has(P.ViewChannel)) {
                throw userError('Choose a text or announcement channel you can view in this server.');
            }
            if (destination.id === channel.id) throw userError('Choose a separate announcement channel, or unset the destination to post here.');
            if (!canSendAnnouncement(destination, i.guild)) throw userError('Soulbot needs View Channel and Send Messages in the announcement channel.');
        }
        await service.serial(`${i.guildId}:${channel.id}`, () => service.dao.manage(
            i.guildId, channel.id, i.user.id, action, setting ? { announcementChannelId: destination.id } : {},
        ));
        return i.editReply(payload(setting
            ? `Announcements for <#${channel.id}> will go to <#${destination.id}>.`
            : `Announcements for <#${channel.id}> will appear in that counting channel.`, [nav(i, channel.id)]));
    }
    if (action === 'guide') {
        if (!game || game.state === 'retired') throw userError('No active counting game here. Use /counting help to set one up or resume it.');
        // No mutation can be replayed if Discord acknowledges the send but the UI reply fails.
        await service.serial(`${i.guildId}:${channel.id}`, async () => {
            const current = await service.dao.get(i.guildId, channel.id);
            if (!current || current.state === 'retired') throw userError('The game changed. Reopen /counting settings.');
            if (!rolesOf(current).some(id => context.roles.has(id))) throw userError('Add an existing allowed role with /counting role-add before posting the guide.');
            try { await channel.send({ content: copy.guide(current, context.roles), allowedMentions: { parse: [] } }); }
            catch { throw userError('Game is saved; the guide could not be confirmed as posted. Check the channel before retrying Post channel guide from /counting settings.'); }
        });
        return i.editReply(payload(`Guide posted in <#${channel.id}>. Next: have teammates check /counting current.`, [nav(i, channel.id)]));
    }
    const options = params.options || {};
    if (action === 'setup') {
        if (game) return i.editReply(payload(`**<#${channel.id}> already has a ${copy.stateLabel(game.state).toLowerCase()} game.**\nTo add eligible members, run /counting role-add role:… here. Use ${copy.example('configure', channel.id)} to edit rules${game.state !== 'active' ? `, or ${copy.example('resume', channel.id)} to continue` : ''}. Setup never replaces existing progress.`, [nav(i, channel.id)]));
        if (!options.roleId || !context.roles.has(options.roleId)) throw userError('Choose the first existing allowed role. Create it and assign teammates in Discord, then run /counting setup role:… here.');
        await validate(i.guild, channel, options.roleId);
        return preview(i, action, channel, null, { roleId: options.roleId, roleWarning: await roleWarning(i.guild, options.roleId) }, options.roleId);
    }
    if (!game) throw userError('No game here. Open this channel and use /counting setup role:…; /counting help has preparation steps.');
    if (action === 'role-add' || action === 'role-remove') {
        const ids = rolesOf(game);
        if (!options.roleId || !context.roles.has(options.roleId)) throw userError('Choose an existing role; /counting settings lists this channel’s allowed roles.');
        if (action === 'role-add') {
            if (ids.includes(options.roleId)) return i.editReply(payload(`That role is already allowed in <#${channel.id}>. No changes. See /counting settings.`, [nav(i, channel.id)]));
            if (ids.length >= MAX_ROLES) throw userError('This channel already allows 10 roles. Remove one with /counting role-remove before adding another.');
            await validate(i.guild, channel, options.roleId);
        } else {
            if (!ids.includes(options.roleId)) return i.editReply(payload(`That role is not allowed in <#${channel.id}>. No changes. See /counting settings.`, [nav(i, channel.id)]));
            if (ids.filter(id => context.roles.has(id)).length <= 1) throw userError('Keep at least one role. Use /counting role-add for a replacement before removing the last role.');
        }
        return preview(i, action, channel, game, { roleId: options.roleId, roleWarning: action === 'role-add' ? await roleWarning(i.guild, options.roleId) : null });
    }
    if (action === 'configure') {
        const changes = options.consecutive != null || options.freeHand != null || ['rewardRoleId', 'punishmentRoleId', 'punishmentEffect', 'jailbreakRoleId'].some(key => Object.hasOwn(options, key));
        if (!changes) return read(i, 'configure', { channelId }, context);
        await validate(i.guild, channel, rolesOf(game).filter(id => context.roles.has(id))[0]);
        await validateEffects(i.guild, options);
        await validateJailbreak(i.guild, game, options);
        return preview(i, action, channel, game, options);
    }
    if (['reset', 'retire', 'retry-effects', 'cancel-effects'].includes(action)) return preview(i, action, channel, game, {});
    if (action === 'resume') await validate(i.guild, channel, rolesOf(game).filter(id => context.roles.has(id))[0]);
    await service.serial(`${i.guildId}:${channel.id}`, () => service.dao.manage(i.guildId, channel.id, i.user.id, action, action === 'pause' ? {} : { expected: snapshot(game) }));
    const current = await service.dao.get(i.guildId, channel.id);
    service.getNotices()?.remember(current);
    return i.editReply(payload(`**<#${channel.id}> ${action === 'pause' ? 'paused; progress saved' : 'resumed'}.**\n${action === 'pause' ? `Next: ${copy.example('resume', channel.id)} when ready.` : `${copy.rules(current)}\nNext: ${copy.example('current', channel.id)} to check the saved next number and turn.`}`, [nav(i, channel.id)]));
}
async function confirm(i, data, context) {
    if (!manager(context)) throw userError('You need Manage Server to confirm this action.');
    const channel = target(context, i.guildId, data.channelId);
    if (data.managementAction === 'role-remove' && rolesOf(data.expected).filter(id => context.roles.has(id)).length <= 1) throw userError('Keep at least one existing allowed role. Add a replacement before removing this one.');
    if (['setup', 'configure', 'resume', 'role-add'].includes(data.managementAction)) await validate(i.guild, channel, data.options.roleId || rolesOf(data.expected).filter(id => context.roles.has(id))[0]);
    await validateEffects(i.guild, data.options);
    await validateJailbreak(i.guild, data.expected || {}, data.options);
    if (['setup', 'role-add'].includes(data.managementAction)) {
        const warning = await roleWarning(i.guild, data.options.roleId);
        if (warning && warning !== data.options.roleWarning) return preview(i, data.managementAction, channel,
            await service.dao.get(i.guildId, channel.id), { ...data.options, roleWarning: warning }, data.options.roleId);
    }
    try {
        await service.serial(`${i.guildId}:${channel.id}`, () => service.dao.manage(i.guildId, channel.id, i.user.id, data.managementAction, {
            ...data.options, ...(data.managementAction === 'setup' ? { roleId: data.options.roleId, consecutive: false } : {}), expected: data.expected,
        }));
    } catch (error) {
        if (error.code !== 'COUNTING_STALE') throw error;
        const current = await service.dao.get(i.guildId, channel.id);
        if (data.managementAction === 'setup' || !current) throw userError('The game changed; nothing was changed by this confirmation. Reopen /counting settings or run setup again.');
        if (['role-add', 'role-remove'].includes(data.managementAction)) return manage(i, data.managementAction, { channelId: channel.id, options: data.options }, context);
        await preview(i, data.managementAction, channel, current, data.options);
        return i.followUp({ content: 'Progress or rules changed since your preview. Review it and confirm again. For a busy game, pause it first, then rerun the change.', ephemeral: true, allowedMentions: { parse: [] } });
    }
    const game = await service.dao.get(i.guildId, channel.id);
    service.getRoleEffects?.()?.kick();
    service.getNotices()?.remember(game);
    const controls = [nav(i, channel.id)];
    if (game.state !== 'retired') controls.push(row(button(i, 'Post channel guide', { action: 'guide', channelId: channel.id })));
    if (['retry-effects', 'cancel-effects'].includes(data.managementAction)) return i.editReply(payload(
        `**Failed role actions ${data.managementAction === 'retry-effects' ? 'queued for retry' : 'cancelled'} in <#${channel.id}>.**\nAlready completed role changes are not undone. Next: /counting status to check pending actions and retained-role exceptions.`, controls));
    const text = data.managementAction === 'setup'
        ? `**<#${channel.id}> is ready as a channel team.**\nAllowed roles (any one): ${copy.roleLabel(game, context.roles)}\n${game.current_count === 0 ? 'One teammate posts **1**, a different teammate posts **2**.' : `Counting already started. Last: **${game.current_count}**; check /counting current for the next number.`}\n${copy.rules(game)} Change rules later with /counting configure.\nMembers need any one allowed role and send access. Add more here with /counting role-add role:… (maximum 10); setup did not assign roles or change permissions.\nNext: check /counting status and member access, then Post channel guide.`
        : `**<#${channel.id}> updated: ${copy.stateLabel(game.state)}.**\n${data.managementAction === 'retire' ? `History preserved; normal chat is allowed. Next: ${copy.example('resume', channel.id)} to reactivate.` : `${copy.rules(game)}\nAllowed roles (any one): ${copy.roleLabel(game, context.roles)}. Role changes preserve all channel history.\nLast: ${game.current_count} · Next: ${copy.next(game)} · Best: ${game.record}.\nNext: ${copy.example(game.state === 'active' ? 'current' : 'resume', channel.id)} ${game.state === 'active' ? 'before posting' : 'when ready; role edits do not resume a paused/suspended game'}.`}`;
    return i.editReply(payload(text, controls));
}
async function dispatch(i, action, params = {}) {
    if (action === 'help') return help(i, params);
    if (!service.isAvailable()) throw userError('Counting is temporarily unavailable. Your saved progress is not reset. Use /counting help; ask a manager to check bot status.');
    const context = await contextFor(i);
    if (['free-hand', 'heckle'].includes(action)) return handleFreeHand(i, action, params, context, service.dao, service.connected);
    if (READ.has(action)) return read(i, action, params, context);
    if (action === 'confirm') return confirm(i, params, context);
    return manage(i, action, params, context);
}
async function errorReply(i, error, action) {
    const ref = randomBytes(4).toString('hex');
    console.error(`[counting UI ${ref}]`, error);
    let text = error.userFacing ? error.message : `Could not complete this action. Saved progress may have changed; check /counting current before trying again. Ask a manager for help (reference ${ref}).`;
    if (!error.userFacing && READ.has(action)) text = `${['top', 'leaderboard'].includes(action) ? 'Rankings are temporarily unavailable; core counting is separate.' : 'Could not load this view.'} Retry /counting help, or ask a manager for help (reference ${ref}).`;
    if (error.code === 'COUNTING_STALE') text = 'The game changed before this action. Nothing was changed by this request. Run the command again for its latest state.';
    if (error.code === '23505') text = 'That channel already has a counting game; roles can be reused across channels. Use /counting help for visible games; configure or retire the old assignment before creating another.';
    return i.editReply(payload(text, [nav(i, null)]));
}
async function execute(i) {
    if (!i.guildId) return i.reply({ content: 'Use /counting help in a server.', ephemeral: true });
    await i.deferReply({ ephemeral: true });
    let action;
    try {
        action = i.options.getSubcommand();
        const options = {};
        if (['setup', 'role-add', 'role-remove'].includes(action)) {
            const supplied = i.options.data?.[0]?.options || [];
            if (supplied.some(o => o.name !== 'role')) throw userError('Open the target text channel and run /counting setup role:… or /counting role-add role:… (one role option).');
            options.roleId = i.options.getRole('role', true)?.id;
        } else if (action === 'configure') {
            if (i.options.data?.[0]?.options?.some(o => ['role', 'history'].includes(o.name))) throw userError('Channels are teams now. Use /counting role-add or role-remove for eligibility; /counting configure changes rules only. Channel history is preserved.');
            const effect = i.options.getString('punishment-effect');
            if (effect) options.punishmentEffect = effect === 'off' ? null : effect;
            const mute = i.options.getRole('jailbreak-mute-role');
            const clearMute = i.options.getBoolean('clear-jailbreak-mute-role');
            if (mute && clearMute) throw userError('Choose one of jailbreak-mute-role and clear-jailbreak-mute-role.');
            if (mute || clearMute) options.jailbreakRoleId = mute?.id ?? null;
            options.freeHand = i.options.getBoolean('free-hand');
            options.consecutive = i.options.getBoolean('consecutive');
            for (const key of ['reward', 'punishment']) {
                const role = i.options.getRole(`${key}-role`);
                const clear = i.options.getBoolean(`clear-${key}`);
                if (role && clear) throw userError(`Choose ${key}-role or clear-${key}, not both.`);
                if (role || clear) options[`${key}RoleId`] = clear ? null : role.id;
            }
        }
        if (ANNOUNCEMENT_ACTIONS.has(action)) return await dispatch(i, action, {
            channelId: i.options.getChannel('counting-channel', true).id,
            announcementChannelId: action === 'set-announcement-channel' ? i.options.getChannel('announcement-channel', true).id : undefined,
        });
        return await dispatch(i, action, {
            channelId: ['setup', 'role-add', 'role-remove'].includes(action) ? i.channelId || i.channel?.id : i.options.getChannel('channel')?.id,
            page: ['help', 'leaderboard', 'top'].includes(action) ? i.options.getInteger('page') || 1 : 1,
            heckle: action === 'heckle' ? i.options.getString('message', true) : undefined,
            memberId: action === 'ruins' ? i.options.getUser?.('member')?.id : undefined,
            scope: action === 'top' ? i.options.getString('scope') || 'lifetime' : undefined,
            options,
        });
    } catch (error) { return errorReply(i, error, action); }
}
async function handleComponentWork(i) {
    if (!i.isButton?.() || !i.customId?.startsWith('counting:')) return false;
    const claimed = sessions.claim(i.customId, ownerOf(i));
    if (claimed.error) { await i.reply({ content: claimed.error, ephemeral: true }); return true; }
    const { id, item } = claimed;
    const data = item.payload;
    if (data.group?.used) {
        sessions.consume(id); await i.reply({ content: 'This preview has already been used or cancelled. Run the command again.', ephemeral: true }); return true;
    }
    if (data.group) data.group.used = true;
    sessions.consume(id); // Consume before any awaits; failed/ambiguous writes cannot be repeated with the same control.
    await i.deferUpdate();
    try {
        if (data.action === 'cancel') await i.editReply(payload('Cancelled. Nothing changed. Next: /counting help.', [nav(i, null)]));
        else await service.track(dispatch(i, data.action, data));
    } catch (error) { await errorReply(i, error, data.action); }
    return true;
}
function handleComponent(i) {
    if (!i.isButton?.() || !i.customId?.startsWith('counting:')) return Promise.resolve(false);
    return service.track(handleComponentWork(i));
}
module.exports = { execute: i => service.track(execute(i)), handleComponent, dispatch, payload, preview };
