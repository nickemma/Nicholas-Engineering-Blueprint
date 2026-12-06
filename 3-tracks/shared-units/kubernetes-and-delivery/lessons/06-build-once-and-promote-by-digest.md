# 06 Build once and promote by digest

> Shared unit: Kubernetes and delivery · Time: ~6 h · Builds on: 05

## The problem

In lesson 05 the candidate was `switchyard-delivery:metadata`, a **tag**. A tag is a name that points at an image, and it can be moved: rebuild and push, and `:metadata` now means different bytes. So "we tested the candidate and promoted it" might not be true. Between the test and the promotion, someone, or some build job, could have pushed a different image under the same tag, and what reaches stable is something nobody tested.

Even with the right bytes, two more questions are open:

- **Who made this image?** A compromised build machine, or someone with write access to the registry, could push an image with your name on it. The cluster would run it.
- **What's inside it?** When a security advisory arrives for a library ("versions before 1.2.3 are vulnerable"), you need to know which of your running images contain it, without rebuilding anything.

This lesson identifies images by **digest**, the hash of their exact bytes, signs each digest with a key only the release process holds, attaches a list of the image's contents, and makes promotion a script that checks all of it before changing stable.

## The mental model

~~~text
build ──▶ push to registry ──▶ digest  localhost:15119/delivery@sha256:…
                                  │
                 Syft: list the contents (SBOM) ──┐
                 Cosign: sign the digest ─────────┼──▶ stored next to the image in the registry
                 Cosign: attest the SBOM ─────────┘
                                  │
deploy canary BY DIGEST ──▶ evaluate (lesson 05)
                                  │
promote.sh DIGEST:  1. signature and SBOM verify with the public key?
                    2. is the running canary exactly this digest?
                    3. is the canary ready?
                    only then ──▶ stable = DIGEST
~~~

A **digest** (`sha256:` followed by 64 hex characters) is computed from the image's manifest, which itself lists the hashes of every layer. Change one byte anywhere and the digest changes. A reference with a digest, `repository@sha256:…`, can only ever mean those bytes.

A **signature** here is made with a private key over the digest. Anyone with the matching **public key** can check it; nobody without the private key can make one.

An **SBOM** (software bill of materials) lists the packages and libraries in an image. **Attesting** it means signing a statement "this SBOM describes this digest", so the list can't be swapped either.

## The pattern

**Build once, identify by digest from then on, sign at release, and verify before every change to the cluster.** The release step holds the private key and nothing else does. Deployment and promotion get only the public key and the digest. Every tool after the build refers to the digest, never the tag.

## Build it

### Step 1: A registry the cluster can pull from

So far you've copied images into the node with `kind load`. A real cluster pulls from a **registry**. This one runs on your machine and the kind node pulls from it.

Create `ops/registry.sh`:

<!-- file: ops/registry.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
cluster=$1
port=$2
name="$cluster-registry"
docker run -d --name "$name" --publish "127.0.0.1:$port:5000" registry:3 >/dev/null
docker network connect kind "$name"
while IFS= read -r node; do
  path="/etc/containerd/certs.d/localhost:$port"
  docker exec "$node" mkdir -p "$path"
  printf '[host."http://%s:5000"]\n  capabilities = ["pull", "resolve"]\n' "$name" |
    docker exec -i "$node" tee "$path/hosts.toml" >/dev/null
done < <(kind get nodes --name "$cluster")
printf 'lab registry: localhost:%s\n' "$port"
~~~

- It starts the official `registry:3` image, published on `127.0.0.1:PORT`, so your Docker can push to `localhost:PORT`.
- `docker network connect kind` also attaches it to the Docker network the kind nodes are on, where it's reachable as `blueprint-delivery-registry:5000`.
- For each node, it writes a containerd **mirror** setting: "when a Pod asks for `localhost:PORT/…`, fetch it from `http://blueprint-delivery-registry:5000`". Inside the node, `localhost` would be the node itself, so this redirect is what lets one image name work both on your machine and in the cluster.

Create `ops/publish.sh`:

<!-- file: ops/publish.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
local_image=$1
target=$2
if [[ ! "$target" =~ ^localhost:[0-9]+/[a-z0-9/-]+:[A-Za-z0-9._-]+$ ]]; then
  echo "supply a tag in the local lab registry" >&2
  exit 2
