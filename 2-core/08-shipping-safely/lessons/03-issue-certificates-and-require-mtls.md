# 03 Issue certificates and require mTLS

> Module: Shipping safely · Time: ~6 h · Builds on: 02

## The problem

Lesson 02's policy needs an identity it can believe. Three tempting ways to get one are all wrong:

- **A role in the request body.** The client typed it.
- **An API key in a header.** Better, but a shared secret: it's copied into config files, CI logs and laptops, and anyone who has a copy **is** that client. It also says nothing about the server, so a client can be tricked into sending its key to an impostor.
- **A source IP allowlist.** It breaks the moment there's a proxy, NAT or a shared host, and says nothing about which process on that host is calling.

**Mutual TLS** (mTLS) does better. Each side holds a private key that never leaves it, and a **certificate**: its public key plus its identity, signed by a **certificate authority** (CA) both sides trust. During the TLS handshake each side proves it holds the private key for its certificate, so the server knows who the client is and the client knows it's talking to the real server, before a single byte of HTTP is sent. Service meshes, Kubernetes components and most internal infrastructure authenticate this way.

In this lesson you run a small CA, issue certificates for the gateway and two clients, read what's inside them, and watch the handshake refuse each kind of wrong client.

## The mental model

~~~text
 lab CA (ca.key: signs, then is never used by any server)
    │ signs
    ├──▶ gateway.crt   purpose: TLS server   name: IP 127.0.0.1
    ├──▶ reader.crt    purpose: TLS client   name: URI urn:switchyard:reader
    └──▶ writer.crt    purpose: TLS client   name: URI urn:switchyard:writer

 handshake (TLS 1.3):
   client ── "hello" ─────────────────────▶ gateway
   client ◀── gateway.crt + proof of gateway.key ─ client checks: signed by the CA? named 127.0.0.1?
   client ── reader.crt + proof of reader.key ──▶ gateway checks: signed by the CA? a client certificate?
   only now can HTTP start; the gateway reads the identity urn:switchyard:reader from the VERIFIED certificate
~~~

A certificate's important parts:

| Field | Here | Meaning |
|---|---|---|
| Subject Alternative Name (SAN) | `IP:127.0.0.1`, `URI:urn:switchyard:reader` | **Who** this certificate is for. Clients check the server's against the address they dialled; the gateway reads the client's as its identity |
| Extended Key Usage (EKU) | `serverAuth` or `clientAuth` | **What** it may be used for. A client certificate can't pose as a server |
| Basic Constraints | `CA:FALSE` on leaves, `CA:TRUE` on the CA | Whether it may sign other certificates |
| Validity | 1 day for leaves, 2 for the CA | Short lives limit the damage of a stolen key |

## The pattern

**Identity comes from a verified handshake; permission comes from your policy.** Issue each party its own key and a narrowly scoped certificate. Make the server require and verify a client certificate before HTTP is reachable, and the client verify the server's name. Keep each private key readable only by its owner, and keep the CA's signing key away from every running service.

## Build it

### Step 1: Run a small CA

**Your turn.** Complete `ops/pki.sh` below. It creates the CA, then issues the three leaves with an `issue NAME PURPOSE SAN` helper. Fill in the last three lines: the gateway is a server at the IP `127.0.0.1`, and the reader and writer are clients named by the URIs `urn:switchyard:reader` and `urn:switchyard:writer`.

<details>
<summary>Hint</summary>

OpenSSL names the purposes `serverAuth` and `clientAuth`, and writes SANs as `IP:...` and `URI:...`. The client's role is encoded in its URI SAN, which is what lesson 02's `Principal` reads.

</details>

<details>
<summary>The answer</summary>

Create `ops/pki.sh`.

<!-- file: ops/pki.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
umask 077
pki=$1
mkdir -m 700 "$pki"
cd "$pki"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -sha256 \
  -days 2 -subj '/CN=Switchyard lab CA' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout ca.key -out ca.crt
issue() {
  local name=$1 purpose=$2 san=$3
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc \
    -subj "/CN=$name" -keyout "$name.key" -out "$name.csr"
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=%s\nsubjectAltName=%s\n' \
    "$purpose" "$san" > "$name.ext"
  openssl x509 -req -in "$name.csr" -CA ca.crt -CAkey ca.key -CAcreateserial \
    -days 1 -sha256 -extfile "$name.ext" -out "$name.crt"
  rm -- "$name.csr" "$name.ext"
}
issue gateway serverAuth IP:127.0.0.1
issue reader clientAuth URI:urn:switchyard:reader
issue writer clientAuth URI:urn:switchyard:writer
~~~

</details>

Line by line:

