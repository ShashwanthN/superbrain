"""Every change to a group's posts.

Callers hold the group's row lock (lock order: the person, the group, then jobs).
Each change raises the group's counter in the same transaction, so a phone reading
/changes can't miss one. Image files named in the return values are removed by the
caller after it has committed.
"""

import uuid
from datetime import timedelta

from sqlalchemy import delete, exists, func, or_, select, tuple_, update
from sqlalchemy.orm import Session

from . import security
from .deps import lock_group
from .models import DeletedPost, Group, Job, Post, PostSharer, Server, Share, ShareTarget

MAX_ATTEMPTS = 3
LEASE = timedelta(minutes=15)


def bump(group: Group) -> int:
    """The next counter value: at least 1 more, and never behind the clock in ms.

    Following the clock means that after a database restore, new changes are still
    numbered above any cursor a phone holds.
    """
    group.change_seq = max(group.change_seq + 1, int(security.now().timestamp() * 1000))
    return group.change_seq


def touch(group: Group, post: Post) -> None:
    post.seq = bump(group)
    post.updated_at = security.now()


def delete_post(db: Session, group: Group, post: Post) -> str | None:
    """Leaves a marker for phones. Returns the thumbnail's file name."""
    db.add(DeletedPost(post_id=post.id, group_id=group.id, seq=bump(group)))
    thumbnail = post.thumbnail
    db.delete(post)
    db.flush()
    return thumbnail


def remove_sharer(db: Session, group: Group, post: Post, user_id: uuid.UUID) -> str | None:
    """The post goes when nobody is left. Returns a thumbnail to remove, if so."""
    db.execute(
        delete(PostSharer).where(PostSharer.post_id == post.id, PostSharer.user_id == user_id)
    )
    release_leases(db, user_id, [post.id])
    if not db.scalar(select(func.count()).where(PostSharer.post_id == post.id)):
        return delete_post(db, group, post)
    touch(group, post)
    return None


def fail_post(db: Session, group: Group, post: Post, job: Job) -> None:
    post.status = "failed"
    db.delete(job)
    touch(group, post)


# --- jobs ---


def free(at):
    """No server holds the job."""
    return or_(Job.server_id.is_(None), Job.lease_until <= at)


def release_leases(db: Session, user_id: uuid.UUID, post_ids) -> None:
    """This person's servers stop working on these posts. The try isn't counted."""
    servers = set(db.scalars(select(Server.id).where(Server.user_id == user_id)))
    if not servers:
        return
    jobs = db.scalars(
        select(Job)
        .where(Job.post_id.in_(post_ids))
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    at = security.now()
    for job in jobs:
        if job.server_id in servers:
            if job.lease_until > at:
                job.attempts -= 1
            job.server_id = job.lease_until = None


def sweep(db: Session, *where) -> None:
    """Fail the posts whose last lease ran out, among those matching `where`.

    Commits, one group at a time, so call it before taking any lock.
    """
    spent = (Job.attempts >= MAX_ATTEMPTS) & free(security.now())
    group_ids = db.scalars(
        select(Post.group_id).join(Job, Job.post_id == Post.id).where(spent, *where).distinct()
    ).all()
    for group_id in sorted(group_ids):
        group = lock_group(db, group_id)
        if group is not None:
            rows = db.execute(
                select(Job, Post)
                .join(Post, Post.id == Job.post_id)
                .where(Post.group_id == group_id, spent)
                .with_for_update(of=Job)
                .execution_options(populate_existing=True)
            ).all()
            for job, post in rows:
                fail_post(db, group, post, job)
        db.commit()
    db.commit()


# --- groups ---


def clear_group(db: Session, group: Group) -> list[str | None]:
    """Before a group is deleted (posts and jobs go with it). Returns its image files.

    Shares that reached only this group keep their ID, so a retry adds nothing.
    """
    files = [group.photo]
    files += db.scalars(select(Post.thumbnail).where(Post.group_id == group.id))
    reached = db.execute(
        delete(ShareTarget)
        .where(ShareTarget.group_id == group.id)
        .returning(ShareTarget.user_id, ShareTarget.share_id)
    ).all()
    if reached:
        db.execute(
            update(Share)
            .where(
                tuple_(Share.user_id, Share.share_id).in_([tuple(row) for row in reached]),
                ~exists().where(
                    ShareTarget.user_id == Share.user_id, ShareTarget.share_id == Share.share_id
                ),
            )
            .values(url=None, title=None)
        )
    return files
