# Groups: build plan

> **Note (2026-12-28):** This plan describes the transition from the earlier hub version and has been superseded. It is kept here as history. See [GROUPS_DESIGN.md](GROUPS_DESIGN.md) for the design and [GROUPS_PROTOCOL.md](GROUPS_PROTOCOL.md) for the current protocol.

**Status:** started 2026-12-28 on the `feat/groups` branch. [GROUPS_DESIGN.md](GROUPS_DESIGN.md) says what Groups does, [GROUPS_PROTOCOL.md](GROUPS_PROTOCOL.md) is the exact contract.

The first version had a separate hub (`hub/`). It worked, but nobody would set up a hub next to a server, and one hub being down stopped every group. This plan replaces it: members' servers host the group together.

## Decisions

| Question | Decided |
|---|---|
| Who hosts? | Members who switch it on, several per group. One being down is covered by the others |
| Accounts | None. The phone holds a key; a recovery code moves it to a new phone |
| Finding people | Invite link or QR code, and requests to people you already share a group with. No search |
| Original project or your own app? | Your own app, with its own package name and signing key. Nothing is pushed to `sidinsearch/superbrain` |
| Firebase for alerts? | No. The phone checks in the background, about every 15 minutes at best. [UnifiedPush](https://unifiedpush.org) can be added later |
| Database | SQLite, in its own file next to the library. Nothing extra to install |

## Stages

| Stage | Result | Done when |
|---|---|---|
| **1. Records** | The server checks, stores and combines signed records | Any order of arrival gives the same group; every rule of the protocol has a test |
| **2. Hosts** | Routes for phones and hosts, copying between hosts | Three servers in a test: any one can be off, and all end up equal once back |
| **3. Summaries** | Hosts analyse shared links through the existing queue | A link is analysed once; the library stays untouched |
| **4. Android code** | Key, signing, sending to any host, alerts | A share goes out while the first host is down |
| **5. App** | Profile, recovery, create, join, host switch, feed from several hosts | No screen mentions a hub |
| **6. Clean-up** | `hub/` and the old server link are gone, docs match | |
| **7. Checks** | Whole system on the emulator with two hosts, security review, then a real phone | |

## Kept from the first version

Share sheet and panel, one-tap sharing with Undo, offline sending, group feed, "Group only", "Save to my brain", mute and pin, link IDs, and the server's handling of links that only a group asked for.