- `umask 077` makes every file the script creates readable only by its owner: private keys most of all.
- `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc ...` makes the CA in one step: a new P-256 elliptic-curve key, and a **self-signed** certificate for it (the CA vouches for itself; that's what makes it a root you choose to trust). `-noenc` stores the key unencrypted, which is acceptable only for a throwaway lab. `pathlen:0` means it may sign leaves but not other CAs.
- `issue` makes a key and a **certificate signing request** (CSR) for each leaf, writes the extensions to a file, and has the CA sign it with `openssl x509 -req ... -CA ca.crt -CAkey ca.key`. That's the only moment `ca.key` is used. The CSR and extension file are deleted afterwards.

~~~bash
bash ops/pki.sh ~/scratch/l03/certs && cd ~/scratch/l03/certs
ls -l
openssl x509 -in reader.crt -noout -subject -issuer -dates -ext extendedKeyUsage,subjectAltName,basicConstraints
~~~

~~~text
-rw------- ca.crt
-rw------- ca.key
-rw------- ca.srl
-rw------- gateway.crt
-rw------- gateway.key
-rw------- reader.crt
-rw------- reader.key
-rw------- writer.crt
-rw------- writer.key
subject=CN = reader
issuer=CN = Switchyard lab CA
notBefore=Nov 29 14:06:16 2026 GMT
notAfter=Nov 30 14:06:16 2026 GMT
X509v3 Basic Constraints: critical
    CA:FALSE
X509v3 Extended Key Usage: 
    TLS Web Client Authentication
X509v3 Subject Alternative Name: 
    URI:urn:switchyard:reader
~~~

(`ls -l` trimmed to permissions and names.) Every file is `-rw-------`, from the `umask`. The reader's certificate is valid for one day, may only authenticate a TLS client, can't sign anything, and names its holder `urn:switchyard:reader`. `ca.srl` records the serial numbers the CA has issued.

### Step 2: Check each certificate's purpose

~~~bash
openssl verify -CAfile ca.crt -purpose sslserver gateway.crt
openssl verify -CAfile ca.crt -purpose sslclient reader.crt writer.crt
openssl verify -CAfile ca.crt -purpose sslserver reader.crt
~~~

<!-- run: (lab=$(mktemp -d) && trap 'rm -rf -- "$lab"' EXIT && bash ops/pki.sh "$lab/certs" && cd "$lab/certs" && openssl verify -CAfile ca.crt -purpose sslserver gateway.crt && openssl verify -CAfile ca.crt -purpose sslclient reader.crt writer.crt) -->

~~~text
gateway.crt: OK
reader.crt: OK
writer.crt: OK
CN = reader
error 26 at 0 depth lookup: unsuitable certificate purpose
error reader.crt: verification failed
~~~

All three chain to the CA and fit their purpose. The last check asks whether the **reader** may act as a TLS server, and it may not, because of its EKU. A stolen client certificate can't be used to impersonate the gateway. [Captured output](../evidence/03-pki.txt)

### Step 3: Watch the handshake refuse

Before writing the gateway, see mTLS work with standard tools. `openssl s_server` is a tiny test TLS server: `-Verify 1 -verify_return_error` requires a client certificate signed by `-CAfile`, and `-www` answers with a status page. To have an untrusted client, run the script again for a second, unrelated "rogue" CA:

~~~bash
bash ~/blueprint/switchyard/ops/pki.sh ~/scratch/l03/rogue > /dev/null 2>&1
openssl s_server -accept 127.0.0.1:8443 -www -tls1_3 -Verify 1 -verify_return_error \
  -CAfile ca.crt -cert gateway.crt -key gateway.key > /dev/null 2>&1 &
sleep 1
curl -sS --cacert ca.crt https://127.0.0.1:8443/ -o /dev/null
curl -sS --cacert ca.crt --cert ../rogue/reader.crt --key ../rogue/reader.key https://127.0.0.1:8443/ -o /dev/null
curl -sS --cacert ca.crt --cert reader.crt --key reader.key https://127.0.0.1:8443/ -o /dev/null -w 'HTTP %{http_code}\n'
curl -sS https://127.0.0.1:8443/ -o /dev/null
kill %1
~~~

~~~text
curl: (56) OpenSSL SSL_read: OpenSSL/3.0.13: error:0A00045C:SSL routines::tlsv13 alert certificate required, errno 0
curl: (56) OpenSSL SSL_read: OpenSSL/3.0.13: error:0A000418:SSL routines::tlsv1 alert unknown ca, errno 0
HTTP 200
curl: (60) SSL certificate problem: self-signed certificate in certificate chain
~~~

Four connections, four outcomes:

1. **No client certificate:** the server ended the handshake with `certificate required`. No HTTP request was ever read.
2. **A real certificate from the wrong CA:** `unknown ca`. It's a perfectly valid certificate for `urn:switchyard:reader`, just not one **your** CA signed, and so it's worth nothing here.
3. **The trusted reader:** the handshake completed, and HTTP answered 200.
4. **A client that doesn't trust the lab CA** (no `--cacert`): this time the **client** refused, because it couldn't verify the server's certificate. mTLS protects both directions.

The failures in 1 and 2 happen inside TLS, before the server's code sees a request. That's the property you want: unauthenticated clients can't even reach your HTTP handler, let alone exploit a bug in it.

### Step 4: Configure Go's TLS the same way

Create `internal/edge/config.go`:

<!-- file: internal/edge/config.go -->
~~~go
package edge

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"os"
	"path/filepath"
)

func roots(path string) (*x509.CertPool, error) {
	pem, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pem) {
		return nil, errors.New("invalid CA PEM")
	}
	return pool, nil
}

