# 05 Pull an image by digest

> Cloud and network track: Containers from the kernel up · Time: ~8 h · Builds on: 04

## The problem

You can unpack a layer safely. But is it the layer you asked for? Between you and the person who built it are a registry, a storage company, a cache or two, and a connection that breaks. Any of them can hand you other bytes, by accident or on purpose.

And what did you ask for? `alpine:3.22` is a name on a label. Its owner can move the label to another image tonight, and your next deploy runs something that nobody tested.

## The mental model

An image is a small tree. Every arrow is a **digest**: the SHA-256 of what it points to.

~~~text
 alpine:3.22 ──tag──▶ index                      "which machine have you got?"
 (can move)             ├─ linux/amd64 ──▶ manifest
                        ├─ linux/arm64 ──▶ …       ├─ config ──▶ command, environment, and
                        └─ …                       │              the digests of the plain layers
                                                   └─ layers ──▶ layer.tar.gz, layer.tar.gz, …
~~~

If you know the digest at the top, you can check everything below it. The index has the right digest, so the digests *in it* are right too. So the manifest can be checked, and so on, down to the last byte of the last layer. It doesn't matter who gave you the bytes.

The same trick makes the store on your disk simple. A file's name is the digest of its contents, so a file never changes, never needs to be compared, and never needs to be downloaded twice.

## The pattern

**Check the bytes, not the messenger.** An encrypted connection says who you're talking to. A digest says what you got. You need the second even when you trust the first.

And with everything from the network: **a name is only given to something complete.** Write to a temporary name, check, bring it safely to the disk, and rename. Whoever finds the final name can use it without asking.

## Build it

### Step 1: Pull an image by hand

A registry is a web server. You need `curl` and `jq`:

~~~bash
mkdir /tmp/l05 && cd /tmp/l05
R=https://registry-1.docker.io/v2/library/alpine
curl -sI $R/manifests/3.22 | grep -iE '^HTTP|^www-auth'
~~~

~~~text
HTTP/2 401 
www-authenticate: Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/alpine:pull"
~~~

No entry, but the refusal says where to get a ticket. You don't need an account:

~~~bash
token=$(curl -s "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/alpine:pull" | jq -r .token)
kinds="application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json"
get() { curl -sL -H "Authorization: Bearer $token" -H "Accept: $kinds" "$R/$1" -o "$2"; }

get manifests/3.22 index.json; sha256sum index.json
jq -r '.manifests[] | [.platform.os, .platform.architecture, .digest, .size] | @tsv' index.json | head -4
~~~

~~~text
49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f  index.json
linux	amd64	sha256:9db2934886712d877c932e07249c75a59e6ca27adfbccc05261987a17bef2d63	1022
unknown	unknown	sha256:a1b39fea93142f5e0cecdfda8f957b52b341bfae397a718e3c959eadee5dc1d3	838
linux	arm	sha256:75a73971e1c3898cb1e273c3d1b5c51cd76c900b4ba21c0273f4d32fd7506c96	1023
unknown	unknown	sha256:47aa075851fe0d4cb23a4ac565cf788f1c3a22fa9f854bf9e4f260b248784a85	566
~~~

By the time you read this, the label has probably moved and your digests are different. That's the point of this lesson. The entries for `unknown` aren't for a strange machine. They're notes about how the image was built.

Follow the arrows. If your machine is an ARM one, take `arm64`:

~~~bash
M=$(jq -r '.manifests[] | select(.platform.architecture == "amd64") | .digest' index.json)
get manifests/$M manifest.json; sha256sum manifest.json
jq -c '.config, .layers[]' manifest.json
~~~

~~~text
9db2934886712d877c932e07249c75a59e6ca27adfbccc05261987a17bef2d63  manifest.json
{"mediaType":"application/vnd.oci.image.config.v1+json","digest":"sha256:812e99317af7009fea987b5ad913e63f8494c2d6e596b59b6ac8b8f91f7766e8","size":611}
{"mediaType":"application/vnd.oci.image.layer.v1.tar+gzip","digest":"sha256:710f3da1112f360bed5d2908205aeee86b9d04ecd471354cf7049a2f0bdb5c72","size":3794375}
~~~

~~~bash
get blobs/$(jq -r .config.digest manifest.json) config.json
get blobs/$(jq -r '.layers[0].digest' manifest.json) layer.tar.gz
sha256sum layer.tar.gz
jq -c '.config, .rootfs' config.json
gunzip -c layer.tar.gz | sha256sum
~~~

~~~text
710f3da1112f360bed5d2908205aeee86b9d04ecd471354cf7049a2f0bdb5c72  layer.tar.gz
{"Env":["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"],"Cmd":["/bin/sh"],"WorkingDir":"/"}
{"type":"layers","diff_ids":["sha256:fdc5834cb53a4bde074c41b5baf85f9d5cece29df379fecafea8c396ba8c29d9"]}
fdc5834cb53a4bde074c41b5baf85f9d5cece29df379fecafea8c396ba8c29d9  -
~~~

The layer has two digests: `710f…` with compression, in the manifest, and `fdc5…` without, in the config. Why would anyone want both?

<details>
<summary>Answer</summary>

The first is for the download: you can check it before any other program touches the bytes. The second is for what you unpack. Compress the same files with another version of gzip and the first digest changes, while the second stays the same. So the second one is the better name for an unpacked layer.

</details>

The tokens last only five minutes. If you get JSON with `errors` in it instead of what you wanted, fetch a new token.

**A true story.** While I wrote this step, my connection was bad, so I used `curl --retry 6 … > layer.tar.gz`. It printed nothing unusual, and `sha256sum` said `7aee…`. The connection had been cut after 1,255,128 bytes. `curl` started again from the beginning, but it couldn't empty a file that the *shell* had opened. So I had a third of the layer, followed by the whole layer. No attacker, no broken disk: two good tools and a bad day. With `-o`, `curl` opens the file itself and can start over.

### Step 2: Give contents a name

<!-- edit: runbox/Cargo.toml -->
~~~toml
libc = "0.2"
~~~

Replace it with:

~~~toml
libc = "0.2"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
sha2 = "0.11"
ureq = { version = "3.6", default-features = false, features = ["rustls"] }
~~~

<!-- file: runbox/Cargo.lock -->
~~~toml
# This file is automatically @generated by Cargo.
# It is not intended for manual editing.
version = 4

[[package]]
name = "adler2"
version = "2.0.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "320119579fcad9c21884f5c4861d16174d0e06250625266f50fe6898340abefa"

[[package]]
name = "aws-lc-rs"
version = "1.20.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "2dbbdc8722ddc7f6da71858a981715a41419aec33c97fee383567cece1b67ba8"
dependencies = [
 "aws-lc-sys",
 "zeroize",
]

[[package]]
name = "aws-lc-sys"
version = "0.48.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "82ec955e13eec806cd038e664fd67b891ed5df90d973b525ce6b61464f0e2563"
dependencies = [
 "cc",
 "cmake",
 "dunce",
 "pkg-config",
]

[[package]]
name = "base64"
version = "0.23.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "ac07cdecf99051d9a5238b80f35af32cdeba5b336e55d957b318b50137e18da5"

[[package]]
name = "block-buffer"
version = "0.12.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "43e7eabd7bc4da18c621ff9b7b3c6709f373bc4894616cdc37a72d4cf98b5e88"
dependencies = [
 "hybrid-array",
]

[[package]]
name = "bytes"
version = "1.12.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "776dfebd015e2d8732c684a2c71003674ccb49457b539b9e82151ba38e96dd7c"

[[package]]
name = "cc"
version = "1.16.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "7739e4728d64ba8d226aaa7b43327ae0f9c96845bd55e846e2611132900b3be4"
dependencies = [
 "find-msvc-tools",
 "jobserver",
 "libc",
 "shlex",
]

[[package]]
name = "cfg-if"
version = "1.0.5"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "4e7648175b45a9a48536d676f68d918270699102aa8dab5496df06904c914600"

[[package]]
name = "cmake"
version = "0.1.58"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "c0f78a02292a74a88ac736019ab962ece0bc380e3f977bf72e376c5d78ff0678"
dependencies = [
 "cc",
]

[[package]]
name = "const-oid"
version = "0.10.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "be95d4a884358a21a199689323c29e9256b4a1b315e22f183d155422041d3a9a"

[[package]]
name = "cpufeatures"
version = "0.3.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "792875f53bfca91efff5671af88fdc4e2522c9f2252002f23045316c3aaaba4f"
dependencies = [
 "libc",
]

[[package]]
name = "crc32fast"
version = "1.5.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "fd9ae8fcb3ea71b0b26338b4ffb13006bb175de8fd07921089a906ce7e5e6945"
dependencies = [
 "cfg-if",
]

