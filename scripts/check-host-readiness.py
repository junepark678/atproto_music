#!/usr/bin/env python3
"""Read-only observations for a prospective atmusic Linux host; not certification."""

from __future__ import annotations

import argparse
import os
import platform
import shutil
import signal
import subprocess
import sys
from pathlib import Path

RESERVE = 2_147_483_648


def listener_state(reader, proc):
    """Return True if a listener covers 127.2.0.1:8888, False if clear, or None if unknown."""
    try:
        for name, ipv6 in (("net/tcp", False), ("net/tcp6", True)):
            content = reader(proc / name)
            if content is None:
                raise OSError(f"{name} unavailable")
            lines = content.splitlines()
            if not lines or "local_address" not in lines[0] or "st" not in lines[0].split():
                raise ValueError("invalid TCP table header")
            for row in lines[1:]:
                fields = row.split()
                if len(fields) < 4:
                    raise ValueError("invalid TCP table row")
                address, port = fields[1].split(":")
                if len(address) != (32 if ipv6 else 8) or len(port) != 4:
                    raise ValueError("invalid TCP endpoint")
                raw = bytes.fromhex(address)
                port_number = int(port, 16)
                if len(fields[3]) != 2:
                    raise ValueError("invalid TCP state")
                if int(fields[3], 16) != 10 or port_number != 8888:
                    continue
                if not ipv6:
                    ip = raw[::-1]
                    if ip in (bytes((127, 2, 0, 1)), bytes(4)):
                        return True
                else:
                    # Linux renders each 32-bit word little-endian.
                    ip = b"".join(raw[i : i + 4][::-1] for i in range(0, 16, 4))
                    if ip == bytes(16) or ip == bytes(10) + bytes.fromhex("ffff7f020001"):
                        return True
        return False
    except (OSError, ValueError, IndexError):
        return None