func loadPair(cert, key string) (tls.Certificate, error) {
	file, err := os.Open(key)
	if err != nil {
		return tls.Certificate{}, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return tls.Certificate{}, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 64<<10 {
		return tls.Certificate{}, errors.New("private key requires a small, owner-restricted regular file")
	}
	pem, err := io.ReadAll(io.LimitReader(file, (64<<10)+1))
	if err != nil {
		return tls.Certificate{}, err
	}
	if len(pem) > 64<<10 {
		return tls.Certificate{}, errors.New("private key file grew while reading")
	}
	certPEM, err := os.ReadFile(cert)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.X509KeyPair(certPEM, pem)
}

func TLSConfig(ca, cert, key string, server bool) (*tls.Config, error) {
	pool, err := roots(ca)
	if err != nil {
		return nil, err
	}
	pair, err := loadPair(cert, key)
	if err != nil {
		return nil, err
	}
	cfg := &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{pair}}
	if server {
		cfg.ClientCAs = pool
		cfg.ClientAuth = tls.RequireAndVerifyClientCert
	} else {
		cfg.RootCAs = pool
	}
	return cfg, nil
}

func CheckSocketPath(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return errors.New("upstream socket path must be absolute and clean")
	}
	info, err := os.Lstat(filepath.Dir(path))
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return errors.New("upstream socket requires a private directory")
	}
	return nil
}
~~~

- `TLSConfig(..., server bool)` builds both sides from the same files. On the server, `ClientCAs` is the CA it trusts for **clients** and `ClientAuth: tls.RequireAndVerifyClientCert` makes a verified client certificate mandatory, exactly `s_server -Verify 1 -verify_return_error`. On the client, `RootCAs` is the CA it trusts for **servers**, like `--cacert`. `MinVersion: tls.VersionTLS13` refuses older protocol versions.
- `loadPair` refuses a private key file that isn't a small regular file readable only by its owner (`Perm()&0077 != 0` means some group or other bit is set). It opens the file **once** and checks the descriptor it will read from, so the file can't be swapped between the check and the read. The size limits stop it reading a huge file into memory.
- `CheckSocketPath` makes the upstream socket's path absolute and clean (no `..` tricks), and requires its directory to be private to the owner. That's lesson 02's assumption about the socket directory, now enforced at startup.
- Note what's **not** here: `ca.key`. The gateway needs the CA **certificate**, to check clients against it, but never the key that signs.

~~~bash
go vet ./internal/edge && go test -race -count=1 ./internal/edge
~~~

<!-- run: go vet ./internal/edge && go test -race -count=1 ./internal/edge -->

The existing tests still pass (`ok  switchyard/metad/internal/edge`). `TLSConfig` is used, and its permission checks tested, in lesson 04, which puts it in front of a real gateway.

## Check it

1. A writer's certificate and key are copied to a laptop that's later stolen. What can the thief do, for how long, and what limits the damage?
2. Why does signing a client certificate grant **identity**, while the gateway still needs lesson 02's **policy**?
3. The gateway's certificate names `IP:127.0.0.1`. What does a client do if you connect to it as `https://localhost:8443/` instead?

<details>
<summary>Answers</summary>

1. Act as `urn:switchyard:writer` (read and write metadata) until the certificate expires, at most one day here. A short lifetime is the main limit; a real deployment would also have a way to revoke certificates and would watch for unusual use.
2. The CA vouches for **who** the holder is, and nothing more. What that identity may do is a separate decision, made in the gateway's code, where it can be reviewed, tested and changed without reissuing certificates.
3. It refuses the handshake: the certificate's SAN has no `DNS:localhost`, so the name doesn't match. Clients check the name they dialled against the certificate's SANs, which is what stops a valid certificate for one server being used to impersonate another.

</details>

This proves the certificates have the right names and purposes, and that a TLS server built this way refuses missing and foreign client certificates before any HTTP. It doesn't prove the **gateway** does: lesson 04 builds it, and the gate repeats these checks against it.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `tlsv13 alert certificate required` | The client sent no certificate | Pass `--cert` and `--key` (or configure the Go client's `Certificates`) |
| `tlsv1 alert unknown ca` | The client's certificate wasn't signed by the CA the server trusts | Issue it from the lab CA, or check the server's `ClientCAs` |
| `SSL certificate problem: self-signed certificate in certificate chain` | The client doesn't trust the lab CA | Give the client the CA certificate (`--cacert`, `RootCAs`) |
| `unsuitable certificate purpose` | A client certificate used as a server's, or the reverse | Issue it with the right `extendedKeyUsage` |
| `private key requires a small, owner-restricted regular file` | The key file is readable by group or others | `chmod 600` it; generate keys with `umask 077` |
| `SSL: no alternative certificate subject name matches target host name 'localhost'` | The address you dialled isn't in the server certificate's SAN | Dial the name or IP the certificate names, or reissue with it |

Read more: [Cloudflare, "What is mutual TLS?"](https://www.cloudflare.com/learning/access-management/what-is-mutual-tls/), and the Go documentation for [`tls.Config`](https://pkg.go.dev/crypto/tls#Config).
