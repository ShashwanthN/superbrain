# Groups: design and build plan

**Status:** design agreed on 2026-12-28. Steps 1 to 3 are built and tested on an Android emulator, but not yet on a real phone. See [GROUPS_PLAN.md](GROUPS_PLAN.md) for how steps 2 and 3 were built.

Groups let people share what they save. A save goes to your own library and, if you pick one, to a group whose members can all see it. People in a group can have their own SuperBrain server, use a friend's, or have none.

- [1. The parts](#1-the-parts)
- [2. Sharing](#2-sharing)
- [3. People and groups](#3-people-and-groups)
- [4. Servers and sharing the load](#4-servers-and-sharing-the-load)
- [5. How a save travels](#5-how-a-save-travels)
- [6. Data](#6-data)
- [7. Safety rules](#7-safety-rules)
- [8. Build order](#8-build-order)
- [9. Step 1: fixes](#9-step-1-fixes)
- [10. Open questions](#10-open-questions)

## 1. The parts

| Part | Job |
|---|---|
| **Phone app** | Sends saves, shows personal posts and group feeds |
| **Server** (yours, or one you were let into) | Personal library and AI analysis |
| **Hub** (central, new) | Accounts, public profiles, groups, group posts and the list of links waiting for analysis |
| **Group** | People from any server, or with no server at all |

All groups live on the hub. The hub only sees what someone shares to a group; personal saves stay on personal servers.

**Why a hub.** SuperBrain has no users today: each person runs their own server, and one access token controls all of it. Two alternatives were rejected:

- **One shared server with many accounts:** its host could read everyone's saves and would pay for all the AI.
- **Servers talking to each other:** home servers are often offline, and there would be no way to look people up.

## 2. Sharing

### From Android's share sheet

```
Suggested row:   Family    Work    Trips     <- up to 3 groups
App row:         SuperBrain                  <- opens the group panel
```

- **Tap a group:** saves straight away to personal + that group, with no extra screen. A notification says "Saved to me + Family" with **Undo**. Members are notified a minute later, so an undo goes unseen.
- **Tap SuperBrain:** opens the app's own panel. This is the "choose group" button.

Android picks and orders the suggested row, so [an app can't guarantee that its groups appear](https://developer.android.com/training/sharing/direct-share-targets). We supply the 3 pinned or most-used groups; the SuperBrain icon is the reliable way in. Google advises against a suggested target that only opens another chooser, so "choose group" is not one of the 3.

### In the app's panel

- It shows 3 quick groups, "All groups" (search and create), collections and a Save button.
- Nothing is preselected, so nothing is shared by accident.
- You can pick up to 2 groups per save. After 2, the rest are disabled.
- The button always says where the save is going, such as "Save to me + Family".

### Where a save goes

| Picked | Default | "Group only" setting |
|---|---|---|
| No group | Personal | Personal |
| 1 or 2 groups | Personal + groups | Groups only; collections are disabled |

## 3. People and groups

**Profiles.** A profile has a handle, name and photo. It is private until its owner makes it public. Lookup finds public profiles only.

**Requests.** Any member can send a request, and nobody joins until they accept. Requests expire after 14 days. People can also decline, block or report.

**Roles.** There are two: owner and member. The owner can remove people and any post. Members can remove their own posts. An owner must hand over the group before leaving.

**Inside a group.** Each group has a feed, a member list and "Save to my brain", which copies a post to your library without running the AI again. New members see older posts.

| Case | What happens |
|---|---|
| Same link shared twice in a group | One post, showing both names |
| You delete your personal copy | The group copy stays |
| You edit your personal copy | The group copy doesn't change |
| You leave or are removed | You lose the feed but keep what you saved |
| AI analysis fails | The group still gets the link and title |

## 4. Servers and sharing the load

A host can allow two separate things:

| | Help a group | Host a person |
|---|---|---|
| **What it does** | Analyses links shared in that group | Keeps someone's personal library and analyses their saves |
| **How it's allowed** | Host switches it on per group and sets a daily limit | Person enters the Server ID, host approves |
| **Works from home Wi-Fi** | Yes, the server only calls out to the hub | No, it needs a public HTTPS address |

### Who analyses a group post

1. The sharer's own server, or the one hosting them, gets the first 2 minutes.
2. If it is busy, offline or doesn't exist, the job opens to servers helping that group.
3. The hub offers it to the server with the most daily allowance left, which spreads the load.
4. If that server stops partway, another takes over. After 3 failed tries, the post stays as a link and title with a "Try again" button.

Each link is analysed once per group. Everyone sees the result, marked "Analysed by Ravi's server".

### What each person gets

| Person | Personal saves | Group posts |
|---|---|---|
| Has a server | Own server | Own server first, then helpers |
| Hosted on a friend's server | Friend's server | Friend's server first, then helpers |
| No server | Kept on the phone as link and title until they join one | Helpers |

### Joining someone's server

1. The host turns on "Allow join requests" (off by default) and shares an ID such as `SB-7K4Q-M2XD`.
2. The other person enters it and sees only the server's name and its host.
3. They send a request, and the host approves or declines.
4. The approval is stored on the host's own server, so the hub can't let anyone in by itself.
5. The member's phone gets its own key, which the host can revoke. The host's access token is never shared.

The ID is not a password, and the host can replace it at any time. The server's address stays hidden until approval.

Joining a server and joining a group are separate. Being on the same server never shows people each other's saves; sharing only happens through groups.

| | Host | Member |
|---|---|---|
| Own saves, collections, search and export | Yes | Yes |
| See other people's saves in the app | No | No |
| AI keys, Instagram login, server reset | Yes | No |
| Approve or remove members, set daily limits | Yes | No |

- **More than one server:** a person can belong to several, but new personal saves go to one active server. Switching doesn't move old saves.
- **Leaving or removal:** new saves stop at once. The person gets 14 days to export, then their data is deleted. Their group posts stay on the hub.

## 5. How a save travels

```
Phone --personal save--> Your server (if you have one)
  |
  +----group share-----> Hub --job--> A server --result--> Hub --> Group
```

- The phone sends group shares straight to the hub, so people without a server can share too.
- A background task on the phone does the sending, so it survives the app closing or losing signal.
- Every save has one ID, so retries can't create duplicates.
- The group sees the link immediately; the summary fills in later.

## 6. Data

- **Hub:** users, groups, members, requests, group posts, analysis jobs, servers, helper settings, blocks and devices. FastAPI, Postgres and image storage. Sign-in is a one-time email code, so there are no passwords to store.
- **Server:** one shared analysis per link, plus a separate library, collections, sync, search, stats and export for each person. Deleting or re-analysing must not affect another person's copy. Everything already saved becomes the host's, and the current token keeps working for them.
- **Phone:** personal posts and group posts in separate tables, plus the list of saves waiting to be sent.

Thumbnails are copied to the hub, because members can't rely on reaching the sharer's server.

## 7. Safety rules

- AI keys, Instagram logins and the host's access token never leave the host's server.
- Other people's links never use the host's Instagram login unless the host allows it. Otherwise members could see posts from private accounts the host follows.
- Links to private or home network addresses are blocked. Otherwise a shared link could make a helper's server open devices on their home network.
- Groups get the link, title, summary, tags, category and thumbnail. Transcripts, raw analysis and collection names never leave the server. Summaries the user edited are left out, since they may hold private notes.
- Group membership is checked on every hub request. A server's hub key is its own, can be revoked and does nothing beyond its jobs.
- A hub can ask your linked server for the summary of any link. If that link is already in your library, it answers at once, so whoever runs the hub could check whether you saved a link they can guess, and read the AI's summary. Text you edited is never sent. Link your server only to hubs you trust; the app says so.
- A member's server decides the summary of a link they shared too. It can't change where the link leads.
- Someone hosting your library could technically read it, so the join screen says so.

## 8. Build order

| Step | What | Status |
|---|---|---|
| 1 | **Fix first:** token leak, private-address links, lost saves, mismatched web page IDs | Built, needs a real phone; see [section 9](#9-step-1-fixes) |
| 2 | **Hub:** accounts, profiles, groups and requests | Built, see [hub/](../hub/README.md) |
| 3 | **Sharing:** Android share sheet, app panel, group feed and "group only" | Built, needs a real phone; see [below](#still-to-test-on-a-phone) |
| 4 | **Load sharing:** helper servers and daily limits | Not started. Your own server already analyses what you share |
| 5 | **Hosting:** separate libraries per person, Server ID and approval | Not started |
| 6 | **Extras:** more notifications, reporting and the browser extension | Not started |

Helping comes before hosting because it is simpler and already lets people without a server use groups.

**Test early:** try the share sheet on a few real phones, since the suggested row may vary. Google doesn't publish how many groups one app can show there. One copy of Android's source sets it at 3, which fits our limit, but that isn't confirmed for every version.

## 9. Step 1: fixes

These problems exist today and would get worse once other people's links and accounts are involved. The work is on the `fix/groups-prerequisites` branch.

| # | Problem | Fix | Status |
|---|---|---|---|
| 1 | `/connect-info` gives the host's full access token to anyone with the server's address, unless `ENVIRONMENT=production` | Never return the token. No client used it: the QR code carries its own | Done, tested |
| 2 | A link can point the server at its own home network, directly, through DNS or through a redirect | Check the address at the moment of connecting, on every hop | Done, tested |
| 3 | Export downloads thumbnail addresses taken from saved pages, and the caption lookup accepts any address containing `instagram.com/p/` | Same check as #2 | Done, tested |
| 4 | Saves are lost when the server is busy: `/analyze` queues the link, then its own error handler removes it | Only remove a link the request itself was processing | Done, tested |
| 5 | The queue worker loses links: it deletes scheduled retries, hangs on long output and drops failures | Keep retries, discard output, retry failures up to 3 times, and check that a result was really saved | Done, tested |
| 6 | Links shared while offline are never resent: nothing adds to the resend queue | Store the link before sending it; remove it only once the server confirms | Done, needs a phone test |
| 7 | Web pages get different IDs on the phone and the server, so they can go missing from collections | Same ID method on both, the server's ID wins, and old collections are repaired | Done, needs a phone test |
| 8 | Re-analysing a post deletes the old version first, so a failed re-analysis can lose the post | Keep the old version until the new one is saved | Done, tested |
| 9 | With several server processes (Docker's default is 4), one that starts up takes over analyses the others are still running | Only requeue work whose process is gone, and run one queue worker | Done, tested |
| 10 | Resetting the access token changes it in one server process only, so the old token keeps working in the others | Read the token from one shared place | Done, tested |

### How the phone knows a link is safe

Every `/analyze` response for a valid link carries two headers:

| Header | Value |
|---|---|
| `X-SuperBrain-Shortcode` | The server's ID for the link. The phone switches to it if its own differs, as with short links |
| `X-SuperBrain-Save-State` | `complete`, `processing`, `queued`, `retry` or `failed` |
| `X-SuperBrain-Already-Saved` | `true` if you already had the link (in your library, or still being analysed). Undo deletes your personal copy only when this is `false` |

Any state but `failed` means the server has the link, so the phone can stop holding it. With no header (a tunnel error, for example) the phone keeps the link and tries again.

If the server later gives up on a link, `/analysis-status/{shortcode}` says `not_found` with `authoritative: true`, and the phone shows the link as failed.

### Still to test on a phone

An emulator with Android's newest version passed the sharing, offline and undo checks. Real phones differ most in the first two:

- Share a link from Instagram, YouTube and Chrome, and see how many groups the share sheet shows and how soon.
- Leave the phone alone for a few hours and check that alerts still arrive. Some phone makers stop background work.
- Share with the app closed, and with it already open, including a link that contains `%20`.
- Share in airplane mode, reconnect, then open the app.
- Share a short link (such as bit.ly) into a collection and check that it shows up there.
- Open the updated app with old collections and check that missing web pages reappear.

## 10. Open questions

- **2 groups:** read as 2 per save, not 2 per person.
- **Who runs the hub**, and where it is hosted. Whoever does will hold other people's accounts and shared posts.
- **Closing the library check** (see [section 7](#7-safety-rules)): the phone could tell your server which links it shared to which hub, and the server would refuse the rest.
- **Private groups that exist only on one server** are left out of the first version, because they would need a second copy of the whole groups system.
