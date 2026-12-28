# Hub API, version 1

The contract between the hub, the phone app and SuperBrain servers. Change this file first, then the code. What Groups does is in [GROUPS_DESIGN.md](../docs/GROUPS_DESIGN.md).

## Basics

- Anyone can run a hub. A phone can be signed in to several; accounts, groups and IDs belong to one hub and mean nothing on another. The app identifies a hub by its origin (`https://hub.example.com`).
- All routes are under `/v1` and use JSON, unless stated otherwise. Unknown request fields are ignored.
- IDs are UUID strings. Times are UTC, ISO 8601, ending in `Z`.
- `Authorization: Bearer <key>`. Phone keys start with `sbu_`, server keys with `sbs_`. Each kind is refused on the other's routes (401 `unauthorized`).
- Errors: `{"error": {"code": "handle_taken", "message": "Human-readable text"}}`.

| Status | Code | When |
|---|---|---|
| 401 | `unauthorized` | Key missing, wrong or revoked: the app signs out of this hub |
| 403 | `forbidden` | You can see it but may not do this |
| 404 | `not_found` | Doesn't exist, **or you're not allowed to know it does** |
| 422 | `invalid` | Bad input (more specific codes below) |
| 429 | `slow_down` | With a `Retry-After` header in seconds |

A group is 404 to everyone outside it, on every route.

### Objects

```
Person  {id, handle|null, name, photo_url|null}
Me      Person + {email, is_public, created_at}
Group   {id, name, photo_url|null, role: "owner"|"member", member_count, owner: Person, created_at}
Request {id, group: {id, name, photo_url, member_count}, from: Person, to: Person, created_at, expires_at}
Post    {id, group_id, link_id, url, title|null, summary|null, tags: [], category|null,
         content_type: "instagram"|"youtube"|"webpage", thumbnail_url|null,
         status: "waiting"|"ready"|"failed", analysed_by|null,
         sharers: [{person: Person, shared_at}], created_at, updated_at}
```

## Hub

`GET /v1/hub`, no key: `{name, api_version: 1, signup: "closed"|"open"}`

## Sign-in

| Route | Body | Reply |
|---|---|---|
| `POST /auth/code` | `{email, invite?}` | 202 `{request_id}`, whether or not the email has an account |
| `POST /auth/verify` | `{email, request_id, code, device_name, invite?}` | 200 `{key, user: Me, is_new}`; 401 `code_invalid` |
| `DELETE /auth/session` | | 204, revokes this key |

- Codes: 6 digits, 10 minutes, 5 tries, one use. A code works only with the `request_id` of its own request, so a stranger who asks for codes for your email can't use up your tries. Signing in ends all open codes for that email.
- Limited per address, per email from one address, and per email overall.
- With `signup: "closed"`, a new account needs a valid `invite` code or an allowed email address. Otherwise no email is sent, and the reply is still 202.
- Signing in doesn't join the invite's group. The app calls join next.

## Me

| Route | Notes |
|---|---|
| `GET /me` | `Me` |
| `PATCH /me` `{handle?, name?, is_public?}` | Handle is `[a-z0-9_]{3,20}`. 409 `handle_taken`. Going public without a handle: 422 `handle_required` |
| `PUT /me/photo` (multipart `file`), `DELETE /me/photo` | `Me` |
| `GET /me/devices`, `DELETE /me/devices/{id}` | `{devices: [{id, name, current, last_seen}]}`; 204. Also unlinks the servers that phone linked. Signing out (`DELETE /auth/session`) doesn't |
| `GET /me/export` | Everything the hub holds about you |
| `DELETE /me` `{confirm: "DELETE"}` | 204. 409 `owns_groups` with `groups: [{id, name}]` in `error` if you own groups with other members. Groups with only you in them are deleted |

A new account has `name` set to the part of the email before the @, no handle, and is private. An email address is only ever shown to its owner.

## People

| Route | Notes |
|---|---|
| `GET /people?handle=ash` | Public profiles whose handle starts with this (3 letters or more), 20 at most: `{people: [Person]}`. Never you, or anyone blocked in either direction |
| `GET /blocks`, `PUT /blocks/{user_id}`, `DELETE /blocks/{user_id}` | `{people: [Person]}`; 204; 204. Blocking also ends open requests between you.<br>You can block public profiles, people you share a group with, people whose shares you see, people who sent you a request and people you removed from your group. Anyone else: 404. The list shows names as they were when blocked, without photos |