[[package]]
name = "crypto-common"
version = "0.2.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "ce6e4c961d6cd6c9a86db418387425e8bdeaf05b3c8bc1411e6dca4c252f1453"
dependencies = [
 "hybrid-array",
]

[[package]]
name = "digest"
version = "0.11.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "f1dd6dbb5841937940781866fa1281a1ff7bd3bf827091440879f9994983d5c2"
dependencies = [
 "block-buffer",
 "const-oid",
 "crypto-common",
]

[[package]]
name = "dunce"
version = "1.0.5"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "92773504d58c093f6de2459af4af33faa518c13451eb8f2b5698ed3d36e7c813"

[[package]]
name = "find-msvc-tools"
version = "0.1.18"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "4bdf85a5bc8b49a7a104626cda0d7687a65acf630529b5486b88f92a0d1160c1"

[[package]]
name = "flate2"
version = "1.1.11"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "626d4928326b646e70f65ed36fc7cf9f206bdb68a0019ee7c6b4709da4e084c4"
dependencies = [
 "crc32fast",
 "miniz_oxide",
 "zlib-rs",
]

[[package]]
name = "getrandom"
version = "0.2.17"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "ff2abc00be7fca6ebc474524697ae276ad847ad0a6b3faa4bcb027e9a4614ad0"
dependencies = [
 "cfg-if",
 "libc",
 "wasi",
]

[[package]]
name = "getrandom"
version = "0.4.4"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "5f75376cdd048a779756122d303fbc591883b726d51683b0d6f681990d188f3f"
dependencies = [
 "cfg-if",
 "libc",
 "r-efi",
]

[[package]]
name = "http"
version = "1.6.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a07dc2d082802d1782faa5b3c8ac252f3a4fc89f51e76c3f37dc2d1a5b857c05"
dependencies = [
 "bytes",
 "itoa",
]

[[package]]
name = "httparse"
version = "1.10.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "6dbf3de79e51f3d586ab4cb9d5c3e2c14aa28ed23d180cf89b4df0454a69cc87"

[[package]]
name = "hybrid-array"
version = "0.4.16"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "bddab54b28b8a2c2c8b5c976a5a325b3f166910cf5b0f64f0a415e9317072a89"
dependencies = [
 "typenum",
]

[[package]]
name = "itoa"
version = "1.0.19"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "3bd1574e617a9a6c1f8f8181bd7e841e1f20e4277607ef28945765188d6284d4"

[[package]]
name = "jobserver"
version = "0.1.36"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a1cd2b3c7d559deea925c21c9ec750b70fccb124d77d9d66bdaad54796a61be2"
dependencies = [
 "getrandom 0.4.4",
 "libc",
]

[[package]]
name = "libc"
version = "0.2.192"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8cccbe505377e09edd634cc071be482879f2a2c6e8503a71693da34dba924308"

[[package]]
name = "log"
version = "0.4.35"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "5d15f86d12da44cd8d4ec3c73984537eb7f4cadcb9776a575a0a8a05ca11005c"

[[package]]
name = "memchr"
version = "2.8.4"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "4566d79b1fa17cb1520b5ec00f8d8865b2121b8e2e27a6ebbac504f45d86eb36"

[[package]]
name = "miniz_oxide"
version = "0.9.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "b63fbc4a50860e98e7b2aa7804ded1db5cbc3aff9193adaff57a6931bf7c4b4c"
dependencies = [
 "adler2",
 "simd-adler32",
]

[[package]]
name = "once_cell"
version = "1.21.4"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "9f7c3e4beb33f85d45ae3e3a1792185706c8e16d043238c593331cc7cd313b50"

[[package]]
name = "percent-encoding"
version = "2.3.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "9b4f627cb1b25917193a259e49bdad08f671f8d9708acfd5fe0a8c1455d87220"

[[package]]
name = "pkg-config"
version = "0.3.34"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "f6b464fbc74e149a392436b17d523f769e057cb6877f6a5c4618bc6f11800548"

[[package]]
name = "proc-macro2"
version = "1.0.107"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "985e7ec9bb745e6ce6535b544d84d6cd6f7ad8bd711c398938ae983b91a766d9"
dependencies = [
 "unicode-ident",
]

[[package]]
name = "quote"
version = "1.0.47"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "1fbf4db142a473a8d80c26bbf18454ed458bf8d26c8219c331daecfdbd079001"
dependencies = [
 "proc-macro2",
]

[[package]]
name = "r-efi"
version = "7.2.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "985ede7b27e96936c369ba18787c9178af0ef38d130792fc88e936242a7071c4"

[[package]]
name = "ring"
version = "0.17.14"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a4689e6c2294d81e88dc6261c768b63bc4fcdb852be6d1352498b114f61383b7"
dependencies = [
 "cc",
 "cfg-if",
 "getrandom 0.2.17",
 "libc",
 "untrusted",
 "windows-sys",
]

[[package]]
name = "runbox"
version = "0.1.0"
dependencies = [
 "flate2",
 "libc",
 "serde",
 "serde_json",
 "sha2",
 "ureq",
]

[[package]]
name = "rustls"
version = "0.23.49"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "4f50569e424c72a5b49c9f321ca3ecde65f8eb362d4e4c97d651575eb6bec11f"
dependencies = [
 "aws-lc-rs",
 "log",
 "once_cell",
 "rustls-pki-types",
 "rustls-webpki",
 "subtle",
 "zeroize",
]

[[package]]
name = "rustls-pki-types"
version = "1.16.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "102f35f7de7b06d8c61f1cff6592f5253e0dea431c74867aad5dfd70f44663fb"
dependencies = [
 "zeroize",
]

[[package]]
name = "rustls-webpki"
version = "0.103.17"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "e3a0760a887c14823fca5a1c970b01d47c328c696c0c64829d1df50e8f853fd5"
dependencies = [
 "aws-lc-rs",
 "ring",
 "rustls-pki-types",
 "untrusted",
]

[[package]]
name = "serde"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8437a8b4601ee770ce0c773480d21c760ee62f8fd64acfa662c4ab70a984f7a9"
dependencies = [
 "serde_core",
 "serde_derive",
]

[[package]]
name = "serde_core"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "10d1b8f4d9b0d838d1d99669695e4f1624eee663c864b8082bf19e9ee97d9d28"
dependencies = [
 "serde_derive",
]

[[package]]
name = "serde_derive"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "b0ae7ca74a3d1f19b1f0505dd53c9be96d8f4b54175516764124da7422cfb85e"
dependencies = [
 "proc-macro2",
 "quote",
 "syn",
]

[[package]]
name = "serde_json"
version = "1.0.157"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "debc07d7854b58dfc9e9b75c1ed833dbc8fa7e5a1458fc0c7e33d217567eb9cc"
dependencies = [
 "itoa",
 "memchr",
 "serde",
 "serde_core",
 "zmij",
]

[[package]]
name = "sha2"
version = "0.11.3"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "820083d430c52864bf834423fc988cbcf61685d6f9d22a765a64e3f6cfe3521c"
dependencies = [
 "cfg-if",
 "cpufeatures",
 "digest",
]

[[package]]
name = "shlex"
version = "2.0.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "f8fadd59c855ef2080decdef8ff161eb6661b86933c9d82e5ba29dc602a55aba"

[[package]]
name = "simd-adler32"
version = "0.3.10"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "3a219298ac11a56ea9a6d2120044824d6f01aeb034955e7af7bc16858527deea"

[[package]]
name = "subtle"
version = "2.6.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "13c2bddecc57b384dee18652358fb23172facb8a2c51ccc10d74c157bdea3292"

[[package]]
name = "syn"
version = "3.0.10"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "4ae9ccbea3a7b0b09443036490c8f34a8b1b760fd345e5c0dae0aac718faea79"
dependencies = [
 "proc-macro2",
 "quote",
 "unicode-ident",
]

[[package]]
name = "typenum"
version = "1.20.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "b6f5e870be6c3b371b77fe0ee0bafb859fa4964b4404c27de1d380043c4dda20"

[[package]]
name = "unicode-ident"
version = "1.0.27"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a2c754d6c33795a1c324727428e5a7dedb5b06195f9890bdbcba760d3e246563"

[[package]]
name = "untrusted"
version = "0.9.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8ecb6da28b8a351d773b68d5825ac39017e680750f980f3a1a85cd8dd28a47c1"

[[package]]
name = "ureq"
version = "3.6.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "d14ef2a0a9a4a8ae4425f87bf7e33a29dcbb7ccfa382d5becaae62dca7e588a4"
dependencies = [
 "base64",
 "log",
 "percent-encoding",
 "rustls",
 "rustls-pki-types",
 "ureq-proto",
 "utf8-zero",
 "webpki-roots",
]

[[package]]
name = "ureq-proto"
version = "0.7.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "cab9375d563e483ef4fa1268fbd7c0fefc0e39598920872e1e7eff4f05210b57"
dependencies = [
 "base64",
 "http",
 "httparse",
 "log",
]

