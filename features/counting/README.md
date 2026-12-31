# Counting games — guided UX (Phases 1–3; channel teams)

Use `/counting help` in any server channel. Members get their readable teams, whether they can count, and buttons to open the next-number view. Managers also get the preparation checklist. The basic instructions remain available when game data cannot be loaded; help says when its channel list is unavailable.

## Set up a competition

1. Each counting channel is a team. Choose existing roles such as squad and mod, or create/assign roles in Discord. At least two humans across the allowed roles are needed for default take-turn play.
2. Prepare a dedicated normal text channel for each team. Grant participating roles View Channel, Read Message History, and Send Messages. Configure team-only access yourself if desired; other overrides can grant access. Test as ordinary members, since owners/administrators bypass restrictions.
3. Give Soulbot those same three channel permissions. Add Reactions enables ✅ and ❌. Give Soulbot Moderate Members and a role above the members it needs to time out. Setup itself does not assign roles or edit channel permissions.
4. **Enter the target channel** and run `/counting setup role:@RedTeam`, selecting the real role in the option picker. Role is the only setup option. Review the defaults and confirm Start counting within two minutes. For more eligible roles, run `/counting role-add role:@mod` in that same channel and confirm. Repeat for up to ten roles total. Another channel may allow the same roles.
5. Check `/counting status`, check ordinary-member access, and explicitly choose Post channel guide. One teammate posts 1 and a different teammate posts 2. Use `/counting leaderboard` to compare teams.

Defaults: start at 1; teammates take turns; eligible members’ counting mistakes reset the count to 0. Use `/counting configure` later to change rules. One game per guild/channel is supported; roles can participate in any number of channels. A retired channel keeps its game record; configure/resume it rather than running setup again.

## Play and understand the rules

- `/counting current`: saved last/next number and whether it is your turn.
- `/counting settings`: this channel's actual rules, including what mistakes do.
- `/counting ruins [member]`: lifetime ruined-count total across the server, the next penalty, and the latest recorded timeout status. Members can see their own tally; checking another member requires Manage Server.
- `/counting status`: whether it is working. Managers also see named missing permissions and repair steps; bot readiness does not verify member access/team isolation.
- `/counting leaderboard [page]`: non-retired teams ranked by current count, with best counts and readable game state.
- `/counting top [channel] [scope] [page]`: accepted contributions for the current team history (default `lifetime`) or since the last restart at 1 (`run`). A bot restart does not restart a run.

Read views are private and have navigation buttons; commands still work without buttons. Choose an optional channel on read/management commands to inspect another readable game. Setup always uses the invoking channel. Buttons expire after two minutes or a bot restart; reopen help/the command to get fresh controls.

Only canonical positive decimal integers through 9007199254740991 count (surrounding whitespace is allowed). Text, images, expressions, bots, and webhooks do not count. Wrong numbers, bad formatting (including attachments), and forbidden consecutive turns by eligible members reset progress to 0, even when the previous count was 0. Missing team membership and count-limit rejection do not reset progress. Ruining posts remain visible with ❌; Soulbot tags the offender and explains their lifetime tally and timeout consequences. Edited/deleted accepted messages keep their recorded contribution; visible restoration is not implemented yet. A member holding any one allowed role can play for that channel. Multiple matching roles never grant extra credit or turns.

Rankings use 10 entries per page and shared competition places (1, 1, 3). Equal totals have stable ID ordering; results are live, so progress can move entries between requests. Only channels with View Channel and Read Message History participate in your results, including ranks/page totals. Role, member, and channel permissions are refreshed on reads and button actions. Unavailable contributors keep their totals and display an ID label. Read-view mentions never ping anyone.

## Manager controls

Manage Server is required at execution and again on confirmation. Preparation may require additional Discord permissions; ask an administrator if you cannot create roles/channels.

- `/counting configure` without changes shows the rules/editor. Set `consecutive:true` to allow back-to-back turns. Omitted settings stay unchanged. A preview explains supplied changes.
- `/counting role-add role:…` and `/counting role-remove role:…`, inside the target channel, edit its eligibility list with a confirmation. Maximum ten distinct roles; add a replacement before removing the last role. Counts, best, turns, runs, and contributor history always stay intact. Repeated adds/removing an unlisted role are harmless.
- Configure changes rules only. Old configure role/history options are retired; use the role commands. A channel stays the same team regardless of who is eligible.
- `/counting pause` preserves progress; `/counting resume` checks prerequisites and continues.
- `/counting reset` previews starting at 1, preserving the best count and lifetime totals while clearing current-run totals and the previous contributor restriction.
- `/counting retire` previews removal from standings and restoration of normal chat, with history preserved. Resume reactivates the game.

