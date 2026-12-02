# =============================================================================
# scripts/tutorial/demo-server/Dockerfile — a throwaway "server" for the
# tutorial videos: Ubuntu 24.04 with systemd as PID 1, so Behemoth's own
# install.sh installs everything for real (Node.js, MongoDB, nginx, ufw,
# systemd units, the root helpers) exactly as on a real server.
# Run it --privileged (systemd + ufw need it) — on a developer machine only.
# Base: ubuntu:noble-20261110, pinned by digest (pushed 2026-11-16).
# =============================================================================
FROM ubuntu:noble-20261110@sha256:73b999393d07f2bf65a40373778a44dc9a6d54ad7718d29247d8ff9413c4d6a8
ENV DEBIAN_FRONTEND=noninteractive container=docker
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus iproute2 sudo ca-certificates curl git gnupg less nano \
 && rm -rf /var/lib/apt/lists/* \
 # No units that make no sense in a container.
 && systemctl mask systemd-udevd.service systemd-udevd-kernel.socket systemd-udevd-control.socket systemd-modules-load.service sys-kernel-config.mount sys-kernel-debug.mount sys-kernel-tracing.mount getty.target console-getty.service
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