[[package]]
name = "utf8-zero"
version = "0.8.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "b8c0a043c9540bae7c578c88f91dda8bd82e59ae27c21baca69c8b191aaf5a6e"

[[package]]
name = "wasi"
version = "0.11.1+wasi-snapshot-preview1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "ccf3ec651a847eb01de73ccad15eb7d99f80485de043efb2f370cd654f4ea44b"

[[package]]
name = "webpki-roots"
version = "1.0.12"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "7265c9301c16a8711c992c2d8da90ee77ef54b1ed51482d6dfeb00dc756b1297"
dependencies = [
 "rustls-pki-types",
]

[[package]]
name = "windows-sys"
version = "0.52.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "282be5f36a8ce781fad8c8ae18fa3f9beff57ec1b52cb3de0789201425d9a33d"
dependencies = [
 "windows-targets",
]

[[package]]
name = "windows-targets"
version = "0.52.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "9b724f72796e036ab90c1021d4780d4d3d648aca59e491e6b98e725b84e99973"
dependencies = [
 "windows_aarch64_gnullvm",
 "windows_aarch64_msvc",
 "windows_i686_gnu",
 "windows_i686_gnullvm",
 "windows_i686_msvc",
 "windows_x86_64_gnu",
 "windows_x86_64_gnullvm",
 "windows_x86_64_msvc",
]

[[package]]
name = "windows_aarch64_gnullvm"
version = "0.52.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "32a4622180e7a0ec044bb555404c800bc9fd9ec262ec147edd5989ccd0c02cd3"

[[package]]
name = "windows_aarch64_msvc"
version = "0.52.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "09ec2a7bb152e2252b53fa7803150007879548bc709c039df7627cabbd05d469"

[[package]]
name = "windows_i686_gnu"
version = "0.52.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8e9b5ad5ab802e97eb8e295ac6720e509ee4c243f69d781394014ebfe8bbfa0b"

[[package]]
name = "windows_i686_gnullvm"
version = "0.52.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "0eee52d38c090b3caa76c563b86c3a4bd71ef1a819287c19d586d7334ae8ed66"

[[package]]
name = "windows_i686_msvc"
version = "0.52.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "240948bc05c5e7c6dabba28bf89d89ffce3e303022809e73deaefe4f6ec56c66"

[[package]]
name = "windows_x86_64_gnu"
version = "0.52.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "147a5c80aabfbf0c7d901cb5895d1de30ef2907eb21fbbab29ca94c5b08b1a78"

[[package]]
name = "windows_x86_64_gnullvm"
version = "0.52.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "24d5b23dc417412679681396f2b49f3de8c1473deb516bd34410872eff51ed0d"

[[package]]
name = "windows_x86_64_msvc"
version = "0.52.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "589f6da84c646204747d1270a2a5661ea66ed1cced2631d546fdfb155959f9ec"

[[package]]
name = "zeroize"
version = "1.9.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "85ccff8a4805aba1eaa4cd4afcd49f7557dd2cf5fd79ffc37f8959466effc5aa"

[[package]]
name = "zlib-rs"
version = "0.6.10"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "7e4ed0bf7436019eef56a2c8f4a7a7b420b63852ef94040b93a82877682feb14"

[[package]]
name = "zmij"
version = "1.0.23"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "29666d0abbfad1e3dc4dcf6144730dd3a3ab225bbbdac83319345b1b44ccfc1b"
~~~

Four new crates: `sha2` for the digests, `serde` and `serde_json` for the documents, and `ureq` for HTTP. `ureq` brings a whole TLS library, so the first build takes longer. We leave its `gzip` feature out: a client that helpfully unpacks what it receives would change the bytes that we want to check.

<!-- file: runbox/src/digest.rs -->
~~~rust
//! Names for contents: the SHA-256 of all their bytes.

use std::fmt;
use std::io::{self, Read, Write};
use std::str::FromStr;

use sha2::{Digest as _, Sha256};

/// 64 hexadecimal digits, and nothing else. It's safe to use as a file's name.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Digest(String);

impl Digest {
    pub fn of(bytes: &[u8]) -> Digest {
        Digest(hex(Sha256::digest(bytes).as_ref()))
    }

    pub fn hex(&self) -> &str {
        &self.0
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl FromStr for Digest {
    type Err = String;

    fn from_str(s: &str) -> Result<Digest, String> {
        s.strip_prefix("sha256:")
            .filter(|hex| {
                hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            })
            .map(|hex| Digest(hex.into()))
            .ok_or_else(|| format!("{s:?} is not a sha256 digest"))
    }
}

impl fmt::Display for Digest {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "sha256:{}", self.0)
    }
}

/// Passes bytes through, in either direction, and works out their digest on the way.
pub struct Hashing<T> {
    pub inner: T,
    sum: Sha256,
}

impl<T> Hashing<T> {
    pub fn new(inner: T) -> Hashing<T> {
        Hashing {
            inner,
            sum: Sha256::new(),
        }
    }

    pub fn digest(self) -> Digest {
        Digest(hex(self.sum.finalize().as_ref()))
    }
}

impl<R: Read> Read for Hashing<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.inner.read(buffer)?;
        self.sum.update(&buffer[..count]);
        Ok(count)
    }
}

impl<W: Write> Write for Hashing<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let count = self.inner.write(bytes)?;
        self.sum.update(&bytes[..count]);
        Ok(count)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}
~~~

A digest from a manifest becomes the name of a file. `sha256:../../../.bashrc` would be an interesting one. So `Digest` has a private field, and the only ways to get one are to work it out or to pass the check in `from_str`. After that, no other part of the program has to think about it.

`Hashing` works out the digest *while* the bytes go by. Nothing is read twice, and nothing has to fit in memory.

### Step 3: Talk to the registry

<!-- file: runbox/src/registry.rs -->
~~~rust
//! Talks to an image registry: the program behind docker.io, ghcr.io and others.

use std::cell::RefCell;
use std::io::{self, Read};
use std::str::FromStr;
use std::time::Duration;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use ureq::http::{Response, StatusCode, header};
use ureq::{Agent, Body};

use crate::digest::Digest;

/// Manifests are lists of a few digests. Nobody needs one bigger than this.
pub const BIGGEST_MANIFEST: u64 = 4 << 20;

/// The name of an image, such as `alpine:3.22` or `ghcr.io/ada/app@sha256:…`.
#[derive(Clone, Debug, PartialEq)]
pub struct Name {
    pub host: String,
    pub repository: String,
    pub version: Version,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Version {
    /// A name that its owner can give to another image at any time.
    Tag(String),
    /// The contents themselves. It never changes its meaning.
    Digest(Digest),
}

impl FromStr for Name {
    type Err = String;

    fn from_str(s: &str) -> Result<Name, String> {
        let wrong = || format!("{s:?} is not an image name");
        let (rest, digest) = match s.split_once('@') {
            Some((rest, digest)) => (rest, Some(digest.parse()?)),
            None => (s, None),
        };
        // The first part is a host only if it looks like one. `ada/app` is on Docker Hub.
        let (host, rest) = match rest.split_once('/') {
            Some((host, rest)) if host.contains(['.', ':']) || host == "localhost" => (host, rest),
            _ => ("docker.io", rest),
        };
        let (repository, tag) = rest.split_once(':').unwrap_or((rest, "latest"));
        let part = |p: &str| {
            p.starts_with(|c: char| c.is_ascii_alphanumeric())
                && p.bytes()
                    .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-'))
        };
        let tag_is_good = tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
        if !repository.split('/').all(part)
            || tag.is_empty()
            || !tag_is_good
            || host.contains(['?', '#', '\\', ' '])
        {
            return Err(wrong());
        }
        let (host, repository) = match (host, repository.contains('/')) {
            ("docker.io", false) => ("registry-1.docker.io", format!("library/{repository}")),
            ("docker.io", true) => ("registry-1.docker.io", repository.into()),
            _ => (host, repository.into()),
        };
        let version = digest.map_or_else(|| Version::Tag(tag.into()), Version::Digest);
        Ok(Name {
            host: host.into(),
            repository,
            version,
        })
    }
}

/// One thing in the registry, described by another: what it is, its digest and its size.
#[derive(Clone, Debug, Deserialize)]
pub struct Descriptor {
    #[serde(rename = "mediaType", default)]
    pub kind: String,
    #[serde(deserialize_with = "digest")]
    pub digest: Digest,
    pub size: u64,
    pub platform: Option<Platform>,
}

fn digest<'de, D: serde::Deserializer<'de>>(from: D) -> Result<Digest, D::Error> {
    String::deserialize(from)?
        .parse()
        .map_err(serde::de::Error::custom)
}

#[derive(Clone, Debug, Deserialize)]
pub struct Platform {
    pub os: String,
    pub architecture: String,
}

#[derive(Debug, Deserialize)]
pub struct Manifest {
    pub config: Descriptor,
    pub layers: Vec<Descriptor>,
}

/// A name stands for a manifest, or for a list with one for each kind of machine.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum Answer {
    One(Manifest),
    Many { manifests: Vec<Descriptor> },
}

