# Across an air gap

> About 8 hours · Needed on the [Security track](../../../security/README.md), after [Supply chain and AI security](../../../security/05-supply-chain-and-ai-security/README.md). Optional on all others · Runs on your machine. Only the steps without a cluster are checked in our CI

## The problem

Until now, your cluster fetched what it needed. It pulled images from a registry, charts from a server, and time and names from somewhere. Some places don't allow that: a power station, a ship, a hospital's laboratory, a bank's core, an army's network. There's no cable that leads outside. That's called an **air gap**, and it's there on purpose: what can't be reached can't be attacked from far away.

But your program has to get in there. And next month, its repair does, too. So somebody carries a disk through a door. What's on it? Who put it there? What if something's missing, and the next disk comes in four weeks?

## The mental model

- **Everything that you fetch without thinking has to be on the disk.** You only find out what that is by taking the network away.
- **The disk is a stranger.** It was in a pocket, in a car, on a desk. The other side believes nothing but a signature.
- **A tag means nothing over there.** Nobody can look up what `:1` is today. A digest is the thing itself.
- **An air gap isn't a wall.** Things still cross it: disks, people, and sometimes a network that somebody forgot.

## The pattern

Work out everything that's needed. Pack it, list it, sign the list. On the other side: copy it first, then check the copy, then install. Do it often enough that it's boring.

## Build it

You need `kind`, Docker and Go, as in the lessons before.

~~~bash
mkdir ~/gap-lab && cd ~/gap-lab
~~~

### Step 1. A place without a network

<!-- file: gap.sh -->
~~~bash
#!/usr/bin/env bash
# gap.sh: a cluster and a registry on the other side of the gap.
set -euo pipefail
kind create cluster --name gap --wait 90s
docker network create --internal gap > /dev/null # no way out of this one
docker run -d --name gap-registry --network gap registry:3 > /dev/null
docker network connect gap gap-control-plane
# The registry speaks plain HTTP. Say that this is all right for this one name.
docker exec gap-control-plane sh -c 'mkdir -p /etc/containerd/certs.d/gap-registry:5000 &&
    printf "[host.\"http://gap-registry:5000\"]\n" > /etc/containerd/certs.d/gap-registry:5000/hosts.toml'
# And now pull the cable.
docker exec gap-control-plane ip route del default
# Services have addresses that belong to no machine. The kernel swaps them for a real one, but only if it knows some way to them.
docker exec gap-control-plane ip route add 10.96.0.0/16 dev eth0
~~~

<!-- file: far.sh -->
~~~bash
#!/usr/bin/env bash
# far.sh COMMAND...: runs a command on the other side of the gap.
exec docker exec -i -e KUBECONFIG=/etc/kubernetes/admin.conf gap-control-plane "$@"
~~~

~~~bash
chmod +x *.sh
./gap.sh 2>&1 | grep ✓
~~~

~~~text
$ chmod +x *.sh
$ ./gap.sh 2>&1 | grep ✓
 ✓ Ensuring node image (kindest/node:v1.37.0) 🖼️
 ✓ Preparing nodes 📦
 ✓ Writing configuration 📜
 ✓ Starting control-plane 🕹️
 ✓ Installing CNI 🔌
 ✓ Installing StorageClass 💾
 ✓ Waiting ≤ 1m30s for control-plane = Ready ⏳
~~~

`far.sh` is your hand on the other side of the wall. Nothing else of yours reaches in there.

