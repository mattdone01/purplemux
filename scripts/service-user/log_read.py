"""Named log reads: one socket-activated read per name, for an agent user that holds no log group.

Each name is one fixed read. Its argv is in this file and in a root-owned unit, and the caller sends nothing that
reaches it: the read's input is /dev/null. The agent user connects to /run/pmux-log/<name>.sock and reads lines until
the read ends. Each read runs as a fresh dynamic user in the journal's reader group, with no home, no network and no
devices, for at most 20 seconds.

Root runs it with the system interpreter and no site packages:

    /usr/bin/python3 -I -S log_read.py plan    install|undo [--extra board-collect-v2] --agent-group <group>
    /usr/bin/python3 -I -S log_read.py apply   install|undo [--extra ...] --agent-group <group> [--root DIR]
    /usr/bin/python3 -I -S log_read.py plan    reset <name>
    /usr/bin/python3 -I -S log_read.py apply   reset <name> [--root DIR]
    /usr/bin/python3 -I -S log_read.py render  --agent-group <group> --out DIR [--extra ...]

The agent user (no root) runs the probes:

    /usr/bin/python3 -I -S log_read.py probe [--extra ...] [--sock-dir DIR]
    /usr/bin/python3 -I -S log_read.py flood <name> [--sock-dir DIR]

`plan` prints every step and what it reaches; it changes nothing. `apply --root /` runs the steps (root only).
`apply --root DIR` for any other DIR writes the files under DIR and appends each command to DIR/commands.log in place
of running it: the tests use that, and a test never reaches the host's systemd.

The probes:
- `probe`: each listed name returns its header line and the lines of its read; the bytes the probe sends never come
  back (the read ignores its input); the socket directory holds no socket but the listed ones; an unlisted name has
  no socket. Exit 0 when every check holds, 1 otherwise.
- `flood <name>`: connects again and again (each connection closed at once) until a connect is refused. The socket's
  trigger limit (20 reads in 60 s) must refuse a connect by attempt 21. After it, the socket unit is failed and its
  name reads nothing until root runs `apply reset <name>`. Exit 0 when the limit held, 1 otherwise.
"""

from __future__ import annotations

import argparse
import errno
import grp
import os
import re
import secrets
import socket
import subprocess
import sys
from typing import Dict, List, NamedTuple, Optional, Sequence, Tuple

UNIT_DIR = 'etc/systemd/system'
SOCK_DIR = '/run/pmux-log'
PREFIX = 'pmux-log-'
SYSTEMCTL = '/usr/bin/systemctl'
CLEAN_ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C', 'LANG': 'C'}
COMMAND_TIMEOUT_S = 60
READ_TIMEOUT_S = 25
MAX_CONNECTIONS = 2
TRIGGER_INTERVAL_S = 60
TRIGGER_BURST = 20
RUNTIME_MAX_S = 20
NAME_RE = re.compile(r'^[a-z][a-z0-9-]{0,31}$')
GROUP_RE = re.compile(r'^[a-z_][a-z0-9_-]{0,31}$')


class Read(NamedTuple):
    """One named read: the fixed argv, and whether it is installed by default."""

    argv: Tuple[str, ...]
    default: bool


JOURNALCTL = '/usr/bin/journalctl'
COMMON = ('--no-pager', '-o', 'short-iso')

#: The reads that replace the log rights of the `adm` group. Each is a fixed argv; the reviewed list.
READS: Dict[str, Read] = {
    'kernel': Read((JOURNALCTL, '-k', '-b', *COMMON, '-n', '500'), True),
    'oom': Read(
        (JOURNALCTL, '-k', '--since', '-24h', '-g', 'Out of memory|oom-kill|oom_reaper', *COMMON, '-n', '200'), True
    ),
    'docker': Read((JOURNALCTL, '-u', 'docker.service', '--since', '-24h', *COMMON, '-n', '300'), True),
    'board-collect-v2': Read(
        (JOURNALCTL, '-u', 'board-collect-v2.service', '--since', '-24h', *COMMON, '-n', '100'), False
    ),
}


