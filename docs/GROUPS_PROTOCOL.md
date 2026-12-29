# Groups protocol, version 1

The contract between the phone app and SuperBrain servers that host groups. Change this file first, then the code. What Groups does and why is in [GROUPS_DESIGN.md](GROUPS_DESIGN.md). [shared/group_records.json](../shared/group_records.json) holds examples that the server and the Android code are both tested against.

## 1. The idea

- A **group** is a set of small signed **records**: "Asha shared this link", "Ravi joined", "the owner removed Tom".
- A **host** is a member's SuperBrain server that keeps all records of the group. A group has 1 to 10 hosts.
- Hosts copy records to each other. Everyone works out the group's state from the records with the same rules, so any host can answer for the group, and the order in which records arrive never matters.
- Records are signed by the person (or server) that made them. A host can hold records back, but can't invent or change them for other hosts. A phone doesn't get the records, so within a group it relies on the hosts of that group (section 5, merging).
- There are no accounts. A person is a key that their phone made.

## 2. Keys, text and signatures

- All keys are Ed25519. An **ID** of a person or server is its public key. `b64` below means base64url without padding; an ID is 43 characters.
- A signature is over UTF-8 text that starts with a purpose line, so one kind can't pass for another. `\n` is one line feed. Signatures are sent as `b64`.
- Times (`t`) are whole milliseconds since 1970, UTC.
- Unknown JSON fields are ignored in requests and replies, but not in records (section 3).

**Person key.** 16 random bytes, the *secret*. The key's 32-byte seed is `SHA-256("superbrain-identity-1\n" + secret)` (the secret as raw bytes).

**Recovery code.** `secret + first 4 bytes of SHA-256(secret)`, in base32 (RFC 4648): 32 characters, shown as 8 groups of 4 joined with `-`. Reading ignores case, spaces and dashes, and checks the last 4 bytes. It may be followed by `@` and up to 3 host addresses joined with `,`, so that a new phone knows where to ask: `GET /g/v1` tells it the server's ID, and `/changes` with no groups lists the person's groups there.

**Server key.** A random 32-byte seed the server makes once and keeps with its other secrets.

## 3. Records

```
{"p": "<payload: JSON text>", "s": "<signature>"}
payload: {"v": 1, "g": "<group ID>", "k": "<kind>", "a": "<author ID>", "t": <time>, "d": {...}}
```

- The signature is over `superbrain-record-1\n` + `p`, exactly as sent. Nobody re-formats `p`.
- A record's **ID** is `b64(SHA-256(p))`. The same ID again changes nothing.
- The payload has exactly these six fields, and `d` exactly the fields of its kind. Anything else is refused. `p` is at most 64 KB for a `charter` and 32 KB for others.
- An author's clock may be wrong. Records more than 10 minutes in the future are refused. A phone makes sure that each of its records has a higher `t` than its last. It corrects its clock by what the group's hosts told it (section 5), and signs a share again that was refused because its clock was fast.

### Signed by a person

| Kind | `d` | Meaning |
|---|---|---|
| `charter` | see section 4 | The owner's document: name, owner, who is in |
| `invite` | `{key, to, epoch, expires}` | Lets people join. `key` is the public half of the invite's own key. `to` is null, or the one person it is for |
| `cancel` | `{key}` | Ends an invite. By its author or the owner |
| `join` | `{key, proof}` | Joins with an invite. `proof` is the invite key's signature over `superbrain-join-1\n<group>\n<person>`, or null for an invite with `to` |
| `leave` | `{}` | |
| `profile` | `{name, photo}` | Name of 1 to 50 characters; `photo` is a blob hash or null. The latest counts |
| `share` | `{url, title}` | `title` may be null |
| `undo` | `{shares: [record IDs]}` | 1 to 200. By the shares' author, or the owner for anyone's |
| `retry` | `{link_id}` | Forgets earlier `failed` records of this link |
| `host` | `{server, name, address, on, proof}` | "My server hosts this group" (`on: true`) or no longer does. `proof` is the server's signature over `superbrain-host-1\n<group>\n<person>` |
| `ask` | `{to, group, name, key, hosts, expires}` | Made in a group both people are in: invites `to` to another group. `key` names an invite there with the same `to`. `hosts` is `[{id, address}]` |
| `forget` | `{}` | Hosts delete this person's shares and profile up to this time |

