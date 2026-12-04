"""Service-user preflight: checks that the service (agent) user cannot change what root runs, reads or listens on.
It only reads.

Root runs it before any install step, with the system interpreter and no site packages:

    /usr/bin/python3 -I -S preflight.py --agent-user <name> [--gate pf1-pf9|pf1-pf10|pf11] [--only PF1,PF5]

Output: a header line, then one line per check (what it expected beside what it measured), an indented line per
finding, and one RESULT line. Exit 0: PASS. Exit 1: REFUSE. Exit 2: the checker could not run (also a REFUSE).
A check that cannot measure refuses: an unknown is never a pass.

It never starts, installs or creates anything. It reads files (lstat, readlink, directory lists, POSIX ACLs, and
regular files opened with O_NONBLOCK) and runs only these commands. Each runs by an absolute path, with no input,
in a clean environment (PATH=/usr/sbin:/usr/bin:/sbin:/bin, LC_ALL=C), with a time limit. Before it runs one, it
checks that the agent user cannot write the binary or a directory above it:

    getent passwd <user>                     the agent user, root, the admin user, the previewer user
    getent group
    systemctl is-active docker.service
    systemctl is-enabled docker.socket
    docker ps --all --quiet --no-trunc       only when docker.service is active
    docker inspect <container id>...         only when docker.service is active
    ss -xlp
    tailscale debug prefs                    only OperatorUser and RunSSH are read or printed
    systemctl is-enabled lxd-installer.socket
    systemctl is-active snapd.service
    snap list lxd                            only when snapd.service is active
    passwd -S <user>                         the agent user, root
    sudo -l -U <user>                        the agent user, the previewer user (sudo logs the listing)
    id -G <previewer user>

A stopped Docker daemon or snapd is never asked: a client call would start it through its socket. Docker's
containers are read from <data-root>/containers/<id>/config.v2.json and hostconfig.json instead, and the lxd snap
from /var/lib/snapd/snaps and /snap.

Checks: PF1 the root Docker daemon, PF2 unix sockets, PF3 Tailscale, PF4 LXD, PF5 paths that root acts on, PF6 what
each live gid opens, PF7 the agent's password and sudo, PF8 polkit, PF9 a report for the owner (it never refuses),
PF10 the GRUB and root passwords, PF11 the previewer user's separation (its own gate).

--fixture <manifest.json> reads a described host instead of this one (the tests). Its RESULT line says
mode=fixture; only a mode=host result counts.
"""

from __future__ import annotations

import argparse
import base64
import errno
import hashlib
import json
import os
import posixpath
import re
import shlex
import stat as statmod
import subprocess
import sys
from typing import Callable, Dict, Iterable, List, NamedTuple, Optional, Sequence, Set, Tuple
from xml.etree import ElementTree

VERSION = 'service-user preflight v1'

CLEAN_ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C', 'LANG': 'C'}
COMMAND_TIMEOUT_S = 60
READ_LIMIT = 8 << 20
MAX_LINKS = 40

#: Where each command may live. The first candidate that exists runs.
BINARIES: Dict[str, Tuple[str, ...]] = {
    'getent': ('/usr/bin/getent', '/bin/getent'),
    'systemctl': ('/usr/bin/systemctl', '/bin/systemctl'),
    'docker': ('/usr/bin/docker', '/usr/local/bin/docker'),
    'ss': ('/usr/bin/ss', '/bin/ss', '/usr/sbin/ss', '/sbin/ss'),
    'tailscale': ('/usr/bin/tailscale', '/usr/sbin/tailscale'),
    'snap': ('/usr/bin/snap',),
    'passwd': ('/usr/bin/passwd', '/bin/passwd'),
    'sudo': ('/usr/bin/sudo', '/bin/sudo'),
    'id': ('/usr/bin/id', '/bin/id'),
}

ALL_CHECKS = ('PF1', 'PF2', 'PF3', 'PF4', 'PF5', 'PF6', 'PF7', 'PF8', 'PF9', 'PF10', 'PF11')
GATES: Dict[str, Tuple[str, ...]] = {
    'pf1-pf9': ALL_CHECKS[:9],
    'pf1-pf10': ALL_CHECKS[:10],
    'pf11': ('PF11',),
}


# --------------------------------------------------------------------------------------------------------------
# The host: real, or a fixture manifest
# --------------------------------------------------------------------------------------------------------------

class Stat(NamedTuple):
    kind: str  # dir, file, link, socket, char, block, fifo
    uid: int
    gid: int
    mode: int  # permission bits with setuid, setgid and sticky (0o7777)
    dev: int = 0  # the file system: PF9 stays on the root one


class Acl(NamedTuple):
    """A POSIX access ACL: the owner, named users, the owning group, named groups, the mask and other."""

    user_obj: int
    users: Tuple[Tuple[int, int], ...]
    group_obj: int
    groups: Tuple[Tuple[int, int], ...]
    mask: Optional[int]
    other: int


class CommandResult(NamedTuple):
    rc: int
    out: str


class HostError(Exception):
    """A read that the checker needs failed: the check that asked refuses."""


def _kind(mode: int) -> str:
    if statmod.S_ISDIR(mode):
        return 'dir'
    if statmod.S_ISLNK(mode):
        return 'link'
    if statmod.S_ISSOCK(mode):
        return 'socket'
    if statmod.S_ISCHR(mode):
        return 'char'
    if statmod.S_ISBLK(mode):
        return 'block'
    if statmod.S_ISFIFO(mode):
        return 'fifo'
    return 'file'


_ACL_TAGS = {0x01: 'user_obj', 0x02: 'user', 0x04: 'group_obj', 0x08: 'group', 0x10: 'mask', 0x20: 'other'}


def parse_acl_xattr(raw: bytes) -> Acl:
    """The kernel's `system.posix_acl_access` value: a 4-byte version (2), then 8-byte entries (tag, perm, id)."""
    if len(raw) < 4 or int.from_bytes(raw[:4], 'little') != 2 or (len(raw) - 4) % 8:
        raise HostError('an ACL that is not version 2')
    entries = []
    for at in range(4, len(raw), 8):
        tag = int.from_bytes(raw[at:at + 2], 'little')
        perm = int.from_bytes(raw[at + 2:at + 4], 'little')
        ident = int.from_bytes(raw[at + 4:at + 8], 'little')
        if tag not in _ACL_TAGS:
            raise HostError(f'an ACL entry with tag {tag:#x}')
        entries.append((_ACL_TAGS[tag], ident, perm & 7))
    return acl_from_entries(entries)


def acl_from_entries(entries: Iterable[Tuple[str, int, int]]) -> Acl:
    found: Dict[str, int] = {}
    users: List[Tuple[int, int]] = []
    groups: List[Tuple[int, int]] = []
    for tag, ident, perm in entries:
        if tag == 'user':
            users.append((ident, perm))
        elif tag == 'group':
            groups.append((ident, perm))
        else:
            found[tag] = perm
    if not {'user_obj', 'group_obj', 'other'} <= set(found):
        raise HostError('an ACL without its owner, group or other entry')
    return Acl(found['user_obj'], tuple(users), found['group_obj'], tuple(groups), found.get('mask'), found['other'])


class Host:
    """What a check may read. Every method returns None for a path that is not there."""

    mode = 'host'

    def lstat(self, path: str) -> Optional[Stat]:
        raise NotImplementedError

    def readlink(self, path: str) -> Optional[str]:
        raise NotImplementedError

    def listdir(self, path: str) -> Optional[List[str]]:
        raise NotImplementedError

    def read(self, path: str) -> Optional[str]:
        """The text of a regular file (links followed), or None."""
        raise NotImplementedError

    def acl(self, path: str) -> Optional[Acl]:
        raise NotImplementedError

    def run(self, binary: str, name: str, args: Sequence[str]) -> CommandResult:
        raise NotImplementedError

    def self_paths(self) -> List[str]:
        """The interpreter and the files of this program, which must be root's alone."""
        raise NotImplementedError