class Refusal(Exception):
    """A step that must not run, with the reason."""


def selected(extra: Sequence[str]) -> List[str]:
    """The default names, plus each extra name asked for; an unknown or repeated extra name refuses."""
    names = [name for name, read in READS.items() if read.default]
    for name in extra:
        if name not in READS:
            raise Refusal(f'unknown name {name!r}: the names are {", ".join(sorted(READS))}')
        if name in names:
            raise Refusal(f'name {name!r} is given twice or is installed by default')
        names.append(name)
    return names


def unit_quote(arg: str) -> str:
    """One argument in a unit's command line: quoted when it holds a space, `%` doubled (no specifier expands)."""
    if '"' in arg or '\\' in arg or '\n' in arg:
        raise Refusal(f'argument {arg!r} holds a character this file does not quote')
    arg = arg.replace('%', '%%')
    return f'"{arg}"' if (' ' in arg or '|' in arg or not arg) else arg


def socket_unit(name: str, group: str) -> str:
    return (
        f'# {PREFIX}{name}.socket: the named log read {name!r} (purplemux scripts/service-user/log_read.py).\n'
        '[Unit]\n'
        f'Description=purplemux named log read: {name}\n'
        '\n'
        '[Socket]\n'
        f'ListenStream={SOCK_DIR}/{name}.sock\n'
        'SocketUser=root\n'
        f'SocketGroup={group}\n'
        'SocketMode=0660\n'
        'DirectoryMode=0755\n'
        'RemoveOnStop=yes\n'
        'Accept=yes\n'
        f'MaxConnections={MAX_CONNECTIONS}\n'
        f'TriggerLimitIntervalSec={TRIGGER_INTERVAL_S}\n'
        f'TriggerLimitBurst={TRIGGER_BURST}\n'
        '\n'
        '[Install]\n'
        'WantedBy=sockets.target\n'
    )


def service_unit(name: str) -> str:
    argv = ' '.join(unit_quote(arg) for arg in READS[name].argv)
    return (
        f'# {PREFIX}{name}@.service: one read of {name!r} per connection. Its argv is fixed; its input is /dev/null.\n'
        '[Unit]\n'
        f'Description=purplemux named log read: {name}\n'
        '\n'
        '[Service]\n'
        'Type=exec\n'
        'DynamicUser=yes\n'
        'SupplementaryGroups=systemd-journal\n'
        f'ExecStartPre=/usr/bin/echo "# pmux-log {name}"\n'
        f'ExecStart=-{argv}\n'
        'StandardInput=null\n'
        'StandardOutput=socket\n'
        'StandardError=journal\n'
        f'RuntimeMaxSec={RUNTIME_MAX_S}\n'
        'ProtectSystem=strict\n'
        'ProtectHome=yes\n'
        'PrivateTmp=yes\n'
        'PrivateNetwork=yes\n'
        'PrivateDevices=yes\n'
        'NoNewPrivileges=yes\n'
        'CapabilityBoundingSet=\n'
        'RestrictAddressFamilies=AF_UNIX\n'
        'MemoryMax=128M\n'
    )


def units(names: Sequence[str], group: str) -> Dict[str, str]:
    """Unit file name -> text, for each name: its socket and its per-connection service template."""
    if not GROUP_RE.match(group):
        raise Refusal(f'agent group {group!r} is not a group name')
    out: Dict[str, str] = {}
    for name in names:
        out[f'{PREFIX}{name}.socket'] = socket_unit(name, group)
        out[f'{PREFIX}{name}@.service'] = service_unit(name)
    return out


class Step(NamedTuple):
    """One step: write a file, remove a file, remove an empty directory, or run a command. `reach` says what it
    changes."""

    kind: str  # write | remove | rmdir | run
    target: str
    text: str
    reach: str


