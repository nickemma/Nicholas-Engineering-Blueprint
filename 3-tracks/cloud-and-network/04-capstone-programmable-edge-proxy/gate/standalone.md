# Switchyard programmable edge proxy

This project combines a Rust HTTP/1.1 and TCP proxy with a Go controller and an mTLS sidecar. The lab has two configured upstream slots. The authenticated control path publishes an in-memory generation and route mapping. A request keeps its selected upstream through the exchange.

## Run the gate

Use Linux, Rust and Cargo 1.94 or newer, rustfmt, Clippy, Go 1.26 or newer, a C compiler for the Go race detector, Bash, and Python 3. Manual operation also needs OpenSSL 3 and curl. Run from the extracted project root.

~~~bash
bash gate/run.sh "$PWD"
~~~

The tests run the real proxy and sidecar with temporary certificates and origins. For manual operation, build both binaries. Supply two HTTP origin addresses with a GET /health handler, each giving a reply you can tell apart from the other's, a directory private to the local service account, and the certificates for the sidecar and controller.

~~~bash
cargo build --locked --release --target-dir target
go build -o edge-control ./cmd/edge-control
admin=$(mktemp -d)
~~~

The sidecar and controller each read one PEM file holding a certificate followed by its key, and both trust the same lab CA. The sidecar leaf needs server authentication, DNS SAN `sidecar.edge.invalid`, and URI SAN `urn:switchyard:sidecar`. The controller leaf needs client authentication and URI SAN `urn:switchyard:controller`. `mktemp -d` makes a directory only you can open, which keeps the keys private.

~~~bash
certs=$(mktemp -d)
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -sha256 \
  -days 30 -subj '/CN=Switchyard edge lab CA' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$certs/ca.key" -out "$certs/ca.pem"
issue() {
  local name=$1 purpose=$2 san=$3
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc \
    -subj "/CN=$name" -keyout "$certs/$name.key" -out "$certs/$name.csr"
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=%s\nsubjectAltName=%s\n' \
    "$purpose" "$san" > "$certs/$name.ext"
  openssl x509 -req -in "$certs/$name.csr" -CA "$certs/ca.pem" -CAkey "$certs/ca.key" \
    -CAcreateserial -days 30 -sha256 -extfile "$certs/$name.ext" -out "$certs/$name.crt"
  cat "$certs/$name.crt" "$certs/$name.key" > "$certs/$name.pem"
  rm -- "$certs/$name".{csr,ext,crt,key}
}
issue sidecar serverAuth DNS:sidecar.edge.invalid,URI:urn:switchyard:sidecar
issue controller clientAuth URI:urn:switchyard:controller
CA_PEM=$certs/ca.pem SIDECAR_PEM=$certs/sidecar.pem CONTROLLER_PEM=$certs/controller.pem
~~~

Nothing at runtime reads `ca.key`, so move it somewhere offline once both leaves are issued. `echo "$certs"` prints the directory; set `ORIGIN_A`, `ORIGIN_B`, `admin`, and the three PEM variables in every terminal you use below.

Run the proxy and sidecar in separate terminals that share the same variable values. At startup the proxy removes a socket file left by a crashed proxy, and refuses to start if another proxy is serving that path.

~~~bash
target/release/switchyard-edge managed 127.0.0.1:8080 "$ORIGIN_A" "$ORIGIN_B" "$admin/admin.sock"
~~~

~~~bash
./edge-control sidecar 127.0.0.1:8443 "$admin/admin.sock" "$CA_PEM" "$SIDECAR_PEM"
~~~

~~~bash
./edge-control status https://127.0.0.1:8443 "$CA_PEM" "$CONTROLLER_PEM"
./edge-control apply https://127.0.0.1:8443 "$CA_PEM" "$CONTROLLER_PEM" \
  "$ORIGIN_A" "$ORIGIN_B" 1 1,0
./edge-control status https://127.0.0.1:8443 "$CA_PEM" "$CONTROLLER_PEM"
./edge-control apply https://127.0.0.1:8443 "$CA_PEM" "$CONTROLLER_PEM" \
  "$ORIGIN_A" "$ORIGIN_B" 2 0,1
~~~

After each `apply`, send a request through the proxy and check from its reply which origin answered.

~~~bash
curl -fsS http://127.0.0.1:8080/a/
curl -fsS http://127.0.0.1:8080/b/
~~~

## Reproduce the measurements

The steady-state comparison needs a local Docker daemon with Linux host networking. Run the matched direct, Rust, and Envoy workload using fresh output folders.

~~~bash
cargo build --release --locked --target-dir target
go build -trimpath -o bench/edge-bench bench/main.go
docker pull envoyproxy/envoy@sha256:36a2dc72f4b0b2639af3dfeaf92dced4063058f200664c6c4f5d443f5d9ea51d
python3 bench/run.py steady --rates 200 2500 --trials 3 --seconds 2
~~~

Use the same release binary for the managed steady and reload runs.

~~~bash
export EDGE_BIN="$PWD/target/release/switchyard-edge"
EDGE_RELOAD_REPORT="$PWD/managed-steady.json" go test -count=1 -v ./control -run '^TestCapstoneSteady$'
EDGE_RELOAD_REPORT="$PWD/managed-reload.json" go test -count=1 -v ./control -run '^TestCapstoneReload$'
bash bench/profile.sh edge-profile
~~~

The captures from this build are in `evidence/`, summarized in `evidence/README.md`. See the `ADR.md` for the cutover and measurement boundaries.