class RealHost(Host):
    mode = 'host'

    def lstat(self, path: str) -> Optional[Stat]:
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            return None
        except NotADirectoryError:
            return None
        except OSError as err:
            raise HostError(f'lstat {path}: {err.strerror}') from err
        return Stat(_kind(st.st_mode), st.st_uid, st.st_gid, statmod.S_IMODE(st.st_mode), st.st_dev)

    def readlink(self, path: str) -> Optional[str]:
        try:
            return os.readlink(path)
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError as err:
            raise HostError(f'readlink {path}: {err.strerror}') from err

    def listdir(self, path: str) -> Optional[List[str]]:
        try:
            return sorted(os.listdir(path))
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError as err:
            raise HostError(f'list {path}: {err.strerror}') from err

    def read(self, path: str) -> Optional[str]:
        try:
            if not statmod.S_ISREG(os.stat(path).st_mode):
                return None  # a device, fifo or socket is never opened
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC)
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError as err:
            raise HostError(f'open {path}: {err.strerror}') from err
        try:
            if not statmod.S_ISREG(os.fstat(fd).st_mode):
                return None
            chunks = []
            size = 0
            while size <= READ_LIMIT:
                chunk = os.read(fd, 1 << 16)
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
            if size > READ_LIMIT:
                raise HostError(f'{path} is larger than {READ_LIMIT} bytes')
            return b''.join(chunks).decode('utf-8', 'replace')
        finally:
            os.close(fd)

    def acl(self, path: str) -> Optional[Acl]:
        try:
            raw = os.getxattr(path, 'system.posix_acl_access', follow_symlinks=False)
        except OSError as err:
            if err.errno in (errno.ENODATA, errno.ENOTSUP, errno.ENOENT, errno.ENOTDIR, errno.EPERM):
                return None
            raise HostError(f'ACL of {path}: {err.strerror}') from err
        return parse_acl_xattr(raw)

    def run(self, binary: str, name: str, args: Sequence[str]) -> CommandResult:
        try:
            done = subprocess.run(
                [binary, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                env=CLEAN_ENV, cwd='/', timeout=COMMAND_TIMEOUT_S, check=False,
            )
        except subprocess.TimeoutExpired as err:
            raise HostError(f'{name} {" ".join(args)}: no answer in {COMMAND_TIMEOUT_S} s') from err
        except OSError as err:
            raise HostError(f'{name} {" ".join(args)}: {err.strerror}') from err
        return CommandResult(done.returncode, done.stdout.decode('utf-8', 'replace'))

    def self_paths(self) -> List[str]:
        paths = {os.path.realpath(sys.executable), os.path.realpath(__file__)}
        for module in list(sys.modules.values()):
            file = getattr(module, '__file__', None)
            if file:
                paths.add(os.path.realpath(file))
        return sorted(paths)


class FixtureHost(Host):
    """A described host. Paths: kind, uid, gid, mode (octal text), optional ACL, link target and content.
    Commands: by name and arguments, an exit code and output. Parents of a path must be listed too."""

    mode = 'fixture'

    def __init__(self, manifest: dict) -> None:
        self.paths: Dict[str, dict] = {}
        for path, entry in manifest.get('paths', {}).items():
            self.paths[posixpath.normpath(path)] = entry
        self.commands: Dict[str, dict] = manifest.get('commands', {})
        self.self_list: List[str] = list(manifest.get('self', []))

    def _entry(self, path: str) -> Optional[dict]:
        return self.paths.get(posixpath.normpath(path))

    def lstat(self, path: str) -> Optional[Stat]:
        entry = self._entry(path)
        if entry is None:
            return None
        if entry.get('error'):
            raise HostError(f'lstat {path}: {entry["error"]}')
        return Stat(entry.get('kind', 'file'), int(entry.get('uid', 0)), int(entry.get('gid', 0)),
                    int(str(entry.get('mode', '0644')), 8), int(entry.get('dev', 0)))

    def readlink(self, path: str) -> Optional[str]:
        entry = self._entry(path)
        return entry.get('target') if entry and entry.get('kind') == 'link' else None

    def listdir(self, path: str) -> Optional[List[str]]:
        entry = self._entry(path)
        if entry is None or entry.get('kind') != 'dir':
            return None
        base = posixpath.normpath(path)
        prefix = '/' if base == '/' else base + '/'
        names = {p[len(prefix):].split('/', 1)[0] for p in self.paths if p.startswith(prefix) and p != base}
        return sorted(n for n in names if n)

    def read(self, path: str) -> Optional[str]:
        seen = 0
        current = posixpath.normpath(path)
        while seen <= MAX_LINKS:
            entry = self._entry(current)
            if entry is None:
                return None
            if entry.get('kind') == 'link':
                current = posixpath.normpath(posixpath.join(posixpath.dirname(current), entry['target']))
                seen += 1
                continue
            if entry.get('kind', 'file') != 'file':
                return None
            return entry.get('content', '')
        raise HostError(f'too many links under {path}')

    def acl(self, path: str) -> Optional[Acl]:
        entry = self._entry(path)
        if not entry or 'acl' not in entry:
            return None
        return acl_from_entries((tag, int(ident), int(perm, 8) if isinstance(perm, str) else int(perm))
                                for tag, ident, perm in entry['acl'])

    def run(self, binary: str, name: str, args: Sequence[str]) -> CommandResult:
        key = ' '.join([name, *args])
        reply = self.commands.get(key)
        if reply is None:
            raise HostError(f'{key}: the fixture has no answer for this command')
        if reply.get('timeout'):
            raise HostError(f'{key}: no answer in {COMMAND_TIMEOUT_S} s')
        return CommandResult(int(reply.get('rc', 0)), reply.get('out', ''))

    def self_paths(self) -> List[str]:
        return self.self_list


# --------------------------------------------------------------------------------------------------------------
# The agent's identity and the path-trust engine
# --------------------------------------------------------------------------------------------------------------

class Agent(NamedTuple):
    name: str
    uid: int
    gids: Tuple[int, ...]
    #: Where each gid comes from: 'primary', 'member' (/etc/group) or 'live' (a running process).
    sources: Dict[int, Set[str]]
    group_names: Dict[int, str]


R, W, X = 4, 2, 1


def names_of(path: str) -> List[str]:
    """The components of a path, without empty and `.` parts. `..` stays: the walk resolves it against the real
    directory, because a lexical `..` after a link names the wrong place."""
    return [n for n in path.split('/') if n and n != '.']


def clean(path: str) -> str:
    """An absolute path with repeated `/` and `.` parts removed (never a lexical `..`)."""
    return '/' + '/'.join(names_of(path))


def mode_text(st: Stat) -> str:
    return f'{st.mode:04o} {st.uid}:{st.gid}'


class PathTrust:
    """Answers: can the agent change what root finds at a path?

    The agent controls a path when, on the way to it (each link followed), it owns a component, or it can write a
    directory on the way and so replace the next entry (a sticky directory protects entries the agent does not own),
    or it can write the object itself. Write and search use the owner, group and other bits, or the POSIX ACL (named
    users and groups, masked). A path that is absent is controlled when the agent can create it. A directory the
    agent cannot search stops it: nothing below is reachable.
    """

    def __init__(self, host: Host, agent: Agent, shared: Optional['PathTrust'] = None) -> None:
        self.host = host
        self.agent = agent
        # What a path is does not depend on the agent: a second engine (PF6) reads through the first one's cache.
        self._stat: Dict[str, Optional[Stat]] = shared._stat if shared else {}
        self._acl: Dict[str, Optional[Acl]] = shared._acl if shared else {}
        self._control: Dict[str, Optional[str]] = {}

    def stat(self, path: str) -> Optional[Stat]:
        if path not in self._stat:
            self._stat[path] = self.host.lstat(path)
        return self._stat[path]

    def _acl_of(self, path: str) -> Optional[Acl]:
        if path not in self._acl:
            self._acl[path] = self.host.acl(path)
        return self._acl[path]

    def allows(self, path: str, st: Stat, want: int) -> bool:
        """Whether the agent's uid and gids get [want] (R, W or X bits) on the object at [path]."""
        acl = self._acl_of(path) if st.kind != 'link' else None
        if acl is None:
            return self._mode_bits(st) & want == want
        return self._acl_allows(acl, st, want)

    def _mode_bits(self, st: Stat) -> int:
        if st.uid == self.agent.uid:
            return (st.mode >> 6) & 7
        if st.gid in self.agent.gids:
            return (st.mode >> 3) & 7
        return st.mode & 7

    def _acl_allows(self, acl: Acl, st: Stat, want: int) -> bool:
        """The POSIX.1e access check: the owner entry; else a named-user entry, masked; else every group entry that
        matches, masked: one that grants is enough, and a match that grants nothing denies; else other."""
        if st.uid == self.agent.uid:
            return acl.user_obj & want == want
        mask = 7 if acl.mask is None else acl.mask
        named = [perm for ident, perm in acl.users if ident == self.agent.uid]
        if named:
            return named[0] & mask & want == want
        groups = [acl.group_obj] if st.gid in self.agent.gids else []
        groups += [perm for ident, perm in acl.groups if ident in self.agent.gids]
        if groups:
            return any(perm & mask & want == want for perm in groups)
        return acl.other & want == want

    def why(self, perm_on: str, st: Stat, want: int) -> str:
        what = {W: 'write', X: 'search', R: 'read'}.get(want, str(want))
        acl = ' with an ACL' if self._acl_of(perm_on) is not None and st.kind != 'link' else ''
        return f'{perm_on} ({mode_text(st)}{acl}) gives the agent {what}'

    def control(self, path: str) -> Optional[str]:
        """None when the agent cannot change what root finds at [path], else the reason."""
        if not path.startswith('/'):
            return f'{path} is not absolute, so it cannot be checked'
        path = clean(path)
        if path not in self._control:
            root = self._existing('/')
            self._control[path] = '/ is owned by the agent' if root.uid == self.agent.uid else self._walk(path, 0)
        return self._control[path]

    def _existing(self, path: str) -> Stat:
        st = self.stat(path)
        if st is None:
            raise HostError(f'{path} is not there')
        return st

    def _walk(self, path: str, depth: int) -> Optional[str]:
        if depth > MAX_LINKS:
            return f'{path}: too many links to check'
        names = names_of(path)
        # Every component of `current` is a real directory (a link restarts the walk), so `..` is its parent.
        current, current_st = '/', self._existing('/')
        for index, name in enumerate(names):
            if not self.allows(current, current_st, X):
                return None  # the agent cannot reach anything below
            if name == '..':
                current = posixpath.dirname(current)
                current_st = self._existing(current)
                continue
            child = posixpath.join(current, name)
            child_st = self.stat(child)
            reason = self._entry_control(current, current_st, name, child_st)
            if reason or child_st is None:
                return reason
            if child_st.kind == 'link':
                return self._follow(current, name, names[index + 1:], depth)
            current, current_st = child, child_st
        return self.why(current, current_st, W) if self.allows(current, current_st, W) else None

    def _entry_control(self, parent: str, parent_st: Stat, name: str, child_st: Optional[Stat]) -> Optional[str]:
        """Why the agent can create, replace or change the entry [name] of [parent], or None. In a sticky directory
        only the owner of an entry or of the directory can replace the entry. The owner of a link changes nothing."""
        child = posixpath.join(parent, name)
        if self.allows(parent, parent_st, W):
            if child_st is None:
                return f'{child} is absent, and {self.why(parent, parent_st, W)}, so the agent can create it'
            sticky = parent_st.mode & statmod.S_ISVTX
            if not sticky or self.agent.uid in (child_st.uid, parent_st.uid):
                return f'{self.why(parent, parent_st, W)}, so the agent can replace {name}'
        if child_st is not None and child_st.kind != 'link' and child_st.uid == self.agent.uid:
            return f'{child} ({mode_text(child_st)}) is owned by the agent'
        return None

    def _follow(self, parent: str, name: str, rest: List[str], depth: int) -> Optional[str]:
        link = posixpath.join(parent, name)
        target = self.host.readlink(link)
        if target is None:
            return None
        base = target if target.startswith('/') else f'{parent}/{target}'
        tail = '/'.join(rest)
        found = self._walk(f'{base}/{tail}' if tail else base, depth + 1)
        return f'{link} links to {target}: {found}' if found else None

    def resolve(self, path: str) -> Tuple[Optional[str], bool]:
        """The path with every link followed, and whether the agent can search every directory on the way.
        None when a component is absent."""
        reachable = True
        names = names_of(path)
        current = '/'
        hops = 0
        while names:
            name = names.pop(0)
            current_st = self.stat(current)
            if current_st is None:
                return None, reachable
            if not self.allows(current, current_st, X):
                reachable = False
            if name == '..':
                current = posixpath.dirname(current)
                continue
            child = posixpath.join(current, name)
            child_st = self.stat(child)
            if child_st is None:
                return None, reachable
            if child_st.kind == 'link':
                hops += 1
                if hops > MAX_LINKS:
                    raise HostError(f'{path}: too many links')
                target = self.host.readlink(child) or ''
                if target.startswith('/'):
                    current = '/'
                names = names_of(target) + names
                continue
            current = child
        return current, reachable

    def agent_may(self, path: str, want: int) -> Tuple[bool, str]:
        """Whether the agent can reach [path] (links followed) and get [want] on it, with the measured reason."""
        final, reachable = self.resolve(path)
        if final is None:
            return False, f'{path} is absent'
        st = self.stat(final)
        assert st is not None
        if not reachable:
            return False, f'{final}: the agent cannot search a directory on the way'
        if self.allows(final, st, want):
            return True, self.why(final, st, want)
        return False, f'{final} ({mode_text(st)}) does not give the agent that'


# --------------------------------------------------------------------------------------------------------------
# Running checks
# --------------------------------------------------------------------------------------------------------------

class Result(NamedTuple):
    check: str
    status: str  # PASS, REFUSE, REPORT
    title: str
    expected: str
    measured: str
    details: Tuple[str, ...]
    #: Lines that inform and do not refuse.
    notes: Tuple[str, ...] = ()


class Options(NamedTuple):
    admin_user: str = ''
    previewer_user: str = 'previewer'


DEFAULT_OPTIONS = Options()


class Ctx:
    def __init__(self, host: Host, agent: Agent, options: Options = DEFAULT_OPTIONS) -> None:
        self.host = host
        self.agent = agent
        self.options = options
        self.trust = PathTrust(host, agent)
        #: The binaries this run started. The self-check tests them again with the agent's full gid set.
        self.ran: Set[str] = set()

    def has(self, name: str) -> bool:
        """Whether a binary of the command [name] is there."""
        return any(self.trust.stat(candidate) is not None for candidate in BINARIES[name])

    def command(self, name: str, *args: str) -> CommandResult:
        """Runs a named command after checking that the agent cannot change its binary."""
        candidates = BINARIES[name]
        binary = next((c for c in candidates if self.trust.stat(c) is not None), None)
        if binary is None:
            raise HostError(f'{name} is not at {", ".join(candidates)}')
        unsafe = self.trust.control(binary)
        if unsafe:
            raise HostError(f'will not run {binary}: {unsafe}')
        self.ran.add(binary)
        return self.host.run(binary, name, args)


def read_agent(host: Host, user: str) -> Tuple[Agent, Set[str]]:
    """The agent's uid and every gid it holds: its primary group, its /etc/group memberships, and the groups of
    every live process with the agent's uid as its real, effective, saved or file-system uid. Also the binaries
    it ran: they were checked before the gids were known, so the self-check tests them again."""
    ctx = Ctx(host, Agent(user, -1, (), {}, {}))
    uid, primary = _passwd(ctx, user)
    sources: Dict[int, Set[str]] = {primary: {'primary'}}
    names, member_of = _groups(ctx, user)
    for gid in member_of:
        sources.setdefault(gid, set()).add('member')
    for gid in _live_gids(host, uid):
        sources.setdefault(gid, set()).add('live')
    return Agent(user, uid, tuple(sorted(sources)), sources, names), ctx.ran


def _passwd(ctx: Ctx, user: str) -> Tuple[int, int]:
    found = ctx.command('getent', 'passwd', user)
    if found.rc != 0 or not found.out.strip():
        raise HostError(f'getent passwd {user}: no such user')
    fields = found.out.strip().splitlines()[0].split(':')
    if len(fields) < 4 or not (fields[2].isdigit() and fields[3].isdigit()):
        raise HostError(f'getent passwd {user}: a line that does not parse')
    return int(fields[2]), int(fields[3])


def _groups(ctx: Ctx, user: str) -> Tuple[Dict[int, str], Set[int]]:
    """Every group's name, and the gids whose /etc/group (NSS) line names [user]."""
    found = ctx.command('getent', 'group')
    if found.rc != 0:
        raise HostError(f'getent group: exit {found.rc}')
    names: Dict[int, str] = {}
    member_of: Set[int] = set()
    for line in found.out.splitlines():
        parts = line.split(':')
        if len(parts) < 4 or not parts[2].isdigit():
            continue
        names[int(parts[2])] = parts[0]
        if user in parts[3].split(','):
            member_of.add(int(parts[2]))
    return names, member_of


def _live_gids(host: Host, uid: int) -> Set[int]:
    gids: Set[int] = set()
    for pid in host.listdir('/proc') or []:
        if not pid.isdigit():
            continue
        try:
            status = host.read(f'/proc/{pid}/status')
        except HostError:
            continue  # the process ended between the list and the read
        ids = _status_ids(status or '')
        if uid in ids.get('Uid:', []):
            gids.update(ids.get('Gid:', []) + ids.get('Groups:', []))
    return gids


def _status_ids(status: str) -> Dict[str, List[int]]:
    """The Uid:, Gid: and Groups: lines of a /proc/<pid>/status text."""
    out: Dict[str, List[int]] = {}
    for line in status.splitlines():
        key, _, rest = line.partition('\t')
        if key in ('Uid:', 'Gid:', 'Groups:'):
            out[key] = [int(v) for v in rest.split()]
    return out


def run_check(ctx: Ctx, check: str, fn: Callable[[Ctx], Result]) -> Result:
    try:
        return fn(ctx)
    except HostError as err:
        return Result(check, 'REFUSE', 'could not measure', 'every read answers', str(err), ())


def render(result: Result) -> List[str]:
    lines = [f'{result.check} {result.status} {result.title}: expected {result.expected}; measured {result.measured}']
    lines += [f'  {result.check} (info) {note}' for note in result.notes]
    lines += [f'  {result.check} {detail}' for detail in result.details]
    return lines


# --------------------------------------------------------------------------------------------------------------
# PF1: the root Docker daemon
# --------------------------------------------------------------------------------------------------------------

ALLOW_LIST = '/etc/purplemux/root-containers.allow'
DOCKER_DEFAULT_CAPS = frozenset({
    'CHOWN', 'DAC_OVERRIDE', 'FSETID', 'FOWNER', 'MKNOD', 'NET_RAW', 'SETGID', 'SETUID', 'SETFCAP', 'SETPCAP',
    'NET_BIND_SERVICE', 'SYS_CHROOT', 'KILL', 'AUDIT_WRITE',
})
#: A bind of one of these, or of a directory above one, opens root's files or this server's state.
PROTECTED = ('/etc', '/root', '/var/lib/purplemux')


class Mount(NamedTuple):
    kind: str
    source: str
    target: str
    rw: bool


class Container(NamedTuple):
    name: str
    image: str
    image_ref: str
    running: bool
    restart: str
    host: dict
    mounts: Tuple[Mount, ...]


def _mounts_from_inspect(item: dict) -> Tuple[Mount, ...]:
    mounts = []
    for m in item.get('Mounts') or []:
        mounts.append(Mount(m.get('Type', 'bind'), m.get('Source', ''), m.get('Destination', ''),
                            bool(m.get('RW', True))))
    return tuple(mounts)


def _mounts_from_files(config: dict, host_config: dict) -> Tuple[Mount, ...]:
    mounts = []
    for target, m in (config.get('MountPoints') or {}).items():
        mounts.append(Mount(m.get('Type', 'bind'), m.get('Source', ''), m.get('Destination', target),
                            bool(m.get('RW', True))))
    seen = {m.source for m in mounts}
    for bind in host_config.get('Binds') or []:
        parts = bind.split(':')
        if parts[0].startswith('/') and parts[0] not in seen:
            mounts.append(Mount('bind', parts[0], parts[1] if len(parts) > 1 else '', 'ro' not in parts[2:]))
    for m in host_config.get('Mounts') or []:
        if m.get('Source') and m.get('Source') not in seen:
            mounts.append(Mount(m.get('Type', 'bind'), m['Source'], m.get('Target', ''), not m.get('ReadOnly', False)))
    return tuple(mounts)


def _container(name: str, image: str, image_ref: str, running: bool, host_config: dict,
               mounts: Tuple[Mount, ...]) -> Container:
    restart = ((host_config.get('RestartPolicy') or {}).get('Name') or 'no')
    return Container(name.lstrip('/'), image, image_ref, running, restart, host_config, mounts)


def docker_containers_live(ctx: Ctx) -> List[Container]:
    listed = ctx.command('docker', 'ps', '--all', '--quiet', '--no-trunc')
    if listed.rc != 0:
        raise HostError(f'docker ps: exit {listed.rc}: {listed.out.strip()[:200]}')
    ids = [i for i in listed.out.split() if re.fullmatch(r'[0-9a-f]{12,64}', i)]
    if not ids:
        return []
    found = ctx.command('docker', 'inspect', *ids)
    if found.rc != 0:
        raise HostError(f'docker inspect: exit {found.rc}: {found.out.strip()[:200]}')
    try:
        items = json.loads(found.out)
    except ValueError as err:
        raise HostError('docker inspect: output that is not JSON') from err
    return [_container(item.get('Name', ''), item.get('Image', ''), (item.get('Config') or {}).get('Image', ''),
                       bool((item.get('State') or {}).get('Running')), item.get('HostConfig') or {},
                       _mounts_from_inspect(item)) for item in items]


def docker_data_root(ctx: Ctx) -> str:
    text = ctx.host.read('/etc/docker/daemon.json')
    if text:
        try:
            config = json.loads(text)
        except ValueError as err:
            raise HostError('/etc/docker/daemon.json is not JSON') from err
        root = config.get('data-root') or config.get('graph')
        if root:
            return clean(root)
    return '/var/lib/docker'


def docker_containers_stored(ctx: Ctx, data_root: str) -> List[Container]:
    base = posixpath.join(data_root, 'containers')
    out = []
    for cid in ctx.host.listdir(base) or []:
        folder = posixpath.join(base, cid)
        config_text = ctx.host.read(posixpath.join(folder, 'config.v2.json'))
        host_text = ctx.host.read(posixpath.join(folder, 'hostconfig.json'))
        if config_text is None or host_text is None:
            raise HostError(f'{folder}: config.v2.json or hostconfig.json is missing')
        try:
            config, host_config = json.loads(config_text), json.loads(host_text)
        except ValueError as err:
            raise HostError(f'{folder}: a file that is not JSON') from err
        out.append(_container(config.get('Name', cid), config.get('Image', ''),
                              (config.get('Config') or {}).get('Image', ''),
                              bool((config.get('State') or {}).get('Running')), host_config,
                              _mounts_from_files(config, host_config)))
    return out


def read_allow_list(ctx: Ctx) -> Tuple[Set[Tuple[str, str]], Optional[str]]:
    """The owner's list: (name, image id) pairs, and a reason when the file cannot be trusted."""
    st = ctx.trust.stat(ALLOW_LIST)
    if st is None:
        return set(), None
    unsafe = ctx.trust.control(ALLOW_LIST)
    if st.kind != 'file' or st.uid != 0 or unsafe:
        why = f'{mode_text(st)}; {unsafe}' if unsafe else mode_text(st)
        return set(), f'{ALLOW_LIST} is not root\'s alone ({why}); it counts as empty'
    pairs = set()
    for line in (ctx.host.read(ALLOW_LIST) or '').splitlines():
        line = line.split('#', 1)[0].strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) == 2:
            pairs.add((parts[0], _image_id(parts[1])))
    return pairs, None