Reset, retire, allowed-role/rule changes, and new setup need confirmation. Cancel/expired previews change nothing. A confirmation compares the displayed game/history/run/configuration/allowed-role/count/last-entry state under the same database lock as counting. Changed data requires a new preview/confirmation; pause a busy game first if needed. Duplicate clicks cannot replay the action. Restart safely expires pending previews.

Post channel guide is a separate explicit manager action available after setup and in the rules/status views. It publishes static rules, not a soon-stale next number. Regenerate it after rule changes; its posting date and the settings command identify the authoritative current rules. It never auto-pins. Failed guide publication does not undo the game; inspect the channel before retrying an uncertain send.

## Downtime and recovery

Each non-retired counting channel still gets one graceful offline/restart warning. **Startup and reconnect recovery are silent**: Soulbot revalidates channels/roles, recovers state, resets offline cutoffs, and unblocks intake without posting a “Back online” announcement.

Gap numbers are still dropped, never replayed into the count. A recent human number attempt older than the latest cutoff receives a targeted reply when saved state is readable:

> Not counted — that was posted while the bot was offline. The next number is **43**.

The reply never pings, adds a checkmark, deletes the post, or changes count/turn/history. The ledger is checked first so an already-processed message—including an accepted entry from an old run/history—never gets a false offline rejection. Replies are deduplicated in-process and use a stable Discord nonce across restarts. They are best effort, limited to messages and recovery cutoffs within the last 15 minutes; old chat, non-numbers, attachments, bots, and webhooks get no offline reply. A bounded 5,000-message guard skips additional feedback rather than evicting live dedup claims under saturation. Discord nonce retention is bounded, so this is not a durable exactly-once delivery guarantee across restarts.

Saved-state checks run under the counting/recovery queue; reply delivery runs outside that queue with a timeout. A slow or failed reply cannot hold the recovery gate, advance the counter, or invent a next number. The next number is a fresh saved snapshot, and other teammates may advance it before delivery.

The first observed genuine number attempt during a counting outage attempts a channel warning immediately, including the next number when it can be read safely. Repeated warnings are suppressed per outage, with at most one reminder per minute; failed sends have at most three attempts. Uncertain database acknowledgements say acceptance could not be confirmed, rather than claiming the count failed. Check current before trying again. Manager status exposes failed notices; a verified recovery resets warning suppression.

Notices are best effort. A crash or broken Discord connection cannot send an advance warning. Inaccessible configuration at startup can prevent discovery of channels to notify. Recovery scan/sends have bounded retries and deadlines; optional notice failure never resets or indefinitely blocks counting. Timed-out Discord sends can be ambiguous; nonces help deduplicate retries, but do not provide durable exactly-once delivery. A delayed notice is a saved snapshot, so check current before posting. Shutdown notice work has a five-second budget after counting drains, before Discord/database cleanup.

## Persistence and operation

`store/db/tables/counting.sql` initializes additively before counting commands are registered. Existing games need no setup rerun or reset. The Phase 3 migration seeds their original role into `counting_allowed_role`, preserves every game/event/history/run ID and score, and removes the old role ownership column/index. Migration runs only after acquiring the leader lock, when the prior leader has drained, before command registration/login. Keep a backup before production upgrade; a pre-migration binary cannot safely run against the new schema. PostgreSQL transactions/advisory locks serialize submissions and manager writes; unique message IDs deduplicate accepted entries and mistakes. Feedback is best effort after commit. The application leader lock remains responsible for single-leader operation; slash/component/counting work drains before channel shutdown notices and database cleanup.

The optional `counting_views.sql` index initializes separately; failure disables rankings, not count acceptance. Views read accepted ledger entries directly with one statement per response; no aggregate backfill is needed. Ordinary resets clear run totals but preserve lifetime totals; eligibility edits never change channel history. Previously archived histories stay archived.

Retired games use normal message processing. Paused/suspended games explain numeric attempts without deleting them; other chat retains normal logging/transformations. Active counting messages bypass unrelated transformations and generic message logging; the counting ledger retains accepted number, author/message IDs, and audited administrative actions. A deleted allowed role is pruned without stopping a game that has another eligible role. Losing the final role or channel suspends counting; add a replacement role and resume explicitly. Discord access is still configured manually.

