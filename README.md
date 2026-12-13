# Artfunkel

The original Meteor implementation remains in `client`, `lib`, and `server`
while the game is migrated to Next.js.

## Local development

1. Copy `.env.example` to `.env.local`.
2. Start MongoDB with `npm run db:up`.
3. Start the application with `npm run dev`.
4. Open <http://localhost:3000>.

The MongoDB connection can be checked at
<http://localhost:3000/api/health>.

The development database requires authentication and is exposed only on
`127.0.0.1:27018`, avoiding any MongoDB service already using the default
port.

## Database seeding

Run the idempotent seed process after MongoDB is running:

```powershell
npm.cmd run db:seed
```

`ARTWORK_IMPORT_DIR` in `.env.local` selects the local image directory. It
defaults to `public/uploaded_images`, which contains the images submitted
through the legacy upload screen.

Images are hashed and inserted into `artwork_submissions` with an
`unverified` status. Re-running the seed does not duplicate them. No title,
rarity, artist, or other game metadata is inferred from filenames; those
fields remain in an empty `draft` object for the future admin review portal.
Only an approved submission should eventually create records in `artists`
and `artworks`.
The seed command emits structured JSON events for every phase, including its
duration and full error chain. Artwork-import failures include the source path
that could not be inspected.

After pulling changes that include database migrations, update an existing
local database without reseeding it:

```powershell
npm.cmd run db:migrate:local
```

This command is idempotent and reads `.env.local`.

Production deployments should not run the development seed. Apply idempotent
schema and metadata updates with:

```sh
npm run db:snapshot:production
npm run db:migrate:production
```

The snapshot command requires MongoDB Database Tools and writes a compressed
`mongodump` archive to `storage/db-snapshots` by default. Set
`DATABASE_SNAPSHOT_DIRECTORY` to an encrypted location outside the repository
and `MONGODUMP_PATH` if the executable is not on `PATH`. Administrators can
also create and download the same full snapshot from the Database admin page.
Stop application writes before taking a snapshot that will be used as the
rollback point for a migration.

The migration command reads `.env.production`, applies the Hall of Fame/playthrough
updates, creates the shared `artwork_effects` catalog and indexes, seeds the
masterpiece effects, and backfills each legendary/masterpiece artwork's
authoritative `effect_id`. The artwork-effect migration is idempotent and does
not rewrite existing item attributes or values. It repairs missing, null,
invalid, and wrong-type artwork effect references while preserving stable
effect IDs and existing admin-tuned behavior parameters.
For local data, `npm run db:migrate:local` runs the same migrations using
`.env.local`, including initialization of missing original drop chances.

## Item serial numbers

Genuine items store only `serial_number`. Non-Original genuine items receive an
atomic per-artwork sequence starting at one. Artwork records retain
`serial_counter` even when items are deleted.
Original variants reserve counter zero (`000000`) without advancing that counter.
Only one Original per artwork may exist in the active `items` collection, across
all owners and destinations. Admin creation checks this and a unique partial
index also rejects concurrent duplicate requests. A replacement can be created
after the previous Original has left the active collection.
The client-safe `formatItemSerialNumber()` in
`src/server/item-serial-format.ts` converts the first 12 hexadecimal artwork-ID
characters to decimal and appends the sequence padded to at least six digits,
for example `190742-000045`. Non-hexadecimal legacy IDs use a deterministic hash.
Failed creations can leave gaps; reserved numbers are never reused. Synthetic
admin previews do not allocate numbers.

Forgeries do not advance artwork counters. They store a numeric `serial_prefix`
and `serial_number`; the forge editor defaults to the real prefix and a random
suffix but permits editing both. Forged copies can deliberately repeat another
item's positive serial; non-Original forgeries cannot use the reserved zero
suffix. No item stores a formatted serial string.

