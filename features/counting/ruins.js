// A ruin is a recorded user submission that actually reset the run. Older
// reset events predate the explicit flag; management resets have no message ID.
const RUIN_EVENT = "e.message_id IS NOT NULL AND e.author_id IS NOT NULL AND (e.kind='reset' OR e.detail @> '{\"ruined\":true}')";
const MAX_TIMEOUT_MINUTES = 28 * 24 * 60;
const TIMEOUT_RULE = 'Server-wide lifetime ruins: first ruin is a warning, second is a 10-minute server timeout, and every later ruin doubles the timeout (maximum 28 days). Check /counting ruins.';

function timeoutMinutes(ruins) {
    if (ruins < 2) return 0;
    return Math.min(MAX_TIMEOUT_MINUTES, 10 * 2 ** Math.min(ruins - 2, 12));
}

function durationLabel(minutes) {
    const parts = [];
    for (const [size, unit] of [[1440, 'day'], [60, 'hour'], [1, 'minute']]) {
        const amount = Math.floor(minutes / size);
        if (amount) parts.push(`${amount} ${unit}${amount === 1 ? '' : 's'}`);
        minutes %= size;
    }
    return parts.join(' ');
}

function ruinNotice(ruins, minutes) {
    const total = `Lifetime ruins in this server: **${ruins}**.`;
    if (!minutes) return `${total} Warning: the next ruin is a 10-minute timeout. Later ruins double it (max 28 days).`;
    return `${total} Server timeout queued: **${durationLabel(minutes)}**. Next ruin: **${durationLabel(timeoutMinutes(ruins + 1))}** (max 28 days).`;
}

module.exports = { RUIN_EVENT, TIMEOUT_RULE, timeoutMinutes, durationLabel, ruinNotice };
