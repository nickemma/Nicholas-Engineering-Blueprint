# Reference review · Cluster loss and restore in a standby

The lab cluster's only node was killed during a steady stream of job submissions. Switchyard was rebuilt in a new cluster from the chart, the values file, signed images in the lab registry and backups in the store outside the cluster. Both targets were met. Thirteen acknowledged jobs were lost.

## Targets and results

| | Target | Measured |
|---|---|---|
| RPO | 60 s | 14.2 s (newest surviving write 16:02:42.219, loss 16:02:56.425) |
| RTO | 15 min | 114 s (loss to the first successful read through the standby's entry) |

## Timeline

| UTC | Observation |
|---|---|
| 15:58:43 | Base backup `base/20261210T155840Z.tar.gz` uploaded. |
| 16:01:30 | Last voter log copy before the drill (`metadata-0`, 2,330 bytes), newer than the drill's metadata write. |
| 16:02:42.243 | Last transaction in an archived WAL segment (PostgreSQL's recovery log in the standby). |
| 16:02:55.890 | Last acknowledged write: job 62. |
| 16:02:56.425 | `docker kill blueprint-delivery-control-plane`. |
| 16:03:06 | Standby node container created. |
| 16:03:37 | `helm install` with `database.restore` and `metadata.restore`, after both digests verified. |
| 16:03:39 | Standby node Ready. |
| 16:04:30.205 | PostgreSQL started recovery from the base backup. |
| 16:04:31.825 | PostgreSQL accepted connections on timeline 2. |
| 16:04:36 | Base backup on the new timeline. |
| 16:04:50 | Recovery report: jobs 5 to 49 present, 50 to 62 absent, metadata value present. |

## Impact from the client's side

- Jobs 50 to 62 were acknowledged and are gone. A client holding one of those ids would get `job not found`, and then, once new jobs are submitted to the restored database, **a different job** under the same id, because the restored sequence continues from 49.
- The metadata value written before the loss survived. Any metadata write in the last 15 seconds before a loss would not have.
- During the 114 seconds, every request failed: there was no service anywhere.

## What made the time

- Replaying the archive took under a second. Almost all the RTO was the cluster (33 seconds from container to Ready) and Pods waiting for images.
- Images came from the lab registry and its mirror, but the kubelet still pulls one at a time. Grafana (482 MB) took 17.9 s to pull from the mirror, and the `curl` image the voters' restore containers needed waited 34.6 s behind it. Without the mirror, a first run of this drill waited almost 22 minutes for Docker Hub.

## Causes

The RPO is the segment that was open when the node died: commits after 16:02:42 were on the node's disk and nowhere else. `archive_timeout` bounds that window at about 30 seconds plus the upload; the loss landed 14 seconds into it.

## Follow-up actions

| Action | Done when |
|---|---|
| Restored databases advance the job id sequence well past the last id a client could have seen, so lost ids are never reissued. | A drill's report shows new jobs in the standby start above the highest acknowledged id. |
| Alert when `pg_stat_archiver.last_failed_time` is newer than `last_archived_time`. | A drill with wrong store keys fires the alert within two minutes. |
| Take base backups on a schedule, not only by hand. | A CronJob uploads one daily and the drill restores from it. |
| Let the standby's kubelet pull in parallel, or start the data Pods' images first. | The standby's `curl` image no longer waits behind Grafana in the events. |
| Run this drill on a schedule. | The live gate runs it, and its RPO and RTO are recorded for each run. |