(The last line of `gap.sh` cost us some time. Without a way out, the machine couldn't reach its own Services any more: "Network is unreachable". A cable that's pulled takes more with it than you think. That's one more reason to try it all at home first.)

Is it really closed?

~~~bash
./far.sh curl -sS -m 5 https://example.com || echo "exit $?"
./far.sh getent hosts example.com
~~~

~~~text
$ ./far.sh curl -sS -m 5 https://example.com || echo "exit $?"
curl: (7) Failed to connect to example.com port 443 after 2073 ms: Could not connect to server
exit 7
$ ./far.sh getent hosts example.com
2606:4700:10::ac42:93f3 example.com
2606:4700:10::6814:179a example.com
~~~

The cable is gone, and the page can't be reached. **But look at the second answer.** The name was found! The machine has asked Docker's name server, which is right next to it, and that one has asked the internet.

Is that bad? You can ask for any name. Also for `the-password-is-1234.evil.example`. Whoever runs `evil.example` sees the question. A question for a name is a letter to the outside, and thieves have used that for twenty years. So this door gets closed, too:

~~~bash
./far.sh sh -c 'getent hosts gap-registry >> /etc/hosts; echo "nameserver 192.0.2.1" > /etc/resolv.conf'
./far.sh getent hosts example.com || echo "exit $?"
./far.sh curl -s -o /dev/null -w "the registry says %{http_code}\n" http://gap-registry:5000/v2/
~~~

~~~text
$ ./far.sh sh -c 'getent hosts gap-registry >> /etc/hosts; echo "nameserver 192.0.2.1" > /etc/resolv.conf'
$ ./far.sh getent hosts example.com || echo "exit $?"
exit 2
$ ./far.sh curl -s -o /dev/null -w "the registry says %{http_code}\n" http://gap-registry:5000/v2/
the registry says 200
~~~

(Nobody lives at `192.0.2.1`. It's an address for examples in books.) Remember this one. "There's no network" is a sentence that you test, and not one that you believe.

### Step 2. Install it as always

Here's a small shop. Before it starts, another program prepares something for it:

<!-- file: go.mod -->
~~~text
module gap

go 1.27
~~~

<!-- file: shop/main.go -->
~~~go
// A shop with one page. It shows which version it is, and what the prepare program has left for it.
package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
)

const version = "1"

func main() {
	greeting, err := os.ReadFile("/data/greeting")
	if err != nil {
		log.Fatal(err)
	}
	http.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprintf(w, "shop %s: %s", version, greeting) })
	log.Fatal(http.ListenAndServe(":8080", nil))
}
~~~

<!-- file: prepare/main.go -->
~~~go
// Runs once before the shop starts.
package main

import (
	"log"
	"os"
)

func main() {
	if err := os.WriteFile("/data/greeting", []byte("good evening\n"), 0o644); err != nil {
		log.Fatal(err)
	}
}
~~~

<!-- file: deploy/shop.yaml -->
~~~yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: shop
spec:
  selector: {matchLabels: {app: shop}}
  template:
    metadata:
      labels: {app: shop}
    spec:
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 10001, fsGroup: 10001, seccompProfile: {type: RuntimeDefault}}
      initContainers:
        - name: prepare
          image: gap-registry:5000/prepare:1
          volumeMounts: [{name: data, mountPath: /data}]
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
      containers:
        - name: shop
          image: gap-registry:5000/shop:1
          ports: [{containerPort: 8080}]
          readinessProbe: {httpGet: {path: /, port: 8080}, periodSeconds: 1}
          volumeMounts: [{name: data, mountPath: /data, readOnly: true}]
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
      volumes: [{name: data, emptyDir: {}}]
---
apiVersion: v1
kind: Service
metadata:
  name: shop
spec:
  selector: {app: shop}
  ports: [{port: 80, targetPort: 8080}]
~~~

~~~bash
./far.sh kubectl apply -f - < deploy/shop.yaml
sleep 5; ./far.sh kubectl get pods --no-headers | tr -s ' ' | cut -d ' ' -f 2-3
~~~

~~~text
$ ./far.sh kubectl apply -f - < deploy/shop.yaml
deployment.apps/shop created
service/shop created
$ sleep 5; ./far.sh kubectl get pods --no-headers | tr -s ' ' | cut -d ' ' -f 2-3
0/1 Init:ErrImagePull
~~~

Of course. The image isn't there, and nobody can fetch it. At home, you'd never have noticed that `prepare` is needed at all.

### Step 3. An image is only a few files

What do we have to carry? You could take `docker save`. But then you'd carry a box that you've never looked into. An image is so simple that you can make one yourself: the program in a `tar`, a small file about how to start it, and a third one with the hashes of both.

<!-- file: carry/image.go -->
~~~go
package main

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

// An image is a few files that point to each other by their hash:
// the manifest names the config and the layers, and the image's own name is the hash of the manifest.
type blob struct {
	MediaType string `json:"mediaType"`
	Digest    string `json:"digest"`
	Size      int    `json:"size"`
}

type manifest struct {
	SchemaVersion int    `json:"schemaVersion"`
	MediaType     string `json:"mediaType"`
	Config        blob   `json:"config"`
	Layers        []blob `json:"layers"`
}

const (
	manifestType = "application/vnd.oci.image.manifest.v1+json"
	configType   = "application/vnd.oci.image.config.v1+json"
	layerType    = "application/vnd.oci.image.layer.v1.tar"
)

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// blobPath is where a blob lies: blobs/sha256/<hash>.
func blobPath(dir, digest string) string {
	return filepath.Join(dir, "blobs", strings.ReplaceAll(digest, ":", "/"))
}

