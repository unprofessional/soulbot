const formatCount = count => count.toLocaleString('en-US');

function nextMilestone(count) {
    for (let step = 100; step <= Number.MAX_SAFE_INTEGER; step *= 10) {
        if (count < step * 10) {
            const next = (Math.floor(count / step) + 1) * step;
            return Number.isSafeInteger(next) ? next : null;
        }
    }
    return null;
}

module.exports = { nextMilestone, formatCount };
