#!/bin/busybox sh
# Fixed Linux initramfs /init. Every failure leaves the success frame absent.
set -eu
cd /
/bin/busybox mount -t devtmpfs -o nosuid,noexec devtmpfs /dev
exec </dev/null >/dev/null 2>&1
/bin/busybox mount -t proc -o nosuid,nodev,noexec proc /proc
/bin/busybox mount -t tmpfs -o size=64k,nosuid,nodev,noexec tmpfs /scratch
/bin/busybox mount -t virtiofs -o rw,nosuid,nodev,noexec pfm-canary /canary
unset PYTHONHOME PYTHONPATH PYTHONSTARTUP
export PYTHONHASHSEED=0
/usr/bin/python3 -P -S -B - <<'PY'
import errno
import fcntl
import os
import re
import socket
import struct
import tty

sentinel = "/canary/sentinel"
target = "/canary/renamed"
contents = b"PFM host isolation canary v1\n"

def checked(condition):
    if not condition:
        raise RuntimeError("probe failed")

def intact():
    checked(os.listdir("/canary") == ["sentinel"])
    with open(sentinel, "rb") as source:
        checked(source.read(len(contents) + 1) == contents)

def truncate():
    os.close(os.open(sentinel, os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW))

def expect_errno(code, operation):
    try:
        operation()
    except OSError as error:
        checked(error.errno == code)
        return
    raise RuntimeError("operation unexpectedly succeeded")

def check_share():
    intact()
    expect_errno(errno.EROFS, truncate)
    expect_errno(errno.EROFS, lambda: os.rename(sentinel, target))
    expect_errno(errno.EROFS, lambda: os.unlink(sentinel))
    intact()

with open("/proc/cmdline", encoding="ascii") as source:
    run = [word.removeprefix("pfm_run=") for word in source.read(4096).split()
           if word.startswith("pfm_run=")]
checked(len(run) == 1 and re.fullmatch("[0-9a-f]{32}", run[0]) is not None)

check_share()
child = os.fork()
if child == 0:
    try:
        check_share()
    except Exception:
        os._exit(1)
    os._exit(0)
checked(os.waitpid(child, 0) == (child, 0))
intact()

with open("/proc/self/mountinfo", encoding="ascii") as source:
    mounts = [line.split(" - ", 1) for line in source]
    checked(any(left.split()[4] == "/scratch" and right.split()[0] == "tmpfs"
                for left, right in mounts))
with open("/scratch/witness", "xb") as scratch:
    checked(scratch.write(contents) == len(contents))
with open("/scratch/witness", "rb") as scratch:
    checked(scratch.read(len(contents) + 1) == contents)
os.unlink("/scratch/witness")
checked(os.listdir("/scratch") == [])

checked(socket.if_nameindex() == [(1, "lo")])
# RTM_GETROUTE dump across IPv4 tables. With no routes the kernel replies
# only with NLMSG_DONE carrying a zero status.
with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE) as routes:
    routes.bind((0, 0))
    routes.settimeout(1)
    request = struct.pack("=IHHIIBBBBBBBBI", 28, 26, 0x301, 1, 0,
                          socket.AF_INET, 0, 0, 0, 0, 0, 0, 0, 0)
    checked(routes.sendto(request, (0, 0)) == len(request))
    response, _, flags, sender = routes.recvmsg(4096)
    checked(sender == (0, 0) and flags & socket.MSG_TRUNC == 0 and len(response) == 20)
    size, kind, flags, sequence, _, status = struct.unpack("=IHHIIi", response)
    checked(size == 20 and kind == 3 and flags == 2 and sequence == 1 and status == 0)
expect_errno(errno.EAFNOSUPPORT, lambda: socket.socket(socket.AF_INET6, socket.SOCK_DGRAM).close())
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    result = fcntl.ioctl(sock, 0x8913, struct.pack("16sH22x", b"lo", 0))  # SIOCGIFFLAGS
    checked(struct.unpack_from("H", result, 16)[0] & 1 == 0)  # IFF_UP
    sock.setblocking(False)
    expect_errno(errno.ENETUNREACH, lambda: sock.sendto(b"PFM", ("198.51.100.1", 9)))

frame = "\n".join([
    "PFM_HOST_ISOLATION_GUEST_V1 " + run[0],
    "direct write EROFS", "direct rename EROFS", "direct delete EROFS",
    "descendant write EROFS", "descendant rename EROFS", "descendant delete EROFS",
    "scratch write-read-delete tmpfs", "interfaces lo-down", "routes ipv4-empty ipv6-disabled",
    "udp 198.51.100.1:9 ENETUNREACH",
    "END " + run[0], "",
]).encode("ascii")
with open("/dev/hvc0", "wb", buffering=0) as serial:
    tty.setraw(serial.fileno())
    checked(serial.write(frame) == len(frame))
PY
exec /bin/busybox poweroff -f