func put(dir, mediaType string, data []byte) (blob, error) {
	b := blob{mediaType, digest(data), len(data)}
	path := blobPath(dir, b.Digest)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return b, err
	}
	return b, os.WriteFile(path, data, 0o644)
}

// build makes an image out of one program. There's no clock in it, no user and no order that could change,
// so the same program always gives the same digest.
func build(program, images string) (string, error) {
	data, err := os.ReadFile(program)
	if err != nil {
		return "", err
	}
	var layer bytes.Buffer
	archive := tar.NewWriter(&layer)
	if err := archive.WriteHeader(&tar.Header{Name: "program", Mode: 0o755, Size: int64(len(data))}); err != nil {
		return "", err
	}
	archive.Write(data)
	if err := archive.Close(); err != nil {
		return "", err
	}
	layerBlob, err := put(images, layerType, layer.Bytes())
	if err != nil {
		return "", err
	}
	config, _ := json.Marshal(map[string]any{
		"os": "linux", "architecture": "amd64",
		"config": map[string]any{"Entrypoint": []string{"/program"}},
		"rootfs": map[string]any{"type": "layers", "diff_ids": []string{layerBlob.Digest}},
	})
	configBlob, err := put(images, configType, config)
	if err != nil {
		return "", err
	}
	m, _ := json.Marshal(manifest{2, manifestType, configBlob, []blob{layerBlob}})
	b, err := put(images, manifestType, m)
	return b.Digest, err
}
~~~

There's no Docker in it, and no clock. That's lesson 03 of the supply chain part again: the same program gives the same digest, on every machine.

### Step 4. Pack a disk

This one reads your YAML, finds each image in it, and takes everything along that belongs to it. If something isn't there, then you hear about it *now*, and not in four weeks behind the wall:

<!-- file: carry/pack.go -->
~~~go
package main

import (
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
)

// contents says what's on the disk. It's the only file that's signed, and it has the hash of every other one.
type contents struct {
	Delivery int               `json:"delivery"`
	Files    map[string]string `json:"files"`
	Before   []string          `json:"before"` // blobs that came with an earlier disk
}

var (
	anyImage   = regexp.MustCompile(`image"?\s*:\s*"?([^\s",}]+)`)
	exactImage = regexp.MustCompile(`^gap-registry:5000/([a-z0-9-]+)@(sha256:[0-9a-f]{64})$`)
)

type image struct{ name, digest string }

// imagesIn finds each image that a manifest for the cluster asks for.
func imagesIn(yaml []byte) ([]image, error) {
	var found []image
	for _, m := range anyImage.FindAllSubmatch(yaml, -1) {
		exact := exactImage.FindSubmatch(m[1])
		if exact == nil {
			return nil, fmt.Errorf("%s: an image needs our registry and a digest. A tag can be something else on the other side", m[1])
		}
		if i := (image{string(exact[1]), string(exact[2])}); !slices.Contains(found, i) {
			found = append(found, i)
		}
	}
	return found, nil
}

// blobsOf follows an image from its manifest to everything that belongs to it, and checks each hash on the way.
func blobsOf(dir, imageDigest string) ([]string, error) {
	data, err := os.ReadFile(blobPath(dir, imageDigest))
	if err != nil {
		return nil, err
	}
	var m manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	all := []string{m.Config.Digest}
	for _, layer := range m.Layers {
		all = append(all, layer.Digest)
	}
	return append(all, imageDigest), nil // the manifest last: a registry wants the parts first
}

