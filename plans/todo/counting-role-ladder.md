# Counting role rewards and punishments

Status: initial implementation merged in PR #132 and promoted in PR #133. Requested reward replacement adjustment is on `fix/counting-reward-role-replacement`; review/deployment and live Discord verification of that adjustment remain pending. Live configuration remains a separate action. Adapted from Moldy and mads's counting-role-ladder brief, with mads's subsequent decisions incorporated. Repository references in the original survey must be checked against the current code before implementation.

## Product contract

Each counting channel may independently configure an optional reward role and an optional punishment role. No guild, channel, or role IDs are hard-coded. Existing allowed roles remain the eligibility filter (up to ten per channel); they are not source roles to replace and are not modified by this feature.

- **Reward:** an accepted count removes **all removable roles**, then adds the configured reward role. This includes unrelated/moderation roles the bot can manage. There is no threshold beyond one accepted count or source-role requirement. Already holding the reward role does not bypass removal of other roles. This supersedes the initially shipped additive reward behavior.
- **Punishment:** any submission the counting bot rejects as a user mistake removes **all of the member's roles**, then adds the configured punishment role. This includes unrelated roles, not merely counting eligibility roles. It does not require holding a particular source role.
- **Unset reward or punishment:** that action does nothing. Either setting works independently; neither is required.
- No channel permission overwrites are changed. Access changes only as a consequence of the member's changed roles and existing Discord permissions.

Punishment includes wrong numbers under either reject or reset policy, invalid format (including prohibited text/attachments), turn violations, ineligible submissions, and a numeric submission beyond the supported count limit when classified as a user mistake. Audit every existing evaluator/service rejection path before implementation so early returns cannot silently escape this policy. Ordinary messages outside an active counting game are unaffected.

Punishment excludes duplicate event delivery, bot/webhook messages, downtime/offline drops, paused/suspended/retired games, database/Discord failures, and other cases where the bot cannot process the submission. These are not user mistakes. A failed reward or punishment must never itself create a punishment.

A wrong number under reset policy still resets the team's run as usual AND punishes the author. Other rejection effects remain as currently defined. Role actions do not otherwise change counts, records, last contributor, run/history IDs, standings, or contributor credit.

## Discord limits and partial failure

“All roles” means every assigned member role Discord allows this bot to remove, including unrelated and moderation roles if manageable. @everyone cannot be removed. Integration-managed roles and roles at or above the bot's highest role cannot be removed. Owners or other Discord restrictions may also prevent operations. Do not represent these exceptions or partial execution as a successful full wipe.

Configuration previews must explain the full removal scope and Discord exceptions plainly. Validate the punishment destination and reward destination up front: same guild, not @everyone, not integration-managed, and manageable by the bot with Manage Roles and sufficient hierarchy. If a manager selects a role the bot cannot remove, immediately warn them in the private command response, name the role, and explain the specific reason (for example, managed role, missing Manage Roles, or role hierarchy). Refuse to save an unmanageable reward/punishment destination; do not defer this discovery until a member triggers the effect. Apply the same immediate warning when selecting an unremovable allowed role through setup or role-add, explaining that neither reward nor punishment can strip that role; eligibility selection itself need not be refused. Revalidate at execution. Existing unremovable member roles must be reported as retained exceptions in action status/audit; retryable failures remain pending and exhausted failures surface to managers.

For both rewards and punishments, the requested order is remove roles, then add the configured destination role. Ambiguous interrupted removal requests retain the role and report a manager-review exception rather than risk stripping a later grant. Discord API writes and PostgreSQL checkpoints cannot be one atomic operation. Persist enough step/progress information to recover if removal succeeds but adding the destination role fails. Re-fetch membership and roles before executing/retrying. Never use a wholesale roles replacement that can silently overwrite unrelated concurrent grants. Pending/replayed rewards and punishments must not repeatedly wipe newly granted roles: capture current roles at first execution (including earlier queued rewards), then freeze and persist that removal set for the original action, and retry only unfinished steps. This also prevents a retry from removing a reward earned after the original punishment.

## Admin experience

Use the existing invoking-channel configuration flow, rather than a source/destination ladder group:

- `/counting configure reward-role:@role` sets the optional remove-then-add reward.
- `/counting configure punishment-role:@role` sets the optional role-wipe punishment.
- Provide explicit `clear-reward` and `clear-punishment` options/actions. Omitting an option on an edit preserves its current value; an unset stored value disables that effect. Do not interpret omitted options as clearing existing settings.