def install_plan(names: Sequence[str], group: str) -> List[Step]:
    steps = [
        Step('write', f'/{UNIT_DIR}/{unit}', text, 'a new root-owned unit file (0644); nothing runs yet')
        for unit, text in units(names, group).items()
    ]
    steps.append(Step('run', f'{SYSTEMCTL} daemon-reload', '', 'systemd reads the new unit files'))
    for name in names:
        steps.append(
            Step(
                'run',
                f'{SYSTEMCTL} enable --now {PREFIX}{name}.socket',
                '',
                f'{SOCK_DIR}/{name}.sock listens (root:{group} 0660); a connection starts one read of {name!r}',
            )
        )
    return steps


def undo_plan(names: Sequence[str]) -> List[Step]:
    steps = [
        Step(
            'run',
            f'{SYSTEMCTL} disable --now {PREFIX}{name}.socket',
            '',
            f'{SOCK_DIR}/{name}.sock stops and is removed (RemoveOnStop); a read in progress ends at its time limit',
        )
        for name in names
    ]
    for name in names:
        for unit in (f'{PREFIX}{name}.socket', f'{PREFIX}{name}@.service'):
            steps.append(Step('remove', f'/{UNIT_DIR}/{unit}', '', 'the unit file goes'))
    steps.append(Step('run', f'{SYSTEMCTL} daemon-reload', '', 'systemd forgets the removed units'))
    for name in names:
        steps.append(
            Step('run', f'{SYSTEMCTL} reset-failed {PREFIX}{name}.socket', '', 'a failed state left by a flood goes')
        )
    steps.append(Step('rmdir', SOCK_DIR, '', 'the socket directory goes when it is empty; else it stays, named'))
    return steps


def reset_plan(name: str) -> List[Step]:
    if name not in READS:
        raise Refusal(f'unknown name {name!r}: the names are {", ".join(sorted(READS))}')
    return [
        Step('run', f'{SYSTEMCTL} reset-failed {PREFIX}{name}.socket', '', 'clears the trigger limit\'s failed state'),
        Step('run', f'{SYSTEMCTL} start {PREFIX}{name}.socket', '', f'{SOCK_DIR}/{name}.sock listens again'),
    ]


def print_plan(steps: Sequence[Step]) -> None:
    for number, step in enumerate(steps, 1):
        print(f'{number:2d}. {step.kind:6s} {step.target}')
        print(f'    reach: {step.reach}')


class Applier:
    """Runs a plan. With root `/` it acts on the host (root only); with any other root it writes under that root and
    logs each command to <root>/commands.log in place of running it."""

    def __init__(self, root: str) -> None:
        self.root = os.path.abspath(root)
        self.live = self.root == '/'
        if self.live and os.geteuid() != 0:
            raise Refusal('apply --root / acts on this host and must run as root')
        if not self.live and not os.path.isdir(self.root):
            raise Refusal(f'scratch root {self.root} is not a directory')

    def path(self, target: str) -> str:
        return target if self.live else os.path.join(self.root, target.lstrip('/'))

    def write(self, target: str, text: str) -> str:
        path = self.path(target)
        try:
            with open(path, encoding='utf-8') as handle:
                if handle.read() == text:
                    return 'same text, kept'
            raise Refusal(f'{target} exists with other text: read it, then remove it or run undo')
        except FileNotFoundError:
            pass
        os.makedirs(os.path.dirname(path), mode=0o755, exist_ok=True)
        temp = f'{path}.new-{os.getpid()}'
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        try:
            os.write(fd, text.encode('utf-8'))
            os.fchmod(fd, 0o644)
        finally:
            os.close(fd)
        os.rename(temp, path)
        return 'written'

    def remove(self, target: str) -> str:
        try:
            os.unlink(self.path(target))
            return 'removed'
        except FileNotFoundError:
            return 'absent'

    def rmdir(self, target: str) -> str:
        try:
            os.rmdir(self.path(target))
            return 'removed'
        except FileNotFoundError:
            return 'absent'
        except OSError as error:
            if error.errno in (errno.ENOTEMPTY, errno.EEXIST):
                return f'kept: not empty ({", ".join(sorted(os.listdir(self.path(target))))})'
            raise

    def run(self, command: str) -> str:
        argv = command.split(' ')
        if not self.live:
            with open(os.path.join(self.root, 'commands.log'), 'a', encoding='utf-8') as log:
                log.write(command + '\n')
            return 'logged'
        done = subprocess.run(
            argv, env=CLEAN_ENV, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=COMMAND_TIMEOUT_S
        )
        if done.returncode != 0:
            said = (done.stderr or done.stdout).strip()
            raise Refusal(f'{command}: exit {done.returncode}: {said[:300]}')
        return 'ok'

    def apply(self, steps: Sequence[Step]) -> None:
        for number, step in enumerate(steps, 1):
            if step.kind == 'write':
                result = self.write(step.target, step.text)
            elif step.kind == 'remove':
                result = self.remove(step.target)
            elif step.kind == 'rmdir':
                result = self.rmdir(step.target)
            else:
                result = self.run(step.target)
            print(f'{number:2d}. {step.kind:6s} {step.target}: {result}')


