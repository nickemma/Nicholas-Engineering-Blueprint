# Free up disk space

> 15 minutes · Whenever your disk gets full, and after each part

The labs download images, build programs many times and keep caches. That's normal, and none of it is needed for ever. After the whole route, 50 GB is easily reached. This page shows where it is, what you can delete, and what you shouldn't.

**Look first, delete second.** Every command in the next part only looks.

## Where is it?

~~~bash
df -h ~                     # how much is free
docker system df            # images, containers, volumes, build cache
docker ps -a                # containers, also the ones that have stopped
docker volume ls            # data that containers left behind
kind get clusters           # Kubernetes clusters from the labs, if you've installed kind
du -sh "$(go env GOCACHE)" "$(go env GOMODCACHE)" ~/.cargo/registry ~/.cache/uv ~/.npm 2>/dev/null
find ~ -type d -name target -prune -exec du -sh {} + 2>/dev/null | sort -rh | head
~~~

The last line finds the folders in which Cargo builds. On the computer where this was written, the caches held this after about a year of work on the lessons:

| What | Where | Size there |
|---|---|---|
| Python packages | `~/.cache/uv` | 11 GB |
| Go modules | `go env GOMODCACHE` | 10 GB |
| npm packages | `~/.npm` | 9 GB |
| Go's build cache | `go env GOCACHE` | 7 GB |
| Docker images | Docker | 27 GB |
| Docker volumes | Docker | 10 GB |

## What can go?

| What | Command | What it costs you |
|---|---|---|
| Rust builds of a finished lab | `cargo clean` in its folder | The next build starts from nothing |
| Go's build cache | `go clean -cache` | The next build is slow, once |
| Python packages that no project uses any more | `uv cache prune` | Little |
| A cluster of a lab | `kind delete cluster --name NAME` | The cluster, with everything in it |
| A container of a lab | `docker rm -f -v NAME` | The container, and the data in its unnamed volumes |
| Docker's build cache | `docker builder prune` | The next image is built from the beginning |
| One image | `docker image rm NAME` | You download it again |
| Go modules, npm packages | `go clean -modcache`, `npm cache clean --force` | **You download everything again.** With slow internet, leave them |

Containers of the lessons mostly have a name that begins with `lab-`, `blueprint-`, `security-`, `tenant-`, `keys-` or `switchyard-`. If you don't know a name, look before you delete:

~~~bash
docker inspect NAME --format '{{.Config.Image}}  {{.Created}}  {{range .Mounts}}{{.Name}} {{.Destination}}  {{end}}'
~~~

## What shouldn't go?

- **Volumes, unless you know whose they are.** An image can be downloaded again, and a volume can't. It may be the database of another project of yours.
- **`docker system prune --volumes` and `docker volume prune -a`.** They're in every list of tips, and they don't know the difference between a lab and your work. Delete by name.
- **Your own repository, with your gates, notes and results.** That's what you'll show to others. Push it before you clean up.

## On Windows with WSL

WSL keeps your whole Linux in one file on `C:`. That file grows when you need more space, and **it doesn't shrink when you delete something**. The free space inside is used again, so this only matters if `C:` itself is full.

To give it back, first delete inside Linux. Then close everything that uses WSL and open PowerShell as administrator:

~~~powershell
wsl --shutdown
Get-ChildItem "$env:LOCALAPPDATA" -Recurse -Filter ext4.vhdx -ErrorAction SilentlyContinue | Select-Object FullName, @{n='GB';e={[int]($_.Length/1GB)}}
diskpart
~~~

In `diskpart`, with the path that you've just seen:

~~~text
select vdisk file="C:\...\ext4.vhdx"
attach vdisk readonly
compact vdisk
detach vdisk
exit
~~~

Have a copy of what matters somewhere else before you do this, for example pushed to GitHub. On the author's computer, the file once went from 395 to 168 GB.