## Groups

| Route | Who | Notes |
|---|---|---|
| `POST /groups` `{name}` | | 201 `Group`. Name is 1 to 50 characters |
| `GET /groups` | | `{groups: [Group]}` |
| `GET /groups/{id}` | Member | `Group` |
| `PATCH /groups/{id}` `{name}`, `PUT` and `DELETE /groups/{id}/photo` | Owner | `Group` |
| `DELETE /groups/{id}` | Owner | 204 |
| `GET /groups/{id}/members` | Member | `{members: [{person, role, joined_at}]}` |
| `DELETE /groups/{id}/members/{user_id}` | Owner, or yourself to leave | 204. Owner leaving: 409 `owner_must_hand_over`. Removing someone cancels all of the group's invites |
| `POST /groups/{id}/owner` `{user_id}` | Owner | `Group`. The new owner must be a member |

At most 100 members per group and 50 groups per person (409 `group_full`, 409 `too_many_groups`).

## Joining

| Route | Notes |
|---|---|
| `POST /groups/{id}/requests` `{user_id}` | Any member. 201 `Request`, or 200 with the open one. 409 `already_member`. A private profile, or someone who blocked you: 404 |
| `GET /requests` | `{incoming: [Request], sent: [Request]}`, open ones only |
| `POST /requests/{id}/accept` | `Group` |
| `POST /requests/{id}/decline`, `DELETE /requests/{id}` | 204. Decline is for the person asked, delete for the sender |
| `POST /groups/{id}/invites` | Any member. 201 `{id, code, url, expires_at}`. The code is only shown here |
| `GET /groups/{id}/invites` | `{invites: [{id, created_by: Person, expires_at}]}`: yours, or all of them for the owner |
| `DELETE /groups/{id}/invites/{id}` | 204. Its creator or the owner |
| `GET /invites/{code}`, no key | `{group: {name, photo_url, member_count}, invited_by: {name}, expires_at}`; 404 `invite_invalid` |
| `POST /invites/{code}/join` | `Group`, also if you're already in it. 403 `removed_from_group` |

- Requests last 14 days, invites 7. An invite stops working when its creator leaves, or when the owner removes anyone: that person may hold it and could use it with a new account.
- Someone the owner removed can only come back through a request from the owner.
  If their profile is private, they have to make it public first.
- A block hides you from search and stops requests between you. It doesn't keep the other person out of a group they have an invite link for.
- `GET /i/{code}` (not under `/v1`) is the link people share: a small page naming the group, with a button to `superbrain://invite?hub=<origin>&code=<code>`.

## Images

`photo_url` and `thumbnail_url` are full URLs under `/v1/images/`, with long random names and no key needed. Uploads: JPEG, PNG or WebP, 5 MB at most. The hub re-encodes every image, which also strips location data.

## Sharing

| Route | Notes |
|---|---|
| `PUT /shares/{share_id}` `{url, title?, group_ids: [1 or 2]}` | 200 `{posts: [Post], skipped: [group_id]}` |
| `DELETE /shares/{share_id}` | 204, whatever its state. Undo |
| `DELETE /posts/{id}` | 204. The owner removes the post. A sharer removes their own share, and the post goes when nobody is left. Others: 403 |
| `POST /posts/{id}/retry` | `Post`. Any member, only when `failed` (403 otherwise) |

- The phone makes `share_id`. Sending the same one again gives the same result and changes nothing.
- Refused with `link_not_allowed`, besides private addresses: Instagram pages that aren't a post or reel, and anything that isn't a web link.
- A post stays, with the name, when someone who shared it leaves the group. Deleting an account takes its shares along.
- An undo can arrive before its share. The hub remembers it, and the share then does nothing (200, `posts: []`).
- Groups you're no longer in are listed in `skipped`; the rest still go through. A share that only has skipped groups is still 200, so the phone stops retrying.
- `link_id` follows `validate_link` in `backend/core/link_checker.py`, without opening short links. `shared/link_ids.json` holds the examples all three programs are tested against.
- One post per `link_id` in a group. A second person sharing it is added to `sharers`.
- Not a web link, or a private or local address: 422 `link_not_allowed`. **The hub never opens a shared link.**