def read_all(path: str, send: bytes, timeout: float) -> Tuple[Optional[bytes], str]:
    """Connect, send `send`, close the write side, and read to the end. (None, reason) when it cannot."""
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(path)
        if send:
            try:
                sock.sendall(send)
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass  # the read may end before it takes input: input is never read
        chunks = []
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            chunks.append(chunk)
        return b''.join(chunks), ''
    except socket.timeout:
        return None, f'no end within {timeout:.0f} s'
    except OSError as error:
        return None, os.strerror(error.errno) if error.errno else str(error)
    finally:
        sock.close()


def probe(names: Sequence[str], sock_dir: str, timeout: float) -> int:
    failures = 0
    for name in names:
        marker = f'pmux-log-probe-{secrets.token_hex(8)}'
        out, why = read_all(os.path.join(sock_dir, f'{name}.sock'), f'{marker}\n'.encode(), timeout)
        if out is None:
            print(f'FAIL {name}: no read ({why})')
            failures += 1
            continue
        lines = out.decode('utf-8', 'replace').splitlines()
        if not lines or lines[0] != f'# pmux-log {name}':
            print(f'FAIL {name}: expected the header "# pmux-log {name}" first; got {lines[:1]!r}')
            failures += 1
        elif marker in out.decode('utf-8', 'replace'):
            print(f'FAIL {name}: the bytes sent came back: the read takes input')
            failures += 1
        else:
            print(f'ok   {name}: {len(lines)} lines; input ignored')
    try:
        present = sorted(entry for entry in os.listdir(sock_dir))
    except OSError as error:
        print(f'FAIL {sock_dir}: cannot list ({os.strerror(error.errno)})')
        return 1
    expected = sorted(f'{name}.sock' for name in names)
    extra = [entry for entry in present if entry not in expected]
    missing = [entry for entry in expected if entry not in present]
    if extra or missing:
        print(f'FAIL {sock_dir}: sockets differ: missing={missing} extra={extra}')
        failures += 1
    else:
        print(f'ok   {sock_dir}: only the listed sockets ({len(expected)})')
    unlisted = f'unlisted-{secrets.token_hex(4)}'
    if os.path.lexists(os.path.join(sock_dir, f'{unlisted}.sock')):
        print(f'FAIL {unlisted}: an unlisted name has a socket')
        failures += 1
    else:
        print(f'ok   {unlisted}: an unlisted name has no socket')
    print(f'RESULT {"PASS" if failures == 0 else "FAIL"} names={len(names)} failures={failures}')
    return 0 if failures == 0 else 1


#: A refusal earlier than this many reads before the limit is not the trigger limit (another read in the same window
#: counts too, such as the probe's own read just before).
FLOOD_SLACK = 5