Both migration commands above initialize missing artwork counters, reconcile
existing genuine sequences without lowering counters, and backfill missing item
serials by `date_created` with `_id` as the tie-breaker. They preserve assigned
positive regular numbers, process items in batches, and create a unique genuine
`(artwork_id, serial_number)` index. Keep gameplay writes stopped until migration
finishes. Reruns preserve corrected assignments; legacy numbers reflect the
chronological backfill rather than a recovered historical issuance record. The migration
rejects artwork-prefix collisions instead of silently issuing ambiguous serials;
12-character prefixes are very unlikely to collide but are not mathematically
collision-free.
For each artwork, the migration retains the oldest Original (`date_created`,
then `_id`), removes the Original flag from extras, and recalculates those items'
values without changing their other variants or original-odds snapshots. It
repairs missing or incorrect Original serials to zero and assigns positive
numbers to non-Original items previously using zero. Existing positive regular
serials and counter high-water marks are preserved; an Original previously
issued a positive serial can therefore leave a gap when moved to zero. The
migration logs how many duplicate Originals it demoted. All records still in
`items`, including offers, auctions and pending operations, count as active.
Demoted items can now count toward their owner's inventory cap.

## Artwork administration

The seed command also creates or updates the local administrator configured by
`ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env.local`. Sign in at
<http://localhost:3000/login>, then open
<http://localhost:3000/admin/artwork>.

The artwork intake portal supports image review, draft metadata, rejection,
approval, and inline artist creation. Approval requires an existing artist.
The uploaded source is processed with Pillow into full, card, and thumbnail
variants before the active `artworks` record is created. Reviewers enter only
the physical height; physical width is calculated from the processed full
image aspect ratio.

Images can be uploaded directly from the administrator's computer. Uploaded
filenames are retained only for review; S3 keys are
`artwork-intake/<checksum>` before approval and:

```text
artworks/full/<artworkId>_full_<checksum>.<extension>
artworks/card/<artworkId>_card_<checksum>.<extension>
artworks/thumb/<artworkId>_thumb_<checksum>.<extension>
```

MongoDB stores the dimensions, byte size, checksum, content type, and storage
reference for each variant. Generated files are checksum-verified before
publication, and checksum-versioned keys prevent stale CloudFront replacements.
Temporary processor input and output files are deleted after the upload
attempt. No uploaded images are committed to Git.

Install the local image processor in a virtual environment:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-artwork.txt
```

Set `ARTWORK_PYTHON_BINARY=.venv\Scripts\python.exe` in `.env.local`.
`ARTWORK_CARD_MAX_PIXELS` and `ARTWORK_THUMB_MAX_PIXELS` default to 900 and
240 respectively.

To test Pillow without changing S3 or MongoDB:

```powershell
New-Item -ItemType Directory -Force storage\image-test | Out-Null
.\.venv\Scripts\python.exe scripts\process-artwork-image.py `
  --input "storage\mock-s3\artworks\<existing-artwork-id>" `
  --output-dir "storage\image-test" `
  --artwork-id "local-test" `
  --extension "jpg"