Verify the existing configure validation before extending it: its prohibition on eligibility-role edits remains, while these new effect-role options become intentional supported settings. Setup stays focused on initial eligibility; managers can configure effects afterward.

Follow existing Manage Server registration/execution checks, private replies, suppressed mentions, and preview → single-use confirmation. The punishment preview must explicitly say: **“On any counting mistake, remove all removable roles and add @Role.”** Reward preview says **“On a correct count, remove all removable roles and add @Role.”** Both effect configurations use a danger-style confirmation. Show configured effects in settings, status, help, and the published guide. Status also shows pending/failed actions and retained-role exceptions without exposing inaccessible channel data.

Changes use the existing snapshot/version protection, re-preview stale confirmations, and write configuration audit events. Clearing a rule stops future actions; already committed actions retain their recorded intent.

## Implementation phases

### Phase 1 — Optional configuration and schema

Add nullable reward and punishment role IDs to counting_game with explicit idempotent ALTER statements. Add durable action storage and indexes in the existing boot schema, not a new migration framework. Configuration remains disabled by default for every existing game.

Add manager configuration, validation, confirmation, audit, and readable settings/help/status. New fields join snapshot checks. Deleted effect roles clear the affected setting and write an audit event; this alone never suspends a game. Eligibility-role deletion continues independently under existing rules.

Ship this phase only with effects clearly described as not yet active, or keep the new command options unavailable until Phase 2. No manager should be able to enable a setting that appears operational while execution is absent. Existing counting remains fully functional.

### Phase 2 — Durable role actions and complete rejection coverage

Commit each action atomically with its triggering count/rejection ledger entry. Persist a unique triggering message identity, game/guild/channel/member, action kind, destination, outcome, removal plan/progress, attempts, next retry time, last error, and timestamps. One message cannot create duplicate actions or contribution credit. Preserve invalid-attempt evidence where current rejection paths return before ledger insertion.

Only accepted submissions create rewards; only the user-mistake classifications above create punishments. Use an explicit classification rather than treating every unsuccessful processing result as a mistake.

Execute Discord mutations after commit through a bounded background worker. Do not await Discord role changes in the counting queue. Start/recover work only after leader ownership and Discord readiness; database initialization before login must not attempt Discord writes. Respect shutdown draining, retry with bounded backoff, and surface exhausted actions. A role API failure never rolls back a committed count.

Serialize actions for the same member across channels and preserve their committed order. Re-fetch live membership for eligibility before each count and role execution. Ensure a pending punishment cannot be overtaken by a later reward or silently erased by concurrent whole-role replacement. Explain the brief interval before role API completion in help if needed.

Both rewards and punishments durably capture the removable role set, ensure-remove each recorded role, and ensure-add the destination afterward. Record completion and retained exceptions; reuse existing role manageability helpers where suitable. Supply clear Discord audit-log reasons and durable application audit records with trigger/outcome and actual role results. Null message IDs on auxiliary audit rows avoid collision with the unique count-message ledger.

Enable the configuration surface together with the working executor. Counts, recovery, standings, and channels with no configured effects remain independently usable.

### Phase 3 — Verification and release

Run focused unit tests and the normal regression/lint checks. PostgreSQL-gated tests must cover repeatable schema application, upgrade with existing history, atomic action/count rollback, duplicate-trigger concurrency, config staleness, action progress/retry recovery, and no changes to stored standings/history.

Test rewards removing all removable existing roles, already-held rewards still stripping other roles, all mistake classes (including pre-evaluator rejection paths), every processing-failure exclusion, disabled effects, unrelated/moderation-role removal, immutable-role exceptions, destination-add failure after removal, restart recovery, bounded retries, same-member cross-channel ordering, and retries preserving later grants.

Before production deployment, back up the production database and verify the backup before schema application. Deploy schema/code together. Do not change live Discord configuration or intentionally strip a real member's roles as part of an unattended test.

With an explicitly designated test member, verify: correct count removes all removable roles then adds reward; each mistake category triggers punishment; punishment removes all removable roles and adds destination; immutable exceptions are accurately reported; the member can regain reward afterward; standings/history remain intact; channel access follows manually managed permissions. Verify selecting an unremovable role immediately produces a private warning naming the role and reason, unmanageable effect destinations are refused, allowed-role selection warns about retained punishment access, and deleting an effect role disables only that effect.