Text/image input options are deferred as an optional post-production enhancement; pure numbers remain the production behavior. Restoration, goals/pins, competitive milestone rewards, and live topic/pinned status displays remain later work.

## Verification and Discord usability gate

Run counting tests and changed-file lint. Opt-in integration requires `COUNTING_TEST_DATABASE_URL` pointing only to a **disposable database**: the suite drops its counting tables. Without it, the opt-in PostgreSQL tests are skipped. Never use the application database.

Before release, have a manager and members who have not read this document test:

1. Start without prepared roles/channels. Find help, create two teams, assign two teammates each, set team/bot access, enter each channel, preview/confirm role-only setup, and publish guides. Repeat with existing resources and missing creation permissions.
2. As a member in another channel, discover readable teams, identify missing roles/access versus waiting for a teammate, navigate to current/rules, and post the announced next number. Test bad formatting and both mistake/turn rules.
3. Cancel and expire management previews. Count/reset/edit allowed roles during a preview and prove stale confirmations cannot overwrite unexpected progress. Try another user's controls and revoke permissions before confirming.
4. Verify squad-only and mod-only members share one sequence, a dual-role member cannot take two turns, outsiders cannot count, and the same role can play in another channel. Compare team/contributor rankings, switch periods, browse page 2 and an invalid page, and check empty/deleted-role/departed-member cases. Hide a channel and deny history; it must not affect discovery, ranks, totals, or navigation.
5. Pause/resume/reset/retire and edit allowed roles; verify what is preserved. Repeated buttons do not repeat writes; guide failure preserves the game.
6. Restart while both channels count: warnings precede disconnect, startup/reconnect is silent, and recent offline numbers get one non-pinging next-number reply without credit. Repeat with permission loss, failed/uncertain notice delivery, reconnect, and recovery of one shard without blocking another.
7. Inspect narrow/mobile layouts. Identify and resolve misunderstandings before closing Phase 2.5's usability gate.

Automated checks do not replace this live Discord gate.


## Optional role rewards and punishments

In each counting channel, managers can use `/counting configure reward-role:@Role punishment-role:@Role` and confirm the preview. Either option can be used alone. Both rewards and punishments remove **all removable roles except assigned sticky roles**, including unrelated/moderation roles, then add their configured destination role. A correct count triggers the reward; any counting mistake triggers punishment. Already holding the destination does not skip removal of other roles. There are no hard-coded channel or role IDs.

Every user mistake triggers punishment when configured: wrong numbers, text/images/invalid format, counting twice against take-turn rules, lacking eligibility, and count-limit rejection. Bot/webhook posts, duplicate events, offline drops, inactive games, and processing failures do not trigger punishment. Wrong numbers, invalid formats, and turn violations by eligible members reset the count to 0. The offending message stays visible with ❌, and the bot replies tagging the author. Ineligible posts cannot reset the run. Accepted contribution credit is unaffected by role changes.

Use `clear-reward:true` or `clear-punishment:true` to disable future actions; omitted options preserve settings. Soulbot warns immediately about unremovable role selections and refuses unmanageable effect destinations. Allowed-role setup/add can still proceed after a warning. @everyone, integration-managed roles, and roles Soulbot cannot manage are retained and reported. This feature does not edit channel overwrites or moderator sticky-role assignment records. Assigned sticky roles survive counting changes and missing assignments are restored when possible.

Role actions commit atomically with counting events, then run in a leader-owned background worker after Discord readiness. No role write holds the counting queue. Live role/membership reads finish before borrowing a transaction connection or acquiring database locks. Under the channel lock, intake rechecks game identity/state/allowed roles and refreshes changed eligibility outside locks (up to three attempts); evaluation always uses current count/rules. Same-member ordering locks cover only the short ledger/outbox commit. Actions for the same member execute in committed order across channels. Failed actions retry up to five times with backoff; later actions for that member wait. `/counting status` shows backlog/failures/retained-role exceptions. Fix permissions and use `/counting retry-effects`, or `/counting cancel-effects` to cancel failed actions that cannot be completed. Both require Manage Server and confirmation. Clearing settings never rewrites committed action destinations; cancellation never restores roles already removed.