const MANIFESTS: &str = "application/vnd.oci.image.index.v1+json, \
    application/vnd.docker.distribution.manifest.list.v2+json, \
    application/vnd.oci.image.manifest.v1+json, \
    application/vnd.docker.distribution.manifest.v2+json";

pub struct Registry {
    agent: Agent,
    name: Name,
    token: RefCell<Option<String>>,
}

impl Registry {
    pub fn new(name: &Name) -> Registry {
        let agent = Agent::config_builder()
            // This covers the addresses that the registry sends us to, as well.
            .https_only(!is_here(&name.host))
            .http_status_as_error(false)
            .max_redirects(5)
            .timeout_connect(Some(Duration::from_secs(10)))
            .timeout_per_read(Some(Duration::from_secs(30)))
            .build()
            .into();
        Registry {
            agent,
            name: name.clone(),
            token: RefCell::new(None),
        }
    }

    /// Reads a manifest: whatever the tag or digest stands for, unchecked.
    pub fn manifest(&self, which: &str) -> io::Result<Vec<u8>> {
        read_small(self.get("manifests", which, 0)?)
    }

    /// Starts to read a blob, after the first `skip` bytes if the registry can do that.
    /// Returns how many it did skip.
    pub fn blob(&self, digest: &Digest, skip: u64) -> io::Result<(u64, impl Read + use<>)> {
        let response = self.get("blobs", &digest.to_string(), skip)?;
        let skipped = if response.status() == StatusCode::PARTIAL_CONTENT {
            skip
        } else {
            0
        };
        Ok((skipped, response.into_body().into_reader()))
    }

    fn get(&self, what: &str, which: &str, skip: u64) -> io::Result<Response<Body>> {
        let Name {
            host, repository, ..
        } = &self.name;
        let url = format!("{}/v2/{repository}/{what}/{which}", origin(host));
        let ask = || {
            let mut request = self.agent.get(&url).header(header::ACCEPT, MANIFESTS);
            if let Some(token) = &*self.token.borrow() {
                request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
            }
            if skip > 0 {
                request = request.header(header::RANGE, format!("bytes={skip}-"));
            }
            request.call().map_err(ureq::Error::into_io)
        };
        let mut response = ask()?;
        // It tells us where to get a token. They last a few minutes, so this can happen again.
        if response.status() == StatusCode::UNAUTHORIZED {
            let token = self.new_token(&response)?;
            self.token.replace(Some(token));
            response = ask()?;
        }
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        // Another try may help if the registry is in trouble or busy, but not if it said no.
        let busy = status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS;
        let kind = if busy {
            io::ErrorKind::Other
        } else {
            io::ErrorKind::NotFound
        };
        Err(io::Error::new(kind, format!("{url}: {status}")))
    }

    fn new_token(&self, refusal: &Response<Body>) -> io::Result<String> {
        /// Some registries use one name, some the other, and Docker Hub both.
        #[derive(Deserialize)]
        struct Token {
            token: Option<String>,
            access_token: Option<String>,
        }
        let challenge = refusal
            .headers()
            .get(header::WWW_AUTHENTICATE)
            .and_then(|h| h.to_str().ok());
        let challenge = challenge
            .and_then(|c| c.strip_prefix("Bearer "))
            .ok_or_else(|| io::Error::other("the registry wants a password"))?;
        let field = |name: &str| {
            let (_, rest) = challenge.split_once(&format!("{name}=\""))?;
            rest.split_once('"').map(|(value, _)| value)
        };
        let realm = field("realm")
            .ok_or_else(|| io::Error::other("the registry doesn't say where to get a token"))?;
        let mut request = self
            .agent
            .get(realm)
            .query("scope", format!("repository:{}:pull", self.name.repository));
        if let Some(service) = field("service") {
            request = request.query("service", service);
        }
        let response = request.call().map_err(ureq::Error::into_io)?;
        if !response.status().is_success() {
            return Err(io::Error::other(format!(
                "no token from {realm}: {}",
                response.status()
            )));
        }
        let answer: Token = json(&read_small(response)?)?;
        answer
            .token
            .or(answer.access_token)
            .ok_or_else(|| io::Error::other(format!("no token from {realm}")))
    }
}

/// A registry on this machine may do without encryption. No other may.
fn origin(host: &str) -> String {
    format!("{}://{host}", if is_here(host) { "http" } else { "https" })
}

fn is_here(host: &str) -> bool {
    matches!(host.split(':').next(), Some("localhost" | "127.0.0.1"))
}

fn read_small(response: Response<Body>) -> io::Result<Vec<u8>> {
    let body = response
        .into_body()
        .into_with_config()
        .limit(BIGGEST_MANIFEST);
    body.read_to_vec().map_err(ureq::Error::into_io)
}

pub fn json<T: DeserializeOwned>(bytes: &[u8]) -> io::Result<T> {
    serde_json::from_slice(bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

pub fn verify(wanted: &Digest, got: &Digest) -> io::Result<()> {
    if wanted == got {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("wanted {wanted}, got {got}"),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(s: &str) -> (String, String, Version) {
        let name: Name = s.parse().unwrap();
        (name.host, name.repository, name.version)
    }

    #[test]
    fn names() {
        let tag = |t: &str| Version::Tag(t.into());
        let hub = "registry-1.docker.io";
        assert_eq!(
            name("alpine"),
            (hub.into(), "library/alpine".into(), tag("latest"))
        );
        assert_eq!(
            name("ada/app:v2"),
            (hub.into(), "ada/app".into(), tag("v2"))
        );
        assert_eq!(
            name("ghcr.io/ada/app:v2"),
            ("ghcr.io".into(), "ada/app".into(), tag("v2"))
        );
        assert_eq!(
            name("localhost:5000/app"),
            ("localhost:5000".into(), "app".into(), tag("latest"))
        );
        let digest = Digest::of(b"x");
        // With both, the digest counts.
        assert_eq!(
            name(&format!("alpine:3@{digest}")).2,
            Version::Digest(digest)
        );
        for wrong in [
            "",
            "a/../b",
            "Alpine",
            "a:",
            "a?b",
            "a@sha256:12",
            "a@sha256:../../etc/passwd",
            "ex.com?/a",
        ] {
            assert!(wrong.parse::<Name>().is_err(), "{wrong}");
        }
    }

    #[test]
    fn only_this_machine_may_go_without_encryption() {
        let to = |host: &str| {
            let name = format!("{host}/app").parse().unwrap();
            let request = Registry::new(&name).agent.get("http://127.0.0.1:1/token");
            request.call().unwrap_err()
        };
        assert!(matches!(
            to("example.com"),
            ureq::Error::RequireHttpsOnly(_)
        ));
        assert!(matches!(to("localhost:5000"), ureq::Error::Io(_)));
    }
}
~~~

This part only fetches. It believes nothing and checks nothing, and its comments say so. Four things to find:

- **`https_only`** isn't about the first address, because we write that one ourselves. It's about the others. The registry chooses where we get the token, and where a blob really is. One of them could be a plain `http://` address.
- **The token stays home.** Docker Hub answers a request for a blob with a redirect to another company's servers. They need no token, and shouldn't see ours. `ureq` leaves the header out after a redirect. `curl` itself sent it along until 2018. So there's a test, and an update can't change it unnoticed.
- **Two kinds of "no".** After `503` or a broken connection, it's worth trying again. After `404`, it's only rude.
- **`timeout_per_read`**, and not one limit for the whole. A layer of 5 GB may well take an hour. But 30 seconds of silence means that nobody's there.

`Token` has two fields because the first version had one, with the other as an alias. The specification allows either name, or both. Docker Hub sends both, and `serde` refused the answer: `duplicate field`. My own made-up registry had been too polite to do that.

### Step 4: Keep what's right

Until now, `unpack` found out by itself if the archive was compressed. The store needs to see the plain bytes, so that part gets its own name:

<!-- edit: runbox/src/unpack.rs -->
~~~rust
/// Unpacks a tar archive, compressed with gzip or not, into a new or existing directory.
pub fn unpack(mut input: impl Read, target: &Path, most: &Most) -> io::Result<Unpacked> {
    let mut start = [0; 2];
    input.read_exact(&mut start)?;
    let input = start.chain(input);
    if start == [0x1f, 0x8b] {
        unpack_tar(MultiGzDecoder::new(input), target, most)
    } else {
        unpack_tar(input, target, most)
    }
}

fn unpack_tar(input: impl Read, target: &Path, most: &Most) -> io::Result<Unpacked> {
    fs::create_dir_all(target)?;
~~~

Replace it with:

~~~rust
/// Unpacks a tar archive, compressed with gzip or not, into a new or existing directory.
pub fn unpack(input: impl Read, target: &Path, most: &Most) -> io::Result<Unpacked> {
    unpack_tar(decompress(input)?, target, most)
}

/// The plain archive, whether it was compressed or not.
pub fn decompress<'a>(mut input: impl Read + 'a) -> io::Result<Box<dyn Read + 'a>> {
    let mut start = [0; 2];
    input.read_exact(&mut start)?;
    let input = io::Cursor::new(start).chain(input);
    Ok(if start == [0x1f, 0x8b] {
        Box::new(MultiGzDecoder::new(input))
    } else {
        Box::new(input)
    })
}

pub fn unpack_tar(input: impl Read, target: &Path, most: &Most) -> io::Result<Unpacked> {
    fs::create_dir_all(target)?;
~~~

<!-- edit: runbox/src/sys.rs -->
~~~rust
    })?;
    Ok(())
}
~~~