```

Use the real source extension from `artwork-image-manifest.txt`. Confirm that
`local-test_full`, `local-test_card`, and `local-test_thumb` exist and that
the card and thumbnail have maximum dimensions of 900 and 240 pixels. Delete
`storage\image-test` afterward.

Configure `AWS_REGION`, `ARTWORK_S3_BUCKET`, and `ARTWORK_CDN_BASE_URL` in
`.env.local`. AWS credentials are loaded through the standard AWS SDK
credential chain and must not be added to the repository.

Artwork thumbnail, card, and gallery URLs use each processed variant's checksum
as a content version. Matching versioned images and CDN redirects are cached by
the browser for one year, including local and same-origin WebGL image delivery.
Unversioned and legacy images revalidate with ETags; placeholders and missing
objects are not cached. Replacing an artwork image changes its content URL
automatically. No database migration or browser-side image database is needed.

For local development, enable the built-in mock:

```env
USE_MOCK_S3=true
```

The mock uses the same object keys as S3 and stores files under the ignored
`storage/mock-s3` directory. Approve a test submission or replace an image in
the catalog editor, then confirm that files appear under
`storage/mock-s3/artworks/full`, `card`, and `thumb`. Artwork is fetched by ID
from `/api/artwork/<artworkId>/image?variant=full|card|thumb`; older
single-image records fall back automatically.

Generate a tab-separated manifest for offline image processing with:

```powershell
npm.cmd run artwork:manifest
```

The generated `artwork-image-manifest.txt` maps every current artwork ID to
its canonical source object and the expected `<artworkId>_full`,
`<artworkId>_card`, and `<artworkId>_thumb` output filenames.

On AWS, switch it off:

```env
USE_MOCK_S3=false
```

Uploads will then use the configured private S3 bucket and the same
full/card/thumb object-key layout.

The private versioned bucket and CloudFront distribution can be created with
the CloudFormation template in `infra/artwork-storage.yaml`:

```powershell
aws cloudformation deploy --stack-name artfunkel-artwork --template-file infra/artwork-storage.yaml
aws cloudformation describe-stacks --stack-name artfunkel-artwork --query "Stacks[0].Outputs"
```

Set the output values in `.env.local`, restart Next.js, and browser uploads
will become available. Use `artwork-image-manifest.txt` and the Pillow
processor to prepare variants for artwork that predates this pipeline.

The IAM identity used by the Next.js server needs `s3:PutObject`,
`s3:GetObject`, and `s3:DeleteObject` access to the `artwork-intake/*` and
`artworks/*` prefixes. Delete access is used to roll back a partial approval.
On AWS, attach these permissions to the application instance or task role
rather than storing access keys in `.env.local`.

For disaster recovery, back up both MongoDB and the S3 bucket. S3 versioning
protects image objects, while the MongoDB backup preserves artwork metadata
and the artist/artwork relationships.

## Development player

The seed command creates a progress-safe development player from
`PLAYER_EMAIL`, `PLAYER_PASSWORD`, and `PLAYER_SCREEN_NAME`. Existing profile
progress is preserved when the seed is rerun, while the configured password
is refreshed.

Sign in at <http://localhost:3000/play/login>. The protected player dashboard
at <http://localhost:3000/play> preserves the original profile, inventory, and
loot sections and their legacy visual treatment.

Players can also create an account directly from the sign-in page using an
email address, a public player name, and a password of at least 12 characters.
Passwords are stored as per-account salted scrypt hashes and never as plaintext.
Signed-in players can change their public name or password from
<http://localhost:3000/play/account>.

### Native game clients

Native clients authenticate with `POST /api/game/v1/auth/login`, then send the
returned short-lived token as `Authorization: Bearer <token>`. The same
authorization gate protects browser and native requests, so native clients can
call the existing authoritative `/api/play/*` gameplay routes without
reimplementing loot, visitor, auction, inventory, or claim rules.

`GET /api/game/v1/bootstrap` returns the authenticated player, an available Art
Donor visitor, and current unclaimed item pickups. During local development,
`?ensureDemoDonor=1` creates a temporary bronze donor when none is active. That
fallback is disabled for ordinary production accounts and remains available to
production test accounts.

`GET /api/game/v1/inventory` returns the authenticated player's claimed and
displayed collection in a compact native-client shape. Each item includes its
artwork dimensions plus `thumb` and `card` image paths. Those paths use the
existing `/api/artwork/<id>/image` delivery route, which serves local storage
or redirects to the configured S3/CloudFront object on EC2.

The companion Unreal prototype is in `..\artfunkel_game\ArtfunkelGame`. It
keeps credentials and the bearer token in memory, calls the existing visitor
meet and item claim routes, and removes painting pickups only after the server
confirms collection. Do not put player credentials or tokens in source or
committed `.ini` files.

Automated password-reset email is not configured. An administrator can recover
a locked account from <http://localhost:3000/admin/player-accounts> by looking
up its exact email address and assigning a temporary password. Deliver that
password through a trusted private channel and have the player replace it after
signing in.

The main player profile has a lightweight global chat beneath notifications.
Opening another player's gallery replaces that context with the gallery's own
chat; the global feed is not shown while visiting a gallery. Messages support
`@PlayerName` links and `/items/<itemId>` links, which render as
rarity-colored painting icons with item previews. Ordinary messages expire
after seven days, and open chats check for new messages every five seconds.
Reporting a message preserves it from automatic deletion so administrators can
review and hide or restore it at
<http://localhost:3000/admin/chat-reports>.

Signed-in item profiles include a **Share** action beside **Copy link** that
posts the item directly to global chat. The `community_reactions` collection
stores heart, fire, laugh, clap, wow, angry, and Artfunkel reactions for chat
messages, galleries, individual items, artwork records, and artists. Item
profiles expose separate reaction controls for **This item**, **This artwork**,
and **Artist**. Heart and angry reactions adjust the reacting player's Karma.
Reaction rows are removed when their target records are permanently deleted.

Chat expiration uses a MongoDB TTL index on
`gallery_chat_messages.expires_at`; no separate cleanup worker or scheduled
task is required in production. MongoDB's TTL monitor runs asynchronously, so
expired documents may remain stored briefly after seven days, but the
application excludes them immediately. Reported messages have `expires_at`
removed and remain available for moderation and audit.

Deactivated players cannot use gameplay APIs or render the player interface.
Their galleries are removed from Explore metadata and direct gallery links
return unavailable.

Non-supporters see a Patreon membership reminder once per UTC calendar month,
after the tutorial and other open dialogs. Dismissing it records
`profile.supporter_prompt_acknowledged_at`; calendar-month comparison makes a
scheduled account-reset job unnecessary. Active Patreon memberships and resolved
supporter statuses, including admin overrides, are excluded.

The basic gameplay loop is active:

- Masterpiece effect flavor text is backfilled with distinct, short, original
  art-critic praise during seeding and production/local migration. Missing text
  and old description placeholders are replaced; authored quotes are preserved.
  Legendary and masterpiece quotes share the existing art-style flavor areas.
- Daily crates refresh at noon in the account's saved, browser-detected timezone,
  including daylight-saving changes. `profile.daily_crate` stores the timezone
  and last claim; no rolling cooldown or next-drop timestamp is stored.
  The production migration moves legacy `profile.last_drop` history into this
  metadata and removes obsolete cooldown settings.
- Daily drop item count, foil, unlocked, Mint, and random card-style
  probabilities, Mint value multiplier, and gallery payout frequency are
  persisted in MongoDB and editable for both Actual and Debug profiles at
  <http://localhost:3000/admin>.
- Drops create `unclaimed` items using the original level-gated rarity,
  artwork weighting, condition, attribute, foil, unlocked, misprint, and value
  calculations.
- Posted card drop odds use a standardized maximum-player-level baseline from
  the active gameplay configuration, not the generating player's level or a
  crate/NPC boost. The rarity probability is multiplied by `1 / active artworks
  of that rarity` only for seasonal items, then by the global probabilities of
  each present foil, unlocked, and Mint modifier. Masterpieces with
  the active guaranteed-Mint effect skip the Mint probability. Only Mint items
  with an art style multiply by both the global art-style probability and their
  specific art style's normalized weight among active, positively weighted styles.
  Non-Mint items ignore all art-style factors, since styles can be transferred
  after Mint is removed. Museum/default styling has no modifier. Absent modifiers do not
  multiply by their inverse probabilities. Style distributions are cached by
  their active IDs and weights, so configuration changes invalidate the cache.
  Items store `drop_chance_coefficient` and matching `odds` text (`1 in
  1/coefficient`, rounded to the nearest whole integer). If this would read
  `1 in 1`, the coefficient is shown as a percentage instead (up to two decimal
  places, such as `75%` or `71.4%`). A zero coefficient
  displays `Not currently droppable`; forgery disclosure labels are preserved.
  Creation and recalculation refresh these fields. Production migrations
  backfill all existing items, including untouched Mint items, without changing
  their properties or values; rerunning the migration refreshes stale odds.
  New items also store an immutable `original_drop_chance_coefficient` snapshot.
  Item details show original and current odds. After refreshing current odds,
  migration initializes missing original snapshots from that coefficient once.
  Existing snapshots, including zero, are never changed. For older items this
  is a migration-time baseline, not a reconstruction of historical creation odds.
  Items not yet migrated show `Not recorded`.
- Items can be claimed into the player's capacity-limited inventory or declined
  and removed from the game.
- Mint items are generated at perfect condition with the configured value
  multiplier captured on the item. Displaying or directly modifying a Mint
  item, including art-style changes, rerolls, or Legendary Attribute
  selection, permanently consumes Mint, leaves the item at 100% condition, and
  recalculates its value without the Mint premium. Collector-offer tags
  preserve Mint. Mint-breaking actions require confirmation through the shared
  Museum-style warning.
- Unclaimed items can be sold individually or through the Loot tab's Sell All
  action, which excludes unresolved Art Dealer offers.
- Offers can be sorted by value, drop chance, or rarity in either direction.
  Sort choices persist per player alongside bulk-sale preferences. Drop-chance
  sorting uses the numeric coefficient: ascending shows the least likely drops
  first, while missing coefficients sort last in either direction.
  Inventory also supports most/least-likely-first drop-chance sorting using the
  same numeric probability and saved inventory-sort preference.
- Generated items carry unlocked and locked NPC-attraction attributes. Artwork
  entry assigns a server-random value scale and server-derived attributes.
  Legendary and masterpiece special attributes come from the artwork's
  persistent effect record rather than admin form input.
- Item cards use a renderer registry with Museum Label as the included default
  and safe fallback. A forced renderer is used for previews, an item-level
  `card_renderer` selects the applied style, and unknown renderer IDs fall back
  to `museum`. The premium OG renderer retains the stable internal `legacy` ID
  for saved data and must match the original Meteor card whenever it is
  updated. Newly generated items can independently roll an item-level renderer
  using the active gameplay profile; successful rolls use configured weights
  among renderers currently marked Active, with supporter restrictions applied.
  Nine other self-contained
  renderers—Neon Inventory, Artist Postcard, Gilded Salon,
  Archive Terminal, Prismatic Showcase, Curator Blueprint, Downtown Zine,
  Celestial Orbit, and Boss Reliquary—are available at
  <http://localhost:3000/admin/card-designs>. Each design exposes the complete
  artwork, artist, value, condition, property, attribute, and Legendary effect
  record. Every renderer visibly encodes artwork rarity, while more elaborate
  designs use rarity-specific animated borders, glows, and embellishments.
  Foil items receive a slow, recurring spectrum shimmer over the artwork in
  every renderer, while Museum Label also shows a foil badge and a silver
  Unlocked marker. The admin renderer gallery provides combinable Mint, foil,
  unlocked, seasonal, original, and vintage preview controls, plus rarity and
  automatic artwork selection for every style.
- Every card renderer opens the same accessible item-detail dialog when
  clicked or keyboard-activated. Players can purchase the numbered renderer
  styles at <http://localhost:3000/play/cosmetics> using their bank balance.
  Each purchase adds one consumable. Applying a style to a claimed or displayed
  item consumes one copy, does not refund the previously applied style, and is
  inventory-checked server-side. Museum Label is the fallback presentation
  when an item has no applied style and is not sold or listed as a consumable.
  The paint-brush action on inventory cards and item details opens a separate
  Museum-style dialog with an available-style radio list, live preview, and
  explicit Apply Style action. Removing an applied style does not return it to
  inventory and requires confirmation.
  Administrators can activate or deactivate each renderer from the card-design
  gallery. Inactive styles disappear from the store, but consumables purchased
  previously remain usable. Item permissions determine whether the paint-brush
  action is available; read-only viewers see only the applied style. The
  standard item dialog uses the
  Museum Label editorial format, with artwork identity in the header and
  attributes, properties, and actions in a dedicated management column. New
  gameplay dialogs should follow this Museum-style visual language. The
  complete item and artist record has no nested scroll area.
  Attribute and condition ratings expose separate light-card and dark-card
  palettes, allowing dark renderers to use a visible red-to-white scale instead
  of the OG design&apos;s original red-to-black scale.
- Home and visited galleries share a Three.js room with simple matted frames,
  individual nameplates, and soft artwork spotlights. Every work retains its
  lighting and shadows while navigation only moves the camera; static shadow
  maps are reused between camera moves. Wall base trim uses the floor texture
  when enabled, with an independently editable color. The display wall turns
  toward the viewer at both ends, with the wall finish and base trim continuing
  around the corners. Artwork dimensions are centimeters, converted to meters
  without resizing individual paintings.
  Frames are spaced two meters apart. Previous/next painting arrows (or
  Left/Right while the scene is focused, or left/right swipes on touch devices)
  move along the wall, preserving the
  current wide or zoomed-in view. Clicking another work selects it without
  zooming. Clicking the selected work toggles between the wide view and a
  close-up fitted to its mat and frame; its cursor changes between zoom-in and
  zoom-out. The Zoom button,
  or Enter/Space while the scene is focused, provides the same toggle.
  View details opens the existing item details dialog. Visitors wrap into rows
  beneath the scene without horizontal scrolling. Devices without WebGL retain
  image browsing and item details.
  When viewing their own gallery, players get finish controls in place of the
  collector panel: six suggested colors per surface, a native color picker,
  and hex input. Frame width (10–150 mm) and matte width (0–200 mm) have sliders
  with server-enforced bounds. A brightness slider (0–1, default 0.5) blends
  hemisphere intensity from 0.6 to 2.2 and ambient intensity from 0.05 to 0.5;
  artwork spotlights stay unchanged. Changes preview live; Save finishes persists them
  for visitors.
  Player records store `gallery_finishes` as a map keyed by the actual gallery
  record's `_id` (which can differ from its owner's player ID). Each entry has
  `ceiling`, `wall`, `floor`, `trim`, `frame`, and `matte`, each a three-number
  sRGB array in the range `[0, 1]`, plus numeric `frame_width` and `matte_width`
  in meters. Bounds, slider steps, and defaults live in
  `src\server\gallery-finishes.ts` (`GALLERY_FINISH_WIDTH_LIMITS`).
  Each entry also stores `brightness`, validated against `GALLERY_BRIGHTNESS_LIMITS`
  in the same file. Light interpolation endpoints are in `setFinishes` in
  `src\components\gallery-scene.ts`; `mix` aliases Three.js's linear interpolation.
  Existing galleries use defaults of 45 mm and 60 mm for missing widths, with
  no migration required; missing brightness uses 0.5. Saving writes the widths
  and brightness and preserves other entries.
  Geometry uses solid colors initially. Put optional tileable color textures in
  `public\textures\gallery\wall.jpg`, `floor.jpg`, `ceiling.jpg`, and `frame.jpg`.
  Enable each supplied texture by setting its `SURFACE_TEXTURES` entry in
  `src\components\gallery-scene.ts` to the corresponding public URL, for example
  `/textures/gallery/wall.jpg`. Null entries keep the solid-color material;
  uploaded textures remain disabled. Enabled textures are tinted by the saved
  finish colors.
  Surfaces use repeating, meter-based UVs (one tile per meter); use seamless
  textures without baked lighting. Artwork images continue to come from the
  artwork image API and do not belong in this texture directory. WebGL artwork
  requests use `texture=1` to serve bytes from the app rather than redirecting to
  the CDN, so existing deployments do not need new cross-origin texture rules.
- WebGL card shaders use GLSL ES files under `public/shaders`. Shared functions
  live in `public/shaders/includes` as `.glsl` files and can be inserted before
  WebGL compilation with `{{{include_name}}}`. For example,
  `{{{checkerboard}}}` imports
  `public/shaders/includes/checkerboard.glsl`. Nested paths such as
  `{{{patterns/noise}}}` are supported, nested imports are expanded
  recursively, and each include is inserted only once. Missing files, invalid
  names, and circular imports stop shader initialization with a descriptive
  console error.
- Legendary and masterpiece effects share the typed `artwork_effects`
  collection. Each artwork references one effect through `effect_id`;
  legendary effects link two distinct attributes and masterpiece effects link
  one. Duplicate legendary pairs are allowed, new artwork receives the least
  represented active effect with randomized tie-breaking, and effect metadata,
  parameters, links, activity, and artwork counts are managed at
  <http://localhost:3000/admin/legendary-attributes>.
- Claimed items can be sold for their generated sell value or placed in the
  player's capacity-limited gallery. Only one copy of an artwork can be
  displayed at a time.
- Claimed, non-permanent artwork can be consigned from its card action without
  losing Mint. The price dialog supports the original minimum starting price,
  optional buy-now price, and one-hour, six-hour, twelve-hour, or one-day
  durations. The Auction House at <http://localhost:3000/play/auctions>
  provides title/artist/seller search, rarity and card-type filters, public or
  private access filters, research filters, pagination, and the original
  price, artwork, and market-analysis sort choices. Bids escrow funds, refund
  outbid players, settle lazily without a background worker, transfer sold
  items, and return unsold consignments.
- Claimed and featured items can be modified through an accessible reroll dialog. Attraction
  values can be rerolled, unlocked attributes can be replaced, and each roll
  charges the original rarity-scaled cost before recalculating item value.
  Items retain their cumulative reroll spending even if a future NPC reward
  reduces their roll count.
- Legendary effects currently modify supported gameplay paths for gallery
  XP-to-money conversion, unclaimed-item sale bonuses, reroll discounts,
  and supported Donor, Dealer, Collector, Auctioneer, auction, and quest interactions. Effects
  involving repairs or other unported rewards remain stored and configurable
  until those systems are migrated.
- Archive discoveries credit the original drop recipient only after a revealed
  thumbnail enters the viewport in Offers or their inventory, and require an
  identified, genuine, non-Original work. Credit uses the frozen generated
  modifiers and original art style, never applied styles or later owners.
  A successful new era may add Vintage to that snapshot. Permanent archives
  retain only discovered modifier and art-style sets, not item IDs or histories.
  Recent discovery records hold item attribution and newly unlocked properties
  for only the latest 20 discoveries per player by default, without time-based
  expiry. The retention count is editable under Admin Gameplay settings > Archive
  in both Actual and Debug configurations. Each new discovery removes the oldest
  records beyond the active limit. Unacknowledged retained records drive the
  Archive CTA and an archive icon on the responsible thumbnails. The small yellow
  archive status icon stays visible, with an additional one-shot animation when fewer than ten discoveries
  are visible. Reduced-motion preferences disable only the animation. Visiting
  the Archive acknowledges them. Notification failures never undo permanent
  archive progress.
- Archive browsing uses 24-entry server-side pages, matching `scaling`'s query,
  pager, and evenly filled responsive grid. Filters search the whole archive;
  discovery links and forgery search can open works outside the current page.
  Search, results, and pagination fill the left column; recent discoveries fill
  the right with artwork thumbnails, shared variant badges, and UTC timestamps.
  The columns stack on narrow screens, and discoveries scroll independently.
- Crate thumbnails appear without staggered entrance delays. Bulk reveals publish
  their thumbnails together; individually opening a sealed top-tier work retains
  its reveal dialog.
- Featured artwork supports rerolls, level increases, authentication,
  and eligible forgery returns. Featured works and works in the permanent
  collection cannot be offered to Collectors, quick sold, donated, submitted to
  a Historian, or auctioned. Buttons, bulk controls, API checks, and atomic
  disposal filters share these permissions and their explanatory messages.
  Repairs still require taking the item down. Original protections remain in
  force. In-place changes retain featuring; permitted removal or transfer actions
  update gallery metadata.
  Permanent collection membership is independent of featuring. A work can count
  toward both capacities and earns normal income, visitor attraction, and bonuses
  while featured. Stopping featuring keeps permanent works publicly visible,
  without featuring income or bonuses. Repair controls remain visible but disabled
  with an explanation while artwork is featured.
  Featuring an item preserves existing Collector tags, but Collectors ignore
  featured and permanent works, including legacy sale-tagged items.
  Feature-action hover text explains visitor attraction and money/XP earnings
  over time; unavailable actions retain the specific permission explanation.
  The legacy `REROLL_DISPLAY_ENABLE` / Marketing Manager gate is not required.
- Duper Tuesday prizes have separate first-, second-, and third-place
  replacement buffers, each retaining exactly two items. Administrators can
  edit queued rewards at `/admin/forgery-contest`; active prizes
  remain read-only. Drawings advance each queue in order and replenish it.
  The contest's Daily Events page shows all three current artwork rewards and
  the cash-reward rules in separate submission, voting, and reward sections.
  In New York time, entries are accepted Wednesday through Monday and remain
  hidden until Tuesday at midnight. Voting runs until Tuesday noon; winners
  stay visible until Wednesday at 12am, when the entry form returns.
  The forge dialog can create and submit an entry directly outside Tuesdays.
  Existing queues automatically retain their first two prizes per place.
- Displayed artwork generates the original hourly money and XP rewards. Rewards
  settle automatically when the player returns, without requiring a local
  background worker. Clicking artwork on the gallery wall opens the shared
  item dialog; taking it down remains a separate owner-only Inventory action.
  The dialog carries an explicit viewer-versus-other-player ownership context
  for future multiplayer galleries.
- Important asynchronous events are retained in persistent player
  notifications, including lottery wins, auction wins and returns, outbid
  notices, completed repairs, and forgery liabilities. Routine actions and
  item sales do not create notifications. The profile notification panel
  supports individual read/unread changes, deletion, mark-all-read, and
  clear-all.
- Database seeding creates five persistent test players. Administrators can
  open these accounts from the admin panel, exercise normal player gameplay,
  spawn bronze through platinum NPCs from the test gallery, and return to the
  still-authenticated admin session from the player header.
  The Archive tab shows a Reset archive button only for test players. It calls
  `POST /api/play/archive/reset` without a request body to delete the signed-in
  player's archive progress and discovery logs, and clear seen/pending markers on
  items originally generated for them, including private auction lots. The API
  requires normal player authentication, not test-account status. Other players'
  progress and original item provenance are preserved. The button reloads the
  page afterward so existing eligible thumbnails can trigger discoveries again.
- Meeting an Art Donor now generates the original quality-weighted, persistent
  unclaimed artwork offers and opens an accessible dialog with claim, sell, and
  decline actions for each item. Donor offer count, minimum condition, and
  starting level honor the applicable active Legendary Attributes. Offered
  artwork and other unclaimed drops are labeled as new or already owned.
- Meeting an Art Dealer generates persistent `for_sale` offers in the same
  dialog, with purchase prices plus purchase and decline actions. Purchases
  atomically charge the player before moving the item into inventory, and
  dealer offer count, pricing, starting level, and displayed-condition bonuses
  honor the currently applicable Legendary Attributes. Unresolved offers
  remain available in the Loot tab.
- Claimed, non-permanent artwork can be tagged for Art Collectors independently
  from Dealer `for_sale` offers. Meeting a Collector immediately selects one
  tagged work, applies the original quality and own-gallery payout formula,
  awards money or XP, and normally removes the item before showing an
  informational result dialog. Collector Legendary effects support
  condition/roll-count bonuses, keep-item rewards, XP-to-money interaction,
  additional sale offers, forgery detection reduction, cap-stepped maximum
  quality, and platinum Collector/Donor companion spawns. Auction, quest, and
  temporary reputation side rewards specific to Collectors remain deferred
  with explicit TODOs.
- Art Experts preserve the original two-stage interaction. They first reduce
  the highest positive reroll count on a claimed or displayed item according
  to visitor quality and own-gallery bonuses. Once no positive counts remain,
  they study a random displayed work and grant its rarity- and level-scaled
  Karma rewards. Active Donor and zero-count Legendary effects retain their
  original multiplier and XP behavior.
- Artwork promotion costs are identical across rarities and double at each
  level, requiring 25,550 total Karma to advance an item from Promotion Level
  1 to Promotion Level 10. Donation Karma uses ascending rarity values, so
  rarer donated works earn substantially more than common works.
- The public Auction House automatically maintains 20 system-generated lots.
  Expired auctions settle before missing slots are replenished with new
  one-hour listings, preserving the original recurring auction supply without
  creating overlapping batches.
- Art Historians create the original collection objectives: four distinct
  level-appropriate artworks with three normally required and up to eight
  active objectives. The Quests tab tracks each requested work against claimed
  and displayed inventory, supports cancellation, and enables reward claims
  without consuming collected items. Claims preserve rarity-scaled money and
  XP, bonus XP for extra and special-property targets, completed-quest totals,
  and Legendary or foil-Legendary item rewards for the highest quest tiers.
  Supported displayed Legendary effects retain quest-cap bypass, Marketing
  Manager target reduction, XP amplification, and auction-count money bonuses.
- Auctioneers activate time-limited market analysis, increasing active auction
  capacity and revealing condition, roll-count, level, and sought-item tools.
  Each encounter also creates short invitation-only auctions visible only to
  that player. Limited-access lots retain the original rarity amplification, quality
  duration bonuses, competitive bot bidding, own-gallery extensions, and
  supported Legendary count and starting-price adjustments.
- Benefactors grant the original quality-scaled, randomized cash donations,
  while Art Enthusiasts grant the original quality-scaled XP chunks. Both
  preserve own-gallery amplification, visitor-count effects, Benefactor
  displayed-condition bonuses, level progression, lottery rewards, and
  `MONEY_FOR_XP`. Their immediate rewards use lightweight green dollar and
  pink heart pop-out animations; the shared reward response includes an
  explicit presentation mode so future Legendary behavior can branch to a
  dialog without changing the reward transaction.
- Artwork images continue to resolve through the mock-S3/S3 storage abstraction.

## Modernization conventions

When porting or updating a legacy dialog, preserve its game logic first and its
visual identity second, but implement the interaction with modern web dialog
patterns. New dialogs must use accessible focus management, keyboard handling,
semantic labeling, and non-blocking React-compatible infrastructure rather than
reproducing the original Meteor or Blaze modal implementation.