fi
repository=${target%:*}
docker tag "$local_image" "$target"
docker push "$target" >&2
docker image inspect "$target" --format '{{range .RepoDigests}}{{println .}}{{end}}' |
  awk -v prefix="$repository@sha256:" 'index($0, prefix) == 1 && length($0) == length(prefix) + 64 {print; found=1; exit} END {exit !found}'
~~~

- It accepts only a tag in the lab registry (`localhost:PORT/name:tag`), so nothing can be pushed elsewhere by mistake.
- It tags and pushes the local image. Docker's push output goes to standard error, so standard output carries only the result.
- After the push, Docker records the registry's **digest** for the image (its `RepoDigests`). The `awk` picks the one for this repository and checks it's exactly 64 hex characters after `sha256:`. That full reference is the script's only output, so a caller can capture it: `ref=$(bash ops/publish.sh …)`.

### Step 2: Sign and verify

Create `ops/sign.sh`:

<!-- file: ops/sign.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
ref=$1
key=$2
if [[ ! "$ref" =~ ^localhost:[0-9]+/[a-z0-9/-]+@sha256:[a-f0-9]{64}$ ]]; then
  echo "sign only a digest in the local lab registry" >&2
  exit 2
fi
sbom=$(mktemp)
trap 'rm -f -- "$sbom"' EXIT
SYFT_CHECK_FOR_APP_UPDATE=false syft "registry:$ref" -o spdx-json > "$sbom"
cosign sign --yes --key "$key" --use-signing-config=false --tlog-upload=false --allow-insecure-registry "$ref"
cosign attest --yes --key "$key" --use-signing-config=false --tlog-upload=false --allow-insecure-registry \
  --type spdxjson --predicate "$sbom" "$ref"
~~~

- It refuses anything that isn't a digest reference: you sign bytes, never a name.
- **Syft** reads the image straight from the registry and writes an SBOM in SPDX JSON, a standard format, to a temporary file.
- **Cosign** `sign` signs the digest with the private key and stores the signature in the registry, next to the image. `attest` signs a statement binding the SBOM to the digest, and stores that too.
- The flags make Cosign work entirely offline with a local key: `--use-signing-config=false` and `--tlog-upload=false` skip Sigstore's public services and transparency log, and `--allow-insecure-registry` accepts the lab registry's plain HTTP. In production you'd use a key in a key management service, or Sigstore's keyless signing, with a transparency log.

Create `ops/verify-release.sh`:

<!-- file: ops/verify-release.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
ref=$1
key=$2
if [[ ! "$ref" =~ ^localhost:[0-9]+/[a-z0-9/-]+@sha256:[a-f0-9]{64}$ ]]; then
  echo "expected a local image digest" >&2
  exit 2
fi
cosign verify --key "$key" --insecure-ignore-tlog --allow-insecure-registry "$ref" >/dev/null
cosign verify-attestation --key "$key" --insecure-ignore-tlog --allow-insecure-registry \
  --type spdxjson "$ref" >/dev/null
printf 'signature and SPDX attestation verified for %s\n' "$ref"
~~~

It accepts only a lab digest, then checks both the signature and the SPDX attestation against the **public** key. `set -e` makes any failure end the script with Cosign's error and a non-zero status. On success it prints one line saying exactly what was verified.

~~~bash
for f in ops/{registry,publish,sign,verify-release}.sh; do bash -n "$f" || exit; done
~~~

<!-- run: for f in ops/{registry,publish,sign,verify-release}.sh; do bash -n "$f" || exit; done -->

`bash -n` checks a script's syntax without running it.

### Step 3: Publish and sign a release

Start the registry, and make a lab signing key. Cosign encrypts the private key with a password and reads it from `COSIGN_PASSWORD`; generate one and keep it with the key:

