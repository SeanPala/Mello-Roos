"""Consistent history snapshots. Use a private off-VM mount as the backup destination."""
import argparse
import contextlib
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile

OBJECT = re.compile(r"[A-F0-9]{64}")
STAMP = re.compile(r"history-\d{8}T\d{12}Z")
NAME_FORMAT = "history-%Y%m%dT%H%M%S%fZ"
UTC = dt.timezone.utc
MAX_AGE = dt.timedelta(hours=26)
MARKER = "backup-status.json"


def directory(path):
    if path.is_symlink() or not path.is_dir():
        raise ValueError("Expected an existing directory without a symbolic link")
    return path.resolve(strict=True)


def regular(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError("Missing regular file or unexpected symbolic link")
    return path


def digest(path):
    result = hashlib.sha256()
    with regular(path).open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest().upper()


def flush(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def database(path, *, frozen=False):
    # A verified frozen image has no sidecars and needs no remote SQLite locks.
    # Live history must retain WAL visibility and SQLite's reader guarantees.
    query = "?mode=ro&immutable=1" if frozen else "?mode=ro"
    return contextlib.closing(sqlite3.connect(regular(path).resolve().as_uri() + query, uri=True))


def references(db, objects):
    """Enumerate immutable objects from the frozen database, never the live queue."""
    names = set()

    def add(name, *, optional=False):
        if optional and name is None:
            return
        if not isinstance(name, str) or not OBJECT.fullmatch(name):
            raise ValueError("Invalid artifact reference")
        names.add(name)

    if db.execute("PRAGMA user_version").fetchone()[0] != 1:
        raise ValueError("Unsupported history version")
    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise ValueError("SQLite integrity check failed")
    for (body,) in db.execute("SELECT body FROM runs"):
        run = json.loads(body)
        for field in ("pdf", "importedDraft", "originalPrediction"):
            add(run.get(field), optional=True)
        config = run.get("configuration")
        if config is not None:
            add(config)
            if digest(objects / config) != config:
                raise ValueError("Damaged configuration")
            add(json.loads((objects / config).read_text()).get("catalog"), optional=True)
        snapshot = run.get("snapshot")
        if snapshot is not None:
            for field in ("pdf", "metadata", "text"):
                add(snapshot[field])
        for candidate in run["candidates"]:
            add(candidate["raw"])
            add(candidate.get("result"), optional=True)
            add(candidate.get("assessment"), optional=True)
        for version in run["versions"]:
            add(version["content"])
        for event in run.get("events", []):
            if event["kind"] == "Prior evidence estimate":
                add(event["detail"]["assessment"])
    for (body,) in db.execute("SELECT body FROM records WHERE kind='comparison'"):
        add(json.loads(body)["content"])
    for (body,) in db.execute("SELECT body FROM records WHERE kind LIKE 'feedback/%'"):
        add(json.loads(body).get("assisted"), optional=True)
    return names


def verify_store(root, meta):
    if meta["format"] != "melloroos-history-v1" or digest(root / "history.db") != meta["database"]:
        raise ValueError("Invalid backup manifest or database hash")
    objects = directory(root / "objects")
    with database(root / "history.db", frozen=True) as db:
        if sorted(references(db, objects)) != meta["objects"]:
            raise ValueError("Incomplete object list")
    if sorted(p.name for p in objects.iterdir()) != meta["objects"]:
        raise ValueError("Missing or unexpected object")
    for name in meta["objects"]:
        if not OBJECT.fullmatch(name) or digest(objects / name) != name:
            raise ValueError("Damaged artifact")


def verify(snapshot):
    snapshot = directory(snapshot)
    # Sidecars could change the SQLite image. Never expire a directory with
    # unexpected contents, even if the files named in its manifest are valid.
    if {p.name for p in snapshot.iterdir()} != {"history.db", "objects", "manifest.json"}:
        raise ValueError("Incomplete or unexpected snapshot contents")
    meta = json.loads(regular(snapshot / "manifest.json").read_text())
    at = dt.datetime.fromisoformat(meta["at"])
    if at.utcoffset() != dt.timedelta() or at > dt.datetime.now(UTC):
        raise ValueError("Invalid or future snapshot time")
    if STAMP.fullmatch(snapshot.name) and snapshot.name != at.strftime(NAME_FORMAT):
        raise ValueError("Snapshot name and date disagree")
    verify_store(snapshot, meta)
    return meta


def backup(source, destination):
    source, destination = directory(source), directory(destination)
    directory(source / "objects")
    if source == destination or source in destination.parents or destination in source.parents:
        raise ValueError("Use a separate backup directory")
    now = dt.datetime.now(UTC)
    final = destination / now.strftime(NAME_FORMAT)
    # Take the database image locally. The destination filesystem need only
    # support ordinary files and atomic renames, not a running WAL database.
    with tempfile.TemporaryDirectory() as scratch, tempfile.TemporaryDirectory(dir=destination) as folder:
        temp = Path(folder) / "snapshot"
        temp.mkdir(mode=0o700)
        local = Path(scratch) / "history.db"
        with database(source / "history.db") as live, contextlib.closing(sqlite3.connect(local)) as frozen:
            live.backup(frozen, pages=256)
            frozen.execute("PRAGMA journal_mode=DELETE")
            names = references(frozen, source / "objects")
        shutil.copyfile(local, temp / "history.db")
        flush(temp / "history.db")
        objects = temp / "objects"
        objects.mkdir()
        for name in sorted(names):
            shutil.copyfile(regular(source / "objects" / name), objects / name)
            flush(objects / name)
        flush(objects)
        manifest = {"format": "melloroos-history-v1", "at": now.isoformat(),
                    "database": digest(local), "objects": sorted(names)}
        (temp / "manifest.json").write_text(json.dumps(manifest, indent=2))
        flush(temp / "manifest.json")
        flush(temp)
        verify(temp)
        if final.exists() or final.is_symlink():
            raise ValueError("Snapshot already exists")
        temp.rename(final)
        flush(destination)
    return final


def restore(snapshot, target):
    if target.exists() or target.is_symlink() or directory(snapshot) in target.resolve().parents:
        raise ValueError("Restore only to a fresh destination")
    meta = verify(snapshot)
    with tempfile.TemporaryDirectory(dir=target.parent) as folder:
        staging = Path(folder) / "history-v1"
        staging.mkdir(mode=0o700)
        (staging / "objects").mkdir()
        for relative in ["history.db"] + ["objects/" + name for name in meta["objects"]]:
            shutil.copyfile(regular(snapshot / relative), staging / relative)
            flush(staging / relative)
        verify_store(staging, meta)
        flush(staging / "objects")
        flush(staging)
        staging.rename(target)
        flush(target.parent)
    return meta


def valid_sets(destination):
    for path in sorted(directory(destination).iterdir(), reverse=True):
        if STAMP.fullmatch(path.name):
            directory(path)
            yield path


def prune(destination, keep):
    # Only expire identified history sets after a successful verified backup.
    cutoff = dt.datetime.now(UTC) - dt.timedelta(days=keep)
    for index, path in enumerate(valid_sets(destination)):
        if index < 2:
            verify(path)
            continue
        if dt.datetime.strptime(path.name, NAME_FORMAT).replace(tzinfo=UTC) >= cutoff:
            continue
        if dt.datetime.fromisoformat(verify(path)["at"]) < cutoff:
            shutil.rmtree(path)
            flush(destination)


def latest(destination):
    snapshot = next(valid_sets(destination), None)
    if not snapshot:
        raise ValueError("No completed history backup")
    meta = verify(snapshot)
    if dt.datetime.now(UTC) - dt.datetime.fromisoformat(meta["at"]) > MAX_AGE:
        raise ValueError("Latest history backup is stale")
    return meta


def private(path):
    info = directory(path).stat()
    if info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError("Run as owner with a private directory (0700)")


def require_mount(source, destination):
    # Mountpoint alone can pass for an empty local directory bind-mounted
    # by systemd. Pin the approved filesystem independently of its path.
    expected = os.environ.get("MELLOROOS_BACKUP_SOURCE", "").strip()
    if not expected:
        raise ValueError("Set MELLOROOS_BACKUP_SOURCE to the approved mount source")
    if not destination.is_absolute() or directory(destination) != destination:
        raise ValueError("Use the absolute physical path to the backup mount")
    result = subprocess.run(["findmnt", "--noheadings", "--raw", "--mountpoint",
                             str(destination), "--output", "SOURCE"],
                            capture_output=True, text=True, timeout=10)
    if result.returncode or set(result.stdout.splitlines()) != {expected}:
        raise ValueError("Approved backup mount is missing or changed")
    if destination.stat().st_dev == source.stat().st_dev:
        raise ValueError("Backup destination shares a filesystem with history")
    private(destination)


def preflight(source, destination):
    private(source)
    directory(source / "objects")
    require_mount(source, destination)
    with database(source / "history.db") as db:
        if db.execute("PRAGMA user_version").fetchone()[0] != 1:
            raise ValueError("Unsupported history version")
        database_bytes = db.execute("PRAGMA page_count").fetchone()[0] * db.execute("PRAGMA page_size").fetchone()[0]
    if shutil.disk_usage(tempfile.gettempdir()).free < 2 * database_bytes:
        raise ValueError("Insufficient local backup scratch space")
    # Immutable objects include unused artifacts. Count them conservatively
    # without loading file contents or preventing concurrent publication.
    object_bytes = sum(regular(p).stat().st_size for p in (source / "objects").iterdir()
                       if OBJECT.fullmatch(p.name))
    if shutil.disk_usage(destination).free < database_bytes + object_bytes:
        raise ValueError("Insufficient backup space for the database and objects")
    # Exercise the same directory publication and durability primitives.
    with tempfile.TemporaryDirectory(dir=destination) as probe:
        path = Path(probe) / "pending"
        path.mkdir()
        (path / "data").write_bytes(b"test")
        flush(path / "data")
        flush(path)
        path.rename(Path(probe) / "complete")
        flush(probe)
    flush(destination)


def write_marker(source, status, at, database_hash):
    marker = {"status": status, "checkedAt": dt.datetime.now(UTC).isoformat(),
              "snapshotAt": at, "database": database_hash}
    with tempfile.TemporaryDirectory(dir=source) as folder:
        path = Path(folder) / MARKER
        path.write_text(json.dumps(marker))
        path.chmod(0o600)
        flush(path)
        path.replace(source / MARKER)
        flush(source)


def mounted(source, destination, *, create=False, expire=False):
    # Serialize the hourly check and daily backup on the private local store.
    import fcntl
    private(source)
    lock = os.open(source, os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        at, database_hash = None, None
        try:
            prior = json.loads(regular(source / MARKER).read_text())
            if OBJECT.fullmatch(prior["database"]):
                dt.datetime.fromisoformat(prior["snapshotAt"])
                at, database_hash = prior["snapshotAt"], prior["database"]
        except (OSError, ValueError, KeyError, TypeError):
            pass
        try:
            if create:
                preflight(source, destination)
                snapshot = backup(source, destination)
            require_mount(source, destination)
            meta = latest(destination)
            if create:
                if dt.datetime.fromisoformat(meta["at"]).strftime(NAME_FORMAT) != snapshot.name:
                    raise ValueError("The newest snapshot is not the one just created")
                at, database_hash = meta["at"], meta["database"]
            elif (meta["at"], meta["database"]) != (at, database_hash):
                raise ValueError("Latest snapshot does not match this store's verified backup")
            if expire:
                prune(destination, 30)
        except Exception:
            write_marker(source, "failed", at, database_hash)
            raise
        write_marker(source, "verified", at, database_hash)
        return snapshot if create else meta
    finally:
        os.close(lock)


def drill(snapshot, scratch):
    """Restore without starting an app or worker. Report aggregates only."""
    private(scratch)
    if (directory(snapshot) in [scratch.resolve(), *scratch.resolve().parents]
            or (scratch / "history.db").exists()):
        raise ValueError("Use a separate private scratch directory")
    with tempfile.TemporaryDirectory(dir=scratch) as folder:
        target = Path(folder) / "history-v1"
        meta = restore(snapshot, target)
        counts = dict(runs=0, revisions=0, sources=0, drafts=0, inFlight=0, findings=0)
        with database(target / "history.db", frozen=True) as db:
            for (body,) in db.execute("SELECT body FROM runs"):
                run = json.loads(body)
                counts["runs"] += 1
                counts["revisions"] += len(run["versions"])
                counts["sources"] += bool(run.get("pdf"))
                counts["drafts"] += run.get("status") == "draft"
                counts["inFlight"] += run.get("status") == "running"
                counts["findings"] += len(run.get("findings", []))
    return {"status": "verified", "snapshotAt": meta["at"], "drilledAt": dt.datetime.now(UTC).isoformat(),
            "database": meta["database"], "objects": len(meta["objects"]), **counts}


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="action", required=True)
    for name in ("backup", "restore", "verify", "check", "preflight", "drill"):
        p = sub.add_parser(name)
        p.add_argument("source", type=Path)
        if name in ("backup", "restore", "preflight", "drill"):
            p.add_argument("target", type=Path)
        if name == "backup":
            p.add_argument("--expire", action="store_true", help="Expire verified backup sets older than 30 days")
            p.add_argument("--mounted", action="store_true", help="Require a pinned mount and record its status")
        if name == "check":
            p.add_argument("--mounted", type=Path, metavar="HISTORY", help="Require the pinned mount for this history")
    args = cli.parse_args()
    if args.action == "preflight":
        preflight(args.source, args.target)
        print("Backup mount, access, database scratch space, sync and rename checks passed")
    elif args.action == "backup" and args.mounted:
        print(mounted(args.source, args.target, create=True, expire=args.expire))
    elif args.action == "backup":
        print(backup(args.source, args.target))
        if args.expire:
            prune(args.target, 30)
    elif args.action == "drill":
        print(json.dumps(drill(args.source, args.target)))
    elif args.action == "restore":
        restore(args.source, args.target)
        print(f"Verified restore to {args.target}")
    else:
        if args.action == "verify":
            meta = verify(args.source)
        elif args.mounted:
            meta = mounted(args.mounted, args.source)
        else:
            meta = latest(args.source)
        print(f"Verified {len(meta['objects'])} objects as of {meta['at']}")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Keep raw subprocess output, SQLite contents and paths out of the journal.
        message = str(error) if type(error) is ValueError else type(error).__name__
        print(f"History backup operation failed: {message}", file=sys.stderr)
        sys.exit(1)