def flood(name: str, sock_dir: str, timeout: float) -> int:
    """Read `name` again and again, each read to its end, until one is refused: a refused connect, or a connection
    that ends with no header (the socket unit stopped while the connection waited). The reads run one at a time, so
    each counts once against the trigger limit."""
    path = os.path.join(sock_dir, f'{name}.sock')
    limit = TRIGGER_BURST + 1
    header = f'# pmux-log {name}'.encode()
    for attempt in range(1, limit + FLOOD_SLACK):
        out, why = read_all(path, b'', timeout)
        if out is not None and out.startswith(header):
            continue
        reason = why or 'ended with no header'
        if attempt == 1:
            print(f'FAIL {name}: the first read was refused ({reason}): reset {name} before the flood')
            print('RESULT FAIL refused_at=1')
            return 1
        held = limit - FLOOD_SLACK <= attempt <= limit
        verdict = 'ok  ' if held else 'FAIL'
        print(f'{verdict} {name}: read {attempt} refused ({reason}); the limit refuses read {limit} at the latest')
        print(f'RESULT {"PASS" if held else "FAIL"} refused_at={attempt}; then root runs: log_read.py apply reset {name}')
        return 0 if held else 1
    print(f'FAIL {name}: {limit + FLOOD_SLACK - 1} reads, none refused: the trigger limit did not hold')
    print('RESULT FAIL refused_at=none')
    return 1


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog='log_read.py', description='purplemux named log reads')
    sub = parser.add_subparsers(dest='command', required=True)
    for command in ('plan', 'apply'):
        p = sub.add_parser(command)
        p.add_argument('action', choices=('install', 'undo', 'reset'))
        p.add_argument('name', nargs='?', help='reset only: the name to reset')
        p.add_argument('--extra', action='append', default=[], help='a name that is not installed by default')
        p.add_argument('--agent-group', help='install only: the group that may connect')
        if command == 'apply':
            p.add_argument('--root', required=True, help='/ for this host (root only), or a scratch directory')
    p = sub.add_parser('render')
    p.add_argument('--agent-group', required=True)
    p.add_argument('--out', required=True)
    p.add_argument('--extra', action='append', default=[])
    for command in ('probe', 'flood'):
        p = sub.add_parser(command)
        if command == 'flood':
            p.add_argument('name')
        p.add_argument('--extra', action='append', default=[])
        p.add_argument('--sock-dir', default=SOCK_DIR)
        p.add_argument('--timeout', type=float, default=READ_TIMEOUT_S)
    args = parser.parse_args(argv)
    try:
        if args.command == 'render':
            for unit, text in units(selected(args.extra), args.agent_group).items():
                with open(os.path.join(args.out, unit), 'w', encoding='utf-8') as handle:
                    handle.write(text)
            return 0
        if args.command == 'probe':
            return probe(selected(args.extra), args.sock_dir, args.timeout)
        if args.command == 'flood':
            if args.name not in READS:
                raise Refusal(f'unknown name {args.name!r}')
            return flood(args.name, args.sock_dir, args.timeout)
        steps = plan_of(args)
        if args.command == 'plan':
            print_plan(steps)
            return 0
        Applier(args.root).apply(steps)
        return 0
    except Refusal as refusal:
        print(f'REFUSED: {refusal}', file=sys.stderr)
        return 2


def plan_of(args: argparse.Namespace) -> List[Step]:
    if args.action == 'reset':
        if not args.name or args.extra or args.agent_group:
            raise Refusal('reset takes one name and nothing else')
        return reset_plan(args.name)
    if args.name:
        raise Refusal(f'{args.action} takes no name; use --extra for a name that is not installed by default')
    names = selected(args.extra)
    if args.action == 'undo':
        return undo_plan(names)
    if not args.agent_group:
        raise Refusal('install needs --agent-group: the group that may connect')
    try:
        grp.getgrnam(args.agent_group)
    except KeyError:
        raise Refusal(f'group {args.agent_group!r} does not exist') from None
    return install_plan(names, args.agent_group)


if __name__ == '__main__':
    sys.exit(main())