def _image_id(value: str) -> str:
    return value if value.startswith('sha256:') else f'sha256:{value}'


def _mount_info(ctx: Ctx) -> List[Tuple[str, Set[str]]]:
    """(mount point, per-mount options) from /proc/self/mountinfo, longest mount point first."""
    text = ctx.host.read('/proc/self/mountinfo')
    if text is None:
        raise HostError('/proc/self/mountinfo is not there')
    mounts = []
    for line in text.splitlines():
        fields = line.split()
        if len(fields) < 6:
            continue
        point = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m.group(1), 8)), fields[4])
        mounts.append((clean(point), set(fields[5].split(','))))
    return sorted(mounts, key=lambda m: len(m[0]), reverse=True)


def _mount_options(mounts: List[Tuple[str, Set[str]]], path: str) -> Set[str]:
    for point, options in mounts:
        if path == point or point == '/' or path.startswith(point + '/'):
            return options
    return set()


def _within(path: str, base: str) -> bool:
    return path == base or path.startswith(base.rstrip('/') + '/')


NAMESPACE_FIELDS = ('PidMode', 'IpcMode', 'UTSMode', 'UsernsMode')


def container_findings(ctx: Ctx, c: Container, allowed: Set[Tuple[str, str]],
                       mounts: List[Tuple[str, Set[str]]]) -> List[str]:
    label = f'{c.name} ({c.image_ref or "?"}, {c.image[:19] or "no image id"})'
    found = [f'{label}: {finding}' for finding in _settings_findings(c, allowed)]
    for m in c.mounts:
        if not m.source.startswith('/'):
            continue  # a named volume before the daemon resolved it: its path is under the data root
        why = _mount_finding(ctx, m, mounts)
        if why:
            found.append(f'{label}: mount {clean(m.source)} -> {m.target} ({"rw" if m.rw else "ro"}): {why}')
    return found