Replace it with:

~~~rust
    })?;
    Ok(())
}

/// Writes everything on this file system to the disk.
pub fn sync_all(inside: BorrowedFd) -> io::Result<()> {
    check(unsafe { libc::syncfs(inside.as_raw_fd()) }.into()).map(drop)
}
~~~

<!-- file: runbox/src/store.rs -->
~~~rust
//! Keeps what was downloaded, under the name of its contents.

use std::env::consts::ARCH;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, BufReader, Read, Seek, Write};
use std::os::fd::AsFd;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use serde::Deserialize;

use crate::digest::{Digest, Hashing};
use crate::registry::{
    Answer, BIGGEST_MANIFEST, Descriptor, Name, Platform, Registry, Version, json, verify,
};
use crate::sys;
use crate::unpack::{Most, decompress, unpack_tar};

/// How often we go on with a download that was interrupted.
const TRIES: u32 = 5;

/// ```text
/// blobs/<digest>         exactly what the registry sent: manifests, configs and layers
/// blobs/<digest>.part    not all of it yet
/// layers/<digest>/       a layer, unpacked. This is the digest of the plain archive
/// ```
pub struct Store {
    root: PathBuf,
    most: Most,
}

/// An image that's complete, with its layers unpacked.
#[derive(Debug)]
pub struct Image {
    pub digest: Digest,
    pub config: Config,
    /// The lowest first.
    pub layers: Vec<PathBuf>,
}

/// What the image's maker wants to be run, and how.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct Config {
    pub env: Vec<String>,
    pub entrypoint: Option<Vec<String>>,
    pub cmd: Option<Vec<String>>,
    pub working_dir: String,
    pub user: String,
}

#[derive(Deserialize)]
struct ConfigFile {
    #[serde(default)]
    config: Config,
    rootfs: RootFs,
}

#[derive(Deserialize)]
struct RootFs {
    diff_ids: Vec<String>,
}

impl Store {
    pub fn open(root: &Path, most: Most) -> io::Result<Store> {
        // Unpacked layers have files that others mustn't reach, whatever their permissions say.
        DirBuilder::new().recursive(true).mode(0o700).create(root)?;
        for directory in ["blobs", "layers"] {
            fs::create_dir_all(root.join(directory))?;
        }
        Ok(Store {
            root: root.into(),
            most,
        })
    }

    /// Downloads what's missing of an image. `say` is told about each step.
    pub fn pull(&self, name: &Name, mut say: impl FnMut(&str)) -> io::Result<Image> {
        // Two pulls at once would write to the same files. The second waits for the first.
        let lock = File::create(self.root.join("lock"))?;
        lock.lock()?;
        let registry = Registry::new(name);
        let digest = match &name.version {
            Version::Digest(digest) => digest.clone(),
            Version::Tag(tag) => self.keep(&registry.manifest(tag)?)?,
        };
        say(&digest.to_string());
        let manifest = match json(&self.manifest(&registry, &digest)?)? {
            Answer::One(manifest) => manifest,
            Answer::Many { manifests } => {
                json(&self.manifest(&registry, &ours(&manifests)?.digest)?)?
            }
        };
        if manifest.config.size > BIGGEST_MANIFEST {
            return Err(io::Error::other("the image's config is far too long"));
        }
        let config = fs::read(self.blob(&registry, &manifest.config)?)?;
        let ConfigFile { config, rootfs } = json(&config)?;
        if rootfs.diff_ids.len() != manifest.layers.len() {
            return Err(io::Error::other(
                "the image has more layers, or fewer, than it says",
            ));
        }
        let mut layers = Vec::new();
        for (layer, id) in manifest.layers.iter().zip(&rootfs.diff_ids) {
            let id: Digest = id.parse().map_err(io::Error::other)?;
            say(&format!("layer {}, {} bytes", &id.hex()[..12], layer.size));
            let path = self.layer(&registry, layer, &id)?;
            layers.push(path);
        }
        Ok(Image {
            digest,
            config,
            layers,
        })
    }

    fn manifest(&self, registry: &Registry, wanted: &Digest) -> io::Result<Vec<u8>> {
        match fs::read(self.blob_path(wanted)) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            found => return found,
        }
        let manifest = registry.manifest(&wanted.to_string())?;
        verify(wanted, &Digest::of(&manifest))?;
        self.keep(&manifest)?;
        Ok(manifest)
    }

    /// Stores something small, and returns its digest.
    fn keep(&self, bytes: &[u8]) -> io::Result<Digest> {
        let digest = Digest::of(bytes);
        let done = self.blob_path(&digest);
        let part = done.with_extension("part");
        let mut file = File::create(&part)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(part, done)?;
        Ok(digest)
    }

    fn blob_path(&self, digest: &Digest) -> PathBuf {
        self.root.join("blobs").join(digest.hex())
    }

    /// Unpacks a layer, unless it's there. Different images often share some.
    fn layer(&self, registry: &Registry, layer: &Descriptor, id: &Digest) -> io::Result<PathBuf> {
        let done = self.root.join("layers").join(id.hex());
        if done.exists() {
            return Ok(done);
        }
        if !["tar", "tar+gzip", "tar.gzip"]
            .iter()
            .any(|kind| layer.kind.ends_with(kind))
        {
            return Err(io::Error::other(format!(
                "can't unpack a layer of type {:?}",
                layer.kind
            )));
        }
        let blob = self.blob(registry, layer)?;
        let half = self.root.join("layers").join(format!("{}.part", id.hex()));
        remove_tree(&half)?;
        let mut plain = Hashing::new(decompress(BufReader::new(File::open(blob)?))?);
        unpack_tar(&mut plain, &half, &self.most)?;
        // The digest covers what comes after the archive's end, too.
        io::copy(&mut (&mut plain).take(self.most.bytes), &mut io::sink())?;
        verify(id, &plain.digest())?;
        // After a power cut, a name must not stand for files that never reached the disk.
        sys::sync_all(File::open(&half)?.as_fd())?;
        fs::rename(half, &done)?;
        Ok(done)
    }

    /// Downloads a blob, unless it's there. A file has its final name only once it's correct.
    fn blob(&self, registry: &Registry, wanted: &Descriptor) -> io::Result<PathBuf> {
        let done = self.blob_path(&wanted.digest);
        if done.exists() {
            return Ok(done);
        }
        if wanted.size > self.most.bytes {
            return Err(io::Error::other(format!(
                "a blob of {} bytes is too much",
                wanted.size
            )));
        }
        let part = done.with_extension("part");
        let mut tries = 1;
        while let Err(e) = download(registry, wanted, &part) {
            let final_answer = matches!(
                e.kind(),
                io::ErrorKind::InvalidData | io::ErrorKind::NotFound
            );
            if final_answer || tries == TRIES {
                let blob = &wanted.digest.hex()[..12];
                return Err(io::Error::new(e.kind(), format!("blob {blob}: {e}")));
            }
            thread::sleep(Duration::from_millis(200 << tries));
            tries += 1;
        }
        fs::rename(part, &done)?;
        File::open(self.root.join("blobs"))?.sync_all()?;
        Ok(done)
    }
}

/// Finds the manifest for this machine.
fn ours(manifests: &[Descriptor]) -> io::Result<&Descriptor> {
    let ours = match ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    };
    let runs_here = |p: &Platform| p.os == "linux" && p.architecture == ours;
    let mut manifests = manifests.iter();
    manifests
        .find(|m| m.platform.as_ref().is_some_and(runs_here))
        .ok_or_else(|| io::Error::other(format!("there's no image for linux/{ours}")))
}

