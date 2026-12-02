# Docker — the Vessels app

**Vessels** manages Docker on your server: containers (start, stop, live
logs, CPU and memory, run a command), compose stacks, images, volumes and
networks. It's off until you switch it on in the **App Store**, and Docker
must be installed.

## Why it's safe

Being in the `docker` group is the same as being root: anyone who can talk to
Docker can start a container that mounts `/` and changes anything. So
Behemoth's user is **never** in that group. A small root **Docker helper**
(`docker-helper/`) talks to Docker and passes on a **checked subset** of its
API, on its own Unix socket.

- Unknown container settings are refused, never passed on.
- **Risky** containers need the **server code**: privileged mode, the host's
  network / PID / IPC / user namespace, extra capabilities, devices, security
  options, GPUs, and any bind mount of a host folder (named volumes are fine).
- Some host folders are refused even with the code: `/`, `/etc`, `/root`,
  `/boot`, `/proc`, `/sys`, `/dev` and the Docker socket itself.
- Running a command inside a container always needs the server code.
- A container's environment values are never shown (they can be secrets).
- Every change is in the audit log.

| Who | Can |
| --- | --- |
| Anyone signed in | See containers, images, volumes, networks, logs |
| Admins | Start, stop, restart, pull |
| Admins + a fresh 2FA code | Create or remove containers and images |
| + the server code | Anything risky (above) |

## Compose stacks

A `compose.yaml` in a site's folder shows up as a **stack**: up, down, pull,
restart and logs. "Up" and "restart" with anything risky in the file need
the server code — checked again every time, because the file can change.

## Other servers

On a server with the Go agent, pick that server in Vessels and allow it
with that agent's code (admins; it can be taken away again). Every call then goes through that agent,
with the same rules (`agent-go/docker_rules.go`, tested to match the
JavaScript ones).

## Tie-ins

- **Sites:** a site's process can be a container.
- **Uptime:** monitor a container.
- **Updates:** a newer image in the registry for the tag a container uses.
- **Backups:** back up Docker volumes.
