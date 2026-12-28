# Groups: build plan for steps 2 and 3

**Status (2026-12-28):** stages A to E are built on the `feat/groups` branch and tested together on an Android emulator. Still to do: the [checks on real phones](GROUPS_DESIGN.md#still-to-test-on-a-phone), including the share sheet trial from stage 0, and hosting a hub for real.

[GROUPS_DESIGN.md](GROUPS_DESIGN.md) says what Groups does. This says how to build steps 2 (hub) and 3 (sharing), which together make Groups usable. Steps 4 to 6 are outlined at the end.

| Stage | Result | Needs |
|---|---|---|
| [0. Finish step 1](#stage-0-finish-step-1) | Saves proven on a phone; share sheet tried out | An Android phone |
| [A. Hub](#stage-a-hub) | Accounts, profiles, groups and requests work through an API | Hosting to go live |
| [B. Accounts and groups in the app](#stage-b-accounts-and-groups-in-the-app) | Sign in, create a group, get people into it | A |
| [C. Sharing and the group feed](#stage-c-sharing-and-the-group-feed) | Links shared from the app's panel appear for everyone | B |
| [D. Summaries](#stage-d-summaries) | Group posts get the AI summary from the sharer's server; "group only" works | C and stage 0 |
| [E. Share sheet and notifications](#stage-e-share-sheet-and-notifications) | One-tap sharing from other apps, Undo, alerts | C |

Groups is usable by a few friends after stage C, and complete for people with their own server after stage E.

## 1. Decisions

| Question | Decided |
|---|---|
| Who runs the hub? | Anyone can. The app lets people use any hub, and more than one at once. Invite links carry the hub's address |
| Original project or your own app? | Your own app, with its own package name and signing key. Nothing is pushed to `sidinsearch/superbrain` |
| Joining by invite link or QR code? | Yes. Without it, people with private profiles couldn't form a group. A link lasts 7 days and can be cancelled |
| Firebase for alerts? | No. It would tie every self-run hub to one Google project. The phone checks for new posts in the background instead, about every 15 minutes at best. Instant alerts through [UnifiedPush](https://unifiedpush.org) and a server such as ntfy can be added later |

**What several hubs mean:** accounts, groups and requests belong to one hub, and finding people by handle works within a hub. A save can go to 2 groups even if they are on different hubs.

The exact hub contract is in [hub/API.md](../hub/API.md).

## 2. What the code changes about the design

| Found | Effect on the plan |
|---|---|
| Group posts would have no summaries until step 4, because only step 4 has servers doing jobs | Move one part forward: in stage D, your own server does the jobs for links you share. Step 4 then only adds helpers and limits |
| Everything the server analyses goes into the personal feed | Stage D adds an "in my library" marker. Without it, "group only" posts and other people's links would show up in the host's feed |
| The server overwrites the AI summary when you edit it, so it can't tell the two apart | Mark edits from now on. For older posts, treat any that changed after analysis as edited and don't share their summary |
| `/analyze` holds the connection until the analysis ends, which can take minutes | Add `wait: false`, which queues the link and replies at once |
| Expo's background tasks run every 15 minutes at best | Sending uses Android's WorkManager directly, in Kotlin. The `android/` folder is already edited by hand, so this fits |
| The app has no secure storage for a sign-in key | Keep the hub key in the native module, encrypted with Android's Keystore |
| Docker runs 4 server processes by default, and they interfere with each other | Fix in stage 0, see below |

## Stage 0: finish step 1

1. **Phone test** of the four checks in [section 9 of the design](GROUPS_DESIGN.md#still-to-test-on-a-phone).
2. **Share sheet trial.** A throwaway build with three made-up groups, tried on two or three real phones. It answers how many groups show and how soon, before stage E depends on it.
3. **Fix the server when it runs several processes** (done):
   - A process that starts or restarts takes over analyses that others are still running, so they run twice. Confirmed by a test. Only requeue work whose process is really gone.
   - Each process runs its own queue worker. Let one hold the job at a time; stage D needs the same for the hub connection.
   - Resetting the access token changes it in one process only, so the old token keeps working in the others.
4. **Keep the old version of a post** until its re-analysis succeeds (#8 in the design). Done.

**Done when:** the phone checks pass, and a test with two server processes shows each link analysed once.

## Stage A: hub

A new `hub/` folder in this repo, deployed separately: FastAPI, Postgres, database migrations from day one, and a Docker Compose file. Profile photos and thumbnails go on a disk volume.

### Data

| Table | Holds |
|---|---|
| `users` | Email, handle, name, photo, public or private |
| `login_codes` | Hashed code, expiry, failed tries |
| `devices` | Hashed sign-in key per phone, last seen |
| `groups` | Name, photo, owner, change counter |
| `memberships` | Group, person, role |
| `requests` | Who asked whom into which group, status, expiry |
| `invites` | Hashed link code, group, creator, expiry |
| `blocks` | Who blocked whom |

### API

See [hub/API.md](../hub/API.md).

### Rules

- **Codes:** 6 digits, valid for 10 minutes, 5 tries, limited per email and per address, and tied to the phone that asked. The reply never reveals whether an email has an account.
- **Sign-ups are closed at first:** a new account needs a group invite or an email address you've allowed.
- **Keys:** random, stored hashed, one per phone, and can be revoked.
- **Membership:** one shared check guards every group route. To someone outside the group, it doesn't exist (404, not 403).
- **Lookup:** public profiles only, by the start of a handle, rate limited. Email addresses are never shown to anyone.
- **Blocking:** a blocked person can't find you or send you requests, and isn't told.
- **Deleting an account** removes the profile, memberships and photo. Owners must hand over or delete their groups first.
- **The hub never opens a shared link itself**, so shared links can't be used to attack it.

**Done when:** tests cover every route as owner, member, outsider and blocked person, and a run through the whole flow (sign up, create, invite, join, remove, delete account) passes against a real Postgres.

## Stage B: accounts and groups in the app

- **Sign-in:** email, then code. It's optional: the app works as today without an account.
- **Profile:** handle, name, photo, and a public switch that is off by default.
- **Groups section in Library:** list, create, and a group page with members. The owner gets rename, remove, hand over and delete.
- **Adding people:** search by handle, or share an invite link or QR code. The QR scanner screen exists already.
- **Requests:** a badge and a list to accept, decline or block.
- **No server set up:** saves are kept on the phone and shown as "Saved on this phone", not as "analyzing".
- **Hubs:** add one by address or by opening an invite. The app shows the address before you sign in, and requires HTTPS except on a local network.
- **Code:** a separate `hubApi.ts` for the hub, so its key can never be sent to a server or the other way round.

**Done when:** two phones can sign up, form a group through each way of joining, and leave it.

## Stage C: sharing and the group feed

### Hub

Adds `group_posts` (link, title, summary, tags, category, thumbnail, status) and `post_sharers` (who shared it, when, share ID).

- **Same link twice:** the hub gives links the same IDs as the server and phone, so one post shows both names. All three are tested against one shared list of example links.
- **Short links** can't be matched until a server has opened them, so duplicates merge when the result arrives.
- **Changes** are numbered inside each group, so a phone can't miss one when two people share at the same moment.
- Links to private addresses are refused.

### Phone

- **Sending:** one Kotlin sender (WorkManager) for both personal saves and group shares. It waits for a connection and carries on after the app closes. It replaces the sending half of the queue built in step 1; its rules for when a link is safe stay.
- **Share panel:** 3 quick groups (pinned, then recent), "All groups" with search and create, up to 2 picks, and a button that names where the save goes.
- **Feed:** its own local tables. Pull to refresh, sharer names, "Save to my brain", remove.
- **Removed from a group:** its posts are deleted from the phone at the next sync.

**Done when:** a link shared in airplane mode with the app closed reaches the group once the phone is back online, exactly once, and shows up on the second phone.

## Stage D: summaries

1. **Link your server:** one button in Settings. The phone gets a key from the hub and hands it to your server. That key can only take jobs and return results.
2. **Jobs:** sharing a link creates a job. Your server asks the hub for work, so it runs from home Wi-Fi with no open ports. A job not finished in 15 minutes is handed out again, up to 3 tries.
3. **On the server:** jobs use the existing queue. Your own saves go first, and a link that is already analysed isn't analysed again.
4. **What is sent:** title, summary, tags, category and a resized thumbnail. Instagram's image links expire, so the picture itself is copied. Nothing else leaves the server.
5. **"In my library" marker:** existing posts are all marked. The feed, sync, search, categories, stats and export show only marked posts. Saving a link later simply marks it.
6. **"Group only" setting:** the server analyses the link without marking it. Collections are disabled for that save.
7. **"Save to my brain":** copies the group's result to your server without running the AI.

**Done when:** a shared link gets its summary from the sharer's server; a "group only" link never appears in their feed, search, stats or export; and stopping the server halfway through leaves the job to be retried.

## Stage E: share sheet and notifications

- **Share row:** up to 3 groups as Android sharing shortcuts, refreshed when groups change and removed when you leave or sign out.
- **One tap:** saves to personal + that group with no screen, or to the group only if that setting is on. A notification says where it went, with **Undo**.
- **Undo** removes the group post and the personal copy, unless you already had that link saved.
- **Alerts:** "Asha shared a recipe in Family". The phone checks in the background and skips anything shared less than a minute ago, so an undo goes unseen. Several become one alert. Each group can be muted.
- **Requests** also send an alert.

**Done when:** it works on the phones from the stage 0 trial, with the app closed, and an undone share never causes an alert.

## 3. Risks

| Risk | What we do |
|---|---|
| Android doesn't show the groups | Try it in stage 0. The app's own panel always works |
| Phone makers stop background work | The app also sends when opened, and unsent links show as waiting |
| The hub is down | Personal saves don't use it. Group shares wait on the phone |
| The hub leaks data | It holds only emails, profiles and what was shared. Keys and codes are stored hashed; backups are encrypted |
| Someone misuses a group | Block and remove from stage A. Reporting must exist before strangers can sign up |
| Old servers with new apps | The app checks what the server supports and hides "group only" and server linking if it's too old |

## 4. After this

| Step | Outline |
|---|---|
| 4. Load sharing | Other members' servers can take jobs: a switch per group, a daily limit, and the choice of server by allowance left. Never uses the host's Instagram login |
| 5. Hosting | Separate libraries per person on one server, Server ID, approval and member keys. The largest change to the server; it builds on the "in my library" marker |
| 6. Extras | Reporting, more alerts, browser extension |

Sign-ups stay closed to strangers until reporting (step 6) is done.