/// Goes on where the last try stopped, and checks the whole.
fn download(registry: &Registry, wanted: &Descriptor, part: &Path) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(part)?;
    let have = file.metadata()?.len();
    let mut sum = Hashing::new(io::sink());
    if have < wanted.size {
        let (skipped, body) = registry.blob(&wanted.digest, have)?;
        if skipped < have {
            file.set_len(0)?; // it began at the beginning, so we do too
        }
        file.rewind()?;
        io::copy(&mut file, &mut sum)?;
        // One byte more than there should be is enough to know that it's wrong.
        let mut rest = body.take(wanted.size - skipped + 1);
        io::copy(&mut rest, &mut Both(&mut file, &mut sum))?;
    } else {
        file.rewind()?;
        io::copy(&mut file, &mut sum)?;
    }
    let size = file.metadata()?.len();
    if size < wanted.size {
        let message = format!("it ended after {size} of {} bytes", wanted.size);
        return Err(io::Error::new(io::ErrorKind::UnexpectedEof, message));
    }
    let right = if size > wanted.size {
        let message = format!("it sent {size} bytes instead of {}", wanted.size);
        Err(io::Error::new(io::ErrorKind::InvalidData, message))
    } else {
        verify(&wanted.digest, &sum.digest())
    };
    if let Err(e) = right {
        fs::remove_file(part)?; // or every later try would start from the wrong bytes
        return Err(e);
    }
    file.sync_all()
}

struct Both<A, B>(A, B);

impl<A: Write, B: Write> Write for Both<A, B> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.write_all(bytes)?;
        self.1.write_all(bytes)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

/// Removes a directory, even if it has some that we may not write to.
pub fn remove_tree(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
        Ok(found) if !found.is_dir() => return fs::remove_file(path),
        Ok(_) => fs::set_permissions(path, fs::Permissions::from_mode(0o700))?,
    }
    for entry in fs::read_dir(path)? {
        remove_tree(&entry?.path())?;
    }
    fs::remove_dir(path)
}
~~~

Read `pull` first, from top to bottom. It's the drawing from above. Then `blob` and `download`:

1. The bytes go to `<digest>.part`. If the connection breaks, they stay there.
2. The next try asks for the rest, with a `Range` header. A registry may ignore that and send everything. Then the status is `200` and not `206`, and we start over too.
3. The digest is of the *whole* file, with the part from last time. Otherwise a wrong byte from yesterday would never be found.
4. If it's wrong, the part is deleted. If we kept it, every later try would build on the wrong bytes, and fail forever.
5. `sync_all`, then `rename`. The other way round, a power cut could leave the final name on an empty file.

`layer` does the same with a directory. And `manifest` has a consequence that's easy to miss: if you ask for a digest, and it's here, the registry isn't asked at all.

<!-- edit: runbox/src/lib.rs -->
~~~rust

pub mod limit;
pub mod root;
pub mod start;
pub mod sys;
~~~

Replace it with:

~~~rust

pub mod digest;
pub mod limit;
pub mod registry;
pub mod root;
pub mod start;
pub mod store;
pub mod sys;
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
use std::io::{self, BufReader};
use std::process::exit;
~~~

Replace it with:

~~~rust
use std::io::{self, BufReader};
use std::path::PathBuf;
use std::process::exit;
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
use runbox::start::{End, Spec, exit_code, start};
use runbox::sys;
~~~

Replace it with:

~~~rust
use runbox::start::{End, Spec, exit_code, start};
use runbox::store::Store;
use runbox::sys;
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
    }
    let Some((spec, show_usage)) = parse(&args) else {
        eprintln!("usage: rb unpack LAYER DIRECTORY");
        eprintln!(
~~~

Replace it with:

~~~rust
    }
    if let [verb, name] = &args[..]
        && verb == "pull"
    {
        pull(name);
    }
    let Some((spec, show_usage)) = parse(&args) else {
        eprintln!("usage: rb pull IMAGE");
        eprintln!("       rb unpack LAYER DIRECTORY");
        eprintln!(
~~~

<!-- edit: runbox/src/main.rs -->
~~~rust
            exit(125) // not a code of the program's
        }
    }
}

fn unpack_layer(layer: &str, target: &str) -> ! {
~~~

Replace it with:

~~~rust
            exit(125) // not a code of the program's
        }
    }
}

fn pull(name: &str) -> ! {
    let pulled = name.parse().map_err(io::Error::other).and_then(|name| {
        let store = Store::open(&store_path()?, MOST)?;
        store.pull(&name, |step| eprintln!("{step}"))
    });
    match pulled {
        Ok(image) => {
            for layer in &image.layers {
                println!("{}", layer.display());
            }
            exit(0)
        }
        Err(e) => {
            eprintln!("rb: {name}: {e}");
            exit(1)
        }
    }
}

fn store_path() -> io::Result<PathBuf> {
    if let Some(path) = env::var_os("RB_STORE") {
        return Ok(path.into());
    }
    let home =
        env::home_dir().ok_or_else(|| io::Error::other("no home directory, and no RB_STORE"))?;
    Ok(home.join(".local/share/runbox"))
}

fn unpack_layer(layer: &str, target: &str) -> ! {
~~~

~~~bash
cd -; cargo build --manifest-path runbox/Cargo.toml
rb=$PWD/runbox/target/debug/rb
$rb pull alpine:3.22
~~~

<!-- run: cargo build --manifest-path runbox/Cargo.toml -->

~~~text
sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
layer fdc5834cb53a, 3794375 bytes
/home/you/.local/share/runbox/layers/fdc5834cb53a4bde074c41b5baf85f9d5cece29df379fecafea8c396ba8c29d9
~~~

The first line is what you'd write into a deployment file instead of the tag. Progress goes to standard error and the path to standard output, so a script can catch the path:

~~~bash
ROOT=$($rb pull alpine:3.22)
lab/scope.sh $rb run $ROOT /bin/sh -c 'cat /etc/alpine-release; ls /'
~~~

~~~text
3.22.8
bin
dev
etc
home
lib
media
mnt
opt
proc
root
run
sbin
srv
sys
tmp
usr
var
~~~

That's a real image, from a real registry, in a container you made yourself. No Docker anywhere.

Now take the network away. `unshare -rn` runs a command in a network namespace with nothing in it. Use the digest that *you* got:

~~~bash
unshare -rn $rb pull alpine:3.22; echo "exit $?"
unshare -rn $rb pull alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f; echo "exit $?"
~~~

~~~text
rb: alpine:3.22: failed to lookup address information: Temporary failure in name resolution
exit 1
sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
layer fdc5834cb53a, 3794375 bytes
/home/you/.local/share/runbox/layers/fdc5834cb53a4bde074c41b5baf85f9d5cece29df379fecafea8c396ba8c29d9
exit 0
~~~

A tag is a question, and only the registry can answer it. A digest is the answer. If a hundred servers have to restart while the registry is down, that's the difference between a slow day and a very long night.

### Step 5: Test it with a registry that lies

A test shouldn't need Docker Hub, and Docker Hub won't send wrong bytes when you ask it to. So the tests bring their own:

<!-- edit: runbox/tests/common/mod.rs -->
~~~rust
#![allow(dead_code)] // each test program uses only some of it
~~~

Replace it with:

~~~rust
#![allow(dead_code)] // each test program uses only some of it

pub mod registry;
~~~

<!-- file: runbox/tests/common/registry.rs -->
~~~rust
//! A registry on this machine, with one image. It can do things that a registry shouldn't.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;

use flate2::Compression;
use flate2::write::GzEncoder;
use runbox::digest::Digest;
use serde_json::{Value, json};

/// What it was asked for: the path, and the headers in lower case.
#[derive(Clone, Debug)]
pub struct Request {
    pub path: String,
    pub headers: String,
}

/// Answers each request with the bytes that `answer` returns, and writes the request down.
pub fn serve(
    answer: impl Fn(&Request) -> Vec<u8> + Send + 'static,
) -> (SocketAddr, Arc<Mutex<Vec<Request>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let log = Arc::new(Mutex::new(Vec::new()));
    let ours = log.clone();
    thread::spawn(move || {
        for connection in listener.incoming() {
            let mut connection = connection.unwrap();
            let request = read(&connection);
            ours.lock().unwrap().push(request.clone());
            // It fails if the client has heard enough, and that's fine.
            let _ = connection.write_all(&answer(&request));
        }
    });
    (address, log)
}

fn read(connection: &TcpStream) -> Request {
    let mut lines = BufReader::new(connection).lines().map(Result::unwrap);
    let first = lines.next().unwrap();
    let headers: Vec<_> = lines.take_while(|line| !line.is_empty()).collect();
    Request {
        path: first.split(' ').nth(1).unwrap().into(),
        headers: headers.join("\n").to_lowercase(),
    }
}

/// A response. `head` is the status, with more headers if there are any.
pub fn response(head: &str, body: &[u8]) -> Vec<u8> {
    let length = body.len();
    let head = format!("HTTP/1.1 {head}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n");
    [head.as_bytes(), body].concat()
}

/// Everything there is to know about an image: its parts by digest, and its name.
#[derive(Clone)]
pub struct Image {
    pub parts: HashMap<String, Vec<u8>>,
    pub index: Digest,
    pub manifest: Digest,
    pub config: Digest,
    pub layer: Digest,
    /// The digest of the layer before it was compressed.
    pub plain: Digest,
}

/// An image of one layer, with a file `hello`. `change` may alter the manifest and the config.
pub fn image(change: impl Fn(&mut Value, &mut Value)) -> Image {
    let files = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/common");
    let tar = Command::new("tar")
        .args(["-cC", files, "--transform", "s/mod.rs/hello/", "mod.rs"])
        .output()
        .unwrap();
    assert!(tar.status.success(), "{tar:?}");
    let mut zipped = GzEncoder::new(Vec::new(), Compression::default());
    zipped.write_all(&tar.stdout).unwrap();
    let (layer, plain) = (zipped.finish().unwrap(), Digest::of(&tar.stdout));

    let mut config = json!({
        "config": {"Env": ["GREETING=hi"], "Cmd": ["/hello"]},
        "rootfs": {"diff_ids": [plain.to_string()]},
    });
    let mut manifest = json!({
        "config": {"digest": "", "size": 0},
        "layers": [{
            "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
            "digest": Digest::of(&layer).to_string(),
            "size": layer.len(),
        }],
    });
    change(&mut manifest, &mut config);
    let config = config.to_string().into_bytes();
    manifest["config"]["digest"] = Digest::of(&config).to_string().into();
    manifest["config"]["size"] = config.len().into();
    let manifest = manifest.to_string().into_bytes();
    let platform = |architecture| json!({"os": "linux", "architecture": architecture});
    let other = Digest::of(b"for another machine").to_string();
    let index = json!({"manifests": [
        {"digest": other, "size": 1, "platform": platform("mips")},
        {"digest": Digest::of(&manifest).to_string(), "size": manifest.len(), "platform": platform("amd64")},
        {"digest": Digest::of(&manifest).to_string(), "size": manifest.len(), "platform": platform("arm64")},
    ]});
    let index = index.to_string().into_bytes();
    Image {
        index: Digest::of(&index),
        manifest: Digest::of(&manifest),
        config: Digest::of(&config),
        layer: Digest::of(&layer),
        plain,
        parts: [index, manifest, config, layer]
            .into_iter()
            .map(|part| (Digest::of(&part).to_string(), part))
            .collect(),
    }
}

impl Image {
    /// What an honest registry answers.
    pub fn answer(&self, request: &Request) -> Vec<u8> {
        let last = request.path.rsplit('/').next().unwrap();
        let index = self.index.to_string();
        let digest = if last == "v1" { &index } else { last };
        let Some(part) = self.parts.get(digest) else {
            return response("404 Not Found", b"");
        };
        let range = request.headers.split_once("range: bytes=");
        match range.and_then(|(_, rest)| rest.split_once('-')) {
            Some((from, _)) => response("206 Partial Content", &part[from.parse().unwrap()..]),
            None => response("200 OK", part),
        }
    }
}
~~~

<!-- file: runbox/tests/pull.rs -->
~~~rust
//! Pulls from a registry that does its job, and from others that don't.

mod common;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
use std::thread;

use common::registry::{Request, image, response, serve};
use runbox::store::{Image, Store, remove_tree};
use runbox::unpack::Most;

const MOST: Most = Most {
    bytes: 1 << 20,
    entries: 1000,
};

fn new_store(name: &str) -> PathBuf {
    let path = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("store-{name}"));
    remove_tree(&path).unwrap();
    path
}