At first execution, each reward or punishment captures current roles (including earlier queued rewards), freezes its removal set with an already-held destination last, and checkpoints each removal, so retries do not wipe newly granted roles. If interrupted between a Discord request and its checkpoint, a still-present role is retained and flagged for manual review rather than removed again. Counts are never undone by role API failures. New nullable settings default to off; the outbox and schema changes are repeatable at boot. Take and verify a database backup before production rollout.

### Discord smoke test

Use a designated test member holding disposable counting and unrelated roles below Soulbot's highest role. Configure a reward and verify a correct number receives ✅, removes all removable non-sticky roles, then adds the reward role. Repeat with a member who already holds the reward role; other removable roles must still be removed. Configure punishment, then separately test wrong numbers, text/attachments, consecutive turns when forbidden, and an ineligible member who can send: each should remove all removable non-sticky roles and add punishment. Reassign test roles as needed between cases. Check immutable roles are retained with an accurate status exception. Confirm counts follow the reset rules and contributor history survives. Verify disabled effects, configuration warnings, permission-loss retry/cancellation, and recovery after restart. Do not perform destructive smoke tests on ordinary members.

Reward replacement update: no schema migration or setup rerun is needed. Existing reward settings and unfinished reward actions use remove-then-add after this code is deployed. Completed rewards are not replayed. The same retained-role exceptions and durable retry protections apply to both effects.


## Lifetime ruins and automatic timeouts

Each member has one lifetime ruin tally per server across all counting channels, including retired games and previous runs. A ruin is an eligible member's recorded submission that resets the count to 0. Historical user-triggered resets with a message ID and newer events explicitly flagged as ruins contribute to the tally. Older rejected mistakes that did not reset the count, manual manager resets, ineligible posts, count-limit rejections, duplicate deliveries, offline drops and role-action audit events do not contribute.

| Lifetime ruins | Automatic server timeout |
| ---: | --- |
| 1 | Warning |
| 2 | 10 minutes |
| 3 | 20 minutes |
| 4 | 40 minutes |
| 5 | 80 minutes |
| 6 onward | Doubles again each time, capped at 28 days |

The timeout applies throughout the server. The tagged ruin reply shows the total, the queued timeout if applicable, and the next penalty. The rules in help, settings and newly posted channel guides explain the schedule. Managers should repost existing guides after updating. Members can check their own total via `/counting ruins`; managers can select another member. Resets, role changes and bot restarts preserve lifetime ruins.

Existing history establishes the starting tally. The additive migration creates the timeout action table and indexes; it does not enqueue punishments for historical offenses. The next new ruin uses the full tally, which may already exceed the warning or 10-minute threshold.

Timeouts require Moderate Members and Discord role hierarchy permitting Soulbot to moderate the member. Owners and administrators cannot be timed out by Soulbot. Timeouts operate independently of optional counting role effects, and both can apply to the same mistake. Timeout failures leave the saved count and ruin tally intact.

The ledger remains the source of truth. A per-member transaction lock serializes ruins across channels, and the timeout request is committed with the triggering event. The leader-owned worker applies the fixed expiration recorded at the time of the ruin, retries failures up to five attempts with backoff, and skips expired requests. A retry cannot extend the original deadline. An existing equal or longer moderator timeout satisfies the action; a shorter one may be raised to the queued expiration. The latest action status is available in `/counting ruins` (processed, pending, failed or expired); a processed action records fulfillment at execution time, rather than the member's current Discord timeout state.

### Discord timeout smoke test

Use a designated test member with zero lifetime ruins, below Soulbot's highest role, in a test guild or disposable counting channels. Confirm Moderate Members is granted. Check `/counting ruins member:@TestMember` as a manager.

1. Post an incorrect number as the test member. Confirm the post stays with ❌, the tagged reply shows one ruin and warns of a 10-minute penalty, and the saved count resets to 0.
2. Repeat in either counting channel. Confirm two lifetime ruins, a queued 10-minute timeout, and the applied server timeout in Discord.
3. Clear or wait out the test timeout, then ruin the count again. Confirm three lifetime ruins and a 20-minute timeout. Check that the next penalty is 40 minutes in `/counting ruins`.
4. Verify an ordinary member cannot inspect another member's tally. Inspect help/settings and repost the guide to verify the rules.
5. In the test guild, verify an unmoderatable member still accrues ruins, the run resets, and an unapplied timeout reaches a failed or expired state. Verify a longer existing moderator timeout is preserved and optional configured role effects continue to work.