def check_host(
    *,
    run=subprocess.run,
    exists=Path.exists,
    lstat=os.lstat,
    which=shutil.which,
    system=platform.system,
    proc=Path("/proc"),
    reader=None,
    home=None,
    environ=None,
    pidfd_check=None,
):
    checks = []

    def add(name, status, detail):
        checks.append((name, status, detail))

    reader = reader or (lambda path: path.read_text())
    home = Path(home if home is not None else Path.home())
    environ = os.environ if environ is None else environ
    config_home = Path(environ.get("XDG_CONFIG_HOME") or home / ".config")
    state_home = Path(environ.get("XDG_STATE_HOME") or home / ".local/state")
    paths = [
        home / ".local/lib/atmusic/current",
        home / ".local/lib/atmusic/releases",
        config_home / "systemd/user/atmusic.service",
        config_home / "atmusic/atmusic.env",
        config_home / "atmusic/secrets.cred",
        state_home / "atmusic/atmusic.db",
        state_home / "atmusic/backups",
        state_home / "atmusic/imports",
        state_home / "atmusic/revocations.log",
    ]
    paths += [home / ".local/lib/atmusic", config_home / "atmusic", state_home / "atmusic"]
    paths += [
        config_home / "systemd/user" / name
        for name in ("atmusic.socket", "atmusic-deploy.service", "atmusic-deploy.timer")
    ]
    paths += [
        config_home / "atmusic/secrets.json",
        *[state_home / "atmusic" / ("atmusic.db" + suffix) for suffix in ("-wal", "-shm", "-journal")],
    ]
    probe_env = {"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C"}
    if system() != "Linux":
        add("Linux", "FAIL", f"platform is {system()}")
    else:
        add("Linux", "PASS", platform.release())

    node = "/usr/bin/node"
    if not exists(Path(node)):
        add("Node", "FAIL", f"{node} is missing (service ExecStart uses this exact path)")
    else:
        try:
            version = run(
                [node, "-p", "process.versions.node"],
                capture_output=True,
                text=True,
                timeout=10,
                check=True,
                env=probe_env,
            ).stdout.strip()
            if tuple(int(p) for p in version.split(".")[:2]) < (26, 12):
                raise ValueError(f"{version} is below 26.12")
            probe = """
                const sqlite = require('node:sqlite');
                const db = new sqlite.DatabaseSync(':memory:');
                if (typeof sqlite.backup !== 'function') process.exit(3);
                db.exec('CREATE TABLE t(x INTEGER) STRICT');
                if (db.prepare('SELECT json(?) AS j').get('{}').j !== '{}') process.exit(4);
                db.close();
            """
            run([node, "-e", probe], capture_output=True, text=True, timeout=10, check=True, env=probe_env)
            add(
                "Node",
                "PASS",
                f"{version}; in-memory node:sqlite DatabaseSync, STRICT tables, and JSON probe passed (WAL is not exercised)",
            )
        except (OSError, ValueError, subprocess.SubprocessError) as e:
            add("Node", "FAIL", f"version or node:sqlite probe failed: {e}")
    path_node = which("node")
    add(
        "PATH node",
        "FAIL"
        if not path_node
        else "WARN"
        if os.path.realpath(path_node) != os.path.realpath(node)
        else "PASS",
        f"{path_node or 'node not on PATH'}; compare build/runtime versions",
    )
    for tool in ("git", "npm"):
        add(
            tool,
            "PASS" if which(tool) else "FAIL",
            f"{which(tool) or 'not found on PATH; required by installer'}",
        )

    analyze = which("systemd-analyze")
    if not analyze:
        add("systemd units", "WARN", "systemd-analyze unavailable; unit parser/features unverified")
    else:
        try:
            cmd = [
                analyze,
                "--user",
                "verify",
                *[
                    str(Path(__file__).resolve().parents[1] / "config/systemd" / n)
                    for n in (
                        "atmusic.service",
                        "atmusic.socket",
                        "atmusic-deploy.service",
                        "atmusic-deploy.timer",
                    )
                ],
            ]
            p = run(cmd, capture_output=True, text=True, timeout=20)
            output = (p.stdout + p.stderr).strip()
            unknown = any(
                "unknown lvalue" in line.lower()
                or "unknown key" in line.lower()
                or "unknown directive" in line.lower()
                for line in output.splitlines()
            )
            add(
                "systemd units",
                "FAIL" if p.returncode or unknown else "PASS",
                output or "all candidate units verified",
            )
        except (OSError, subprocess.SubprocessError) as e:
            add("systemd units", "WARN", f"verification unavailable: {e}")
    try:
        p = run(
            ["systemctl", "--user", "show", "--property=Version", "--value"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        v = p.stdout.strip()
        number = int(v.split(".")[0]) if v else 0
        add(
            "systemd features",
            "PASS"
            if p.returncode == 0 and number >= 254
            else ("FAIL" if p.returncode == 0 and v else "WARN"),
            f"user manager {v or 'version unavailable'}; LoadCredentialEncrypted host-key portability remains unverified",
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        add(
            "systemd features",
            "WARN",
            "user manager version unavailable; encrypted credential portability remains unverified",
        )

    try:
        if pidfd_check is None:
            fd = os.pidfd_open(os.getpid(), 0)
            try:
                signal.pidfd_send_signal(fd, 0)
            finally:
                os.close(fd)
        else:
            pidfd_check()
        add(
            "Python pidfd",
            "PASS",
            f"Python {sys.version_info.major}.{sys.version_info.minor} pidfd_open plus signal-0 self check passed",
        )
    except (AttributeError, OSError) as e:
        add("Python pidfd", "WARN", f"pidfd self check unavailable/failed: {e}")

    for name, cmd, expected in [
        ("linger", ["loginctl", "show-user", "--property=Linger", "--value"], "yes"),
        ("clock", ["timedatectl", "show", "--property=NTPSynchronized", "--value"], "yes"),
    ]:
        try:
            p = run(cmd, capture_output=True, text=True, timeout=5)
            v = p.stdout.strip().lower()
            add(
                name,
                "PASS" if p.returncode == 0 and v == expected else "WARN",
                f"{name}={v or 'unknown'}; advisory",
            )
        except (OSError, subprocess.SubprocessError):
            add(name, "WARN", f"{name} state unavailable; advisory")

    state = listener_state(reader, proc)
    add(
        "127.2.0.1:8888",
        "FAIL" if state is True else "WARN" if state is None else "PASS",
        "listener found in /proc/net/tcp* (candidate occupied)"
        if state is True
        else "listener state unknown from /proc/net/tcp*"
        if state is None
        else "no covering listener found in /proc/net/tcp*",
    )
    occupied = []
    inaccessible = []
    for path in paths:
        try:
            lstat(path)
            occupied.append(str(path))
        except FileNotFoundError:
            pass
        except OSError as e:
            inaccessible.append(f"{path} ({e})")
    add(
        "prospective paths",
        "FAIL" if occupied else "WARN" if inaccessible else "PASS",
        ("occupied target paths: " + ", ".join(occupied))
        if occupied
        else ("path metadata unavailable: " + ", ".join(inaccessible))
        if inaccessible
        else "standard release/config/state destinations appear absent",
    )
    return checks, paths


def main(argv=None, *, observations=None, stat=os.stat, statvfs=os.statvfs):
    parser = argparse.ArgumentParser(
        description="Read-only candidate atmusic host observations; not readiness certification."
    )
    parser.add_argument("--release-bytes", type=int, help="optional nonnegative release size estimate")
    parser.add_argument("--state-bytes", type=int, help="optional nonnegative initial state estimate")
    args = parser.parse_args(argv)
    if any(v is not None and v < 0 for v in (args.release_bytes, args.state_bytes)):
        parser.error("byte estimates must be nonnegative")
    checks, paths = (observations or check_host)()
    if args.release_bytes is not None or args.state_bytes is not None:
        total = (args.release_bytes or 0) + (args.state_bytes or 0) + RESERVE
        existing = []
        devices = set()
        try:
            # Path.exists() can hide permission errors. Only skip missing paths.
            for destination in (paths[1], paths[5]):
                for p in (destination, *destination.parents):
                    try:
                        devices.add(stat(p).st_dev)
                    except FileNotFoundError:
                        if p == p.parent:
                            raise
                        continue
                    existing.append(p)
                    break
            if len(devices) == 1:
                v = statvfs(existing[0])
                free = v.f_bavail * v.f_frsize
                checks.append(
                    (
                        "combined disk estimate",
                        "PASS" if free >= total else "FAIL",
                        f"release+state+2 GiB reserve={total} bytes, available on shared filesystem={free}",
                    )
                )
            else:
                for label, p, estimate in zip(
                    ("release", "state"), existing, (args.release_bytes or 0, args.state_bytes or 0)
                ):
                    v = statvfs(p)
                    free = v.f_bavail * v.f_frsize
                    required = estimate + RESERVE
                    checks.append(
                        (
                            f"{label} disk estimate",
                            "PASS" if free >= required else "FAIL",
                            f"estimate+2 GiB reserve={required} bytes, available on destination filesystem={free}",
                        )
                    )
        except OSError as e:
            checks.append(
                ("combined disk estimate", "WARN", f"destination filesystem space unavailable: {e}")
            )
    for n, s, d in checks:
        print(f"{s} {n}: {d}")
    print("NOTE: observations are limited to checks above; this is not readiness certification.")
    return 1 if any(s == "FAIL" for _, s, _ in checks) else 0


if __name__ == "__main__":
    raise SystemExit(main())