~~~bash
bash ops/registry.sh blueprint-delivery 15119
mkdir -p .lab/signing && openssl rand -hex 16 > .lab/signing/password && chmod 600 .lab/signing/password
export COSIGN_PASSWORD="$(cat .lab/signing/password)"
cosign generate-key-pair --output-key-prefix .lab/signing/lab
stat -c "%A %5s %n" .lab/signing/*
cat .lab/signing/lab.pub
~~~

~~~text
$ bash ops/registry.sh blueprint-delivery 15119
lab registry: localhost:15119
$ mkdir -p .lab/signing && openssl rand -hex 16 > .lab/signing/password && chmod 600 .lab/signing/password
$ export COSIGN_PASSWORD="$(cat .lab/signing/password)"
$ cosign generate-key-pair --output-key-prefix .lab/signing/lab
Private key written to .lab/signing/lab.key
Public key written to .lab/signing/lab.pub
$ stat -c "%A %5s %n" .lab/signing/*
-rw-------   653 .lab/signing/lab.key
-rw-r--r--   178 .lab/signing/lab.pub
-rw-------    33 .lab/signing/password
$ cat .lab/signing/lab.pub
-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAExETz6pRSOrTUSI10M2I6ysasfANC
Pom6iJqxlYvTkH5eiGrPDoOBrI5WGfBJKRfCcYLN0iKLEppWKVha7WnETA==
-----END PUBLIC KEY-----
~~~

The private key and its password are readable only by you; the public key is meant to be shared. Port 15119 is just a free port: pick another if it's taken, and use it everywhere below.

Publish lesson 04's image as the stable release, and keep its digest:

~~~bash
bash ops/publish.sh switchyard-delivery:metadata localhost:15119/delivery:stable | tee .lab/stable.ref
~~~

~~~text
$ bash ops/publish.sh switchyard-delivery:metadata localhost:15119/delivery:stable | tee .lab/stable.ref
The push refers to repository [localhost:15119/delivery]
26538842dfbf: Pushed
6fa6a81cbdc1: Pushed
stable: digest: sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2 size: 675
localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
~~~

Docker's push log, then the one line that matters: the digest. `.lab/stable.ref` holds it from now on.

Sign it, verify it, and look at what's stored next to it:

~~~bash
bash ops/sign.sh "$(cat .lab/stable.ref)" .lab/signing/lab.key
bash ops/verify-release.sh "$(cat .lab/stable.ref)" .lab/signing/lab.pub
cosign tree --allow-insecure-registry "$(cat .lab/stable.ref)"
~~~

~~~text
$ bash ops/sign.sh "$(cat .lab/stable.ref)" .lab/signing/lab.key
Flag --use-signing-config has been deprecated, an offline signing flag will be added in the future; TUF will continue to provide a signing config by default if one is not provided manually
Flag --tlog-upload has been deprecated, prefer using a --signing-config file with no transparency log services
Signing artifact...
Pushing signature to: localhost:15119/delivery
Flag --use-signing-config has been deprecated, an offline signing flag will be added in the future; TUF will continue to provide a signing config by default if one is not provided manually
Flag --tlog-upload has been deprecated, prefer using a --signing-config file with no transparency log services
Using payload from: /tmp/tmp.zuTAiDbD9i
Signing artifact...
$ bash ops/verify-release.sh "$(cat .lab/stable.ref)" .lab/signing/lab.pub
WARNING: Skipping tlog verification is an insecure practice that lacks transparency and auditability verification for the signature.

Verification for localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2 --
The following checks were performed on each of these signatures:
  - The cosign claims were validated
  - Existence of the claims in the transparency log was verified offline
  - The signatures were verified against the specified public key
WARNING: Skipping tlog verification is an insecure practice that lacks transparency and auditability verification for the attestation.

Verification for localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2 --
The following checks were performed on each of these signatures:
  - The cosign claims were validated
  - Existence of the claims in the transparency log was verified offline
  - The signatures were verified against the specified public key
signature and SPDX attestation verified for localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
$ cosign tree --allow-insecure-registry "$(cat .lab/stable.ref)"
📦 Supply Chain Security Related artifacts for an image: localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
└── 🔗 https://sigstore.dev/cosign/sign/v1 artifacts via OCI referrer: localhost:15119/delivery@sha256:ca567f385c6009629b0fc1861e1f435e009538731f6142c29113d25384af67fb
   └── 🍒 sha256:619ba5287ca93a3cbbbf6033dfaf345e46d9c57cfd5be4f26c371937f48eb623
└── 🔗 https://spdx.dev/Document artifacts via OCI referrer: localhost:15119/delivery@sha256:e2a0dcb5c93094db1827df660ddbb00dceafceb4d515fc50e7a7cf5b24d345a4
   └── 🍒 sha256:d87a97d47ce1185e43122841542fad4c4398bcda8fd7be1893628ed5cdbffa81
~~~

- Cosign warns that some of the offline flags are deprecated: its future plan is a signing-configuration file instead. They work in this version; the reference used Cosign v3.1.6.
- Verification checked both the signature and the attestation against the public key, and warned, correctly, that skipping the transparency log is less auditable. (Cosign prints its generic list of checks either way.)
- `cosign tree` shows two artifacts attached to the image through the registry's **referrers** mechanism: the signature, and the SPDX document. They're in the registry, keyed by the image's digest.

What does the SBOM say? Ask Syft for a summary:

~~~bash
SYFT_CHECK_FOR_APP_UPDATE=false syft -q "registry:$(cat .lab/stable.ref)" -o json | python3 -c "
import json, sys, collections
a = json.load(sys.stdin)['artifacts']
print(len(a), 'packages:', dict(collections.Counter(x['type'] for x in a)))
print(sorted({x['name'] for x in a if x['type'] == 'go-module'})[:8])"
~~~

~~~text
$ SYFT_CHECK_FOR_APP_UPDATE=false syft -q "registry:$(cat .lab/stable.ref)" -o json | python3 -c "import json, sys, collections; a = json.load(sys.stdin)[\"artifacts\"]; print(len(a), \"packages:\", dict(collections.Counter(x[\"type\"] for x in a))); print(sorted({x[\"name\"] for x in a if x[\"type\"] == \"go-module\"})[:8])"
128 packages: {'deb': 92, 'go-module': 36}
['github.com/beorn7/perks', 'github.com/cespare/xxhash/v2', 'github.com/jackc/pgpassfile', 'github.com/jackc/pgservicefile', 'github.com/jackc/pgx/v5', 'github.com/jackc/puddle/v2', 'github.com/munnerz/goautoneg', 'github.com/prometheus/client_golang']
~~~

The Ubuntu base image's packages (`deb`), the Go modules compiled into the binaries (Go embeds that list in every binary it builds), and the Rust crates in `metad-wal`. When an advisory names a library, this is the list you search.

### Step 4: A candidate, and an impostor

Make two more images, each a tiny change on top of the stable one (a label), so each has its own digest. Sign the **candidate**; leave the **unsigned** one alone:

~~~bash
for variant in candidate unsigned; do
  printf "FROM switchyard-delivery:metadata\nLABEL io.switchyard.lab.fixture=%s\n" "$variant" |
    docker build -q --provenance=false -t "switchyard-delivery:$variant" - >/dev/null
  bash ops/publish.sh "switchyard-delivery:$variant" "localhost:15119/delivery:$variant" 2>/dev/null > ".lab/$variant.ref"
done
cat .lab/stable.ref .lab/candidate.ref .lab/unsigned.ref
bash ops/sign.sh "$(cat .lab/candidate.ref)" .lab/signing/lab.key 2>/dev/null
bash ops/verify-release.sh "$(cat .lab/unsigned.ref)" .lab/signing/lab.pub; echo "exit $?"
~~~

~~~text
$ for variant in candidate unsigned; do printf "FROM switchyard-delivery:metadata\nLABEL io.switchyard.lab.fixture=%s\n" "$variant" | docker build -q --provenance=false -t "switchyard-delivery:$variant" - >/dev/null; bash ops/publish.sh "switchyard-delivery:$variant" "localhost:15119/delivery:$variant" 2>/dev/null > ".lab/$variant.ref"; done; cat .lab/stable.ref .lab/candidate.ref .lab/unsigned.ref
localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
localhost:15119/delivery@sha256:1777cbdfe0ebd3eb735918fbf854530c7c08cc699878bc1c5dbcd2b1597eb317
localhost:15119/delivery@sha256:950c43f71ab955e4e7f6d1f178f8ca899f2683434dba26c8a262b98e6db04847
$ bash ops/sign.sh "$(cat .lab/candidate.ref)" .lab/signing/lab.key 2>/dev/null
$ bash ops/verify-release.sh "$(cat .lab/unsigned.ref)" .lab/signing/lab.pub; echo "exit $?"
WARNING: Skipping tlog verification is an insecure practice that lacks transparency and auditability verification for the signature.
Error: no signatures found
error during command execution: no signatures found
exit 10
~~~

Three images, three digests. The unsigned one fails verification with `no signatures found`: it's in the right registry, under a plausible name, and it doesn't matter. Without a signature from your key, it isn't a release.

### Step 5: Deploy by digest

The chart's `stableImage` and `canaryImage` values (lesson 02) take full digest references. So does `image`, the one every other workload runs: the jobs API, the worker, the entry proxy, and the metadata voters. Move all of them to the registry:

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values \
  --set image="$(cat .lab/stable.ref)" \
  --set stableImage="$(cat .lab/stable.ref)" --set canaryImage="$(cat .lab/candidate.ref)"
for d in deployment/frontend-stable deployment/frontend-canary deployment/frontend-entry \
         deployment/jobs deployment/worker statefulset/metadata; do
  kubectl -n delivery-steps rollout status $d --timeout=300s | tail -1
done
kubectl -n delivery-steps get deployment,statefulset \
  -o custom-columns=NAME:.metadata.name,IMAGE:.spec.template.spec.containers[0].image
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set image="$(cat .lab/stable.ref)" --set stableImage="$(cat .lab/stable.ref)" --set canaryImage="$(cat .lab/candidate.ref)" | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 8
$ for d in deployment/frontend-stable deployment/frontend-canary deployment/frontend-entry deployment/jobs deployment/worker statefulset/metadata; do kubectl -n delivery-steps rollout status $d --timeout=300s | tail -1; done
deployment "frontend-stable" successfully rolled out
deployment "frontend-canary" successfully rolled out
deployment "frontend-entry" successfully rolled out
deployment "jobs" successfully rolled out
deployment "worker" successfully rolled out
partitioned roll out complete: 3 new pods have been updated...
$ kubectl -n delivery-steps get deployment,statefulset -o custom-columns=NAME:.metadata.name,IMAGE:.spec.template.spec.containers[0].image
NAME              IMAGE
frontend-canary   localhost:15119/delivery@sha256:1777cbdfe0ebd3eb735918fbf854530c7c08cc699878bc1c5dbcd2b1597eb317
frontend-entry    localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
frontend-stable   localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
jobs              localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
worker            localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
metadata          localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
postgres          postgres:17
~~~

- The node pulled every digest through the mirror from step 1. Each workload now names exact bytes: nothing can change what it runs except a new digest in its own spec.
- `image` gets the **stable** digest, which holds the same build you've run since lesson 04, so the jobs API, the worker and the voters roll over to identical code. The metadata StatefulSet replaces its voters one at a time, highest ordinal first, waiting for each to be ready: the same rule as lesson 04, so the group never loses its majority. `kubectl` calls it a "partitioned roll out" because the API server fills in the default update strategy, `RollingUpdate` with `partition: 0`: every ordinal from 0 up gets the new template.
- Only `postgres` keeps a tag: it's a public image you don't build or sign.

Why move the rest, and not just the frontends? Besides being the point of this lesson, it avoids a trap. `localhost:15119/delivery@sha256:…` and `switchyard-delivery:metadata` are now two names for **one image**, with one image ID. When the kubelet pulls an image, it records which registry it got it from, and from then on it checks that any Pod using that image could have pulled it itself. A Pod that still says `switchyard-delivery:metadata` would make the kubelet try to fetch it from Docker Hub, where it doesn't exist: `ErrImagePull`, though the image is sitting on the node. Images loaded with `kind load` and never pulled are exempt, which is why lessons 01–05 never met this.

### Step 6: Promotion as a script

Create `ops/promote.sh`:

<!-- file: ops/promote.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
namespace=$1
ref=$2
key=$3
bash ops/verify-release.sh "$ref" "$key"
candidate=$(kubectl -n "$namespace" get deployment frontend-canary -o 'jsonpath={.spec.template.spec.containers[0].image}')
if [[ "$candidate" != "$ref" ]]; then
  echo 'the running candidate must use the approved digest' >&2
  exit 2
fi
kubectl -n "$namespace" rollout status deployment/frontend-canary --timeout=15s
kubectl -n "$namespace" set image deployment/frontend-stable "frontend=$ref"
kubectl -n "$namespace" rollout status deployment/frontend-stable --timeout=90s
~~~

Three checks, then one change:

1. `verify-release.sh`: the digest is signed by the release key, with its SBOM.
2. The canary Deployment's image must be **exactly** this digest. You can't promote something other than what was evaluated.
3. `rollout status` on the canary, with a short timeout: it must be ready.

Only then does it set stable's image to the digest and wait for stable's rollout. `set -euo pipefail` makes the first failing check end the script, with that check's exit status, before anything changes.

Create `ops/ci-release.sh`, the release job that ties steps 1–3 together:

<!-- file: ops/ci-release.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
local_image=$1
target_tag=$2
signing_key=$3
public_key=$4
release_file=$5

(cd delivery && go test -race -count=1 ./...)
bash ops/build-image.sh "$local_image"
ref=$(bash ops/publish.sh "$local_image" "$target_tag")
bash ops/sign.sh "$ref" "$signing_key"
bash ops/verify-release.sh "$ref" "$public_key"
printf '%s\n' "$ref" > "$release_file"
~~~

It tests the Go code, builds the `full` image, publishes it, signs it, verifies it, and writes the digest to a file: the release's one output, which deployment jobs read. It's the only step that needs the private key. It builds the `full` stage, which includes lesson 09's scaler, so you'll first run it in lesson 10's gate.

~~~bash
for f in ops/{registry,publish,sign,verify-release,ci-release,promote}.sh; do bash -n "$f" || exit; done
~~~

<!-- run: for f in ops/{registry,publish,sign,verify-release,ci-release,promote}.sh; do bash -n "$f" || exit; done -->

Now try to promote three things: the **stable** digest (which isn't what the canary runs), the **unsigned** one, and the **candidate**:

~~~bash
kubectl -n delivery-steps get deployment frontend-stable -o jsonpath="{.spec.template.spec.containers[0].image}{\"\n\"}"
bash ops/promote.sh delivery-steps "$(cat .lab/stable.ref)" .lab/signing/lab.pub; echo "exit $?"
bash ops/promote.sh delivery-steps "$(cat .lab/unsigned.ref)" .lab/signing/lab.pub; echo "exit $?"
bash ops/promote.sh delivery-steps "$(cat .lab/candidate.ref)" .lab/signing/lab.pub; echo "exit $?"
kubectl -n delivery-steps get deployment frontend-stable -o jsonpath="{.spec.template.spec.containers[0].image}{\"\n\"}"
~~~

~~~text
$ kubectl -n delivery-steps get deployment frontend-stable -o jsonpath="{.spec.template.spec.containers[0].image}{\"\\n\"}"
localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
$ bash ops/promote.sh delivery-steps "$(cat .lab/stable.ref)" .lab/signing/lab.pub 2>&1 | grep -v "^WARNING\|^$\|^Verification\|^The following\|^  -"; echo "exit ${PIPESTATUS[0]}"
signature and SPDX attestation verified for localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
the running candidate must use the approved digest
exit 2
$ bash ops/promote.sh delivery-steps "$(cat .lab/unsigned.ref)" .lab/signing/lab.pub 2>&1 | grep -v "^WARNING"; echo "exit ${PIPESTATUS[0]}"
Error: no signatures found
error during command execution: no signatures found
exit 10
$ bash ops/promote.sh delivery-steps "$(cat .lab/candidate.ref)" .lab/signing/lab.pub 2>&1 | grep -v "^WARNING\|^$\|^Verification\|^The following\|^  -" | grep -v '^Waiting'; echo "exit ${PIPESTATUS[0]}"
signature and SPDX attestation verified for localhost:15119/delivery@sha256:1777cbdfe0ebd3eb735918fbf854530c7c08cc699878bc1c5dbcd2b1597eb317
deployment "frontend-canary" successfully rolled out
deployment.apps/frontend-stable image updated
deployment "frontend-stable" successfully rolled out
exit 0
$ kubectl -n delivery-steps get deployment frontend-stable -o jsonpath="{.spec.template.spec.containers[0].image}{\"\\n\"}"
localhost:15119/delivery@sha256:1777cbdfe0ebd3eb735918fbf854530c7c08cc699878bc1c5dbcd2b1597eb317
~~~

(Cosign's repeated verification messages are left out.)

- The stable digest is signed, but it isn't the running candidate: refused at check 2, exit 2.
- The unsigned digest: refused at check 1, exit 10, before the script even looked at the cluster.
- The candidate passed all three, and stable now runs the candidate's digest.

### Step 7: Record the promotion

`promote.sh` changed stable with `kubectl set image`, but Helm's values still say the old `stableImage`. The next `helm upgrade --reuse-values` would quietly put the old digest back. Record the decision in Helm, so the chart and the cluster agree:

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values --set stableImage="$(cat .lab/candidate.ref)"
helm upgrade delivery chart -n delivery-steps --reuse-values --force-conflicts --set stableImage="$(cat .lab/candidate.ref)"
helm get values delivery -n delivery-steps | grep -E "stableImage|canaryImage"
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set stableImage="$(cat .lab/candidate.ref)"
Release "delivery" has been upgraded. Happy Helming!
NAME: delivery
LAST DEPLOYED: Sun Dec  6 05:45:17 2026
NAMESPACE: delivery-steps
STATUS: deployed
REVISION: 9
DESCRIPTION: Upgrade complete
TEST SUITE: None
$ helm upgrade delivery chart -n delivery-steps --reuse-values --force-conflicts --set stableImage="$(cat .lab/candidate.ref)" | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 10
$ helm get values delivery -n delivery-steps | grep -E "stableImage|canaryImage"
canaryImage: localhost:15119/delivery@sha256:1777cbdfe0ebd3eb735918fbf854530c7c08cc699878bc1c5dbcd2b1597eb317
stableImage: localhost:15119/delivery@sha256:1777cbdfe0ebd3eb735918fbf854530c7c08cc699878bc1c5dbcd2b1597eb317
~~~

The first attempt is refused: `kubectl set image` became the **field manager** of stable's image (lesson 05 explained field managers), and Helm won't take a field from another manager silently. The second says so explicitly with `--force-conflicts`. Now Helm's values, the Deployment and the evaluated candidate all name the same digest.

## Break it

Make a candidate that's signed and correctly deployed, but never ready, and try to promote it. Here the "candidate" is the old stable digest, with lesson 05's fault switched on:

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values \
  --set canaryImage="$(cat .lab/stable.ref)" --set canaryFault=true
bash ops/promote.sh delivery-steps "$(cat .lab/stable.ref)" .lab/signing/lab.pub; echo "exit $?"
kubectl -n delivery-steps get deployment frontend-stable -o jsonpath="{.spec.template.spec.containers[0].image}{\"\n\"}"
~~~

~~~text
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set canaryImage="$(cat .lab/stable.ref)" --set canaryFault=true | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 11
$ bash ops/promote.sh delivery-steps "$(cat .lab/stable.ref)" .lab/signing/lab.pub 2>&1 | grep -v "^WARNING\|^$\|^Verification\|^The following\|^  -"; echo "exit ${PIPESTATUS[0]}"
signature and SPDX attestation verified for localhost:15119/delivery@sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2
Waiting for deployment "frontend-canary" rollout to finish: 0 of 1 updated replicas are available...
error: timed out waiting for the condition
exit 1
$ kubectl -n delivery-steps get deployment frontend-stable -o jsonpath="{.spec.template.spec.containers[0].image}{\"\\n\"}"
localhost:15119/delivery@sha256:1777cbdfe0ebd3eb735918fbf854530c7c08cc699878bc1c5dbcd2b1597eb317
$ helm upgrade delivery chart -n delivery-steps --reuse-values --set canaryImage="$(cat .lab/candidate.ref)" --set canaryFault=false | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 12
$ kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=60s | tail -1
deployment "frontend-canary" successfully rolled out
~~~

Checks 1 and 2 pass: it's signed, and it's exactly what the canary runs. Check 3, readiness, times out after 15 seconds, the script stops with exit 1, and stable still runs the previous promotion's digest. A signature says who made an image, not whether it works; promotion needs both.

Restore the canary:

~~~bash
helm upgrade delivery chart -n delivery-steps --reuse-values \
  --set canaryImage="$(cat .lab/candidate.ref)" --set canaryFault=false
kubectl -n delivery-steps rollout status deployment/frontend-canary --timeout=60s
~~~

## Check it

1. Why is a tag not good enough to promote, even if nobody intends to move it?
2. What does a valid signature prove about an image, and what doesn't it prove?
3. `promote.sh` checks that the canary runs exactly the digest being promoted. What mistake does that catch?
4. Which step holds the private key, and why should the promotion step not have it?
5. A library you use is found to be vulnerable. How does this lesson help you find which releases are affected?
6. Why did the first `helm upgrade` in step 7 fail, and what would have happened later if you'd skipped step 7?

<details>
<summary>Answers</summary>

1. A tag can point at different bytes at different times, by accident (a rebuild) or on purpose. Only a digest guarantees that what was tested is what gets promoted.
2. That someone holding the release private key signed that exact digest. Not that the image works, is safe, or was built from the code you think: those need tests, the canary, and the SBOM and build process.
3. Promoting a different image than the one evaluated: a typo, a stale digest file, or a newer build that nobody tested.
4. The release job, which builds and signs. Promotion only needs to verify, so it gets the public key. If promotion could sign, anyone able to run it could make any image look released.
5. Each release has a signed SBOM attached to its digest. Search the SBOMs, starting with the digests your Deployments run, for the library and version.
6. `kubectl set image` owned stable's image field, so Helm's server-side apply reported a conflict. Without step 7, the next `helm upgrade --reuse-values` would have used the old `stableImage` value (forcing past the conflict, or after someone did) and silently rolled stable back.

</details>

This proves a release is identified, signed and inventoried once, that only signed, evaluated and ready candidates are promoted, and how to keep Helm's record in step with the cluster. It doesn't show what a request experiences **inside** the cluster as it passes through several services. That's lesson 07.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `Bind for 127.0.0.1:15119 failed: port is already allocated` | Another process or an old registry | Choose another port; `docker rm -f blueprint-delivery-registry` for the old one |
| `docker: Error … name "/blueprint-delivery-registry" is already in use` | The registry from an earlier run | It's still usable; skip `registry.sh`, or remove it and run again |
| A new Pod is `ErrImagePull` for `switchyard-delivery:metadata` (`pull access denied` from `registry-1.docker.io`), though `crictl images` lists it | The kubelet pulled the same image from the registry, so it now checks the local name against Docker Hub | Run every workload by digest: step 5's `--set image="$(cat .lab/stable.ref)"` |
| Pods `ErrImagePull` for `localhost:15119/…` | The node has no mirror setting (a node created after `registry.sh` ran) | Run `registry.sh` again after recreating the cluster |
| Pods `ErrImagePull` with `dial tcp [::1]:15119: connect: connection refused`, though `hosts.toml` is in place | The cluster was made by an older kind (`kubectl get nodes` shows a version below v1.37.0): its containerd doesn't read `/etc/containerd/certs.d` | Check `kind version` is v0.33.0, then delete and recreate the cluster, and rerun from lesson 01 |
| Cosign asks for a password | `COSIGN_PASSWORD` isn't exported in this terminal | `export COSIGN_PASSWORD="$(cat .lab/signing/password)"` |
| `Error: no signatures found` for an image you signed | You signed a different digest, or used a different key pair | Compare the `.ref` files; sign and verify with the same key pair |
| `the running candidate must use the approved digest` | The canary runs something else | `helm upgrade … --set canaryImage=…` to the digest you mean |
| `UPGRADE FAILED: conflict … "kubectl-set"` | `promote.sh` changed stable's image | Step 7: record it with `--force-conflicts` |

Read more: Sigstore documentation, [Verifying signatures](https://docs.sigstore.dev/cosign/verifying/verify/); kind documentation, [Local Registry](https://kind.sigs.k8s.io/docs/user/local-registry/).