## Operational recovery

`/counting retry-effects` previews and confirms retrying failed actions in the selected channel after permissions are fixed. `/counting cancel-effects` previews and confirms cancelling failed actions that cannot be completed (such as a deleted destination). Cancellation does not restore roles already removed. Pending actions keep their original intent even when a setting is cleared. Failed actions block later actions for the same member across channels until retried or cancelled; other members continue.

Moderator sticky-role assignments take precedence over counting rewards and punishments. Assigned sticky roles are excluded from removal, and missing manageable sticky roles are restored after counting effects, membership role changes, or rejoin. Remove the sticky assignment before permanently removing the role.

## Launch examples, not application defaults

The original brief describes common-core rewarding noobs with squid, downtown punishing mistakes with noobs, and uptown having no effects. With the revised remove-then-add reward, a rewarded noob **loses noobs and all other removable roles**, then gains squid. Category/channel access follows those changes; unremovable roles can still retain access. A downtown punishment removes all removable roles, including squid and other unrelated roles, then adds noobs. These consequences supersede the original replace-both-directions ladder design.

Read actual games, role hierarchy, and downtown's current mistake policy before proposing live settings. Names/IDs from the source document are illustrative launch targets only, never baked into code or automatically applied.

## Out of scope

Source-role matching; threshold/milestone rewards; automatic squad/mod promotion; gang-warfare effects; channel permission management; guild-global settings; flexible-input support; automatic restoration of stripped roles. This is a narrow, explicit exception to the original plan's no-Discord-role-mutation launch boundary.

## Implementation validation

Implemented optional configure settings, selection warnings, additive rewards, all-user-mistake punishments, durable per-member action ordering, retry/cancel recovery, deletion handling, and help/settings/status/guide copy. Lint and whitespace checks passed. Full regression with PostgreSQL enabled: 570 passed, 1 unrelated opt-in test skipped; all eight PostgreSQL scenarios passed against an isolated PostgreSQL 16.6 container, including schema repeatability/rollback, legacy history preservation, outbox atomicity/deduplication, ordered retries, and checkpoint recovery/cancellation. Final UI/status edits also passed 40 focused command/worker tests. Production backup/deployment and live Discord smoke testing remain pending.

Review follow-up: Discord eligibility reads now complete before acquiring any transaction connection, channel/row lock, or cross-channel member lock. Intake rechecks game identity/state/allowed roles inside the transaction and refreshes changed eligibility outside locks, with bounded retries and no ledger/effect on repeated configuration churn. Current count/rules are evaluated under lock. Worker retry eligibility uses database time consistently. Validation: 577 tests passed, 1 unrelated opt-in test skipped, including all nine PostgreSQL integration tests; the new unresolved-lookup test successfully acquires the channel/member locks and game row from another connection and changes allowed roles before the original lookup finishes. Lint/whitespace clean.


## Reward replacement adjustment

Mads changed reward semantics to match category/channel access: remove all removable roles, then add the configured reward. Update the existing worker path rather than adding a parallel executor. Use the same immutable-role exceptions, frozen removal plans, checkpoints, retry/cancel controls, and manager warnings as punishment. Existing settings adopt this behavior after deployment; unstarted queued rewards capture their removal plan on first execution even if their old initial role list is empty. Completed actions are not replayed. No schema migration or setup rerun is required. The original additive-reward validation record above describes the prior release, not this adjustment.

Adjustment validation: 583 tests passed, 1 unrelated opt-in test skipped, including all ten PostgreSQL 16.6 integration tests. Coverage includes reward remove-before-add order with an already-held destination, immutable-role exceptions, reward retry/restart checkpoints preserving later grants, old unplanned reward actions, and reward-only danger confirmation. Lint/whitespace clean. Review/deployment and live Discord smoke testing remain pending.

Review adjustment: freeze non-destination roles first and an already-held destination last, so a later removal refusal cannot strip the destination before retries exhaust. Normalize previously frozen plans to this order without adding roles or resetting checkpoints. Regression coverage exercises destination-first cache order, persistent 403 failures, recovery, and retry exhaustion/cancellation for both effects.

Destination-order review validation: 589 tests passed, 1 unrelated opt-in test skipped, including all twelve PostgreSQL integration tests. New coverage verifies an already-held destination survives five definitive removal failures and cancellation for either effect, along with recovery and normalization of old frozen plans. Lint/whitespace clean.
