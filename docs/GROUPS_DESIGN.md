# Groups: design

A group's own members host it, with no separate hub. The exact rules are in [GROUPS_PROTOCOL.md](GROUPS_PROTOCOL.md).

Groups let people share what they save. A save goes to your own library and, if you pick one, to a group whose members can all see it. People in a group can have their own SuperBrain server or none.

- [1. The parts](#1-the-parts)
- [2. Sharing](#2-sharing)
- [3. People and groups](#3-people-and-groups)
- [4. Hosts](#4-hosts)
- [5. How a save travels](#5-how-a-save-travels)
- [6. What is stored where](#6-what-is-stored-where)
- [7. Safety rules](#7-safety-rules)
- [8. How the phone knows a link is safe](#8-how-the-phone-knows-a-link-is-safe)

## 1. The parts

| Part | Job |
|---|---|
| **Phone app** | Holds who you are, sends saves, shows personal posts and group feeds |
| **Server** (yours, optional) | Your library and AI analysis. With "Host this group" on, it also hosts groups |
| **Group** | People, their shared links, and a list of hosts |

There is one thing to install, the SuperBrain server, and only for those who want one. "Hub" isn't a separate program: it is whichever of a group's hosts are up.

**Why members host.** An earlier version had a separate hub with its own database, accounts and email setup. Nobody would set that up next to a server, and when it was down, so was every group. With several hosts, one that is down is covered by the others.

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

**You are a key.** The first time you create or join a group, the app makes a key and asks for a name and, if you like, a photo. There is no email, password or account. A **recovery code** moves you to a new phone. Without it, you need a new invite.

**Joining.** By invite link or QR code. A link lasts 7 days, can be cancelled, and carries the addresses of up to 3 hosts, so it works while any of them is up. You can also ask people you already share a group with; they see it in the app and accept or ignore it. There is no search for strangers.

**Roles.** There are two: owner and member. The owner can remove people and any post, and change the name and photo. Members can remove their own shares and invite people. An owner must hand over the group before leaving.

**Blocking** is done on your phone: requests from someone you blocked aren't shown.

| Case | What happens |
|---|---|
| Same link shared twice in a group | One post, showing both names |
| You delete your personal copy | The group copy stays |
| You edit your personal copy | The group copy doesn't change |
| You leave | Your shares stay under your name, unless you choose to delete them too |
| Someone is removed | They lose the group, and all its invite links stop working. What they shared stays |
| Whoever leaves or is removed hosted it | Their server stops being a host, and the others carry on. If it was the only host, the group is gone; the app warns before leaving and refuses the removal |
| AI analysis fails | The group still gets the link and title, with "Try again" |

## 4. Hosts

- Whoever creates a group hosts it: **creating a group needs a server**. Any member with a server can switch on "Host this group" too.
- Every host has a full copy: posts, summaries, members. They copy changes to each other within seconds.
- The phone knows all hosts and uses any that answers. A share counts as sent once one host has it.
- A host that was off asks the others what changed before it answers.
- **At least one host needs an address that works from outside.** Hosts on home Wi-Fi without one still help: they keep a copy and write summaries.
- If a host's address changes, it tells the others, and phones learn it from any host that is up. If the only host's address changes, people need a new invite link; opening it updates the group they already have, after asking them.

### Who writes the summary

| The link was shared by | Analysed by |
|---|---|
| Someone whose server hosts the group | That server, at once |
| Someone without one | Another host, after 2 minutes. The next one takes over if it doesn't manage |

- A host sets how many links a day it analyses for others (30 by default, 0 for none).
- Each link is analysed once per group. Two hosts do it twice only if they can't reach each other.
- "Save to my brain" copies the finished summary without running the AI again.

### Limits of this design

- **Removing someone reaches a host when it hears of it.** A host that comes back while all others are off still knows the old list, and lets the person in until it reaches another host.
- **Hosts can read the group.** So can every member. The other hosts notice anything a host makes up, because every record is signed. Phones don't check the records themselves: a dishonest host could show wrong things **inside a group it hosts** to the phones that ask it. It can't touch your other groups or your library. So let only people you trust into a group.
- **A summary is one host's word.** A dishonest member could write a wrong one. It is shown as "Analysed by Ravi's server", and the link itself can't be changed.
- **Two owner's phones** used at the same moment, with hosts that can't reach each other, can make two versions of the group's settings. One wins and the other change has to be made again.

## 5. How a save travels

```
Phone --personal save--> Your server (if you have one)
  |
  +----group share-----> any host of the group <--copies--> the other hosts
                              |
                              +--> everyone's phone, at the next look
```

- A background task on the phone does the sending, so it survives the app closing or losing signal. If every host is off, the share waits.
- Every share is signed and has one ID, so retries and copies can't create duplicates, and an undo works even if it arrives first.
- The group sees the link immediately; the summary fills in later.

## 6. What is stored where

- **Host:** the group's records and pictures, in a file of their own next to the library. Stopping hosting deletes them.
- **Server:** the library. Links analysed only for a group stay out of it.
- **Phone:** the key (encrypted), personal posts and group posts in separate tables, plus the saves waiting to be sent.

## 7. Safety rules

- AI keys, Instagram logins and the access token never leave the server. Group requests don't use the access token.
- Other people's links never use the host's Instagram login. Otherwise members could see posts from private accounts the host follows.
- Links to private or home network addresses are refused. Otherwise a shared link could make a host open devices on its home network.
- Groups get the link, title, summary, tags, category and thumbnail. Transcripts, raw analysis and collection names never leave the server. Summaries the user edited are left out, since they may hold private notes.
- To someone outside a group, it doesn't exist.
- A phone checks that an answer was signed by the right host, so someone who takes over an old address can't pose as it.

## 8. How the phone knows a link is safe

Every `/analyze` response for a valid link carries three headers:

| Header | Value |
|---|---|
| `X-SuperBrain-Shortcode` | The server's ID for the link. The phone switches to it if its own differs, as with short links |
| `X-SuperBrain-Save-State` | `complete`, `processing`, `queued`, `retry` or `failed` |
| `X-SuperBrain-Already-Saved` | `true` if you already had the link (in your library, or still being analysed). Undo deletes your personal copy only when this is `false` |

Any state but `failed` means the server has the link, so the phone can stop holding it. With no header (a tunnel error, for example) the phone keeps the link and tries again.

If the server later gives up on a link, `/analysis-status/{shortcode}` says `not_found` with `authoritative: true`, and the phone shows the link as failed.
