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

    getent passwd <agent user>
    getent group
    systemctl is-active docker.service
    systemctl is-enabled docker.socket
    docker ps --all --quiet --no-trunc       only when docker.service is active
    docker inspect <container id>...         only when docker.service is active
    ss -xlp

A stopped Docker daemon is never asked: any docker client call would start it through docker.socket. Its
containers are read from <data-root>/containers/<id>/config.v2.json and hostconfig.json instead.

Checks in this version: PF1 (the root Docker daemon), PF2 (unix sockets), PF5 (paths that root acts on). The other
checks of the gate print "not built" and refuse.

--fixture <manifest.json> reads a described host instead of this one (the tests). Its RESULT line says
mode=fixture; only a mode=host result counts.
"""

from __future__ import annotations

import argparse
import errno
import json
import os
import posixpath
import re
import shlex
import stat as statmod
import subprocess
import sys
from typing import Callable, Dict, Iterable, List, NamedTuple, Optional, Sequence, Set, Tuple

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
        return Stat(_kind(st.st_mode), st.st_uid, st.st_gid, statmod.S_IMODE(st.st_mode))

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
        return Stat(entry.get('kind', 'file'), int(entry.get('uid', 0)), int(entry.get('gid', 0)),
                    int(str(entry.get('mode', '0644')), 8))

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

    def __init__(self, host: Host, agent: Agent) -> None:
        self.host = host
        self.agent = agent
        self._stat: Dict[str, Optional[Stat]] = {}
        self._acl: Dict[str, Optional[Acl]] = {}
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


class Ctx:
    def __init__(self, host: Host, agent: Agent) -> None:
        self.host = host
        self.agent = agent
        self.trust = PathTrust(host, agent)
        #: The binaries this run started. The self-check tests them again with the agent's full gid set.
        self.ran: Set[str] = set()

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


def not_built(check: str) -> Callable[[Ctx], Result]:
    def run(_ctx: Ctx) -> Result:
        return Result(check, 'REFUSE', 'not built', 'this check runs', 'not built in this version', ())
    return run


def run_check(ctx: Ctx, check: str, fn: Callable[[Ctx], Result]) -> Result:
    try:
        return fn(ctx)
    except HostError as err:
        return Result(check, 'REFUSE', 'could not measure', 'every read answers', str(err), ())


def render(result: Result) -> List[str]:
    lines = [f'{result.check} {result.status} {result.title}: expected {result.expected}; measured {result.measured}']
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


def check_pf2(ctx: Ctx) -> Result:
    expected = ('every unix socket that accepts is on the allow-list, or the agent cannot connect to it; every '
                'abstract name is reviewed')
    text = ctx.host.read('/proc/net/unix')
    if text is None:
        raise HostError('/proc/net/unix is not there')
    owners = _socket_owners(ctx)
    seen: Set[str] = set()
    details: List[str] = []
    accepting = 0
    for line in text.splitlines()[1:]:
        fields = line.split(None, 7)  # the path is the rest of the line: it can hold a space
        if len(fields) < 7:
            continue
        flags, kind, state, inode = int(fields[3], 16), int(fields[4], 16), fields[5], fields[6]
        path = fields[7] if len(fields) > 7 else ''
        listens = kind in (1, 5) and flags & _ACCEPTCON and state == '01'
        # A datagram socket with a name receives from any sender that can reach the name. Its St column reads 01
        # or 03 on a receiving socket (measured), so the state does not decide it.
        receives = kind == 2
        if not (listens or receives) or not path or path in seen:
            continue
        seen.add(path)
        accepting += 1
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
                  f'{accepting} socket(s) that accept; {len(details)} the agent can reach off the list', tuple(details))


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
# Main
# --------------------------------------------------------------------------------------------------------------

CHECKS: Dict[str, Callable[[Ctx], Result]] = {name: not_built(name) for name in ALL_CHECKS}
CHECKS.update({'PF1': check_pf1, 'PF2': check_pf2, 'PF5': check_pf5})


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
    ctx = Ctx(host, agent)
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