def _settings_findings(c: Container, allowed: Set[Tuple[str, str]]) -> List[str]:
    found = []
    listed = bool(c.image) and (c.name, _image_id(c.image)) in allowed
    if (c.running or c.restart not in ('no', '')) and not listed:
        state = 'running' if c.running else f'restart policy {c.restart}'
        found.append(f'{state}, and not on the owner\'s list')
    hc = c.host
    if hc.get('Privileged'):
        found.append('privileged')
    found += [f'{field}=host' for field in NAMESPACE_FIELDS if (hc.get(field) or '') == 'host']
    extra = sorted({cap.upper().removeprefix('CAP_') for cap in hc.get('CapAdd') or []} - DOCKER_DEFAULT_CAPS)
    if extra:
        found.append(f'adds capabilities {",".join(extra)}')
    if hc.get('Devices'):
        found.append(f'maps {len(hc["Devices"])} device(s)')
    return found


def _mount_finding(ctx: Ctx, m: Mount, mounts: List[Tuple[str, Set[str]]]) -> Optional[str]:
    """Why a container's mount fails the check, or None."""
    source = clean(m.source)
    final, reachable = ctx.trust.resolve(source)
    source_st = ctx.trust.stat(final) if final else None
    if (source_st and source_st.kind == 'socket') or source.endswith('.sock'):
        return 'a socket'
    protected = [p for p in PROTECTED if _within(p, source) or (p != '/etc' and _within(source, p))]
    if protected or (_within(source, '/etc') and m.rw):
        return f'opens {", ".join(protected) or source}'
    unsafe = ctx.trust.control(source)
    if unsafe:
        return f'the agent can write it: {unsafe}'
    if final and source_st and reachable and _setuid_mount(ctx, final, source_st, mounts):
        return 'the agent can reach and run files from it on a mount without nosuid (a setuid file there runs as root)'
    return None


def _setuid_mount(ctx: Ctx, path: str, st: Stat, mounts: List[Tuple[str, Set[str]]]) -> bool:
    """A file that the container's root makes setuid there runs as root for the agent: the agent reaches the
    path, can search or run it, and the mount under it does not carry nosuid."""
    return 'nosuid' not in _mount_options(mounts, path) and ctx.trust.allows(path, st, X)