fn pull(store: &Path, name: &str) -> Result<Image, String> {
    let store = Store::open(store, MOST).unwrap();
    store
        .pull(&name.parse()?, |_| {})
        .map_err(|e| e.to_string())
}

/// Everything in the store that has its final name.
fn finished(store: &Path) -> Vec<String> {
    let mut names = Vec::new();
    for directory in ["blobs", "layers"] {
        for entry in fs::read_dir(store.join(directory)).unwrap() {
            names.push(entry.unwrap().file_name().into_string().unwrap());
        }
    }
    names.retain(|name| !name.ends_with(".part"));
    names
}

#[test]
fn an_image_arrives() {
    let image = image(|_, _| {});
    let ours = image.clone();
    let (address, _) = serve(move |r| ours.answer(r));
    let store = new_store("arrives");
    let pulled = pull(&store, &format!("{address}/app:v1")).unwrap();
    assert_eq!(pulled.digest, image.index);
    assert_eq!(pulled.config.env, ["GREETING=hi"]);
    let here = include_str!("common/mod.rs");
    assert_eq!(
        fs::read_to_string(pulled.layers[0].join("hello")).unwrap(),
        here
    );
    assert_eq!(
        fs::metadata(&store).unwrap().permissions().mode() & 0o777,
        0o700
    );
}

#[test]
fn a_digest_needs_no_registry_once_the_image_is_here() {
    let image = image(|_, _| {});
    let ours = image.clone();
    let (address, log) = serve(move |r| ours.answer(r));
    let store = new_store("offline");
    let name = format!("{address}/app@{}", image.index);
    pull(&store, &name).unwrap();
    let asked = log.lock().unwrap().len();
    pull(&store, &name).unwrap();
    assert_eq!(log.lock().unwrap().len(), asked, "it asked again");
}