// pack writes a disk. earlier are the contents of all disks that went before, so that nothing is carried twice.
func pack(number int, yamlDir, images, disk string, key ed25519.PrivateKey, earlier []contents) error {
	if _, err := os.Stat(disk); err == nil {
		return fmt.Errorf("%s is there already", disk)
	}
	there := map[string]bool{}
	for _, c := range earlier {
		for path := range c.Files {
			there[path] = true
		}
	}
	c := contents{Delivery: number, Files: map[string]string{}}
	add := func(path string, data []byte) error {
		c.Files[path] = digest(data)
		target := filepath.Join(disk, path)
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		return os.WriteFile(target, data, 0o644)
	}
	yamls, _ := filepath.Glob(filepath.Join(yamlDir, "*.yaml"))
	for _, path := range yamls {
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if err := add("deploy/"+filepath.Base(path), data); err != nil {
			return err
		}
		wanted, err := imagesIn(data)
		if err != nil {
			return fmt.Errorf("%s: %w", path, err)
		}
		for _, i := range wanted {
			blobs, err := blobsOf(images, i.digest)
			if err != nil {
				return fmt.Errorf("%s wants %s, and it isn't here: %w", path, i.name, err)
			}
			for _, b := range blobs {
				name := blobPath("", b)
				if there[name] {
					if !slices.Contains(c.Before, b) {
						c.Before = append(c.Before, b)
					}
					continue
				}
				data, err := os.ReadFile(blobPath(images, b))
				if err != nil {
					return err
				}
				if digest(data) != b {
					return fmt.Errorf("%s has changed since it was built", b)
				}
				if err := add(name, data); err != nil {
					return err
				}
			}
		}
	}
	data, _ := json.MarshalIndent(c, "", "  ")
	if err := os.WriteFile(filepath.Join(disk, "contents.json"), data, 0o644); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(disk, "contents.sig"), ed25519.Sign(key, data), 0o644)
}
~~~

Look at `imagesIn`. It doesn't trust you either. If you've written a tag, it stops.

### Step 5. On the other side

<!-- file: carry/check.go -->
~~~go
package main

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

// check says yes only if the disk is exactly what somebody on the other side has signed: nothing changed, nothing missing, nothing more.
func check(disk string, key ed25519.PublicKey, last int) (contents, error) {
	var c contents
	data, err := os.ReadFile(filepath.Join(disk, "contents.json"))
	if err != nil {
		return c, err
	}
	signature, err := os.ReadFile(filepath.Join(disk, "contents.sig"))
	if err != nil {
		return c, err
	}
	// First the signature, then everything else. Until here, nobody has read a word of it.
	if !ed25519.Verify(key, data, signature) {
		return c, errors.New("the signature is wrong. Somebody else has written this disk, or changed it")
	}
	if err := json.Unmarshal(data, &c); err != nil {
		return c, err
	}
	if c.Delivery != last+1 {
		return c, fmt.Errorf("this is delivery %d, and we're waiting for %d", c.Delivery, last+1)
	}
	seen := 0
	err = filepath.WalkDir(disk, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		name, _ := filepath.Rel(disk, path)
		if name == "contents.json" || name == "contents.sig" {
			return nil
		}
		if !entry.Type().IsRegular() {
			return fmt.Errorf("%s isn't a plain file", name)
		}
		want, listed := c.Files[name]
		if !listed {
			return fmt.Errorf("%s is on the disk, and nobody has written it down", name)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if digest(data) != want {
			return fmt.Errorf("%s isn't what it should be", name)
		}
		seen++
		return nil
	})
	if err != nil {
		return c, err
	}
	if seen != len(c.Files) {
		return c, fmt.Errorf("%d file(s) are missing", len(c.Files)-seen)
	}
	return c, nil
}
~~~

<!-- file: carry/load.go -->
~~~go
package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