Live Discord moderation verification is required before releasing this behavior to members.

## Free-hand heckles

Managers can turn on `/counting configure free-hand:true` in each participating channel. Both home and rival channels must opt in. Give Soulbot Manage Webhooks in channels that receive heckles. Existing games start with this setting off and earn credits only for new correct counts after enabling it.

Each accepted count earns its author one credit in that channel. Use `/counting free-hand` there to see your bank, or `/counting heckle channel:#rival message:…` to spend one. You need a current home counting role, home send access, and read access to the rival channel. A Discord timeout blocks spending. The proxy uses your server name and avatar, labels the post **Free-hand heckle**, suppresses mentions and link embeds, and cannot change the count.

A ruin clears your bank for that team. Disabling the setting clears that team's banks. Confirmed delivery failures return the credit unless the bank was cleared in the meantime. If Discord leaves delivery uncertain, the reservation stays spent to prevent duplicate posts.

To test, opt in two disposable counting channels. Post a correct number, check the balance, then spend it on a numeric heckle directed at the rival. Verify the rival count stays put and that another spend fails. Earn a fresh credit, ruin your home count, and confirm its balance returns to zero.

## Jailbreak punishment effect

A manager can set `/counting configure punishment-effect:Jailbreak` in a counting channel. An eligible member's ruin triggers server-wide amnesty, including manual Discord timeouts. Set the optional `jailbreak-mute-role:@Muted` in the same command to also release that role, including its sticky assignments. Soulbot needs Moderate Members. Removing the designated role requires Manage Roles and sufficient hierarchy. Use `clear-jailbreak-mute-role:true` for timeouts only, or `punishment-effect:Off` to disable new Jailbreaks.

Jailbreak queues with the ruin in PostgreSQL. A single leader-owned worker processes it ahead of the timeout for the same ruin. It excludes the triggering member so their normal punishment still applies. It does not change ruin tallies, bans or kicks. The channel announcement reports members released and members with restrictions Soulbot could not remove.

The worker scans current guild membership. It rechecks a timeout against its scan before clearing it. Discord does not provide an atomic compare-and-clear operation. An action older than two minutes is skipped, and a started action interrupted by a restart is recorded as interrupted without replaying the amnesty. The worker records failures when it lacks permission or cannot remove a restriction.

In a test server, manually time out a test member and give another the configured mute role. Ruin the count as a third member who has at least one ruin. Verify the first two are freed, the triggering member receives their normal timeout, and the report matches. Repeat with an unmanageable role/member and verify the result is reported without blocking the offender's timeout.

## Announcement channels

From any server channel, a manager with Manage Server can run `/counting set-announcement-channel counting-channel:#uptown announcement-channel:#counting-news`. Both options use Discord's searchable channel picker. Pick a saved counting game as the source and a separate text or announcement channel that you can view and Soulbot can post in. Multiple teams can share a destination. Check a team's destination in `/counting settings` or `/counting status`.

This setting routes milestone announcements and Jailbreak results. A ruined count also gets a copy there after Soulbot attempts the tagged reply in the counting channel. The copy names the member without pinging and shows the count before the reset. Outage notices stay in the counting channel. Run `/counting unset-announcement-channel counting-channel:#uptown` to post milestone and Jailbreak announcements in the counting channel and disable mirrored ruins. If the configured destination becomes inaccessible, milestones and Jailbreak fall back to the counting channel.

To test in Discord, set a route from a third channel. Verify the counting team's settings show the destination, then trigger Jailbreak in a test guild and check that its result goes to the destination while the ruin reply stays with the count. Unset the route and verify the next result goes back to the counting channel.


## Milestone announcements

Run `/counting milestones` in the counting channel or select one with `channel:`. The private embed shows the next milestone, the distance to it and where it will be announced. The Milestones button in the team views opens the same screen. The schedule is fixed.

| Interval | Announced counts |
| --- | --- |
| 100 | 100, 200, …, 1,000 |
| 1,000 | 2,000, 3,000, …, 10,000 |
| 10,000 | 20,000, 30,000, …, 100,000 |

Each power of ten increases the interval tenfold. Reaching a number in a new run can announce it again. The announcement comes from the accepted counting event, so duplicate deliveries, edits, and moderator resets do not announce. Announcements are best effort and do not affect saved progress.