#[test]
fn the_token_goes_to_the_registry_and_nowhere_else() {
    let image = image(|_, _| {});
    let ours = image.clone();
    let (warehouse, seen_there) = serve(move |r| ours.answer(r));
    let (guard, seen_by_guard) =
        serve(|_| response("200 OK", br#"{"token": "abc", "access_token": "abc"}"#));
    let (address, _) = serve(move |r: &Request| {
        if !r.headers.contains("authorization: bearer abc") {
            let realm = format!(r#"Bearer realm="http://{guard}/token",service="s p""#);
            return response(
                &format!("401 Unauthorized\r\nWWW-Authenticate: {realm}"),
                b"",
            );
        }
        if r.path.contains("/blobs/") {
            let there = format!("http://localhost:{}{}", warehouse.port(), r.path);
            return response(&format!("307 Temporary Redirect\r\nLocation: {there}"), b"");
        }
        image.answer(r)
    });
    pull(&new_store("token"), &format!("{address}/ada/app:v1")).unwrap();
    let asked = seen_by_guard.lock().unwrap();
    assert_eq!(asked.len(), 1, "one token is enough");
    let path = asked[0].path.replace("%3A", ":").replace("%2F", "/");
    assert!(path.contains("scope=repository:ada/app:pull"), "{path}");
    assert!(
        path.contains("service=s%20p") || path.contains("service=s+p"),
        "{path}"
    );
    let seen_there = seen_there.lock().unwrap();
    assert_eq!(seen_there.len(), 2, "the config and the layer");
    assert!(
        seen_there
            .iter()
            .all(|r| !r.headers.contains("authorization"))
    );
}

#[test]
fn wrong_bytes_are_refused() {
    let image = image(|_, _| {});
    for (name, part) in [
        ("manifest", &image.manifest),
        ("config", &image.config),
        ("layer", &image.layer),
    ] {
        let mut bad = image.clone();
        let bytes = bad.parts.get_mut(&part.to_string()).unwrap();
        let middle = bytes.len() / 2;
        bytes[middle] ^= 1;
        let (address, log) = serve(move |r| bad.answer(r));
        let store = new_store(&format!("wrong-{name}"));
        let error = pull(&store, &format!("{address}/app:v1")).unwrap_err();
        assert!(
            error.contains(&format!("wanted {part}, got")),
            "{name}: {error}"
        );
        assert!(
            !finished(&store).contains(&part.hex().into()),
            "{name} was kept"
        );
        let asked = log
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.path.ends_with(part.hex()))
            .count();
        assert_eq!(asked, 1, "{name}: asking again won't help");
        // Nothing wrong may be left behind to spoil the next try.
        let good = image.clone();
        let (address, _) = serve(move |r| good.answer(r));
        pull(&store, &format!("{address}/app:v1")).unwrap();
    }
}

/// Sends only the first half of the layer, the first time.
fn interrupted(name: &str, knows_ranges: bool) -> Vec<Request> {
    let image = image(|_, _| {});
    let layer = image.layer.to_string();
    let (path, times) = (layer.clone(), AtomicU32::new(0));
    let (address, log) = serve(move |r| {
        let mut request = r.clone();
        if !knows_ranges {
            request.headers.clear();
        }
        let mut answer = image.answer(&request);
        if r.path.ends_with(&path) && times.fetch_add(1, SeqCst) == 0 {
            answer.truncate(answer.len() - image.parts[&path].len() / 2);
        }
        answer
    });
    pull(&new_store(name), &format!("{address}/app:v1")).unwrap();
    let log = log.lock().unwrap();
    log.iter()
        .filter(|r| r.path.ends_with(&layer))
        .cloned()
        .collect()
}

#[test]
fn an_interrupted_download_goes_on() {
    let asked = interrupted("goes-on", true);
    assert_eq!(asked.len(), 2);
    assert!(!asked[0].headers.contains("range:"));
    assert!(asked[1].headers.contains("range: bytes="));
}

#[test]
fn or_starts_again_if_it_must() {
    assert_eq!(interrupted("again", false).len(), 2);
}

#[test]
fn no_more_is_read_than_was_promised() {
    let image = image(|_, _| {});
    let layer = image.layer.to_string();
    let promised = image.parts[&layer].len();
    let (address, _) = serve(move |r| {
        if r.path.ends_with(&layer) {
            return response("200 OK", &vec![7; 64 << 20]);
        }
        image.answer(r)
    });
    let error = pull(&new_store("endless"), &format!("{address}/app:v1")).unwrap_err();
    let expected = format!("it sent {} bytes instead of {promised}", promised + 1);
    assert!(error.contains(&expected), "{error}");
}

#[test]
fn a_manifest_has_a_limit_too() {
    let (address, _) = serve(|_| response("200 OK", &vec![b' '; 64 << 20]));
    let error = pull(&new_store("long"), &format!("{address}/app:v1")).unwrap_err();
    assert!(error.contains("limit"), "{error}");
}

#[test]
fn what_we_cannot_use_is_refused() {
    let refused = |name: &str, image: common::registry::Image, tag: &str| {
        let (address, log) = serve(move |r| image.answer(r));
        let error = pull(&new_store(name), &format!("{address}/app:{tag}")).unwrap_err();
        (error, log.lock().unwrap().len())
    };
    let (error, asked) = refused("no-tag", image(|_, _| {}), "v9");
    assert!(
        error.contains("404") && asked == 1,
        "{error}, asked {asked} times"
    );
    let zstd = image(|m, _| {
        m["layers"][0]["mediaType"] = "application/vnd.oci.image.layer.v1.tar+zstd".into()
    });
    let (error, _) = refused("zstd", zstd, "v1");
    assert!(error.contains("tar+zstd"), "{error}");
    let path = image(|m, _| m["layers"][0]["digest"] = "sha256:../../../victim".into());
    let (error, _) = refused("path", path, "v1");
    assert!(error.contains("not a sha256 digest"), "{error}");
    let huge = image(|m, _| m["layers"][0]["size"] = (1u64 << 40).into());
    let (error, _) = refused("huge", huge, "v1");
    assert!(error.contains("too much"), "{error}");
    let missing = image(|m, _| m["layers"] = serde_json::json!([]));
    let (error, _) = refused("missing", missing, "v1");
    assert!(error.contains("more layers"), "{error}");
}

#[test]
fn a_layer_must_be_what_the_config_says() {
    let other = runbox::digest::Digest::of(b"another layer");
    let id = other.to_string();
    let image = image(move |_, c| c["rootfs"]["diff_ids"][0] = id.clone().into());
    let plain = image.plain.clone();
    let (address, _) = serve(move |r| image.answer(r));
    let store = new_store("other-layer");
    let error = pull(&store, &format!("{address}/app:v1")).unwrap_err();
    assert_eq!(error, format!("wanted {other}, got {plain}"));
    assert!(!finished(&store).contains(&other.hex().into()));
}

#[test]
fn two_pulls_at_once_share_the_work() {
    let image = image(|_, _| {});
    let layer = image.layer.to_string();
    let (address, log) = serve(move |r| image.answer(r));
    let store = new_store("two");
    thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| pull(&store, &format!("{address}/app:v1")).unwrap());
        }
    });
    let log = log.lock().unwrap();
    assert_eq!(log.iter().filter(|r| r.path.ends_with(&layer)).count(), 1);
}
~~~

~~~bash
cargo test --manifest-path runbox/Cargo.toml --lib --test pull
~~~

<!-- run: cargo fmt --manifest-path runbox/Cargo.toml --check && cargo clippy --quiet --manifest-path runbox/Cargo.toml --all-targets -- -D warnings && lab/scope.sh cargo test --manifest-path runbox/Cargo.toml -->

A web server is a loop that reads some lines and writes some bytes. Because ours is so simple, a test can make it do anything: send half a layer, 64 MB instead of 800 bytes, or a redirect to somewhere else.

Look at the end of `wrong_bytes_are_refused`. After each failure, it pulls again from an honest registry, *into the same store*. That a program says no is only half of it. The other half is that it still works afterwards.

## Break it

**Spoil a download.** Cut the layer's file short, as if the connection had broken, and change one byte in the first part. Use your own digest again:

~~~bash
image=alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
blob=~/.local/share/runbox/blobs/$(jq -r '.layers[0].digest[7:]' /tmp/l05/manifest.json)
chmod -R u+rwX $ROOT; rm -rf $ROOT
mv $blob $blob.part; truncate -s 1000000 $blob.part
printf X | dd of=$blob.part bs=1 seek=5000 conv=notrunc status=none
wc -c < $blob.part; $rb pull $image; echo "exit $?"
~~~

~~~text
1000000
sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
layer fdc5834cb53a, 3794375 bytes
rb: alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f: blob 710f3da1112f: wanted sha256:710f3da1112f360bed5d2908205aeee86b9d04ecd471354cf7049a2f0bdb5c72, got sha256:89d74e7de9945bb5e2c87ac67536c016a18c37eef2dc8794233a6cb949d4b363
exit 1
~~~

How can you tell from this that it really went on from your million bytes, and didn't start again?

<details>
<summary>Answer</summary>

Had it started again, the digest would have been right. The wrong byte can only have come from the part on the disk.

</details>

Pull once more:

~~~bash
ls ~/.local/share/runbox/blobs | grep -c part; $rb pull $image; echo "exit $?"
~~~

~~~text
0
sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
layer fdc5834cb53a, 3794375 bytes
/home/you/.local/share/runbox/layers/fdc5834cb53a4bde074c41b5baf85f9d5cece29df379fecafea8c396ba8c29d9
exit 0
~~~

Now find the line in `download` that deletes the part, take it out, and do both again. How often do you have to pull until it works?

**Change what can't change.** The store's promise is that a name stands for certain contents. Keep it for a minute:

~~~bash
lab/scope.sh $rb run $ROOT /bin/sh -c 'echo surprise > /etc/motd'
lab/scope.sh $rb run $ROOT /bin/cat /etc/motd
~~~

~~~text
surprise
~~~

Two containers, and the second one sees what the first one wrote. Worse, the directory is still called `fdc5…`, and that's now a lie. Every image that uses this layer has the surprise in it from now on. Remove the layer, so that the next pull unpacks it again:

~~~bash
chmod -R u+rwX $ROOT; rm -rf $ROOT /tmp/l05; $rb pull $image
~~~

## What it can't do yet

- **It doesn't know who made the image.** A digest says that you got what you asked for. If you asked for something bad, you got exactly that. Signatures answer the other question.
- **It has no password**, so it can only pull what's public. It also shares Docker Hub's limit for visitors without an account, which counts by address. In an office, that's everybody together.
- **It can't unpack `zstd` layers**, and says so.
- **It never throws anything away.** Real stores need a garbage collector that knows which images are still in use.
- **An image with several layers** gives you several directories, and none of them is the whole file system. Lesson 06 stacks them, and keeps the containers from writing into them.

## Check it

- 51 tests pass, and `pull.rs` has eleven of them. They don't need the network.
- You've started a container from an image that you pulled yourself.
- You can say what a tag promises, what a digest promises, and what neither of them does.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `401 Unauthorized` for an image that you typed yourself | Docker Hub says this for images that don't exist, too. Check the name |
| `429 Too Many Requests` | The limit for visitors. Wait, or use a digest that's already in the store |
| `wanted sha256:…, got sha256:…` once, and then it works | A bad connection, or a spoiled part. It's gone now |
| The same, every time, with another digest each time | Something between you and the registry changes the contents |
| `there's no image for linux/arm64` | The image's maker didn't build one for your machine |
| The build stops in `aws-lc-sys` | It compiles C code. Install a C compiler (`sudo apt install build-essential`) |
| `rb pull` waits without a word | Another `rb pull` is at work in the same store |

Next: [Stack the layers](06-stack-the-layers.md).

Read more: the [OCI distribution specification](https://github.com/opencontainers/distribution-spec/blob/main/spec.md), which is short, and the [image specification](https://github.com/opencontainers/image-spec/blob/main/manifest.md) for the documents.
