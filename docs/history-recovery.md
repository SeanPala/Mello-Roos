# History backups and recovery

Use this runbook with [the reviewed Linux release](../deploy/README.md#shared-history-operations) before anyone relies on saved work. Keep history opt-in until the destination, alerts and isolated recovery have passed on the intended systems. A daily schedule risks about a day of changes.

## Protect the destination

1. Have the storage owner provision a dedicated encrypted off-VM filesystem. Confirm independent recovery if the VM is lost, encryption in transit and at rest, access controls and support for file and directory sync and atomic rename. The application stores complete readable PDFs, reviewer work and history on this filesystem. Keep a separately protected copy or storage snapshots inaccessible to the VM for recovery from compromised credentials.
2. Mount it at `/mnt/melloroos-backups` with no other writers. Give only the service account access to the mount root, mode `0700`. Keep the unmounted directory root-owned and unwritable by the service. Size it for 30 days of full copies plus one new copy, metadata and growth. Reserve local temporary space for at least twice the live database size. Monitor both filesystems.
3. Confirm the actual location independently with the storage owner. Run `findmnt --noheadings --raw --mountpoint /mnt/melloroos-backups --output SOURCE`. Put the confirmed exact value in `MELLOROOS_BACKUP_SOURCE` in a root-owned mode `0600` copy of [backup.env.example](../deploy/backup.env.example) at `/etc/melloroos/backup.env`. Keep mount credentials separate. Reject a local disk, a source shared with another store or a source name containing credentials. Mount and device checks alone cannot establish disaster recovery.
4. Use a private local `/var/lib/melloroos/history-v1` initialized by the compatible application. The examples assume this path and the mount above. Adjust both units together for any path change. Keep the workbook, accounts, session keys, provider configuration and their recovery procedures separate. Test those recoveries too.

## Check access and take the first backup

On the approved host use Python 3 with SQLite, util-linux and systemd. Set `reviewed` to the exported source of the pinned release. Run the preflight in the service user's context. It checks the mount identity, filesystem separation, owner, private permissions, schema version, estimated space, writes, sync and rename. Concurrent uploads can still consume more space.

```sh
set -eu
tool=/opt/melloroos/current/scripts/history_backup.py
sudo systemd-run --wait --pipe --collect --property=User=melloroos \
    --property=Group=melloroos --property=UMask=0077 \
    --property=EnvironmentFile=/etc/melloroos/backup.env \
    /usr/bin/python3 -I "$tool" preflight /var/lib/melloroos/history-v1 /mnt/melloroos-backups

sudo install -m 0644 "$reviewed"/deploy/melloroos-history-backup*.service \
    "$reviewed"/deploy/melloroos-history-backup*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start melloroos-history-backup.service
sudo systemctl start melloroos-history-backup-check.service
sudo journalctl -u melloroos-history-backup.service -u melloroos-history-backup-check.service -n 30
```

The [backup service](../deploy/melloroos-history-backup.service) runs the preflight again. It freezes SQLite locally using online backup, copies only referenced immutable files, validates the image and hashes, and publishes by rename. It rechecks the newest set before expiring verified sets older than 30 days. It keeps the newest two and stops expiry on corruption of either. The live store has no expiry. Keep damaged sets for investigation.

The [verification service](../deploy/melloroos-history-backup-check.service) checks the approved mount and reads back the full latest snapshot. It requires the database digest and timestamp recorded by a mounted backup of this store. Missing, future, mismatched, damaged or older-than-26-hour snapshots fail. Budget for hourly reads and measure both job durations. Both operations serialize on the local history directory. The private, atomic `backup-status.json` records the last verified snapshot time, its database digest, the latest check time and outcome. A failed operation can leave an earlier recovery point on display. Confirm it again before use. A failure before Python starts can leave the marker unchanged.

## Prove recovery on an isolated machine

Use a compatible release, a protected read-only copy of the selected snapshot, a private local scratch filesystem and a nonprivileged recovery account. Block provider egress, remove provider secrets and disable scheduled jobs. Keep the live store untouched. Set `snapshot` to an exact completed snapshot directory and `tool` to that release's `scripts/history_backup.py`. The drill verifies the snapshot, restores a fresh temporary copy, verifies its database and objects again, reports aggregate evidence and removes the temporary copy. It starts no application or worker.

```sh
set -eu
umask 077
recovery=$(mktemp -d)
python3 -I "$tool" drill "$snapshot" "$recovery" > "$recovery/drill.pending"
mv "$recovery/drill.pending" "$recovery/drill.json"
cat "$recovery/drill.json"
python3 -I "$tool" restore "$snapshot" "$recovery/history-v1"
```

Keep the successful JSON proof privately with the release SHA, operator, verified UTC recovery point and elapsed recovery time. Record potential losses from that point until intake stopped. Repeat with a prior good day, especially if the newest set fails. The standalone `verify`, `restore` and `drill` commands accept older valid history. An existing restore target is refused.

Use the restored parent as `MELLOROOS_HISTORY_PATH` and set `MELLOROOS_HISTORY_READ_ONLY=true`. Keep the reader isolated from public routes. Restore access for the authorized original account and test a separate account's denial. Check the original source and citations, fixed and latest revisions, batch membership, a draft, interrupted work, outstanding and dismissed findings, workflow versions, comparisons and rejected writes. Follow [the recovery steps](../deploy/README.md#isolated-recovery-and-rollback) before resuming. A compatible reader must remain available during UI fallback. Never dispatch work on two copies or restore over newer history.

## Schedule and monitor

After the manual backup, isolated drill and alert routing pass, enable both timers.

```sh
sudo systemctl enable --now melloroos-history-backup.timer melloroos-history-backup-check.timer
sudo systemctl list-timers 'melloroos-history-backup*'
```

The [daily timer](../deploy/melloroos-history-backup.timer) starts at 02:00 UTC with up to five minutes of jitter. The [hourly timer](../deploy/melloroos-history-backup-check.timer) starts at half past with up to two minutes of jitter. Configure an external monitor to alert on either failed service, either inactive timer, lost VM heartbeat, missing mount, insufficient disk, missing or failed marker, a check older than two hours or a recovery point older than 26 hours. Test delivery to the assigned operator with a disposable failed check and a stale fixture. Record the alert and acknowledgement. A systemd failure alone does not page anyone.

If an alarm fires, pause new real work, preserve the live store and earlier copies, diagnose the mount, space, service and latest verification, then repeat manual checks and the isolated drill. Run regular recovery rehearsals and repeat after storage or format changes. Review operator ownership and the last proven recovery point before each rollout.

## Local evidence

Run `python3 -B -m unittest discover -s tests -p test_history_backup.py` and [the offline suite](../scripts/check-history-offline.sh). The [storage tests](../tests/test_history_backup.py) exercise temporary destinations, simulated mount checks, interrupted writes, retention, stale and corrupt copies, previous-day recovery and marker failure. The [browser rehearsal](../tests/history-recovery.cjs) exercises synthetic data, two accounts, a stopped worker, an isolated restore and UI fallback. Real storage independence, timer operation, alert delivery and private account recovery require the target environment.