### Signed by a server

| Kind | `d` | Meaning |
|---|---|---|
| `address` | `{address}` | The server's address changed |
| `summary` | `{link_id, title, summary, tags, category, thumbnail}` | At most 300, 20,000, 30 tags of 60, and 60 characters. `thumbnail` is a blob hash or null. Everything but `link_id` may be null; `tags` is a list |
| `failed` | `{link_id, reason}` | This server can't analyse the link |

An `address` is an origin: `https://…`, or `http://…` for a private or local address only (Tailscale's 100.64.0.0/10 counts as private: it encrypts what it carries). null means the server can't be reached from outside. It can still host: it fetches from the others.

## 4. The state of a group

A pure function of the set of valid records. "Latest" means the highest `t`, then the lowest record ID.

### Charter

```
d: {version, prev, nonce, owner, name, photo, epoch, members: [IDs], past: {ID: [t, removed]}, deleted}
```

- **First one:** `version` 1, `prev` null, `g` empty, `epoch` 1, `owner` = author, `members` = [owner], `past` = {}, `deleted` false, `nonce` 16 random bytes in `b64`. The **group ID** is the ID of this record.
- **Next ones:** `prev` is the ID of the one before, `version` one higher, `nonce` null, author = the previous `owner`.
- `epoch` stays or rises by 1. If it stays, `members` and `past` are the same as before. If it rises, the owner writes them anew: `members` contains the owner; `past` maps everyone who left or was removed to the time up to which their shares count and whether the owner removed them (1) or they left (0).
- The owner's phone raises the epoch **only to remove someone**. That ends every invite.
- A new `owner` must be a member at that point.
- **Two charters with the same `prev`:** take, in this order, the one that is `deleted`, changes the owner, raises the epoch, has the lowest `t`, has the lowest ID. Hosts refuse a charter from a phone if its `prev` is no longer the current one (409 `stale`), so this only happens when hosts couldn't reach each other.
- After `deleted`, hosts keep only the charters and answer 410 `group_deleted`.

### Members

With the current charter (epoch `e`):

1. `E` starts as the charter's `members`.
2. Add the author of a `join` when its invite has `epoch` = `e` and an author in `E`, `join.t` is not after `expires`, not after a `cancel` of that key by the invite's author or the owner, and not after the inviter left; the proof is right, or `to` is this person. Someone in `past` with 1 can only come back through an invite with `to` made by the owner. Repeat until nothing changes.
3. **Left:** someone in `E` with a `leave` later than their latest `join` (or without a `join`). Doesn't apply to the owner.
4. **Members** are `E` without those who left.

`expires` is at most 30 days after the invite's `t`. A group has at most 100 members; hosts check that when a `join` arrives from a phone, not in this function.

### Whose records count

A person's records count up to their **limit**: no limit for members; the time of their `leave` for those who left in this epoch; the `past` time for others in `past`; everyone else's don't count. `invite`, `ask`, `host` and `retry` need a current member.

A server's records count if a `host` record of a person names it with a right proof, up to that person's limit.

### Hosts

For each member and server, the latest `host` record; it is a host if `on`. Its address is the one in that record or in a later `address` record of the server.

### Posts

- The hosts work out a share's `link_id` and content type with `validate_link`'s rules, without opening the link. A share whose link isn't allowed is refused.
- A share is **live** if it counts, no counting `undo` names it (whatever the times), and no `forget` of its author is as late or later.
- One **post** per `link_id` with a live share. Its URL is the canonical one for Instagram and YouTube, otherwise that of its first live share (lowest `t`, then ID). Short links keep their short address, and so do Instagram's `instagram.com/share/<code>` links, whose code isn't the post's ID.
- **Summary:** the counting ones, best first: from a server whose person has a live share of the link, then lowest `t`, then lowest ID.
- **Title:** the summary's, otherwise the first live share's that has one.
- **Status:** `ready` with a summary. Otherwise `failed` if there is a counting `failed` record later than every counting `retry`, else `waiting`.

### What hosts delete

A share's record is dropped for good only when its own author undoes it or a `forget` of theirs covers it. Hosts remember those IDs and refuse them from then on. An owner's `undo` hides the share but keeps its record, since who the owner is can change as more records arrive. Blobs that nothing names are deleted after a day.

### Known limits

- Times are chosen by the author. A member's server could pass on a `join` with an old date for an invite that has ended. A member can invite people anyway, so this gives them little; the owner sees every member and can remove them.
- A member's server can fill the group with up to 50,000 records.
- A former owner whose server still hosts the group could, with a changed app, sign an old-looking charter from before the handover, and it could win. Hosts can't tell which came first. Removing that person ends it: their server is then no longer a host, and phones can't bring in a charter that isn't based on the current one.
- Whoever knows the ID of a member or host can claim it for large requests until their signature is checked, and so slow down large requests to a server for a while. The limits above keep it to a part of the room for each ID.
- A new host whose person joined through a host that has gone off is taken by the others only while that invite works and they know of it.
- An owner's phone builds the list of former members from what a host tells it. It refuses changes to who was removed and dates that can't be, but a dishonest host can leave someone out who left, or give a wrong date for them.
- A former owner's `undo` and `cancel` count for the time they were the owner.

## 5. Requests

All routes start with `/g/v1`. Bodies are JSON unless stated otherwise. Redirects are never followed.

**Signed requests** carry `X-SB-Key` (person, server or invite key), `X-SB-Time` and `X-SB-Sign`, a signature over

```
superbrain-request-1\n<METHOD>\n<path with query>\n<ID of the server asked>\n<time>\n<b64(SHA-256(body))>
```

Time may be off by 5 minutes; otherwise 401 `clock` with `time` in `error`, and the caller corrects its clock for this server and tries once more.

**Signed replies.** Every reply to a signed request has `X-SB-Sign`, the server's signature over

```
superbrain-response-1\n<the request's X-SB-Sign>\n<status>\n<b64(SHA-256(body))>
```

A caller treats a reply without a right signature as no reply: another server may have taken over the address. (A proxy's own error page has no signature either.)

**Errors:** `{"error": {"code", "message"}}`

| Status | Code | When |
|---|---|---|
| 401 | `unauthorized`, `clock` | Signature missing or wrong |
| 404 | `not_here` | This server doesn't host the group, **or you aren't in it** |
| 409 | `stale` | The charter's `prev` isn't current |
| 410 | `group_deleted` | |
| 422 | `invalid`, `link_not_allowed` | |
| 413 | `invalid` | Body too large. 64 KB for anyone who isn't a member or host of a group here; otherwise 4 MB for `records`, 5 MB for `blobs`, 128 KB for `sync` |
| 429 | `slow_down` | With `Retry-After`. Also when 16 bodies over 64 KB are arriving, or 3 from the same key |
| 503 | `catching_up` | Just started and still asking the other hosts. With `Retry-After` |

### For anyone

| Route | |
|---|---|
| `GET /g/v1` | `{id, name, protocol: 1, time}`. Not signed |
| `GET /g/v1/blobs/{hash}` | The picture (WebP). Its name is its secret. Not signed |
| `POST /g/v1/preview` `{group}` | Signed with an invite key: `{name, photo, member_count, invited_by, expires, version, hosts: [Host]}`; `invited_by` is a name. 404 `invite_invalid` |
| `GET /i` | The page behind an invite link |

### For people

`POST /g/v1/records` `{records: [1 to 50]}` → `{results: [{id, status: "new"|"known"|"refused", code}]}`. All records must be the caller's own. `code` is one of the error codes, or `removed` (only the owner can ask you back), `group_full`, `too_many_hosts`. A `join` and the joiner's `profile` go in one request. Records of a group this server doesn't host: `not_here`. Someone who isn't in the group gets `not_here` for everything, as if it weren't hosted.

Limits for one person in one group, from phones: 2,000 invites, joins and the like, 100 leaves and forgets, and undos naming at most 1,000 shares the host doesn't know. An `undo` that names a record which isn't a share is `invalid`. Someone no longer in the group can only undo shares of theirs that the host knows.

`PUT /g/v1/blobs`, the body is a JPEG, PNG or WebP of at most 5 MB → `{hash}`. For members of a group hosted here. The server re-encodes it (512 px, no metadata); `hash` is `b64(SHA-256)` of the result.

`POST /g/v1/changes` `{groups: {group ID: cursor|null}}`

```
{in: [group IDs],              every group here you're a member of
 groups: [Group],              those that are new to you or changed
 posts: [Post],                new or changed; at most 200
 undone: {group: [share IDs]}, since the cursor
 out: {group: {version, reason: "removed"|"left"|"deleted"}},   asked about, and you're not in it any more
 not_here: [group IDs],        asked about, and not hosted here
 cursors: {group: cursor},     for this server only
 more: bool,
 asks: [{id, from: Person, group, name, key, hosts, expires}]}  open ones for you
```

```
Person {id, name, photo}
Host   {id, name, address, person}
Group  {id, name, photo, owner, version, epoch, created_at, members: [Person + {joined_at}], hosts: [Host],
        invites: [{key, by, to, expires}],    yours, or all for the owner
        base: {prev, members, past, next: {members, past}}}
                                              for the owner. `members` and `past` as in the current charter, for a next one
                                              with the same epoch; `next` has them as of now, for one with a new epoch
Post   {group_id, link_id, url, content_type, title, summary, tags, category, thumbnail,
        status, analysed_by: {server, person}, shares: [{id, person, t}], updated}
```

Times in these are milliseconds. A cursor is text that only its server understands; an unknown one starts from the beginning.

**How a phone merges replies of different hosts.** One host may be behind another.

- What a server says about a group counts only if the phone knew it as a host of that group before the reply. The person's own server is believed about any group, and so is any server about unknown groups while restoring a recovery code.
- It keeps every undone share ID it was told. A post shows while it has a share that isn't undone.
- Shares are added up, never dropped, except when `undone`. A `ready` post never goes back to `waiting` or `failed`.
- A `Group` replaces the stored one unless its `version` is lower. `out` counts unless its `version` is lower.
- The same server ID with different addresses in two groups is asked separately, each only about the group that names that address.
- An `ask` counts only if its sender is a member of a group that server may speak about, and shows the name known there. It is hidden once the person is in that group, ignored it or blocked its sender. Hosts aren't told.
- `not_here` and groups missing from `in` mean nothing by themselves: ask another host.
- About one sync in ten asks any host rather than the one that last worked, so a phone doesn't stay with one that is out of date.
- A group the person left, or was told `out` of, stays away for a day even if a host that is behind still lists it, unless its `version` is higher or the person joins again.

### For hosts

`POST /g/v1/sync` `{group, after: cursor|null, wait: 0 to 25, working: [link IDs]}` → `{records: [...], cursor, more, working: [link IDs]}`. Signed with a server key that is a host of the group by the records this server has. Everything this server has, in the order it arrived; up to 500 records or 2 MB. With `wait` it answers as soon as there is something new.

A server that was a host and isn't any more (its person was removed or left, or it stopped) gets the records that show this and nothing newer: the charters up to that moment, that person's `leave` and the server's `host` records. A server that knows it isn't a host keeps its copy, but answers `not_here` for the group to its members, and asks another host once a minute whether it is one again.

`POST /g/v1/records` also works for a host, with records of anyone, but only of groups it hosts too.

A host that was just added sends its `host` record, with that person's `join`, in a `records` request of its own, before anything else. It is taken only if the author is a member by the records already here, or if the `join` names an invite that this server has and that still works now. The join's own date isn't enough, since an ended invite could be used with an old one.

- Every host keeps a `sync` request open to every other host that has an address.
- A host without an address also sends its new records to them.
- When a server starts, it asks the other hosts of a group once before it answers for that group (at most 20 seconds). So a host that was off learns about removals first.
- Records from hosts are checked like any others (signature, shape, time). One that doesn't count now may count later, so it is kept. Limits per group: 50,000 records.
- A blob named by a record and missing here is fetched from the other hosts and must match its hash and be a WebP of at most 1 MB and 1024 px. A host without an address brings its pictures along with `PUT /g/v1/blobs`; those are checked in the same way and stored unchanged.
- A record from a host that is more than 10 minutes in the future is held back until its time comes, for at most a day.
- A server only contacts public addresses. `GROUPS_ALLOW_LOCAL=1` allows private ones, for trying things out at home.

## 6. Who analyses

Any host may write a `summary`. To avoid double work, a server starts on a waiting link:

- at once, if its person has a live share of it;
- otherwise after 2 minutes, plus 3 minutes for each host before it when the hosts are sorted by `SHA-256(link_id + server ID)`, and only within its daily limit for other people's links (30 by default, 0 turns it off);
- not while another host lists it in `working` (heard in the last 2 minutes).

If the library gets a text for a link later, after a `failed` record too, the server still sends the `summary`.

A server never uses its Instagram login for other people's links. Such posts stay out of its person's library. What the person edited is never sent, only what the AI wrote.

## 7. The person's own server

With its access token in `X-API-Key`, as for its other routes:

| Route | |
|---|---|
| `GET /host` | `{id, name, address, daily_limit, groups: [{id, name, members, hosts, synced_at}]}` |
| `PUT /host` `{name?, address?, daily_limit?}` | Same. An empty `address` goes back to the tunnel's. `daily_limit` is 0 to 1000. The server signs an `address` record for each group if the address changed |
| `POST /host/proof` `{group, person}` | `{server, name, address, proof}`, for a `host` record |
| `PUT /host/groups/{id}` `{records: [...], peers: [{id, address}]}` | Starts hosting. A new group: `records` has its charter, the owner's profile and `host`. An existing one: the server fetches it from `peers`, also if its own copy says it may not host it. Replies when it has the charter, 502 `unreachable` if nobody answered |
| `DELETE /host/groups/{id}` | Sends what the others don't have yet, then deletes the group here. The phone signs `host` with `on: false` first. 502 `unreachable` if no other host answers; `?force=1` deletes it all the same |
| `POST /library` | "Save to my brain", as before. `thumbnail_url` may be a blob on a host; if this server has that blob itself, it uses its own copy |

`start.py` tells the server its public address when it opens a tunnel. An address set by hand wins.

## 8. Invite links

```
https://<a host's address>/i#<payload>      superbrain://invite#<payload>
payload: b64(JSON {"v": 1, "g": group ID, "s": b64(16 random bytes), "h": [[server ID, address], ...]})
```

- The invite key's seed is `SHA-256("superbrain-invite-1\n" + the 16 bytes)`.
- The part after `#` isn't sent to the web server. The page's script turns it into the `superbrain://` link.
- `h` lists up to 3 hosts, so the invite works while any of them is up. The app reads the link itself and doesn't need the page.
- Opening an invite for a group you're already in changes nothing, unless none of its hosts answers. Then the app shows the addresses the link has, and uses them if you say yes. A link is no proof that a server hosts the group.
