const { PermissionFlagsBits } = require('discord.js');
const StickyRoleDAO = require('./dao/sticky_role.dao.js');

const stickyRoleDAO = new StickyRoleDAO();

function roleBelongsToGuild(role, guild) {
    return Boolean(role && guild && (role.guild?.id || role.guildId) === guild.id);
}

function isRoleManageableByBot(role, guild) {
    if (!roleBelongsToGuild(role, guild)) return false;
    if (role.id === guild.id || role.managed) return false;

    const highestRole = guild.members?.me?.roles?.highest;
    if (!highestRole) return false;
    const botPermissions = guild.members?.me?.permissions;
    if (botPermissions && !botPermissions.has(PermissionFlagsBits.ManageRoles)) return false;
    if (role.editable === false) return false;

    if (typeof highestRole.comparePositionTo === 'function') {
        return highestRole.comparePositionTo(role) > 0;
    }
    return Number(highestRole.position) > Number(role.position);
}

async function assignStickyRole(guildMember, role) {
    const guild = guildMember.guild;
    if (guildMember.user.bot) return { ok: false, reason: 'bot' };
    if (!isRoleManageableByBot(role, guild)) {
        return { ok: false, reason: 'unmanageable' };
    }

    if (!guildMember.roles.cache.has(role.id)) {
        await guildMember.roles.add(role.id, 'Moderator assigned sticky role');
    }
    const added = await stickyRoleDAO.addAssignment(
        guild.id, guildMember.user.id, role.id
    );
    return { ok: true, added };
}

async function removeStickyRole(guildId, memberId, roleId) {
    return stickyRoleDAO.removeAssignment(
        String(guildId), String(memberId), String(roleId)
    );
}

async function getStickyRoleIds(guildId, memberId) {
    return stickyRoleDAO.getAssignments(String(guildId), String(memberId));
}

async function restoreStickyRoles(guildMember, assignedRoleIds) {
    if (guildMember.user.bot) return [];

    const guild = guildMember.guild;
    const roleIds = assignedRoleIds ?? await getStickyRoleIds(guild.id, guildMember.user.id);
    const restorableRoleIds = roleIds.filter((roleId) => {
        const role = guild.roles.cache.get(roleId);
        return !guildMember.roles.cache.has(roleId) && isRoleManageableByBot(role, guild);
    });

    // Single-role PUTs preserve roles added concurrently by other features.
    for (const roleId of restorableRoleIds) {
        await guildMember.roles.add(roleId, 'Restoring moderator-assigned sticky roles');
    }
    return restorableRoleIds;
}

async function restoreStickyRolesAfterUpdate(oldMember, newMember) {
    if (newMember.user.bot) return [];
    const before = oldMember.roles.cache;
    const after = newMember.roles.cache;
    if (before.size === after.size && [...before.keys()].every(id => after.has(id))) return [];

    const assigned = await getStickyRoleIds(newMember.guild.id, newMember.user.id);
    if (assigned.every(id => after.has(id))) return [];

    // Gateway events may be queued behind later role updates. Use current membership.
    const member = await newMember.guild.members.fetch({ user: newMember.user.id, force: true });
    return restoreStickyRoles(member);
}

module.exports = {
    assignStickyRole,
    getStickyRoleIds,
    isRoleManageableByBot,
    removeStickyRole,
    restoreStickyRoles,
    restoreStickyRolesAfterUpdate,
    roleBelongsToGuild,
};