def check_pf1(ctx: Ctx) -> Result:
    expected = ('no running or restart-policy container off the owner\'s list, no privileged or host-namespace '
                'container, no added capability or device, no bind the agent can write or run setuid files from, '
                'no bind of a socket, /, /etc, /root or /var/lib/purplemux; a stopped store has docker.socket masked')
    state = ctx.command('systemctl', 'is-active', 'docker.service').out.strip().splitlines()
    state_word = state[0] if state else ''
    details: List[str] = []
    allowed, list_problem = read_allow_list(ctx)
    if list_problem:
        details.append(list_problem)
    if state_word == 'active':
        containers = docker_containers_live(ctx)
        how = f'docker.service active; {len(containers)} container(s) read by docker inspect'
    elif state_word in ('inactive', 'failed', 'unknown'):
        data_root = docker_data_root(ctx)
        containers = docker_containers_stored(ctx, data_root)
        socket = ctx.command('systemctl', 'is-enabled', 'docker.socket').out.strip().splitlines()
        socket_word = socket[0] if socket else ''
        how = (f'docker.service {state_word}; {len(containers)} container(s) read from '
               f'{data_root}/containers; docker.socket {socket_word or "(no answer)"}')
        has_store = ctx.trust.stat(data_root) is not None
        if has_store and socket_word not in ('masked', 'not-found'):
            details.append(f'the store {data_root} is stopped and docker.socket is {socket_word}, not masked')
    else:
        measured = f'docker.service is {state_word or "(no answer)"}: run again when it settles'
        return Result('PF1', 'REFUSE', 'docker', expected, measured, ())
    mounts = _mount_info(ctx)
    for c in containers:
        details += container_findings(ctx, c, allowed, mounts)
    status = 'REFUSE' if details else 'PASS'
    return Result('PF1', status, 'docker', expected, f'{how}; {len(details)} finding(s)', tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF2: unix sockets that accept
# --------------------------------------------------------------------------------------------------------------

#: The allow-list. `{uid}` is the agent's uid. A pattern ending in `/*` covers every
#: socket below that directory.
SOCKET_ALLOW = (
    '/run/user/{uid}/*', '/tmp/tmux-{uid}/*', '/run/purplemux/agent.sock',
    '/run/dbus/system_bus_socket', '/var/run/dbus/system_bus_socket',
    '/run/systemd/journal/*',
    '/run/snapd.socket', '/run/snapd-snap.socket',
    '/run/tailscale/tailscaled.sock',
    '/run/systemd/userdb/*',
    '/run/systemd/resolve/*',
)
#: Filesystem sockets added after a review of a host report. Empty: an unknown socket refuses.
SOCKET_REVIEWED: Tuple[str, ...] = ()
#: Abstract socket names (without the leading @) added after a review of a host report. Empty: every abstract
#: socket refuses, because the kernel checks no permission on an abstract name.
ABSTRACT_REVIEWED: Tuple[str, ...] = ()

_ACCEPTCON = 0x10000


def _socket_allowed(path: str, uid: int) -> bool:
    for pattern in SOCKET_ALLOW + SOCKET_REVIEWED:
        pattern = pattern.replace('{uid}', str(uid))
        if pattern.endswith('/*'):
            if path.startswith(pattern[:-1]):
                return True
        elif path == pattern:
            return True
    return False


def _socket_owners(ctx: Ctx) -> Dict[str, str]:
    """inode -> the processes `ss -xlp` names, for the report only."""
    owners: Dict[str, str] = {}
    try:
        found = ctx.command('ss', '-xlp')
    except HostError:
        return owners  # the names only label the report; /proc/net/unix decides
    if found.rc != 0:
        return owners
    for line in found.out.splitlines()[1:]:
        parts = line.split()
        users = re.search(r'users:\(\((.*)\)\)', line)
        if len(parts) >= 6 and parts[5].isdigit() and users:
            owners[parts[5]] = ','.join(re.findall(r'"([^"]+)"', users.group(1)))
    return owners


def unix_sockets(ctx: Ctx) -> List[Tuple[str, str]]:
    """(path, inode) of every unix socket that accepts: a listening stream or seqpacket socket, and a datagram
    socket with a name. One entry for each path. A path that holds a space is read whole."""
    text = ctx.host.read('/proc/net/unix')
    if text is None:
        raise HostError('/proc/net/unix is not there')
    out: Dict[str, str] = {}
    for line in text.splitlines()[1:]:
        fields = line.split(None, 7)  # the path is the rest of the line
        if len(fields) < 8:
            continue
        flags, kind, state, inode, path = int(fields[3], 16), int(fields[4], 16), fields[5], fields[6], fields[7]
        listens = kind in (1, 5) and flags & _ACCEPTCON and state == '01'
        # A datagram socket with a name receives from any sender that can reach the name. Its St column reads 01
        # or 03 on a receiving socket (measured), so the state does not decide it.
        if listens or kind == 2:
            out.setdefault(path, inode)
    return list(out.items())


def check_pf2(ctx: Ctx) -> Result:
    expected = ('every unix socket that accepts is on the allow-list, or the agent cannot connect to it; every '
                'abstract name is reviewed')
    sockets = unix_sockets(ctx)
    owners = _socket_owners(ctx)
    details: List[str] = []
    for path, inode in sockets:
        who = f' [{owners[inode]}]' if inode in owners else ''
        if path.startswith('@'):
            if path[1:] not in ABSTRACT_REVIEWED:
                details.append(f'{path}{who}: an abstract socket that is not reviewed (any process can connect)')
            continue
        if not path.startswith('/'):
            details.append(f'{path}{who}: a relative path, so it cannot be checked')
            continue
        if _socket_allowed(path, ctx.agent.uid):
            continue
        may, why = ctx.trust.agent_may(path, W)
        if may:
            details.append(f'{path}{who}: the agent can connect: {why}')
    status = 'REFUSE' if details else 'PASS'
    return Result('PF2', status, 'sockets', expected,
                  f'{len(sockets)} socket(s) that accept; {len(details)} the agent can reach off the list',
                  tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF5: paths that root acts on
# --------------------------------------------------------------------------------------------------------------

#: systemd's system unit search path, highest precedence first.
UNIT_DIRS = ('/etc/systemd/system.control', '/run/systemd/system.control', '/run/systemd/transient',
             '/run/systemd/generator.early', '/etc/systemd/system', '/etc/systemd/system.attached',
             '/run/systemd/system', '/run/systemd/system.attached', '/run/systemd/generator',
             '/usr/local/lib/systemd/system', '/usr/lib/systemd/system', '/lib/systemd/system',
             '/run/systemd/generator.late')
UNIT_SUFFIXES = ('.service', '.path', '.timer', '.socket')
UNIT_PATH_KEYS = re.compile(r'^(Exec[A-Za-z]*|Path[A-Za-z]*|DirectoryNotEmpty|EnvironmentFile|WorkingDirectory|'
                            r'RootDirectory)$')
#: Keys whose path the service's own user acts on: skipped for a service that does not run as root.
RUN_AS_KEYS = re.compile(r'^(Exec[A-Za-z]*|WorkingDirectory|RootDirectory)$')
UDEV_DIRS = ('/etc/udev/rules.d', '/run/udev/rules.d', '/usr/lib/udev/rules.d', '/lib/udev/rules.d')
UDEV_PROGRAM = re.compile(r'\b(?:RUN(?:\{[a-z]+\})?|PROGRAM|IMPORT\{program\})\s*[+!:]?=+\s*"([^"]*)"')
APT_HOOK = re.compile(r'([A-Za-z:]*(?:Pre-Invoke|Post-Invoke(?:-Success)?|Pre-Install-Pkgs))'
                      r'\s*(\{(?:[^{}]|\{[^{}]*\})*\}|"[^"]*")', re.IGNORECASE)
SSHD_COMMANDS = re.compile(r'^\s*(AuthorizedKeysCommand|AuthorizedPrincipalsCommand)\s+(.+)$', re.IGNORECASE)
REVIEW_TREE = '/var/lib/purplemux-review'


def command_paths(text: str) -> List[str]:
    """Absolute paths in a command line: each word that starts with /, after a redirection (`>/x`, `2>/x`) or
    after `=` (`--conf=/x`), also inside a quoted word (`sh -c "..."`). A word with `%` or `$` is expanded at run
    time: its directory before the first expansion is checked instead, because the agent that controls that
    directory controls every path below it."""
    try:
        words = shlex.split(text, comments=False, posix=True)
    except ValueError:
        words = text.split()
    found = []
    for word in words:
        for token in word.split():
            token = token.strip('"\';()').lstrip('0123456789<>&|')
            if '=' in token and not token.startswith('/'):
                token = token.split('=', 1)[1]
            cut = min((token.index(c) for c in '%$' if c in token), default=-1)
            if cut >= 0:
                token = token[:cut].rsplit('/', 1)[0] if '/' in token[:cut] else ''
            if token.startswith('/'):
                found.append(clean(token))
    return found


class UnitFiles(NamedTuple):
    #: unit name -> its unit files, highest precedence first (the first is the one systemd loads)
    fragments: Dict[str, List[str]]
    #: unit name (or a drop-in folder's name without `.d`) -> its drop-ins, sorted by file name; a name in two
    #: folders counts once, from the folder with the higher precedence
    dropins: Dict[str, List[str]]


def unit_files(ctx: Ctx) -> UnitFiles:
    fragments: Dict[str, List[str]] = {}
    dropins: Dict[str, Dict[str, str]] = {}
    seen_dirs: Set[str] = set()
    for base in UNIT_DIRS:
        final, _ = ctx.trust.resolve(base)
        if final is None or final in seen_dirs:
            continue
        seen_dirs.add(final)
        for name in ctx.host.listdir(base) or []:
            path = posixpath.join(base, name)
            st = ctx.trust.stat(path)
            if name.endswith(UNIT_SUFFIXES):
                fragments.setdefault(name, []).append(path)
            elif name.endswith('.d') and st and st.kind == 'dir':
                found = dropins.setdefault(name[:-2], {})
                for conf in ctx.host.listdir(path) or []:
                    if conf.endswith('.conf'):
                        found.setdefault(conf, posixpath.join(path, conf))
    return UnitFiles(fragments, {unit: [found[n] for n in sorted(found)] for unit, found in dropins.items()})


class UnitPaths(NamedTuple):
    paths: List[Tuple[str, str]]
    skipped_users: int


def _unit_lines(ctx: Ctx, file: str) -> List[Tuple[str, str]]:
    out = []
    for raw in (ctx.host.read(file) or '').replace('\\\n', ' ').splitlines():
        raw = raw.strip()
        if '=' not in raw or raw.startswith(('#', ';', '[')):
            continue
        key, value = (part.strip() for part in raw.split('=', 1))
        out.append((key, value))
    return out


def _runs_as_root(lines: Iterable[Tuple[str, str]]) -> bool:
    """The user of a service from its loaded unit file, then its drop-ins in order: the last `User=` wins (an empty
    one resets it), and `DynamicUser=yes` is never root."""
    user, dynamic = '', False
    for key, value in lines:
        if key == 'User':
            user = value
        elif key == 'DynamicUser':
            dynamic = value.lower() in ('yes', 'true', '1', 'on')
    return not dynamic and user in ('', 'root', '0')


def unit_paths(ctx: Ctx) -> UnitPaths:
    """Each unit file and drop-in, and every path its Exec*, Path*, EnvironmentFile, WorkingDirectory and
    RootDirectory lines name. The user comes from the unit file systemd loads and the drop-ins on it. For a service
    that does not run as root, the Exec, WorkingDirectory and RootDirectory lines are skipped, except the Exec lines
    with a `+` or `!` prefix, which run with full privileges. A shadowed unit file is checked too, under the same
    user rule. A drop-in folder with no unit file of its name (a type or prefix folder such as `service.d`) counts
    as root."""
    found = unit_files(ctx)
    out: List[Tuple[str, str]] = []
    skipped = 0
    for unit in sorted(set(found.fragments) | set(found.dropins)):
        fragments = found.fragments.get(unit, [])
        dropins = found.dropins.get(unit, [])
        by_file = {file: _unit_lines(ctx, file) for file in fragments + dropins}
        loaded = [line for file in fragments[:1] + dropins for line in by_file[file]]
        as_root = _runs_as_root(loaded) if fragments else True
        for file, lines in by_file.items():
            out.append((file, f'unit file of {unit}'))
            for key, value in lines:
                if not UNIT_PATH_KEYS.match(key) or not value:
                    continue
                runs_as = bool(RUN_AS_KEYS.match(key))
                prefix = re.match(r'^[@\-:+!~]*', value).group(0) if runs_as else ''
                privileged = key.startswith('Exec') and ('+' in prefix or '!' in prefix)
                if runs_as and not as_root and not privileged:
                    skipped += 1
                    continue
                value = value[len(prefix):]
                if key == 'EnvironmentFile':
                    value = value.lstrip('-')
                for path in command_paths(value):
                    out.append((path, f'{key} in {file}'))
    return UnitPaths(out, skipped)


def cron_paths(ctx: Ctx) -> Tuple[List[Tuple[str, str]], int]:
    out = []
    skipped = 0
    files = ['/etc/crontab'] + [posixpath.join('/etc/cron.d', n) for n in ctx.host.listdir('/etc/cron.d') or []]
    for file in files:
        for raw in (ctx.host.read(file) or '').splitlines():
            line = raw.strip()
            if not line or line.startswith('#') or re.match(r'^[A-Za-z_][A-Za-z0-9_]*\s*=', line):
                continue
            fields = line.split()
            if line.startswith('@'):
                user, command = (fields[1], ' '.join(fields[2:])) if len(fields) > 2 else ('', '')
            else:
                user, command = (fields[5], ' '.join(fields[6:])) if len(fields) > 6 else ('', '')
            if user not in ('root', '0'):
                skipped += 1
                continue
            out += [(p, f'a root cron line in {file}') for p in command_paths(command)]
    return out, skipped


def udev_paths(ctx: Ctx) -> List[Tuple[str, str]]:
    out = []
    for base in UDEV_DIRS:
        for name in ctx.host.listdir(base) or []:
            if not name.endswith('.rules'):
                continue
            file = posixpath.join(base, name)
            out.append((file, 'udev rules file'))
            for raw in (ctx.host.read(file) or '').splitlines():
                if raw.lstrip().startswith('#'):
                    continue
                for command in UDEV_PROGRAM.findall(raw):
                    words = command.split()
                    if words and not words[0].startswith('/'):
                        out += [(posixpath.join(d, words[0]), f'a udev program in {file}')
                                for d in ('/usr/lib/udev', '/lib/udev')]
                    out += [(p, f'a udev program in {file}') for p in command_paths(command)]
    return out


def pam_exec_paths(ctx: Ctx) -> List[Tuple[str, str]]:
    out = []
    for name in ctx.host.listdir('/etc/pam.d') or []:
        file = posixpath.join('/etc/pam.d', name)
        for raw in (ctx.host.read(file) or '').splitlines():
            line = raw.split('#', 1)[0]
            if 'pam_exec.so' not in line:
                continue
            after = line.split('pam_exec.so', 1)[1]
            out += [(p, f'pam_exec in {file}') for p in command_paths(after)]
    return out


def ld_so_paths(ctx: Ctx) -> List[Tuple[str, str]]:
    out = []
    files = ['/etc/ld.so.conf'] + [posixpath.join('/etc/ld.so.conf.d', n)
                                   for n in ctx.host.listdir('/etc/ld.so.conf.d') or [] if n.endswith('.conf')]
    for file in files:
        for raw in (ctx.host.read(file) or '').splitlines():
            line = raw.split('#', 1)[0].strip()
            if line.startswith('/'):
                out.append((clean(line.split()[0]), f'library directory in {file}'))
    return out


def apt_hook_paths(ctx: Ctx) -> List[Tuple[str, str]]:
    out = []
    files = ['/etc/apt/apt.conf'] + [posixpath.join('/etc/apt/apt.conf.d', n)
                                     for n in ctx.host.listdir('/etc/apt/apt.conf.d') or []]
    for file in files:
        text = ctx.host.read(file) or ''
        text = re.sub(r'(?m)^\s*(//|#).*$', '', text)
        for key, body in APT_HOOK.findall(text):
            for command in re.findall(r'"([^"]*)"', body):
                out += [(p, f'{key} in {file}') for p in command_paths(command)]
    return out


def sshd_paths(ctx: Ctx) -> List[Tuple[str, str]]:
    out = []
    extra = [n for n in ctx.host.listdir('/etc/ssh/sshd_config.d') or [] if n.endswith('.conf')]
    files = ['/etc/ssh/sshd_config'] + [posixpath.join('/etc/ssh/sshd_config.d', n) for n in extra]
    for file in files:
        for raw in (ctx.host.read(file) or '').splitlines():
            found = SSHD_COMMANDS.match(raw.split('#', 1)[0])
            if found:
                out += [(p, f'{found.group(1)} in {file}') for p in command_paths(found.group(2))]
    return out


def tree(ctx: Ctx, base: str) -> List[str]:
    """Every path under [base], links not followed, [base] first."""
    out = []
    stack = [base]
    while stack:
        path = stack.pop()
        st = ctx.trust.stat(path)
        if st is None:
            continue
        out.append(path)
        if st.kind == 'dir':
            stack += [posixpath.join(path, n) for n in reversed(ctx.host.listdir(path) or [])]
    return out


def check_pf5(ctx: Ctx) -> Result:
    expected = ('the agent cannot write, replace or create any path under /etc, any path a root unit, root cron '
                'line, udev rule, pam_exec, ld.so.conf, apt hook or sshd command names, or any path under '
                f'{REVIEW_TREE}')
    targets: List[Tuple[str, str]] = [(p, '/etc') for p in tree(ctx, '/etc')]
    units = unit_paths(ctx)
    cron, cron_skipped = cron_paths(ctx)
    targets += units.paths + cron + udev_paths(ctx) + pam_exec_paths(ctx) + ld_so_paths(ctx)
    targets += apt_hook_paths(ctx) + sshd_paths(ctx)
    targets += [(p, REVIEW_TREE) for p in tree(ctx, REVIEW_TREE)]
    details = []
    checked: Set[str] = set()
    for path, source in targets:
        if path in checked:
            continue
        checked.add(path)
        unsafe = ctx.trust.control(path)
        if unsafe:
            details.append(f'{path} ({source}): {unsafe}')
    measured = (f'{len(checked)} path(s) checked; {len(details)} the agent controls; skipped as not root: '
                f'{units.skipped_users} unit line(s), {cron_skipped} cron line(s)')
    return Result('PF5', 'REFUSE' if details else 'PASS', 'root paths', expected, measured, tuple(details))


# --------------------------------------------------------------------------------------------------------------
# Shared readers: commands that several checks ask, and the first line of an answer
# --------------------------------------------------------------------------------------------------------------

def _first_line(text: str) -> str:
    lines = text.strip().splitlines()
    return lines[0][:200] if lines else '(no output)'


def _unit_absent(word: str) -> bool:
    return word == 'not-found' or 'No such file' in word


def _passwd_line(ctx: Ctx, user: str) -> Optional[List[str]]:
    """The passwd fields of [user] (NSS), or None when there is no such user."""
    found = ctx.command('getent', 'passwd', user)
    if found.rc == 2 or (found.rc == 0 and not found.out.strip()):
        return None
    if found.rc != 0:
        raise HostError(f'getent passwd {user}: exit {found.rc}')
    fields = found.out.strip().splitlines()[0].split(':')
    if len(fields) < 7 or not (fields[2].isdigit() and fields[3].isdigit()):
        raise HostError(f'getent passwd {user}: a line that does not parse')
    return fields


def passwd_status(ctx: Ctx, user: str) -> str:
    """The second field of `passwd -S`: P (a usable password), L (locked) or NP (no password)."""
    found = ctx.command('passwd', '-S', user)
    fields = found.out.split()
    if found.rc != 0 or len(fields) < 2 or fields[0] != user:
        raise HostError(f'passwd -S {user}: exit {found.rc}: {_first_line(found.out)}')
    return fields[1]


def sudo_rules(ctx: Ctx, user: str) -> List[str]:
    """The rules that `sudo -l -U` lists for [user], each with its spaces made single. sudo logs the listing."""
    found = ctx.command('sudo', '-l', '-U', user)
    if 'is not allowed to run sudo' in found.out:
        return []
    lines = found.out.splitlines()
    for index, line in enumerate(lines):
        if line.startswith(f'User {user} may run the following commands'):
            return [' '.join(rule.split()) for rule in lines[index + 1:] if rule.strip()]
    raise HostError(f'sudo -l -U {user}: exit {found.rc}: {_first_line(found.out)}')


def _root_list(ctx: Ctx, path: str) -> Tuple[Optional[List[str]], Optional[str]]:
    """The lines of a list that only root can change, and the reason when it is not such a list."""
    st = ctx.trust.stat(path)
    if st is None:
        return None, f'{path} is not there'
    unsafe = ctx.trust.control(path)
    if st.kind != 'file' or st.uid != 0 or unsafe:
        why = f'{mode_text(st)}; {unsafe}' if unsafe else mode_text(st)
        return None, f'{path} is not root\'s alone ({why})'
    lines = [line.split('#', 1)[0].strip() for line in (ctx.host.read(path) or '').splitlines()]
    return [line for line in lines if line], None


# --------------------------------------------------------------------------------------------------------------
# PF3: Tailscale's operator and its SSH server
# --------------------------------------------------------------------------------------------------------------

TAILSCALE_SOCKET = '/run/tailscale/tailscaled.sock'


def check_pf3(ctx: Ctx) -> Result:
    expected = 'no Tailscale operator user, and Tailscale SSH off'
    if not ctx.has('tailscale'):
        if ctx.trust.stat(TAILSCALE_SOCKET) is not None:
            raise HostError(f'{TAILSCALE_SOCKET} is there, but the tailscale command is not')
        return Result('PF3', 'PASS', 'tailscale', expected, 'Tailscale is not installed', ())
    found = ctx.command('tailscale', 'debug', 'prefs')
    if found.rc != 0 or '{' not in found.out:
        raise HostError(f'tailscale debug prefs: exit {found.rc}: {_first_line(found.out)}')
    try:
        prefs = json.loads(found.out[found.out.index('{'):])
    except ValueError as err:
        raise HostError('tailscale debug prefs: output that is not JSON') from err
    if not isinstance(prefs, dict):
        raise HostError('tailscale debug prefs: output that is not an object')
    # Only these two fields are read or printed.
    operator = str(prefs.get('OperatorUser') or '')
    ssh = bool(prefs.get('RunSSH'))
    details = []
    if operator:
        details.append(f'the operator user is {operator}: it can change Tailscale settings')
    if ssh:
        details.append('Tailscale SSH is on: its server runs as root')
    measured = f'operator {operator or "(none)"}; SSH {"on" if ssh else "off"}'
    return Result('PF3', 'REFUSE' if details else 'PASS', 'tailscale', expected, measured, tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF4: LXD
# --------------------------------------------------------------------------------------------------------------

LXD_SOCKETS = ('/var/snap/lxd/common/lxd/unix.socket', '/var/snap/lxd/common/lxd-user/unix.socket')
SNAP_BLOBS = '/var/lib/snapd/snaps'


def snap_installed(ctx: Ctx, name: str) -> Tuple[bool, str]:
    """Whether the snap [name] is installed, and how that was read. snapd is asked only when it runs: a call to
    its socket starts a stopped snapd. A stopped snapd is read from its files: the snap's blobs and /snap/<name>."""
    if not ctx.has('snap'):
        blobs = [n for n in ctx.host.listdir(SNAP_BLOBS) or [] if n.startswith(f'{name}_')]
        return bool(blobs) or ctx.trust.stat(f'/snap/{name}') is not None, 'no snap command; files read'
    state = _first_line(ctx.command('systemctl', 'is-active', 'snapd.service').out)
    if state != 'active':
        blobs = [n for n in ctx.host.listdir(SNAP_BLOBS) or [] if n.startswith(f'{name}_') and n.endswith('.snap')]
        return bool(blobs) or ctx.trust.stat(f'/snap/{name}') is not None, f'snapd {state}; files read'
    found = ctx.command('snap', 'list', name)
    rows = [line.split()[0] for line in found.out.splitlines()[1:] if line.split()]
    if found.rc == 0 and name in rows:
        return True, 'snap list'
    if found.rc != 0 and 'no matching snaps' in found.out:
        return False, 'snap list'
    raise HostError(f'snap list {name}: exit {found.rc}: {_first_line(found.out)}')


def check_pf4(ctx: Ctx) -> Result:
    expected = 'no lxd-installer.socket unit, no lxd snap, and no LXD socket'
    details = []
    unit = _first_line(ctx.command('systemctl', 'is-enabled', 'lxd-installer.socket').out)
    if not _unit_absent(unit):
        details.append(f'lxd-installer.socket is {unit}')
    installed, how = snap_installed(ctx, 'lxd')
    if installed:
        details.append('the lxd snap is installed')
    for path in LXD_SOCKETS:
        if ctx.trust.resolve(path)[0] is not None:
            details.append(f'{path} is there')
    measured = f'lxd-installer.socket {unit}; lxd snap {"installed" if installed else "absent"} ({how})'
    return Result('PF4', 'REFUSE' if details else 'PASS', 'lxd', expected, measured, tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF6: what each live gid opens
# --------------------------------------------------------------------------------------------------------------

PF6_ROOTS = ('/dev', '/etc', '/run', '/var/log')
LOG_ROOTS = ('/var/log', '/run/log')
PF6_MAX_LINES = 20


def _access(trust: PathTrust, path: str, st: Stat) -> Set[str]:
    """What the agent of [trust] gets on [path]: read and write, if it can reach it at all."""
    if not trust.resolve(path)[1]:
        return set()
    return {word for word, bit in (('read', R), ('write', W)) if trust.allows(path, st, bit)}


def _pf6_objects(ctx: Ctx) -> Iterable[Tuple[str, Stat]]:
    """Every object under the roots and every named socket that the agent reaches with its full gid set. Links
    are not followed: their targets are objects of their own. A directory that the agent owns is its own and is
    not entered."""
    seen: Set[str] = set()
    starts = list(PF6_ROOTS) + [path for path, _ in unix_sockets(ctx) if path.startswith('/')]
    for base in starts:
        final, reachable = ctx.trust.resolve(base)
        if final is None or not reachable:
            continue
        stack = [final]
        while stack:
            path = stack.pop()
            st = ctx.trust.stat(path)
            if path in seen or st is None or st.kind == 'link':
                continue
            seen.add(path)
            if st.uid == ctx.agent.uid:
                continue
            yield path, st
            if st.kind == 'dir' and ctx.trust.allows(path, st, X):
                stack += [posixpath.join(path, n) for n in ctx.host.listdir(path) or []]


def check_pf6(ctx: Ctx) -> Result:
    expected = 'each live gid of the agent opens nothing beyond log reads'
    live = [g for g in ctx.agent.gids if 'live' in ctx.agent.sources.get(g, set())]
    without = {g: PathTrust(ctx.host, ctx.agent._replace(gids=tuple(x for x in ctx.agent.gids if x != g)), ctx.trust)
               for g in live}
    logs = {g: 0 for g in live}
    more: Dict[int, List[str]] = {g: [] for g in live}
    count = 0
    for path, st in _pf6_objects(ctx):
        count += 1
        full = _access(ctx.trust, path, st)
        if not full:
            continue
        for g in live:
            gained = full - _access(without[g], path, st)
            if not gained:
                continue
            if gained == {'read'} and any(_within(path, base) for base in LOG_ROOTS):
                logs[g] += 1
            else:
                more[g].append(f'{path} ({st.kind}, {mode_text(st)}): {"+".join(sorted(gained))}')
    notes, details = [], []
    for g in live:
        name = f'gid {g} ({ctx.agent.group_names.get(g, "?")})'
        notes.append(f'{name}: {logs[g]} log read(s); {len(more[g])} other')
        details += [f'{name}: {line}' for line in more[g][:PF6_MAX_LINES]]
        if len(more[g]) > PF6_MAX_LINES:
            details.append(f'{name}: and {len(more[g]) - PF6_MAX_LINES} more')
    measured = f'{len(live)} live gid(s); {count} object(s) the agent reaches; {len(details)} beyond a log read'
    return Result('PF6', 'REFUSE' if details else 'PASS', 'live gids', expected, measured, tuple(details),
                  tuple(notes))


# --------------------------------------------------------------------------------------------------------------
# PF7: the agent's password, sudo rules and sudo timestamps
# --------------------------------------------------------------------------------------------------------------

#: The one sudo rule the agent keeps: the deploy helper, as `sudo -l -U` prints it.
SUDO_ALLOWED = ('(root) NOPASSWD: /usr/local/sbin/purplemux-deploy',)
#: sudo-rs keeps a record per uid; sudo keeps one per user name.
SUDO_TIMESTAMPS = ('/var/run/sudo-rs/ts/{uid}', '/run/sudo/ts/{user}')


def check_pf7(ctx: Ctx) -> Result:
    user = ctx.agent.name
    expected = f'{user}\'s password locked (L), no sudo rule but the deploy helper\'s, no sudo timestamp record'
    details = []
    status = passwd_status(ctx, user)
    if status not in ('L', 'LK'):
        details.append(f'passwd -S {user}: {status}, not locked')
    rules = sudo_rules(ctx, user)
    details += [f'a sudo rule: {rule}' for rule in rules if rule not in SUDO_ALLOWED]
    for pattern in SUDO_TIMESTAMPS:
        path = pattern.format(uid=ctx.agent.uid, user=user)
        if ctx.trust.resolve(path)[0] is not None:
            details.append(f'{path}: a sudo timestamp record')
    measured = f'password {status}; {len(rules)} sudo rule(s)'
    return Result('PF7', 'REFUSE' if details else 'PASS', 'password and sudo', expected, measured, tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF8: polkit
# --------------------------------------------------------------------------------------------------------------

POLKIT_RULE_DIRS = ('/etc/polkit-1/rules.d', '/usr/share/polkit-1/rules.d')
POLKIT_PKLA_DIRS = ('/etc/polkit-1/localauthority', '/var/lib/polkit-1/localauthority')
POLKIT_ACTIONS = '/usr/share/polkit-1/actions'
#: Action ids with a `yes` default, added after a review of a host report. Empty: every such action refuses.
ACTIONS_REVIEWED: Tuple[str, ...] = ()
_JS_CALL = re.compile(r'polkit\s*\.\s*(addRule|addAdminRule)\s*\(')
_JS_USER = re.compile(r'subject\s*\.\s*user\s*===?\s*["\']([^"\']+)["\']')
_JS_GROUP = re.compile(r'subject\s*\.\s*isInGroup\s*\(\s*["\']([^"\']+)["\']\s*\)')
_JS_IDENTITY = re.compile(r'["\']unix-(user|group|netgroup):([^"\']+)["\']')


class PolkitRule(NamedTuple):
    file: str
    kind: str  # addRule or addAdminRule
    yes: bool
    users: Set[str]
    groups: Set[str]
    identities: List[Tuple[str, str]]

    def names(self, user: str, groups: Set[str]) -> bool:
        """Whether this rule applies to [user] with [groups]: it names one of them, or names no identity at all."""
        if self.kind == 'addAdminRule':
            return any((kind == 'user' and name in (user, '*')) or (kind == 'group' and name in groups)
                       for kind, name in self.identities)
        if not self.users and not self.groups:
            return True
        return user in self.users or bool(self.groups & groups)


def _comment_end(text: str, at: int) -> int:
    """The index after a comment that starts at [at], or -1 when no comment starts there."""
    if text.startswith('//', at):
        end = text.find('\n', at)
        return len(text) if end < 0 else end
    if text.startswith('/*', at):
        end = text.find('*/', at + 2)
        return len(text) if end < 0 else end + 2
    return -1


def strip_js_comments(text: str) -> str:
    """JavaScript text without its comments. A comment marker inside a string stays."""
    at, quote, kept = 0, '', []
    while at < len(text):
        end = -1 if quote else _comment_end(text, at)
        if end >= 0:
            at = end
            continue
        char = text[at]
        kept.append(char)
        if quote and char == '\\':
            kept.append(text[at + 1:at + 2])
            at += 1
        elif char == quote:
            quote = ''
        elif not quote and char in '"\'`':
            quote = char
        at += 1
    return ''.join(kept)


def _js_body(text: str, start: int) -> str:
    """The text (without comments) from [start], just after an opening parenthesis, to its closing one. A
    parenthesis or brace inside a string does not count."""
    depth, at, quote = 1, start, ''
    while at < len(text) and depth:
        char = text[at]
        if quote and char == '\\':
            at += 1
        elif char == quote:
            quote = ''
        elif not quote and char in '"\'`':
            quote = char
        elif not quote and char in '({[':
            depth += 1
        elif not quote and char in ')}]':
            depth -= 1
        at += 1
    return text[start:at]


def polkit_rules(ctx: Ctx) -> List[PolkitRule]:
    out = []
    for base in POLKIT_RULE_DIRS:
        for name in ctx.host.listdir(base) or []:
            if not name.endswith('.rules'):
                continue
            file = posixpath.join(base, name)
            text = strip_js_comments(ctx.host.read(file) or '')
            for call in _JS_CALL.finditer(text):
                body = _js_body(text, call.end())
                out.append(PolkitRule(file, call.group(1), 'polkit.Result.YES' in body, set(_JS_USER.findall(body)),
                                      set(_JS_GROUP.findall(body)), _JS_IDENTITY.findall(body)))
    return out


def _pkla_files(ctx: Ctx) -> List[str]:
    files = []
    for base in POLKIT_PKLA_DIRS:
        files += [p for p in tree(ctx, base) if p.endswith('.pkla')]
    return files


def pkla_yes(ctx: Ctx, user: str, groups: Set[str]) -> List[str]:
    """Local-authority entries that name [user], one of [groups], or every user, with a `yes` result."""
    out = []
    for file in _pkla_files(ctx):
        sections: List[Dict[str, str]] = []
        for raw in (ctx.host.read(file) or '').splitlines():
            line = raw.strip()
            if line.startswith('['):
                sections.append({'name': line.strip('[]')})
            elif '=' in line and sections and not line.startswith(('#', ';')):
                key, value = (part.strip() for part in line.split('=', 1))
                sections[-1][key] = value
        for section in sections:
            identities = {i.strip() for i in section.get('Identity', '').split(';') if i.strip()}
            wanted = {f'unix-user:{user}', 'unix-user:*', 'unix-group:*'} | {f'unix-group:{g}' for g in groups}
            yes = [k for k in ('ResultAny', 'ResultInactive', 'ResultActive') if section.get(k, '').lower() == 'yes']
            if identities & wanted and yes:
                who = ';'.join(sorted(identities & wanted))
                out.append(f'{file} [{section["name"]}]: {",".join(yes)}=yes for {who}')
    return out


def polkit_yes_actions(ctx: Ctx) -> Tuple[int, List[str]]:
    """The number of actions read, and each action with a `yes` default that is not reviewed."""
    found, out = 0, []
    for name in ctx.host.listdir(POLKIT_ACTIONS) or []:
        if not name.endswith('.policy'):
            continue
        file = posixpath.join(POLKIT_ACTIONS, name)
        try:
            root = ElementTree.fromstring(ctx.host.read(file) or '<policyconfig/>')
        except ElementTree.ParseError as err:
            raise HostError(f'{file}: XML that does not parse') from err
        for action in root.iter('action'):
            found += 1
            defaults = action.find('defaults')
            yes = [tag for tag in ('allow_any', 'allow_inactive', 'allow_active')
                   if defaults is not None and (defaults.findtext(tag) or '').strip() == 'yes']
            ident = action.get('id', '?')
            if yes and ident not in ACTIONS_REVIEWED:
                out.append(f'{ident} ({name}): {",".join(yes)}=yes, not reviewed')
    return found, out


def polkit_files_unsafe(ctx: Ctx) -> List[str]:
    out = []
    for base in POLKIT_RULE_DIRS + POLKIT_PKLA_DIRS + (POLKIT_ACTIONS,):
        for path in tree(ctx, base):
            why = ctx.trust.control(path)
            if why:
                out.append(f'{path}: the agent can change it: {why}')
    return out


def _agent_group_names(ctx: Ctx) -> Set[str]:
    return {ctx.agent.group_names[g] for g in ctx.agent.gids if g in ctx.agent.group_names}


def check_pf8(ctx: Ctx) -> Result:
    expected = ('no polkit rule or local-authority entry gives yes to the agent, its groups or every user; every '
                'action whose default is yes is reviewed; the agent cannot change a rule or an action')
    user, groups = ctx.agent.name, _agent_group_names(ctx)
    rules = polkit_rules(ctx)
    details = [f'{r.file}: a rule returns YES and applies to the agent' for r in rules
               if r.kind == 'addRule' and r.yes and r.names(user, groups)]
    details += pkla_yes(ctx, user, groups)
    actions, unreviewed = polkit_yes_actions(ctx)
    details += unreviewed + polkit_files_unsafe(ctx)
    measured = f'{len(rules)} rule(s); {actions} action(s); {len(unreviewed)} unreviewed yes default(s)'
    return Result('PF8', 'REFUSE' if details else 'PASS', 'polkit', expected, measured, tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF9: the owner's one-time list (a report; it never refuses)
# --------------------------------------------------------------------------------------------------------------

DPKG_INFO = '/var/lib/dpkg/info'
DPKG_DIVERSIONS = '/var/lib/dpkg/diversions'
#: Since the /usr merge a package can list a file under either name.
USR_ALIASES = (('/usr/bin/', '/bin/'), ('/usr/sbin/', '/sbin/'), ('/usr/lib/', '/lib/'), ('/usr/lib64/', '/lib64/'),
               ('/usr/lib32/', '/lib32/'), ('/usr/libx32/', '/libx32/'))
_KEY_TYPE = re.compile(r'^(ssh-[a-z0-9-]+|ecdsa-sha2-[a-z0-9-]+|sk-[a-z0-9@.-]+)(-cert-v01@openssh\.com)?$')


def dpkg_owned(ctx: Ctx) -> Set[str]:
    """Every path a package lists (dpkg's *.list files), and every diversion target."""
    names = ctx.host.listdir(DPKG_INFO)
    if names is None:
        raise HostError(f'{DPKG_INFO} is not there')
    owned: Set[str] = set()
    for name in names:
        if name.endswith('.list'):
            owned.update(line for line in (ctx.host.read(posixpath.join(DPKG_INFO, name)) or '').splitlines()
                         if line.startswith('/'))
    lines = (ctx.host.read(DPKG_DIVERSIONS) or '').splitlines()
    owned.update(lines[1::3])
    return owned


def package_owns(path: str, owned: Set[str]) -> bool:
    if path in owned:
        return True
    for usr, short in USR_ALIASES:
        if path.startswith(usr) and short + path[len(usr):] in owned:
            return True
        if path.startswith(short) and usr + path[len(short):] in owned:
            return True
    return False


def setuid_files(ctx: Ctx) -> Tuple[List[Tuple[str, Stat]], List[str]]:
    """Every setuid or setgid file on the root file system (`find / -xdev -perm /6000`), and each path that could
    not be read. The walk does not cache: it can meet a million paths."""
    root = ctx.host.lstat('/')
    if root is None:
        raise HostError('/ is not there')
    found, unread = [], []
    stack = ['/']
    while stack:
        path = stack.pop()
        try:
            st = ctx.host.lstat(path)
            if st is None or st.dev != root.dev:
                continue
            if st.kind == 'dir':
                stack += [posixpath.join(path, n) for n in ctx.host.listdir(path) or []]
            elif st.kind == 'file' and st.mode & 0o6000:
                found.append((path, st))
        except HostError as err:
            unread.append(f'not read: {err}')
    return sorted(found), unread


def key_fingerprint(line: str) -> str:
    """`<type> SHA256:<digest>`, as `ssh-keygen -l` prints it. The comment is not printed."""
    words = line.split()
    for index, word in enumerate(words[:-1]):
        if _KEY_TYPE.match(word):
            try:
                blob = base64.b64decode(words[index + 1], validate=True)
            except ValueError:
                return f'{word}, a key that does not decode'
            digest = base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip('=')
            return f'{word} SHA256:{digest}{" with options" if index else ""}'
    return 'a line with no key type'


def authorized_keys(ctx: Ctx, user: str) -> List[str]:
    fields = _passwd_line(ctx, user)
    if fields is None:
        return [f'{user}: no such user']
    out = []
    for name in ('authorized_keys', 'authorized_keys2'):
        path = posixpath.join(fields[5], '.ssh', name)
        text = ctx.host.read(path)
        if text is None:
            continue
        keys = [line.strip() for line in text.splitlines() if line.strip() and not line.strip().startswith('#')]
        out += [f'{path}: {key_fingerprint(key)}' for key in keys] or [f'{path}: no keys']
    return out or [f'{user}: no authorized_keys file']


def sudoers_d(ctx: Ctx) -> List[str]:
    out = []
    for name in ctx.host.listdir('/etc/sudoers.d') or []:
        path = posixpath.join('/etc/sudoers.d', name)
        lines = [line.strip() for line in (ctx.host.read(path) or '').splitlines()]
        rules = [line for line in lines if line and (not line.startswith('#') or line.startswith('#include'))]
        out += [f'{path}: {rule}' for rule in rules] or [f'{path}: no rule']
    return out


def unowned_units(ctx: Ctx, owned: Set[str]) -> List[str]:
    out = []
    for unit, files in sorted(unit_files(ctx).fragments.items()):
        path = files[0]
        st = ctx.trust.stat(path)
        if st is not None and st.kind == 'link':
            path = ctx.trust.resolve(path)[0] or path
        if path == '/dev/null' or package_owns(path, owned):
            continue
        execs = [f'{key}={value}' for key, value in _unit_lines(ctx, path) if key.startswith('Exec')]
        out.append(f'unit {unit}, not from a package: {path}{": " + "; ".join(execs) if execs else ""}')
    return out


def check_pf9(ctx: Ctx) -> Result:
    owned = dpkg_owned(ctx)
    found, unread = setuid_files(ctx)
    lines = [f'setuid or setgid, not from a package: {path} ({mode_text(st)})' for path, st in found
             if not package_owns(path, owned)]
    setuid_count = len(lines)
    lines += unread
    keys = authorized_keys(ctx, 'root')
    if ctx.options.admin_user:
        keys += authorized_keys(ctx, ctx.options.admin_user)
    lines += keys
    sudoers = sudoers_d(ctx)
    lines += sudoers
    units = unowned_units(ctx, owned)
    lines += units
    measured = (f'{setuid_count} setuid or setgid file(s) not from a package; {len(unread)} path(s) not read; '
                f'{len(keys)} authorized_keys line(s); {len(sudoers)} sudoers.d line(s); '
                f'{len(units)} unit(s) not from a package')
    return Result('PF9', 'REPORT', 'report', 'a list the owner reads once; this check does not refuse', measured,
                  tuple(lines))


# --------------------------------------------------------------------------------------------------------------
# PF10: the GRUB password, no recovery entry, a root password
# --------------------------------------------------------------------------------------------------------------

GRUB_CFG = '/boot/grub/grub.cfg'
_MENUENTRY = re.compile(r'''^\s*menuentry\s+(?:'([^']*)'|"([^"]*)")(.*)$''')


def check_pf10(ctx: Ctx) -> Result:
    expected = 'grub.cfg sets superusers and a password_pbkdf2 and has no recovery entry; root\'s password is set (P)'
    text = ctx.host.read(GRUB_CFG)
    if text is None:
        raise HostError(f'{GRUB_CFG} is not there')
    lines = [line.strip() for line in text.splitlines()]
    superusers = any(re.match(r'^set\s+superusers=', line) for line in lines)
    password = any(re.match(r'^password_pbkdf2\s', line) for line in lines)
    entries = [(m.group(1) if m.group(1) is not None else m.group(2), m.group(3))
               for m in (_MENUENTRY.match(line) for line in lines) if m]
    details, notes = [], []
    if not superusers:
        details.append('no `set superusers` line')
    if not password:
        details.append('no password_pbkdf2 line')
    details += [f'a recovery entry: {title}' for title, _ in entries if 'recovery mode' in title.lower()]
    for title, options in entries:
        linux = '--class gnu-linux' in options
        if linux and '--unrestricted' not in options:
            notes.append(f'{title}: no --unrestricted, so an unattended reboot stops at the GRUB password')
        if not linux and '--unrestricted' in options:
            notes.append(f'{title}: --unrestricted, so it opens with no GRUB password')
    root = passwd_status(ctx, 'root')
    if root != 'P':
        details.append(f'passwd -S root: {root}, not a usable password (P)')
    measured = (f'superusers {"set" if superusers else "missing"}; password_pbkdf2 {"set" if password else "missing"}; '
                f'{len(entries)} entries; root {root}')
    return Result('PF10', 'REFUSE' if details else 'PASS', 'boot and root', expected, measured, tuple(details),
                  tuple(notes))


# --------------------------------------------------------------------------------------------------------------
# PF11: the previewer user's separation
# --------------------------------------------------------------------------------------------------------------

#: The paths the review job runs and reads (the model tool, node, git, and the files they read), one a line. The
#: installer writes it; only root may change it.
PREVIEWER_PATHS = '/etc/purplemux/previewer.paths'


def _environment_paths(ctx: Ctx) -> List[str]:
    """The directories of PATH in /etc/environment: an earlier one that the agent can write shadows a binary."""
    for raw in (ctx.host.read('/etc/environment') or '').splitlines():
        line = raw.strip()
        if line.startswith('PATH='):
            return [d for d in line[5:].strip('"\'').split(':') if d.startswith('/')]
    return []


def check_pf11(ctx: Ctx) -> Result:
    user = ctx.options.previewer_user
    expected = (f'{user} has no extra group, no sudo rule and no polkit rule; the agent cannot change a path that '
                f'{user} runs or reads')
    fields = _passwd_line(ctx, user)
    if fields is None:
        raise HostError(f'getent passwd {user}: no such user')
    primary, home, shell = int(fields[3]), fields[5], fields[6]
    found = ctx.command('id', '-G', user)
    if found.rc != 0:
        raise HostError(f'id -G {user}: exit {found.rc}')
    gids = {int(g) for g in found.out.split() if g.isdigit()}
    names = {ctx.agent.group_names[g] for g in gids if g in ctx.agent.group_names}
    details = [f'{user} is in group {g} ({ctx.agent.group_names.get(g, "?")})' for g in sorted(gids - {primary})]
    details += [f'a sudo rule: {rule}' for rule in sudo_rules(ctx, user)]
    details += [f'{r.file}: a polkit {"admin rule" if r.kind == "addAdminRule" else "rule returning YES"} applies'
                for r in polkit_rules(ctx) if (r.yes or r.kind == 'addAdminRule') and r.names(user, names)]
    details += pkla_yes(ctx, user, names)
    listed, problem = _root_list(ctx, PREVIEWER_PATHS)
    if problem:
        details.append(f'{problem}: the paths {user} runs cannot be checked')
    paths = list(dict.fromkeys((listed or []) + ['/etc/environment', shell, home] + _environment_paths(ctx)))
    for path in paths:
        why = ctx.trust.control(path)
        if why:
            details.append(f'{path}: {why}')
    measured = f'{len(gids)} group(s); {len(paths)} path(s) checked; {len(details)} finding(s)'
    return Result('PF11', 'REFUSE' if details else 'PASS', 'previewer', expected, measured, tuple(details))


# --------------------------------------------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------------------------------------------

CHECKS: Dict[str, Callable[[Ctx], Result]] = {
    'PF1': check_pf1, 'PF2': check_pf2, 'PF3': check_pf3, 'PF4': check_pf4, 'PF5': check_pf5, 'PF6': check_pf6,
    'PF7': check_pf7, 'PF8': check_pf8, 'PF9': check_pf9, 'PF10': check_pf10, 'PF11': check_pf11,
}


def self_check(ctx: Ctx, ran: Iterable[str]) -> List[str]:
    """The interpreter, this program's files and the binaries it ran before it knew the agent's gids must be
    root's alone: else root runs the agent's code."""
    out = []
    for path in sorted(set(ctx.host.self_paths()) | set(ran)):
        why = ctx.trust.control(path)
        if why:
            out.append(f'{path}: {why}')
    return out


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog='preflight.py', description='Service-user preflight (read-only).')
    parser.add_argument('--agent-user', required=True, help='the service user the checks are about')
    parser.add_argument('--admin-user', default='', help='PF9 also lists this user\'s authorized_keys')
    parser.add_argument('--previewer-user', default='previewer', help='the user PF11 checks')
    parser.add_argument('--gate', choices=sorted(GATES), default='pf1-pf10')
    parser.add_argument('--only', help='a comma-separated list of checks, for a re-run of one; never the install gate')
    parser.add_argument('--fixture', help='a manifest of a described host (tests only)')
    args = parser.parse_args(argv)

    if args.fixture:
        with open(args.fixture, encoding='utf-8') as fh:
            host: Host = FixtureHost(json.load(fh))
    else:
        host = RealHost()
    checks = list(GATES[args.gate])
    gate = args.gate.upper()
    if args.only:
        checks = [c.strip().upper() for c in args.only.split(',') if c.strip()]
        unknown = [c for c in checks if c not in CHECKS]
        if unknown:
            parser.error(f'unknown checks: {", ".join(unknown)}')
        gate = 'only:' + ','.join(checks)

    try:
        agent, ran = read_agent(host, args.agent_user)
    except HostError as err:
        print(f'{VERSION} mode={host.mode} agent={args.agent_user}')
        print(f'RESULT REFUSE gate={gate} reason="the agent user could not be read: {err}" mode={host.mode}')
        return 2
    ctx = Ctx(host, agent, Options(args.admin_user, args.previewer_user))
    groups = ','.join(f'{g}({agent.group_names.get(g, "?")}:{"+".join(sorted(agent.sources[g]))})' for g in agent.gids)
    print(f'{VERSION} mode={host.mode} agent={agent.name} uid={agent.uid} gids={groups} gate={gate}')
    try:
        untrusted = self_check(ctx, ran)
    except HostError as err:
        untrusted = [str(err)]
    if untrusted:
        for line in untrusted:
            print(f'  SELF {line}')
        print(f'RESULT REFUSE gate={gate} reason="the checker\'s own files are not root\'s alone" mode={host.mode}')
        return 2

    results = [run_check(ctx, name, CHECKS[name]) for name in checks]
    for result in results:
        for line in render(result):
            print(line)
    refused = [r.check for r in results if r.status == 'REFUSE']
    reported = [r.check for r in results if r.status == 'REPORT']
    verdict = 'REFUSE' if refused else 'PASS'
    print(f'RESULT {verdict} gate={gate} refused={",".join(refused) or "-"} reported={",".join(reported) or "-"} '
          f'mode={host.mode}')
    return 1 if refused else 0


if __name__ == '__main__':
    sys.exit(main())
