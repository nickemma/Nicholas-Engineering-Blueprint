# Gate · Kubernetes and delivery

Work from the finished lesson scratch directory. The offline check runs Go tests, renders the full Helm chart (including WAL archiving, the voters' log copies and a restore that seeds every voter from one copy), and exercises the promotion logic against an unready candidate. An intentionally altered promoter must trip the same assertion.

~~~bash
bash "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/run.sh" "$PWD"
~~~

With promtool on your PATH, the offline gate also checks the rule fixtures. You can use the Prometheus image instead by setting `SWITCHYARD_DELIVERY_PROMTOOL=1` when running the command.

## Prepare the disposable kind lab

Use the kubeconfig created in [Before you start](../lessons/00-before-you-start.md). Run `kubectl config current-context` and confirm the context names your dedicated kind cluster. The reference used kind v0.33.0, whose network implements the policies exercised here.

The lab needs access to the image registry for PostgreSQL, the Collector, Prometheus, Grafana, and curl. If those images are cached locally, you may load them into the cluster instead. A Docker archive with only one platform should be imported as that platform. The chart pins the fixture versions in `chart/values.yaml`.

Create a local registry and lab signing key. Choose a free host port. The private key and generated client keys belong in your scratch directory.

~~~bash
mkdir -p .lab/signing
bash ops/registry.sh blueprint-delivery 15119
cosign generate-key-pair --output-key-prefix .lab/signing/lab
bash ops/stage-db.sh
bash ops/ci-release.sh switchyard-delivery:release localhost:15119/delivery:stable \
  .lab/signing/lab.key .lab/signing/lab.pub .lab/stable.ref
~~~

Create two fixture image configurations with distinct manifests. The readiness fault is added at deploy time. Sign the candidate and leave the unsigned control without a signature.

~~~bash
for variant in candidate unsigned; do
  printf 'FROM switchyard-delivery:release\nLABEL io.switchyard.lab.fixture=%s\n' "$variant" |
    docker build --provenance=false -t "switchyard-delivery:$variant" -
  bash ops/publish.sh "switchyard-delivery:$variant" "localhost:15119/delivery:$variant" \
    > ".lab/$variant.ref"
done
bash ops/sign.sh "$(cat .lab/candidate.ref)" .lab/signing/lab.key
~~~

The recovery drill needs what [lesson 11](../lessons/11-lose-the-cluster-and-restore-it-in-another.md) sets up: the PostgreSQL image with `curl`, signed, in the registry; the backup store; and the Docker Hub images mirrored into the registry, so the standby cluster doesn't wait on Docker Hub.

~~~bash
docker build --provenance=false -t switchyard-postgres:17 -f ops/postgres.Dockerfile ops
bash ops/publish.sh switchyard-postgres:17 localhost:15119/postgres:17 > .lab/postgres.ref
bash ops/sign.sh "$(cat .lab/postgres.ref)" .lab/signing/lab.key
bash ops/backup-store.sh blueprint-delivery-backup 18333 .lab/backup
bash ops/mirror-images.sh localhost:15119 curlimages/curl:8.18.0 otel/opentelemetry-collector:0.162.0 \
  prom/prometheus:v3.15.0 grafana/grafana:13.2.3
~~~

## Run the live gate

~~~bash
python3 "$blueprint/3-tracks/shared-units/kubernetes-and-delivery/gate/live.py" \
  --stable "$(cat .lab/stable.ref)" \
  --candidate "$(cat .lab/candidate.ref)" \
  --unsigned "$(cat .lab/unsigned.ref)" \
  --public-key .lab/signing/lab.pub \
  --postgres "$(cat .lab/postgres.ref)"
~~~

The gate creates and cleans up its own namespace, and gives it its own bucket in the store. At the end it kills your cluster's node, restores the namespace in a standby cluster made with `ops/standby.sh`, then deletes the standby and starts your cluster again, whether the drill passed or not. `--rpo` and `--rto` change the targets (60 and 900 seconds). It checks actual client requests, Pod state, Prometheus alerts, Collectors, persisted data, and network policy. If direct access fails to time out, inspect whether the lab's networking implements NetworkPolicy. The test requires both the successful entry request and the denied direct request.

| Check | Passing result |
|---|---|
| Release identity | The trusted signature and SPDX attestation verify. An unsigned digest is refused. The running stable Pods report the verified manifest digest. |
| Canary and recovery | The candidate starts and stays unready, stable still returns the completed job, and restoring the known-good digest clears the canary alert. |
| Observability | The Collector receives parent and child spans for one client call, and the provisioned Grafana dashboard is readable. |
| Durable metadata | A replacement voter uses the same PVC UID, applies the committed prefix, and clients read the original value. |
| Cluster loss | After a base backup, a marker job and a metadata write, a writer runs for 40 seconds and the node is killed. In the standby, the acknowledged writes that survived form an unbroken prefix, the metadata value is intact, the RPO is at most 60 s and the RTO at most 900 s. |
| Controller and workload boundary | Backlog raises worker replicas. Restricted Pod Security rejects a root-user test at admission. The service account can change only the worker scale subresource. The lab Pod reaches the entry Service and times out on a direct jobs request. |

[Reference cluster transcript](../evidence/cluster-gate.txt)
