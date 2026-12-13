# Archive branch review

Reviewed `archive_changes_alt` against local `master` on 2026-12-12:
all 110 originally changed files, including migrations, generation sources,
disposal routes, archive storage, client behavior, styling, and tests.

## Fixed

- **Disposal could lose artwork without payment.** The new bulk loop had
  inherited individual handlers' delete-before-credit failure window, replacing
  master's recoverable bulk operations. Sales and donations now reserve the
  item, atomically credit rewards with the existing player receipt, then remove
  or preserve the item. Recovery resolves ambiguous credit acknowledgements,
  restores unpaid items to their original status, and prevents delayed credits
  from racing recovery. Dashboard loads also recover stale operations.
  This reuses one bounded receipt per player and existing pending-item statuses;
  it adds no collection, permanent operation history, or transaction requirement.
  Reservation fields are removed from preserved Hall of Fame items and snapshots.
- **Removed obsolete scaffolding:** the pre-pagination in-memory archive
  filter/sort implementation, its unused type/comparator helpers, and the
  test-only `captureAndRegisterCollectedItem` production helper. Pagination
  tests now assert expected query results directly instead of maintaining a
  second filtering implementation.
- **Stopped redundant archive writes:** revisiting registered thumbnails no
  longer requeues and rewrites their archive records. Acquisition preserves an
  already-settled pending flag. Failed registration, authentication, reset, and
  genuinely new Vintage properties retain their retry paths.
- **Fixed slow polling starvation:** periodic ticks no longer invalidate
  successful discovery requests merely because they take over 15 seconds.
  Mutation events still invalidate stale responses.
- **Removed duplicate snapshot metadata:** frozen acquisition snapshots now
  contain only modifiers and the original art style, not another item ID and
  timestamp. The existing migration entry point removes those extra fields
  from live items, Hall of Fame records/submissions, and playthrough snapshots.
  Cleanup can safely resume after a failure or run again. Frozen properties,
  discovery ownership, registration state, and recent notifications' necessary
  item references/timestamps are preserved. No new collection or per-item
  history was added.
- **Made discovery messages recoverable:** progress and one pending message are
  saved together on the existing player/artwork archive. A failed message write
  can resume after the physical item is sold or deleted. Retries reuse its ID,
  timestamp, property changes, and ordering. Acknowledgement and eviction
  boundaries prevent retries from making old discoveries appear new again.
  Delivery removes the pending field; a partial index finds only unfinished
  archives, without scanning every archive during notification polling.
- **Made forgery-exit bonuses recoverable:** sales, donations, and Collector
  disposals save the XP amount and return-chance result before payment.
  Returned items are staged invisibly before payment and released afterward;
  retries never recreate a returned item that has already been consumed.
  The existing disposal receipt remains until bonuses and their messages finish.
  One temporary receipt on the forger makes awarding XP and recording payment
  a single write. Reservation tokens reject delayed old writes, and concurrent
  XP changes are retried instead of silently losing rewards. Either player's
  dashboard can resume an interrupted operation.
  Collector disposals reuse this path instead of deleting before payment.
- Corrected migration/seed messages left over from expiring logs and
  acquisition-time registration.

## Storage assessment and outstanding issues

Permanent archives contain variant sets per player/artwork, not discovered-item
histories. Recent notifications are capped per player (20 by default), with one
sequence counter per player. Compatibility migrations were retained deliberately:
they preserve historical credit, compensate consumed archives, and remove older
embedded histories and TTL indexes.

The discovery-message and forgery-bonus recovery recommendations are now
implemented. Their temporary data covers unfinished work, not permanent item
history. Pending discovery data is limited to one message per player/artwork;
another new variant cannot overwrite an undelivered message. Disposal uses one
outgoing receipt per player and one incoming reward receipt per forger. If a
failure persists, further conflicting work waits rather than growing a queue.
Cancelled preparations and orphaned staged returns are cleaned during recovery.
The return's claim window starts when it becomes available, not during an outage.
No new collection or MongoDB transaction/replica-set requirement was introduced.

**Statistics remain best effort:** occasional missing counts are still possible
after a failed statistics write. They do not determine payment or archive credit.

Reset concurrency and admin retention scaling were intentionally set aside at
the user's direction: reset is a debug feature and retention tuning is planned
only for small-scale playtesting.

## Verification

All 39 changed test files passed: **612 tests**. Typecheck, lint across changed
branch code, and whitespace checks passed. Added coverage includes failed and
ambiguous credits, interrupted cleanup, concurrent disposal, delayed-credit
recovery, style recovery, repeat thumbnail views, and slow discovery requests.
Tests used isolated MongoDB instances. No live migration, browser smoke test,
staging, or commit was performed.

Snapshot cleanup follow-up: **277 tests** passed across 13 relevant test files,
covering compact snapshots, frozen-property preservation, interrupted and repeated
migrations, saved copies, acquisition sources, authentication, and Vintage.
Typecheck, lint across modified code, and whitespace checks also passed.
The cleanup migration has not been run against live data.

Event-recovery follow-up: **315 tests** passed across 14 relevant test files,
plus typecheck, lint across modified code, and whitespace checks. Regressions
cover failed writes, writes whose confirmations are lost, interrupted preparation
and cleanup, simultaneous XP updates, delayed credits, consumed returns, busy
recipients, acknowledgement/retention races, single/bulk disposal endpoints, and
Collector interactions. Tests use standalone isolated MongoDB instances.