### Changes

`POST /changes` `{cursors: {group_id: number}}`

```
{groups: [Group],                          every group you're in
 reset: [group_id],                        delete your posts of these groups first
 posts: [Post],                            new or changed
 deleted: [{group_id, post_id}],
 cursors: {group_id: number},              send these next time
 more: bool,                               ask again now
 incoming_requests: number}
```

- A group missing from `cursors` starts from the beginning. So when the phone drops a group, it drops its cursor too.
- `reset` lists groups whose cursor the hub didn't know, which happens after its database was restored. At most 200 posts per reply.
- The phone deletes local groups that aren't in `groups`.
- Every change to a group's posts raises that group's counter in the same transaction, so none can be missed.

## Servers

| Route | Key | Notes |
|---|---|---|
| `POST /servers` `{name}` | Phone | 201 `{id, name, key}`. The key is only shown here. 10 at most: 409 `too_many_servers` |
| `GET /servers`, `DELETE /servers/{id}` | Phone | `{servers: [{id, name, last_seen}]}`; 204 |
| `POST /jobs/claim` `{wait: 0 to 25}` | Server | 200 `{id, url, link_id, attempt, lease_until}`, or 204 after `wait` seconds with no work. 429 if this server already has 2 claims open |
| `POST /jobs/{id}/renew` | Server | `{lease_until}`; 409 `lease_lost` |
| `POST /jobs/{id}/result` | Server | Multipart: `result`, JSON `{link_id, url, title, summary, tags, category, content_type}`, and an optional `thumbnail` file. 204; 409 `lease_lost` |
| `POST /jobs/{id}/fail` `{reason, retry: bool, retry_after?}` | Server | 204; 409 `lease_lost`. The job isn't handed out again for `retry_after` seconds (0 by default, 86400 at most) |

- A server gets jobs for posts its owner has shared. It sees nothing else.
- A lease lasts 15 minutes. After 3 attempts, or `retry: false`, the post is `failed`.
- `url` in a result is the address the server ended up at. Its `link_id` may differ from the job's only if the job's link is a short link (422 otherwise; the list is in `link_checker.py`). The hub works the ID out from `url` itself and refuses one that doesn't match (422). The post then takes the new ID and address. If the group already has that link, the two posts merge.
- If someone else shared the same short link too, the post keeps its address and only takes the summary. One member's server must not decide where another member's link leads.
- In a result, `result` is a plain form field and only `thumbnail` is a file. The hub cuts text that is too long: title 300, summary 20,000, 30 tags of 60, category 60.
- `analysed_by` is the server's name.

## Your own SuperBrain server

These routes are on the SuperBrain server, not the hub, and take its access token in `X-API-Key`. Paths have no `/v1`. Errors are FastAPI's `{"detail": "text"}`.

| Route | Notes |
|---|---|
| `GET /hubs` | `{hubs: [{origin, name, server_id, status: "ok"\|"unreachable"\|"revoked", last_contact\|null}]}`. Never the key |
| `PUT /hubs` `{origin, name, server_id, key}` | 200, the same object. Replaces the entry for that origin |
| `DELETE /hubs?origin=...` | 204, always. The server stops taking that hub's jobs |
| `POST /library` `{url, title, summary, tags, category, content_type, thumbnail_url?}` | 200 `{shortcode, already_saved: bool}`. "Save to my brain": adds the post without running the AI |

- To link: the phone calls `POST /servers` on the hub, then `PUT /hubs` here with the key it got. To unlink: `DELETE /hubs` here, then `DELETE /servers/{id}` on the hub.
- `origin` is `https://`, or `http://` for a private or local address only.
- "Group only" needs nothing here: the phone shares to the hub and doesn't call `/analyze`. The job arrives like any other, and its post stays out of the library.
- `POST /library` never overwrites a post the server already has; it only puts it in the library. A post saved without a summary is analysed if a job for it comes in, but your copy stays as it was.
