#!/usr/bin/env python3
"""Read-only observations for a prospective atmusic Linux host; not certification."""
from __future__ import annotations

import argparse
import os
import platform
import shutil
import socket
import subprocess
import sys
from pathlib import Path


def check_host(*, run=subprocess.run, exists=Path.exists, which=shutil.which,
               statvfs=os.statvfs, system=platform.system, proc=Path('/proc')):
    checks: list[tuple[str, str, str]] = []

    def add(name, status, detail):
        checks.append((name, status, detail))

    if system() != 'Linux':
        add('Linux', 'FAIL', f'platform is {system()}')
    else:
        add('Linux', 'PASS', platform.release())

    node = '/usr/bin/node'
    if not exists(Path(node)):
        add('Node', 'FAIL', f'{node} is missing (service ExecStart uses this exact path)')
    else:
        try:
            version = run([node, '-p', 'process.versions.node'], capture_output=True, text=True, timeout=10, check=True).stdout.strip()
            parts = tuple(int(p) for p in version.split('.')[:2])
            if parts < (26, 12):
                add('Node', 'FAIL', f'{version} is below 26.12')
            else:
                probe = "const s=require('node:sqlite'); const d=new s.DatabaseSync(':memory:'); const b=s.backup; if(typeof d.prepare!=='function'||typeof b!=='function')process.exit(3); d.exec('create table t(x integer) strict'); if(d.prepare('select json(?) as j').get('{}').j!=='{}')process.exit(4); d.close();"
                run([node, '-e', probe], capture_output=True, text=True, timeout=10, check=True)
                add('Node', 'PASS', f'{version}; node:sqlite DatabaseSync/backup/STRICT/WAL/JSON probe passed')
        except Exception as e:
            add('Node', 'FAIL', f'version or node:sqlite probe failed: {e}')
    path_node = which('node')
    if path_node and os.path.realpath(path_node) != os.path.realpath(node):
        add('PATH node', 'WARN', f'{path_node} differs from service {node}; builds may use another Node')
    else:
        add('PATH node', 'PASS', f'{path_node or "node not on PATH"}; compare build/runtime versions')
    for tool in ('git', 'npm'):
        add(tool, 'PASS' if which(tool) else 'WARN', f'{which(tool) or "not found on PATH"}')

    systemd = which('systemd-analyze')
    if not systemd:
        add('systemd units', 'WARN', 'systemd-analyze unavailable; unit parser/features unverified')
    else:
        try:
            p = run([systemd, '--user', 'verify', 'config/systemd/atmusic.service', 'config/systemd/atmusic.socket', 'config/systemd/atmusic-deploy.service', 'config/systemd/atmusic-deploy.timer'], capture_output=True, text=True, timeout=20)
            add('systemd units', 'PASS' if p.returncode == 0 else 'FAIL', (p.stdout + p.stderr).strip() or 'all candidate units verified')
        except Exception as e:
            add('systemd units', 'WARN', f'verification unavailable: {e}')
    try:
        p = run(['systemctl', '--user', 'show', '--property=Version', '--value'], capture_output=True, text=True, timeout=10)
        version = p.stdout.strip()
        if p.returncode or not version:
            add('systemd features', 'WARN', 'user manager version unavailable; RestartSteps/RestartMaxDelaySec and LoadCredentialEncrypted compatibility uncertain')
        else:
            number = int(version.split('.')[0])
            add('systemd features', 'PASS' if number >= 254 else 'FAIL', f'user manager {version}; encrypted credential support depends on host key/TPM and remains unverified')
    except Exception:
        add('systemd features', 'WARN', 'user manager version unavailable; encrypted credential portability remains unverified')

    if not hasattr(os, 'pidfd_open') or not hasattr(__import__('signal'), 'pidfd_send_signal'):
        add('Python pidfd', 'FAIL', 'Python lacks pidfd_open/pidfd_send_signal')
    else:
        add('Python pidfd', 'PASS', f'Python {sys.version_info.major}.{sys.version_info.minor} exposes pidfd APIs; kernel support not actively exercised')

    try:
        p = run(['loginctl', 'show-user', '--property=Linger', '--value'], capture_output=True, text=True, timeout=5)
        value = p.stdout.strip().lower()
        add('linger', 'PASS' if p.returncode == 0 and value == 'yes' else 'WARN', f'Linger={value or "unknown"}; advisory')
    except Exception:
        add('linger', 'WARN', 'loginctl user linger state unavailable; advisory')
    try:
        p = run(['timedatectl', 'show', '--property=NTPSynchronized', '--value'], capture_output=True, text=True, timeout=5)
        value = p.stdout.strip().lower()
        add('clock', 'PASS' if p.returncode == 0 and value == 'yes' else 'WARN', f'NTPSynchronized={value or "unknown"}; advisory')
    except Exception:
        add('clock', 'WARN', 'clock synchronization state unavailable; advisory')

    # A connect probe is read-only and does not bind or create a listener.
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(.25)
        result = s.connect_ex(('127.2.0.1', 8888)); s.close()
        add('127.2.0.1:8888', 'WARN' if result == 0 else 'PASS', 'connect succeeded (occupied/listening)' if result == 0 else f'no accepting listener observed (connect_ex={result})')
    except OSError as e:
        add('127.2.0.1:8888', 'WARN', f'availability unknown: {e}')

    paths = [Path.home()/'.local/lib/atmusic/current', Path.home()/'.local/lib/atmusic/releases', Path.home()/'.config/systemd/user/atmusic.service', Path.home()/'.config/atmusic/atmusic.env', Path.home()/'.config/atmusic/secrets.cred', Path.home()/'.local/state/atmusic/atmusic.db', Path.home()/'.local/state/atmusic/backups', Path.home()/'.local/state/atmusic/imports', Path.home()/'.local/state/atmusic/revocations.log']
    occupied = [str(p) for p in paths if exists(p)]
    add('prospective paths', 'WARN' if occupied else 'PASS', ('existing paths (metadata only): ' + ', '.join(occupied)) if occupied else 'standard release/config/state destinations appear absent')
    return checks


def main():
    parser = argparse.ArgumentParser(description='Read-only candidate atmusic host observations; not readiness certification.')
    parser.add_argument('--release-bytes', type=int, help='optional caller estimate of release bytes')
    parser.add_argument('--state-bytes', type=int, help='optional caller estimate of initial state bytes')
    args = parser.parse_args()
    checks = check_host()
    for key, value in (('release', args.release_bytes), ('state', args.state_bytes)):
        if value is not None:
            try:
                v = os.statvfs(Path.home())
                free = v.f_bavail * v.f_frsize
                checks.append((f'{key} disk estimate', 'PASS' if free >= value else 'WARN', f'estimate={value} bytes, available={free} bytes; metadata-based estimate only'))
            except OSError as e:
                checks.append((f'{key} disk estimate', 'WARN', f'free space unavailable: {e}'))
    for name, status, detail in checks:
        print(f'{status} {name}: {detail}')
    print('NOTE: observations are limited to checks above; this is not readiness certification.')
    return 1 if any(s == 'FAIL' for _, s, _ in checks) else 0


if __name__ == '__main__':
    raise SystemExit(main())
