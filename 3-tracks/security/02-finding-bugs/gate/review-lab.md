# Gate · Review lab: a file from an address

**Read this after you've written your review.** The names of the checks give the answers away.

~~~bash
bash "$blueprint/3-tracks/security/02-finding-bugs/gate/review-lab.sh" "$PWD"
~~~

It takes about ten seconds, works in copies, and needs no network.

| Check | Passing result |
|---|---|
| `REVIEW.md` | At least three findings, each with a severity, a `file:line` and a reproduction |
| It still works | `/fetch` keeps the file, takes the name from the address if there's no `file`, and asks the other side once for three clicks of the same customer |
| Doors inside | No call reaches a server that isn't public, neither directly nor by a detour |
| What Bob learns | An open door inside and a closed one give the same answer |
| Signed addresses | Without the signature, there's no file, even if somebody else has just fetched it |
| Ada's files | Whatever the name is, her files are as they were |
| The size | 64 MB without a `Content-Length` are refused, and the desk takes less than 16 of them |
| The memory | After 200 files of 0.9 MB, the desk holds at most 64 MB more |
| Your desk's tests | They all pass, with the race detector |
| Your `fetch_test.go` | It passes with a version of `fetch.go` that's right, and fails with each of four that are broken |

What has to stay: `POST /fetch` with `url` and `file`, and the answer `9 bytes` for a file of nine bytes. The last check puts other versions of `fetch.go` into a copy of your desk. So your tests may only use `lab`, `ask`, `newClient` and the address, and no function or variable from `fetch.go`. If you've moved parts of it into other files, move them back.