func send(method, url, kind string, data []byte, want int) (*http.Response, error) {
	request, err := http.NewRequest(method, url, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Accept", manifestType) // or else the registry says that it has no such manifest
	if kind != "" {
		request.Header.Set("Content-Type", kind)
	}
	answer, err := http.DefaultClient.Do(request)
	if err != nil {
		return nil, err
	}
	defer answer.Body.Close()
	said, _ := io.ReadAll(io.LimitReader(answer.Body, 300))
	if answer.StatusCode != want {
		return nil, fmt.Errorf("%s %s: %s %s", method, url, answer.Status, said)
	}
	return answer, nil
}

// has asks the registry. Only a clear "no" is a no. Everything else is a mistake that somebody has to see.
func has(url string) (bool, error) {
	_, yes := send("HEAD", url, "", nil, 200)
	if yes == nil {
		return true, nil
	}
	_, no := send("HEAD", url, "", nil, 404)
	return false, no
}

// load puts the images of a checked disk into the registry. It's what "docker push" does: ask, send the parts, then the manifest.
func load(disk, registry string) error {
	yamls, _ := filepath.Glob(filepath.Join(disk, "deploy", "*.yaml"))
	for _, path := range yamls {
		yaml, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		wanted, err := imagesIn(yaml)
		if err != nil {
			return err
		}
		for _, i := range wanted {
			base := registry + "/v2/" + i.name
			if there, err := has(base + "/manifests/" + i.digest); err != nil {
				return err
			} else if there {
				fmt.Println(i.name, "is there already")
				continue
			}
			blobs, err := blobsOf(disk, i.digest)
			if err != nil {
				return err
			}
			for _, b := range blobs[:len(blobs)-1] {
				if there, err := has(base + "/blobs/" + b); err != nil {
					return err
				} else if there {
					continue
				}
				data, err := os.ReadFile(blobPath(disk, b))
				if err != nil {
					return fmt.Errorf("%s isn't on this disk, and it isn't in the registry: %w", b, err)
				}
				start, err := send("POST", base+"/blobs/uploads/", "", nil, 202)
				if err != nil {
					return err
				}
				to := start.Header.Get("Location")
				if strings.HasPrefix(to, "/") {
					to = registry + to
				}
				to += map[bool]string{true: "&", false: "?"}[strings.Contains(to, "?")] + "digest=" + b
				if _, err := send("PUT", to, "application/octet-stream", data, 201); err != nil {
					return err
				}
			}
			data, err := os.ReadFile(blobPath(disk, i.digest))
			if err != nil {
				return err
			}
			if _, err := send("PUT", base+"/manifests/"+i.digest, manifestType, data, 201); err != nil {
				return err
			}
			fmt.Println(i.name, "is in the registry")
		}
	}
	return nil
}
~~~

<!-- file: carry/main.go -->
~~~go
// carry takes a program from here to a place that has no network. The same program works on both sides.
package main

import (
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const usage = `carry key FILE                               makes FILE (keep it here) and FILE.pub (for the other side)
carry image PROGRAM                          makes an image in images/ and prints its digest
carry pack NUMBER KEY DISK [CONTENTS...]     signs a disk. CONTENTS are the contents.json of earlier ones
carry check DISK KEY.pub STATE               is this disk the next one, and complete?
carry load DISK KEY.pub STATE REGISTRY       copies it, checks the copy, and fills the registry`

func must[T any](value T, err error) T {
	if err != nil {
		log.Fatal("REFUSED: ", err)
	}
	return value
}

// last is the number of the last delivery. Before the first one, there's no file.
func last(state string) int {
	data, err := os.ReadFile(state)
	if os.IsNotExist(err) {
		return 0
	}
	return must(strconv.Atoi(strings.TrimSpace(string(must(data, err)))))
}

func main() {
	log.SetFlags(0)
	args := append(os.Args[1:], make([]string, 6)...)
	switch args[0] {
	case "key":
		public, private, err := ed25519.GenerateKey(nil)
		must(0, err)
		must(0, os.WriteFile(args[1], private.Seed(), 0o600))
		must(0, os.WriteFile(args[1]+".pub", public, 0o644))
	case "image":
		fmt.Println(must(build(args[1], "images")))
	case "pack":
		var earlier []contents
		for _, path := range os.Args[5:] {
			var c contents
			must(0, json.Unmarshal(must(os.ReadFile(path)), &c))
			earlier = append(earlier, c)
		}
		key := ed25519.NewKeyFromSeed(must(os.ReadFile(args[2])))
		must(0, pack(must(strconv.Atoi(args[1])), "deploy", "images", args[3], key, earlier))
	case "check":
		c := must(check(args[1], must(os.ReadFile(args[2])), last(args[3])))
		fmt.Printf("delivery %d: %d files, all as signed\n", c.Delivery, len(c.Files))
	case "load":
		// The disk may change while we look at it. So first take a copy that only we can write to, and never look back.
		copied := must(os.MkdirTemp("", "delivery-"))
		must(0, os.CopyFS(copied, os.DirFS(args[1])))
		c := must(check(copied, must(os.ReadFile(args[2])), last(args[3])))
		must(0, load(copied, args[4]))
		must(0, os.WriteFile(args[3]+".new", []byte(strconv.Itoa(c.Delivery)), 0o644))
		must(0, os.Rename(args[3]+".new", args[3]))
		fmt.Println(filepath.Join(copied, "deploy"))
	default:
		log.Fatal(usage)
	}
}
~~~

Two things in here are easy to get wrong:

- **First copy, then check.** While you read a disk, it could be changed: by a program on the same machine, or by the disk itself. (It's a small computer. It can give you another answer the second time.) So `load` makes a copy, checks the copy, and never looks at the disk again.
- **The number.** Last month's disk has a perfect signature. It also has last month's hole. So each disk has the number that comes next, and no other one is taken.

<!-- file: name.sh -->
~~~bash
#!/usr/bin/env bash
# name.sh NAME...: builds each program, makes an image of it, and writes its digest into deploy/.
set -euo pipefail
for name in "$@"; do
    CGO_ENABLED=0 go build -trimpath -ldflags=-buildid= -o bin/ "./$name"
    digest=$(bin/carry image "bin/$name")
    sed -i -E "s|(gap-registry:5000/$name)[:@].*|\1@$digest|" deploy/*.yaml
    echo "$name $digest"
done
~~~

<!-- run: chmod +x *.sh && go vet ./... && CGO_ENABLED=0 go build -trimpath -ldflags=-buildid= -o bin/ ./... && bin/carry key ship.key && { bin/carry pack 1 ship.key disk1 || rm -r disk1; } && ./name.sh shop prepare && bin/carry pack 1 ship.key disk1 && (cd disk1 && find . -type f -printf '%9s  %P\n' | cut -c1-60 | sort -k2) -->

~~~bash
chmod +x *.sh
go vet ./... && CGO_ENABLED=0 go build -trimpath -ldflags=-buildid= -o bin/ ./...
bin/carry key ship.key
bin/carry pack 1 ship.key disk1 || rm -r disk1
./name.sh shop prepare
bin/carry pack 1 ship.key disk1
(cd disk1 && find . -type f -printf '%9s  %P\n' | cut -c1-60 | sort -k2)
~~~

~~~text
$ chmod +x *.sh
$ go vet ./... && CGO_ENABLED=0 go build -trimpath -ldflags=-buildid= -o bin/ ./...
$ bin/carry key ship.key
$ bin/carry pack 1 ship.key disk1 || rm -r disk1
REFUSED: deploy/shop.yaml: gap-registry:5000/prepare:1: an image needs our registry and a digest. A tag can be something else on the other side
$ ./name.sh shop prepare
shop sha256:695fc282297b724507fc34c00df93e71264dfd20b267771420bff983058bd1af
prepare sha256:ca5a83c86d0f140c6857c62fc09b5d6004ce257cac0104169ab0fc1d6e2d2388
$ bin/carry pack 1 ship.key disk1
$ (cd disk1 && find . -type f -printf '%9s  %P\n' | cut -c1-60 | sort -k2)
      188  blobs/sha256/1bdb83fc884cf65ae5aadfda15bfdd598b26
      400  blobs/sha256/695fc282297b724507fc34c00df93e71264d
  8604160  blobs/sha256/6eea806032be9a054dce0e427745b58be259
  2438656  blobs/sha256/a67f5b0e80427f533df15c582e6a5efe8a80
      188  blobs/sha256/c88d35879a2fa1fdb507940d93a34b271bc1
      400  blobs/sha256/ca5a83c86d0f140c6857c62fc09b5d6004ce
     1113  contents.json
       64  contents.sig
     1297  deploy/shop.yaml
~~~

The first try was refused, since the YAML still had tags. Then `name.sh` has written the digests into it. The disk has two images of three files each, the YAML, the list, and a signature of 64 bytes.

### Step 6. Carry it over

On the day when the place was built, somebody has installed two things by hand: `carry` itself, and your public key. All trust starts there. So this isn't done with a disk from the post. One person reads the hashes aloud on the phone, and the other one compares.

~~~bash
docker cp -q bin/carry gap-control-plane:/usr/local/bin/carry
docker cp -q ship.key.pub gap-control-plane:/etc/carry.pub
sha256sum bin/carry ship.key.pub | cut -c1-16
./far.sh sha256sum /usr/local/bin/carry /etc/carry.pub | cut -c1-16
~~~

~~~text
$ docker cp -q bin/carry gap-control-plane:/usr/local/bin/carry
$ docker cp -q ship.key.pub gap-control-plane:/etc/carry.pub
$ sha256sum bin/carry ship.key.pub | cut -c1-16
b2150d3098c7ab87
4a062c01fefea0c2
$ ./far.sh sha256sum /usr/local/bin/carry /etc/carry.pub | cut -c1-16
b2150d3098c7ab87
4a062c01fefea0c2
~~~

<!-- file: across.sh -->
~~~bash
#!/usr/bin/env bash
# across.sh DISK: carries a disk to the other side, checks it there, and installs it.
set -euo pipefail
docker exec gap-control-plane sh -c 'rm -rf /media/disk && mkdir -p /media /var/lib/carry'
docker cp -q "$1" gap-control-plane:/media/disk
new=$(./far.sh carry load /media/disk /etc/carry.pub /var/lib/carry/last http://gap-registry:5000 | tee /dev/stderr | tail -1)
./far.sh kubectl apply -f "$new"
./far.sh kubectl rollout status deployment/shop --timeout=60s | tail -1
~~~

~~~bash
chmod +x across.sh
./across.sh disk1
./far.sh sh -c 'curl -s http://$(kubectl get service shop -o jsonpath={.spec.clusterIP})'
~~~

~~~text
$ chmod +x across.sh
$ ./across.sh disk1
prepare is in the registry
shop is in the registry
/tmp/delivery-2422028707/deploy
deployment.apps/shop configured
service/shop unchanged
deployment "shop" successfully rolled out
$ ./far.sh sh -c 'curl -s http://$(kubectl get service shop -o jsonpath={.spec.clusterIP})'
shop 1: good evening
~~~

Your program runs in a place that has never seen the internet.

### Step 7. The repair

A month later, there's a new version of the shop. `prepare` is still the same:

<!-- run: sed -i 's/version = "1"/version = "2"/' shop/main.go && ./name.sh shop prepare && bin/carry pack 2 ship.key disk2 disk1/contents.json && du -sh disk1 disk2 && grep -A4 '"before"' disk2/contents.json -->

~~~bash
sed -i 's/version = "1"/version = "2"/' shop/main.go
./name.sh shop prepare
bin/carry pack 2 ship.key disk2 disk1/contents.json
du -sh disk1 disk2
grep -A4 '"before"' disk2/contents.json
~~~

~~~text
$ sed -i 's/version = "1"/version = "2"/' shop/main.go
$ ./name.sh shop prepare
shop sha256:e90d792c73551a2de1fc9f3a5aa74c941787523da781e0e40eed6e8d31bdfef0
prepare sha256:ca5a83c86d0f140c6857c62fc09b5d6004ce257cac0104169ab0fc1d6e2d2388
$ bin/carry pack 2 ship.key disk2 disk1/contents.json
$ du -sh disk1 disk2
11M	disk1
8.3M	disk2
$ grep -A4 '"before"' disk2/contents.json
  "before": [
    "sha256:c88d35879a2fa1fdb507940d93a34b271bc1f0d06d64d8238b2b7168c26ca1a5",
    "sha256:a67f5b0e80427f533df15c582e6a5efe8a800bbfcb3f092d388b2b8dd1733c75",
    "sha256:ca5a83c86d0f140c6857c62fc09b5d6004ce257cac0104169ab0fc1d6e2d2388"
  ]
~~~

The digest of `prepare` hasn't changed, so its files stay at home. The list says which ones have to be there already. In a real delivery, with images of some gigabytes, that's the difference between one disk and a box of them.

~~~bash
./across.sh disk2
./far.sh sh -c 'curl -s http://$(kubectl get service shop -o jsonpath={.spec.clusterIP})'
~~~

~~~text
$ ./across.sh disk2
prepare is there already
shop is in the registry
/tmp/delivery-3805626269/deploy
deployment.apps/shop configured
service/shop unchanged
deployment "shop" successfully rolled out
$ ./far.sh sh -c 'curl -s http://$(kubectl get service shop -o jsonpath={.spec.clusterIP})'
shop 2: good evening
~~~

## Break it

You're now the one who has the disk in their pocket for an hour:

<!-- file: attacks.sh -->
~~~bash
#!/usr/bin/env bash
# attacks.sh: eight disks that must not be taken, and one that may.
set -uo pipefail
work=$(mktemp -d) && trap 'rm -rf "$work"' EXIT
bin/carry pack 1 ship.key "$work/good"
bin/carry key "$work/stranger.key"
bin/carry pack 1 "$work/stranger.key" "$work/strangers"
holes=0

try() { # try WHAT EXPECTED DISK [LAST]
    echo "${4:-0}" > "$work/last"
    if said=$(bin/carry check "$3" ship.key.pub "$work/last" 2>&1); then went=taken; else went=refused; fi
    [[ $went == "$2" ]] && word="ok  " || { word=HOLE; holes=$((holes + 1)); }
    printf '%s  %-36s %s\n' "$word" "$1" "$said"
}
copy() { rm -rf "$work/disk" && cp -r "$work/good" "$work/disk"; }

try "nothing is wrong" taken "$work/good"
copy; sed -i 's/runAsNonRoot: true, //' "$work/disk/deploy/shop.yaml"
try "a line is gone from the YAML" refused "$work/disk"
copy; layer=$(ls -S "$work"/disk/blobs/sha256/* | head -1); printf x >> "$layer"
try "one more byte in a layer" refused "$work/disk"
copy; echo hello > "$work/disk/deploy/extra.yaml"
try "a file that nobody has written down" refused "$work/disk"
copy; rm "$layer"
try "a file is missing" refused "$work/disk"
copy; rm "$work/disk/deploy/shop.yaml"; ln -s /etc/passwd "$work/disk/deploy/shop.yaml"
try "a link that points into our machine" refused "$work/disk"
copy; sed -i 's/"delivery": 1/"delivery": 2/' "$work/disk/contents.json"
try "somebody has changed the number" refused "$work/disk" 1
try "a stranger has signed it" refused "$work/strangers"
try "last month's disk, once more" refused "$work/good" 1
exit $((holes > 0))
~~~

<!-- run: chmod +x attacks.sh && ./attacks.sh -->

~~~bash
chmod +x attacks.sh
./attacks.sh
~~~

~~~text
$ chmod +x attacks.sh
$ ./attacks.sh
ok    nothing is wrong                     delivery 1: 7 files, all as signed
ok    a line is gone from the YAML         REFUSED: deploy/shop.yaml isn't what it should be
ok    one more byte in a layer             REFUSED: blobs/sha256/23f05e105433858cb57b7e487b074d92bc24b15818c71a6a45015f8a2eaac15a isn't what it should be
ok    a file that nobody has written down  REFUSED: deploy/extra.yaml is on the disk, and nobody has written it down
ok    a file is missing                    REFUSED: 1 file(s) are missing
ok    a link that points into our machine  REFUSED: deploy/shop.yaml isn't a plain file
ok    somebody has changed the number      REFUSED: the signature is wrong. Somebody else has written this disk, or changed it
ok    a stranger has signed it             REFUSED: the signature is wrong. Somebody else has written this disk, or changed it
ok    last month's disk, once more         REFUSED: this is delivery 1, and we're waiting for 2
~~~

Nothing gets through. So what's left for a thief?

- **The one who packs.** If your build machine is infected, then it signs the thief's program, with the right key. The gap doesn't help at all. It only makes sure that you get exactly what was packed. For the rest, you need two builders and a gatekeeper, *before* the disk.
- **The way back.** Sooner or later, somebody wants logs from in there. They go on the same kind of disk, in the other direction, and nobody looks at what's in them. Whoever wants to get secrets out waits for that disk.
- **The month in between.** A hole is known on Tuesday, and your disk comes in four weeks. In there, the hole stays open. An air gap makes attacks harder, and repairs too.

## Check it

1. A colleague packs with `docker save shop:1`, and on the other side, the YAML says `shop:1`. It works. What have they lost?
2. Disk 2 got lost in the post. Disk 3 arrives, and it has a repair that you need today. What does `carry` say? What would you do?
3. The cluster over there also needs `busybox` from the internet. What has to happen before it's allowed on a disk?

<details><summary>Answers</summary>

1. They can't say any more what's running. `shop:1` can be another program on each side, and if somebody has swapped it on the way, nobody notices. With a digest, the cluster itself refuses a wrong image, even if everybody else was asleep.
2. "This is delivery 3, and we're waiting for 2." That's right: perhaps disk 3 relies on files from disk 2, and perhaps somebody took disk 2 away because there was a repair on it. Pack a new disk 3 that has everything since disk 1, and find out where disk 2 is. Don't build a switch that says "take it anyway". It would be used every time.
3. The same as for any library: somebody decides that you need it, writes down its digest, looks at what's in it and which holes are known. Then it's fetched *once*, on your side, and kept. From then on, it's one of your own images. (And perhaps you don't need it. Our two images have one single file in them.)

</details>

**Explain it:** Why does the other side copy the disk before it checks it? What does the number protect you from that the signature doesn't? How could a machine without a network cable still tell somebody a secret?

## Go on

Two extensions, without solutions:

- **A place that builds.** The people over there want to compile a small change by themselves. Put everything on the disk that `go build` needs, with the network off: the sources, the libraries (`go mod vendor`), and Go itself. Done when `./far.sh` builds the shop, and gets the same digest as you.
- **The way back.** Write `carry report`: it takes the state of the pods and the numbers of the deliveries, and nothing else. A person has to be able to read all of it on one page before it leaves. Done when you've tried to hide a secret in it, and couldn't.

## Clean up

~~~bash
kind delete cluster --name gap
docker rm -f gap-registry && docker network rm gap
~~~

**Read.** The [OCI image layout](https://github.com/opencontainers/image-spec/blob/main/image-layout.md). It's short, and you've just built most of it.
