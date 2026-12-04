"""Service-user preflight: checks that the service (agent) user cannot change what root runs, reads or listens on.
It only reads.

Root runs it before any install step, with the system interpreter, no site packages and no bytecode writes:

    /usr/bin/python3 -I -S -B preflight.py --agent-user <name> [--gate pf1-pf9|pf1-pf10|pf11] [--only PF1,PF2]

Without all three of -I, -S and -B it stops with exit 2.

Output: a header line, an ID line (the agent's identity), one line per check (what it expected beside what it
measured), an indented line per finding, and one RESULT line. Exit 0: PASS. Exit 1: REFUSE. Exit 2: the checker
could not run (also a REFUSE). A check that cannot measure refuses: an unknown is never a pass. A defect in a check
refuses that check. Each printed character outside printable ASCII, and each backslash, is printed escaped
(\\xNN, \\uNNNN, \\\\), so a path cannot hide a control or bidi character in the report.

It never starts, installs or creates anything. It runs only these commands:

    getent passwd <user>                     the agent user, root, the admin user, the previewer user
    getent group
    systemctl is-active docker.service
    systemctl is-enabled docker.socket
    ss -xlp
    tailscale debug prefs                    only OperatorUser and RunSSH are read or printed
    systemctl is-enabled lxd-installer.socket
    systemctl is-active snapd.service
    snap list lxd                            only when snapd.service is active
    passwd -S <user>                         the agent user, root
    sudo -l -U <user>                        the agent user, the previewer user (sudo logs the listing)
    id -G <previewer user>

Each command runs by an absolute path, with no input, in a clean environment (PATH=/usr/sbin:/usr/bin:/sbin:/bin,
LC_ALL=C), with a time limit. "Root's alone" below means: every directory on the way and the object (links followed)
are owned by uid 0, give no group or other write, and carry no ACL entry that gives write to anyone but root.

- Before the first command, the self-check: the interpreter, every loaded module file and its cached file, and every
  file in /proc/self/maps must be root's alone.
- Before each command, the loader route must be root's alone: /etc/ld.so.preload and each object it names,
  /etc/ld.so.cache and each library it lists, /etc/ld.so.conf with its includes and directories, the default
  library directories, /etc/nsswitch.conf and the NSS modules it names for passwd and group, and the command's
  binary with every object the loader maps for it (the ELF interpreter and the DT_NEEDED closure, found through
  DT_RPATH, DT_RUNPATH, the cache and the library directories; every candidate is checked, not only the first).

No docker client runs, in any state: a client call can start the daemon through docker.socket. PF1 reads the files
dockerd writes on create, start, stop and update: <data-root>/containers/<id>/config.v2.json and hostconfig.json,
and <data-root>/volumes/<name>/opts.json. The data root comes from the loaded docker.service ExecStart and from
daemon.json; both are read. The list of allowed containers matches a name and an image ID (config.v2.json `Image`,
sha256:...), never a tag or a RepoDigest. The API endpoints come from four places: -H/--host on the loaded ExecStart
and on each running dockerd's /proc/<pid>/cmdline, `hosts` in each config file, and the Listen lines of the loaded
docker.socket. Only fd:// and unix://<path> pass. A plugin under <data-root>/plugins refuses.

Read roots: /etc, /proc, /run, /var/lib, the Docker data roots, the unit directories under /usr/local/lib, /usr/lib
and /lib, the library directories of the loader route, the directories of each command binary and of the
interpreter's files, and each path a check names (a mount source, a socket path, a path that root acts on), with
each directory on the way: lstat, readlink and ACL reads there, and a file read only where a check reads a file.
A read never opens a device, a FIFO or a socket: it opens the path with O_PATH, checks the type with fstat, and
reopens /proc/self/fd/N read-only only for a regular file. Links are resolved by lstat and readlink, not by the
kernel, and no read enters a path at or under an autofs mount point (from mountinfo): such a path refuses.

A stopped snapd is never asked either: the lxd snap is read from /var/lib/snapd/snaps and /snap.

Checks: PF1 the root Docker daemon, PF2 unix sockets, PF3 Tailscale, PF4 LXD, PF5 paths that root acts on (a
partial scan; it refuses as not built), PF6 what each live gid opens, PF7 the agent's password and sudo, PF8 polkit,
PF9 a report for the owner (it never refuses), PF10 the GRUB and root passwords, PF11 the previewer user's
separation (its own gate).

--fixture <manifest.json> reads a described host instead of this one (the tests). Its RESULT line says
mode=fixture; only a mode=host result counts.
"""

from __future__ import annotations

import argparse
import base64
import errno
import fnmatch
import hashlib
import json
import os
import posixpath
import re
import shlex
import stat as statmod
import struct
import subprocess
import sys
from typing import Any, Callable, Dict, Iterable, List, NamedTuple, Optional, Sequence, Set, Tuple
from xml.etree import ElementTree

#: Root writes no .pyc for this run. -B on the command line already covers the imports above (a statement before
#: them is a lint error here), and main() stops a run without -B.
sys.dont_write_bytecode = True

VERSION = 'service-user preflight v1'
INVOCATION = '/usr/bin/python3 -I -S -B preflight.py'

CLEAN_ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C', 'LANG': 'C'}
COMMAND_TIMEOUT_S = 60
READ_LIMIT = 8 << 20
MAX_LINKS = 40
#: The most objects one loader route may hold before the checker stops reading it.
MAX_OBJECTS = 512

#: Where each command may live. The first candidate that exists runs.
BINARIES: Dict[str, Tuple[str, ...]] = {
    'getent': ('/usr/bin/getent', '/bin/getent'),
    'systemctl': ('/usr/bin/systemctl', '/bin/systemctl'),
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


def shown(text: str) -> str:
    """[text] with each character outside printable ASCII, and each backslash, escaped."""
    out = []
    for ch in text:
        code = ord(ch)
        if ch == '\\':
            out.append('\\\\')
        elif 0x20 <= code < 0x7f:
            out.append(ch)
        elif code < 0x100:
            out.append(f'\\x{code:02x}')
        elif code < 0x10000:
            out.append(f'\\u{code:04x}')
        else:
            out.append(f'\\U{code:08x}')
    return ''.join(out)


def emit(line: str) -> None:
    print(shown(line))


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


class Elf(NamedTuple):
    """What the loader maps for an executable: its interpreter (PT_INTERP, or the `#!` line of a script), its
    DT_NEEDED names, and its DT_RPATH and DT_RUNPATH directories."""

    interp: str
    needed: Tuple[str, ...]
    rpath: Tuple[str, ...]
    runpath: Tuple[str, ...]


class MountLine(NamedTuple):
    point: str
    options: Tuple[str, ...]
    fstype: str


class HostError(Exception):
    """A read that the checker needs failed: the check that asked refuses. [details] are printed below it."""

    def __init__(self, message: str, details: Sequence[str] = ()) -> None:
        super().__init__(message)
        self.details = tuple(details)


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


def _unescape(text: str) -> str:
    return re.sub(r'\\([0-7]{3})', lambda m: chr(int(m.group(1), 8)), text)


def parse_mountinfo(text: str) -> List[MountLine]:
    """(mount point, per-mount options, file system type) for each /proc/self/mountinfo line, in its order: at one
    mount point, a later line is mounted on top of an earlier one."""
    out = []
    for number, line in enumerate(text.splitlines(), start=1):
        left, _, right = line.partition(' - ')
        fields = left.split()
        if len(fields) < 6:
            raise HostError(f'mountinfo line {number} does not parse')
        kinds = right.split()
        out.append(MountLine(clean(_unescape(fields[4])), tuple(fields[5].split(',')), kinds[0] if kinds else ''))
    return out


def mapped_files(text: str) -> List[str]:
    """The files in a /proc/<pid>/maps text. A file that is gone keeps its ` (deleted)` mark."""
    found = []
    for line in text.splitlines():
        fields = line.split(None, 5)
        if len(fields) == 6 and fields[5].startswith('/'):
            found.append(fields[5])
    return sorted(set(found))


PT_LOAD, PT_DYNAMIC, PT_INTERP = 1, 2, 3
DT_NEEDED, DT_STRTAB, DT_STRSZ, DT_RPATH, DT_RUNPATH = 1, 5, 10, 15, 29
Pread = Callable[[int, int], bytes]


def parse_object(pread: Pread) -> Optional[Elf]:
    """The loader facts of an executable file, or None when it is neither an ELF object nor a `#!` script."""
    head = pread(256, 0)
    if head.startswith(b'#!'):
        words = head[2:].split(b'\n', 1)[0].split()
        return Elf(words[0].decode('utf-8', 'surrogateescape') if words else '', (), (), ())
    if head[:4] != b'\x7fELF' or len(head) < 64:
        return None
    try:
        return _parse_elf(pread, head)
    except (struct.error, ValueError, IndexError) as err:
        raise HostError(f'an ELF object that does not parse ({err})') from err


def _parse_elf(pread: Pread, head: bytes) -> Elf:
    if head[4] not in (1, 2) or head[5] not in (1, 2):
        raise HostError('an ELF object of an unknown class or byte order')
    wide, end = head[4] == 2, '<' if head[5] == 1 else '>'
    phoff = struct.unpack_from(end + ('Q' if wide else 'I'), head, 32 if wide else 28)[0]
    phentsize, phnum = struct.unpack_from(end + 'HH', head, 54 if wide else 42)
    seg_format = end + ('IIQQQQQQ' if wide else 'IIIIIIII')
    if phnum > 256 or phentsize < struct.calcsize(seg_format):
        raise HostError('an ELF program header table that does not parse')
    segments = []
    for index in range(phnum):
        f = struct.unpack_from(seg_format, pread(phentsize, phoff + index * phentsize))
        # (type, file offset, virtual address, size in the file)
        segments.append((f[0], f[2], f[3], f[5]) if wide else (f[0], f[1], f[2], f[4]))
    interp = ''
    for kind, offset, _vaddr, size in segments:
        if kind == PT_INTERP:
            interp = pread(min(size, 4096), offset).split(b'\0', 1)[0].decode('utf-8', 'surrogateescape')
    dynamic = [s for s in segments if s[0] == PT_DYNAMIC]
    tags = _dynamic_tags(pread(min(dynamic[0][3], 1 << 16), dynamic[0][1]), end + ('qQ' if wide else 'iI')) \
        if dynamic else {}
    if not any(tag in tags for tag in (DT_NEEDED, DT_RPATH, DT_RUNPATH)):
        return Elf(interp, (), (), ())
    strtab = _file_offset(segments, tags.get(DT_STRTAB, [0])[0])
    strings = pread(min(tags.get(DT_STRSZ, [0])[0], 1 << 20), strtab)

    def text(at: int) -> str:
        return strings[at:strings.index(b'\0', at)].decode('utf-8', 'surrogateescape')

    def dirs(tag: int) -> Tuple[str, ...]:
        return tuple(d for at in tags.get(tag, []) for d in text(at).split(':') if d)

    return Elf(interp, tuple(text(at) for at in tags.get(DT_NEEDED, [])), dirs(DT_RPATH), dirs(DT_RUNPATH))


def _dynamic_tags(data: bytes, entry_format: str) -> Dict[int, List[int]]:
    size = struct.calcsize(entry_format)
    tags: Dict[int, List[int]] = {}
    for tag, value in struct.iter_unpack(entry_format, data[:len(data) - len(data) % size]):
        if tag == 0:
            break
        tags.setdefault(tag, []).append(value)
    return tags


def _file_offset(segments: List[Tuple[int, int, int, int]], vaddr: int) -> int:
    for kind, offset, start, size in segments:
        if kind == PT_LOAD and start <= vaddr < start + size:
            return offset + vaddr - start
    raise HostError('an ELF string table outside every loaded segment')


class Host:
    """What a check may read. Every method returns None for a path that is not there."""

    mode = 'host'

    def __init__(self) -> None:
        #: Facts read once per run and shared by every check: the process table and the loader route.
        self.memo: Dict[str, Any] = {}

    def automount_points(self) -> Tuple[str, ...]:
        raise NotImplementedError

    def guard(self, path: str) -> None:
        """Refuses a path at or under an autofs mount point: a walk there would start a mount."""
        for point in self.automount_points():
            if _within(path, point):
                raise HostError(f'{path} is at or under the automount point {point}, which the checker never enters')

    def lstat(self, path: str) -> Optional[Stat]:
        raise NotImplementedError

    def readlink(self, path: str) -> Optional[str]:
        raise NotImplementedError

    def listdir(self, path: str) -> Optional[List[str]]:
        raise NotImplementedError

    def read_bytes(self, path: str) -> Optional[bytes]:
        """The bytes of a regular file (links followed), or None."""
        raise NotImplementedError

    def read(self, path: str) -> Optional[str]:
        """The text of a regular file (links followed), or None."""
        data = self.read_bytes(path)
        return None if data is None else data.decode('utf-8', 'replace')

    def acl(self, path: str) -> Optional[Acl]:
        raise NotImplementedError

    def nosuid(self, path: str) -> Optional[bool]:
        """Whether the mount that is visible at [path] (links followed) carries nosuid; None when unknown."""
        raise NotImplementedError

    def elf(self, path: str) -> Optional[Elf]:
        raise NotImplementedError

    def run(self, binary: str, name: str, args: Sequence[str]) -> CommandResult:
        raise NotImplementedError

    def self_paths(self) -> List[str]:
        """The files of this program as it runs, which must be root's alone."""
        raise NotImplementedError


def _read_fd(fd: int, label: str) -> bytes:
    chunks = []
    size = 0
    while size <= READ_LIMIT:
        chunk = os.read(fd, 1 << 16)
        if not chunk:
            break
        chunks.append(chunk)
        size += len(chunk)
    if size > READ_LIMIT:
        raise HostError(f'{label} is larger than {READ_LIMIT} bytes')
    return b''.join(chunks)


class RealHost(Host):
    mode = 'host'

    def __init__(self) -> None:
        super().__init__()
        self._automount: Optional[Tuple[str, ...]] = None
        #: directory path as named -> the same directory with every link resolved
        self._dirs: Dict[str, str] = {}

    def automount_points(self) -> Tuple[str, ...]:
        if self._automount is None:
            try:
                fd = os.open('/proc/self/mountinfo', os.O_RDONLY | os.O_CLOEXEC)
            except OSError as err:
                raise HostError(f'open /proc/self/mountinfo: {err.strerror}') from err
            try:
                text = _read_fd(fd, '/proc/self/mountinfo').decode('utf-8', 'surrogateescape')
            finally:
                os.close(fd)
            self._automount = tuple(m.point for m in parse_mountinfo(text) if m.fstype == 'autofs')
        return self._automount

    def _step(self, base: str, name: str, hops: int) -> str:
        """[base]/[name] with a link at [name] resolved by lstat and readlink, never by the kernel."""
        if name == '..':
            return posixpath.dirname(base)
        child = posixpath.join(base, name)
        self.guard(child)
        try:
            st = os.lstat(child)
        except (FileNotFoundError, NotADirectoryError):
            return child
        except OSError as err:
            raise HostError(f'lstat {child}: {err.strerror}') from err
        if not statmod.S_ISLNK(st.st_mode):
            return child
        if hops >= MAX_LINKS:
            raise HostError(f'{child}: too many links')
        target = os.readlink(child)
        current = '/' if target.startswith('/') else base
        for part in names_of(target):
            current = self._step(current, part, hops + 1)
        return current

    def _dir(self, path: str) -> str:
        if path == '/':
            return '/'
        if path not in self._dirs:
            parent, name = posixpath.split(path)
            self._dirs[path] = self._step(self._dir(parent), name, 0)
        return self._dirs[path]

    def real_path(self, path: str, follow_last: bool) -> str:
        path = clean(path)
        if path == '/':
            return '/'
        parent, name = posixpath.split(path)
        base = self._dir(parent)
        if follow_last or name == '..':
            return self._step(base, name, 0)
        child = posixpath.join(base, name)
        self.guard(child)
        return child

    def lstat(self, path: str) -> Optional[Stat]:
        real = self.real_path(path, False)
        try:
            st = os.lstat(real)
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError as err:
            raise HostError(f'lstat {path}: {err.strerror}') from err
        return Stat(_kind(st.st_mode), st.st_uid, st.st_gid, statmod.S_IMODE(st.st_mode), st.st_dev)

    def readlink(self, path: str) -> Optional[str]:
        try:
            return os.readlink(self.real_path(path, False))
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError as err:
            if err.errno == errno.EINVAL:
                return None  # not a link
            raise HostError(f'readlink {path}: {err.strerror}') from err

    def listdir(self, path: str) -> Optional[List[str]]:
        real = self.real_path(path, True)
        try:
            fd = os.open(real, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError as err:
            raise HostError(f'list {path}: {err.strerror}') from err
        try:
            return sorted(os.listdir(fd))
        finally:
            os.close(fd)

    def _open_regular(self, path: str) -> Optional[int]:
        """A read-only descriptor of the regular file at [path], or None. A device, FIFO, socket or directory is never
        opened: O_PATH opens nothing, fstat tells the type, and only a regular file is reopened for reading."""
        real = self.real_path(path, True)
        try:
            handle = os.open(real, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError as err:
            raise HostError(f'open {path}: {err.strerror}') from err
        try:
            if not statmod.S_ISREG(os.fstat(handle).st_mode):
                return None
            return os.open(f'/proc/self/fd/{handle}', os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK | os.O_CLOEXEC)
        except OSError as err:
            raise HostError(f'open {path}: {err.strerror}') from err
        finally:
            os.close(handle)

    def read_bytes(self, path: str) -> Optional[bytes]:
        fd = self._open_regular(path)
        if fd is None:
            return None
        try:
            return _read_fd(fd, path)
        finally:
            os.close(fd)

    def acl(self, path: str) -> Optional[Acl]:
        try:
            raw = os.getxattr(self.real_path(path, False), 'system.posix_acl_access', follow_symlinks=False)
        except OSError as err:
            if err.errno in (errno.ENODATA, errno.ENOTSUP, errno.ENOENT, errno.ENOTDIR, errno.EPERM):
                return None
            raise HostError(f'ACL of {path}: {err.strerror}') from err
        return parse_acl_xattr(raw)

    def nosuid(self, path: str) -> Optional[bool]:
        try:
            return bool(os.statvfs(self.real_path(path, True)).f_flag & os.ST_NOSUID)
        except OSError as err:
            raise HostError(f'statvfs {path}: {err.strerror}') from err

    def elf(self, path: str) -> Optional[Elf]:
        fd = self._open_regular(path)
        if fd is None:
            return None
        try:
            return parse_object(lambda size, offset: os.pread(fd, size, offset))
        except OSError as err:
            raise HostError(f'read {path}: {err.strerror}') from err
        finally:
            os.close(fd)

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
        paths = {os.path.abspath(__file__)} | ({os.path.abspath(sys.executable)} if sys.executable else set())
        for module in list(sys.modules.values()):
            for attr in ('__file__', '__cached__'):
                value = getattr(module, attr, None)
                if isinstance(value, str) and value:
                    paths.add(os.path.abspath(value))
        paths.update(mapped_files(self.read('/proc/self/maps') or ''))
        return sorted(paths)


class FixtureHost(Host):
    """A described host. Paths: kind, uid, gid, mode (octal text), optional ACL, link target and content. A file
    may carry `elf` (interp, needed, rpath, runpath); a file without it and without a `#!` line is a static ELF
    object. Commands: by name and arguments, an exit code and output. Parents of a path must be listed too."""

    mode = 'fixture'

    def __init__(self, manifest: dict) -> None:
        super().__init__()
        self.paths: Dict[str, dict] = {}
        for path, entry in manifest.get('paths', {}).items():
            self.paths[posixpath.normpath(path)] = entry
        self.commands: Dict[str, dict] = manifest.get('commands', {})
        self.self_list: List[str] = list(manifest.get('self', []))
        self._automount: Optional[Tuple[str, ...]] = None

    def _entry(self, path: str) -> Optional[dict]:
        self.guard(posixpath.normpath(path))
        return self.paths.get(posixpath.normpath(path))

    def _mounts(self) -> List[MountLine]:
        entry = self.paths.get('/proc/self/mountinfo')
        return parse_mountinfo(entry.get('content', '')) if entry else []

    def automount_points(self) -> Tuple[str, ...]:
        if self._automount is None:
            self._automount = tuple(m.point for m in self._mounts() if m.fstype == 'autofs')
        return self._automount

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

    def _final(self, path: str) -> Optional[dict]:
        seen = 0
        current = posixpath.normpath(path)
        while seen <= MAX_LINKS:
            entry = self._entry(current)
            if entry is None or entry.get('kind') != 'link':
                return entry
            current = posixpath.normpath(posixpath.join(posixpath.dirname(current), entry['target']))
            seen += 1
        raise HostError(f'too many links under {path}')

    def read_bytes(self, path: str) -> Optional[bytes]:
        entry = self._final(path)
        if entry is None or entry.get('kind', 'file') != 'file':
            return None
        return str(entry.get('content', '')).encode('utf-8', 'surrogatepass')

    def acl(self, path: str) -> Optional[Acl]:
        entry = self._entry(path)
        if not entry or 'acl' not in entry:
            return None
        return acl_from_entries((tag, int(ident), int(perm, 8) if isinstance(perm, str) else int(perm))
                                for tag, ident, perm in entry['acl'])

    def nosuid(self, path: str) -> Optional[bool]:
        visible: Optional[MountLine] = None
        for mount in self._mounts():
            if _within(posixpath.normpath(path), mount.point) and (visible is None or
                                                                   len(mount.point) >= len(visible.point)):
                visible = mount  # the longest mount point; at one point, the later line is on top
        return None if visible is None else 'nosuid' in visible.options

    def elf(self, path: str) -> Optional[Elf]:
        entry = self._final(path)
        if entry is None or entry.get('kind', 'file') != 'file':
            return None
        if 'elf' in entry:
            described = entry['elf']
            return Elf(described.get('interp', ''), tuple(described.get('needed', ())),
                       tuple(described.get('rpath', ())), tuple(described.get('runpath', ())))
        data = str(entry.get('content', '')).encode('utf-8')
        found = parse_object(lambda size, offset: data[offset:offset + size])
        return found or Elf('', (), (), ())

    def run(self, binary: str, name: str, args: Sequence[str]) -> CommandResult:
        key = ' '.join([name, *args])
        reply = self.commands.get(key)
        if reply is None:
            raise HostError(f'{key}: the fixture has no answer for this command')
        if reply.get('timeout'):
            raise HostError(f'{key}: no answer in {COMMAND_TIMEOUT_S} s')
        return CommandResult(int(reply.get('rc', 0)), reply.get('out', ''))

    def self_paths(self) -> List[str]:
        return sorted(set(self.self_list) | set(mapped_files(self.read('/proc/self/maps') or '')))


# --------------------------------------------------------------------------------------------------------------
# The agent's identity and the path-trust engine
# --------------------------------------------------------------------------------------------------------------

class Agent(NamedTuple):
    name: str
    uid: int
    gids: Tuple[int, ...]
    #: Where each gid comes from: 'primary', 'member' (group), 'gshadow' (an admin, or a group with a password that
    #: newgrp accepts) or 'live' (a running process).
    sources: Dict[int, Set[str]]
    group_names: Dict[int, str]
    #: Subordinate id ranges (start, count): a user namespace gives the agent these uids and gids too.
    subuids: Tuple[Tuple[int, int], ...] = ()
    subgids: Tuple[Tuple[int, int], ...] = ()
    processes: int = 0
    #: Live agent processes in the host user namespace that hold a capability.
    capabilities: Tuple[str, ...] = ()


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


def _within(path: str, base: str) -> bool:
    return path == base or path.startswith(base.rstrip('/') + '/')


def _in_ranges(ident: int, ranges: Tuple[Tuple[int, int], ...]) -> bool:
    return any(start <= ident < start + count for start, count in ranges)


class PathTrust:
    """Answers two questions about a path.

    control(): can the agent change what root finds at the path? It can when, on the way to it (each link followed),
    it owns a component, or it can write a directory on the way and so replace the next entry (a sticky directory
    protects entries the agent does not own), or it can write the object itself. Write and search use the owner,
    group and other bits, or the POSIX ACL (named users and groups, masked). A path that is absent is controlled
    when the agent can create it. A directory that the agent cannot search does not stop the walk: a bind mount, a
    hard link or an open descriptor reaches what is behind it, so the reason names it and still counts.

    root_only(): is the path root's alone (no agent needed)? Every component owned by uid 0, no group or other
    write, and no ACL entry that gives write to anyone but root.
    """

    def __init__(self, host: Host, agent: Optional[Agent], shared: Optional['PathTrust'] = None) -> None:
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

    def me(self) -> Agent:
        if self.agent is None:
            raise HostError('the agent is not known yet')
        return self.agent

    def is_agent(self, uid: int) -> bool:
        agent = self.me()
        return uid == agent.uid or _in_ranges(uid, agent.subuids)

    def has_gid(self, gid: int) -> bool:
        agent = self.me()
        return gid in agent.gids or _in_ranges(gid, agent.subgids)

    def allows(self, path: str, st: Stat, want: int) -> bool:
        """Whether the agent's uid and gids get [want] (R, W or X bits) on the object at [path]."""
        acl = self._acl_of(path) if st.kind != 'link' else None
        if acl is None:
            return self._mode_bits(st) & want == want
        return any(perm & want == want for perm in self._acl_grants(acl, st))

    def _mode_bits(self, st: Stat) -> int:
        agent = self.me()
        if not agent.subuids:  # one uid: the POSIX order, owner, then group, then other
            if st.uid == agent.uid:
                return (st.mode >> 6) & 7
            if self.has_gid(st.gid):
                return (st.mode >> 3) & 7
            return st.mode & 7
        # Subordinate uids: the agent can act as any of them, so it gets whatever class grants the most.
        bits = st.mode & 7
        if self.is_agent(st.uid):
            bits |= (st.mode >> 6) & 7
        if self.has_gid(st.gid):
            bits |= (st.mode >> 3) & 7
        return bits

    def _acl_grants(self, acl: Acl, st: Stat) -> List[int]:
        """The permissions the agent can get from [acl], in the POSIX.1e order: the owner entry; else a named-user
        entry, masked; else every group entry that matches, masked (a match that grants nothing denies); else other.
        With subordinate uids the agent can act as any of them, so every entry that matches one of them counts."""
        agent = self.me()
        mask = 7 if acl.mask is None else acl.mask
        users = [perm & mask for ident, perm in acl.users if self.is_agent(ident)]
        groups = [acl.group_obj & mask] if self.has_gid(st.gid) else []
        groups += [perm & mask for ident, perm in acl.groups if self.has_gid(ident)]
        if agent.subuids:
            return ([acl.user_obj] if self.is_agent(st.uid) else []) + users + groups + [acl.other]
        if st.uid == agent.uid:
            return [acl.user_obj]
        return users[:1] or groups or [acl.other]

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
            self._control[path] = '/ is owned by the agent' if self.is_agent(root.uid) else self._walk(path, 0)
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
        hidden = ''
        for index, name in enumerate(names):
            if not hidden and not self.allows(current, current_st, X):
                hidden = current
            if name == '..':
                current = posixpath.dirname(current)
                current_st = self._existing(current)
                continue
            child = posixpath.join(current, name)
            child_st = self.stat(child)
            reason = self._entry_control(current, current_st, name, child_st)
            if reason or child_st is None:
                return _behind(reason, hidden)
            if child_st.kind == 'link':
                return _behind(self._follow(current, name, names[index + 1:], depth), hidden)
            current, current_st = child, child_st
        return _behind(self.why(current, current_st, W) if self.allows(current, current_st, W) else None, hidden)

    def _entry_control(self, parent: str, parent_st: Stat, name: str, child_st: Optional[Stat]) -> Optional[str]:
        """Why the agent can create, replace or change the entry [name] of [parent], or None. In a sticky directory
        only the owner of an entry or of the directory can replace the entry. The owner of a link changes nothing."""
        child = posixpath.join(parent, name)
        if self.allows(parent, parent_st, W):
            if child_st is None:
                return f'{child} is absent, and {self.why(parent, parent_st, W)}, so the agent can create it'
            sticky = parent_st.mode & statmod.S_ISVTX
            if not sticky or self.is_agent(child_st.uid) or self.is_agent(parent_st.uid):
                return f'{self.why(parent, parent_st, W)}, so the agent can replace {name}'
        if child_st is not None and child_st.kind != 'link' and self.is_agent(child_st.uid):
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

    def resolve(self, path: str) -> Tuple[Optional[str], Optional[str]]:
        """The path with every link followed (None when a component is absent), and the first directory on the
        way that the agent cannot search (None when it can search them all, or when no agent is known)."""
        hidden: Optional[str] = None
        names = names_of(path)
        current = '/'
        hops = 0
        while names:
            name = names.pop(0)
            current_st = self.stat(current)
            if current_st is None:
                return None, hidden
            if hidden is None and self.agent is not None and not self.allows(current, current_st, X):
                hidden = current
            if name == '..':
                current = posixpath.dirname(current)
                continue
            child = posixpath.join(current, name)
            child_st = self.stat(child)
            if child_st is None:
                return None, hidden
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
        return current, hidden

    def agent_may(self, path: str, want: int) -> Tuple[bool, str]:
        """Whether the agent gets [want] on the object at [path] (links followed), with the measured reason. A
        directory on the way that it cannot search is named, and does not stop it: a bind mount or a hard link
        reaches the object."""
        final, hidden = self.resolve(path)
        if final is None:
            return False, f'{path} is absent'
        st = self._existing(final)
        if not self.allows(final, st, want):
            return False, f'{final} ({mode_text(st)}) does not give the agent that'
        return True, _behind(self.why(final, st, want), hidden or '') or ''

    def root_only(self, path: str) -> Optional[str]:
        """None when only root can change what is found at [path], else the reason. An absent object passes when
        the directory that would hold it passes."""
        if not path.startswith('/'):
            return f'{path} is not absolute, so it cannot be checked'
        return self._strict_walk(clean(path), 0)

    def _strict_walk(self, path: str, depth: int) -> Optional[str]:
        if depth > MAX_LINKS:
            return f'{path}: too many links to check'
        current = '/'
        why = self._strict(current, self._existing(current))
        names = names_of(path)
        for index, name in enumerate(names):
            if why:
                return why
            if name == '..':
                current = posixpath.dirname(current)
                continue
            child = posixpath.join(current, name)
            st = self.stat(child)
            if st is None:
                return None
            if st.kind == 'link':
                target = self.host.readlink(child) or ''
                base = target if target.startswith('/') else f'{current}/{target}'
                rest = '/'.join(names[index + 1:])
                found = self._strict_walk(f'{base}/{rest}' if rest else base, depth + 1)
                return f'{child} links to {target}: {found}' if found else None
            why = self._strict(child, st)
            current = child
        return why

    def _strict(self, path: str, st: Stat) -> Optional[str]:
        if st.uid != 0:
            return f'{path} ({mode_text(st)}) is owned by uid {st.uid}, not root'
        acl = self._acl_of(path)
        if acl is None:
            if st.mode & 0o020:
                return f'{path} ({mode_text(st)}) gives group write'
            if st.mode & 0o002:
                return f'{path} ({mode_text(st)}) gives other write'
            return None
        mask = 7 if acl.mask is None else acl.mask
        writers = [f'uid {ident}' for ident, perm in acl.users if ident != 0 and perm & mask & W]
        writers += [f'gid {st.gid}'] if acl.group_obj & mask & W else []
        writers += [f'gid {ident}' for ident, perm in acl.groups if perm & mask & W]
        writers += ['other'] if acl.other & W else []
        return f'{path} ({mode_text(st)} with an ACL) gives write to {", ".join(writers)}' if writers else None


def _behind(reason: Optional[str], hidden: str) -> Optional[str]:
    if reason and hidden:
        return (f'{reason} (behind {hidden}, which the agent cannot search: a bind mount, a hard link or an open '
                'descriptor still reaches it)')
    return reason


# --------------------------------------------------------------------------------------------------------------
# The loader route of the commands the checker runs
# --------------------------------------------------------------------------------------------------------------

LOADER_FILES = ('/etc/ld.so.preload', '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/nsswitch.conf')
DEFAULT_LIB_DIRS = ('/lib', '/lib64', '/usr/lib', '/usr/lib64')
#: The NSS databases `getent passwd` and `getent group` read.
NSS_DATABASES = ('passwd', 'group')


def _label(path: str, why: str, via: str = '') -> str:
    return why if why.startswith(f'{path} ') and not via else f'{path}{via}: {why}'


class Loader:
    """The objects the dynamic loader maps when root runs a command. Every one must be root's alone."""

    def __init__(self, host: Host) -> None:
        self.host = host
        self.trust = PathTrust(host, None)
        self.dirs: List[str] = []
        self.cached: Dict[str, List[str]] = {}
        self._shared: Optional[List[str]] = None
        self._routes: Dict[str, List[str]] = {}

    def route(self, binary: str) -> List[str]:
        """The problems on the route of [binary]: the shared route first, then the binary and its objects."""
        if self._shared is None:
            self._shared = self._read_shared()
        if binary not in self._routes:
            self._routes[binary] = self._closure([(binary, '')])
        return self._shared + self._routes[binary]

    def _strict(self, paths: Iterable[str]) -> List[str]:
        out = []
        for path in paths:
            why = self.trust.root_only(path)
            if why:
                out.append(_label(path, why))
        return out

    def _read_shared(self) -> List[str]:
        problems = self._strict(LOADER_FILES)
        conf_files, conf_dirs = self._conf('/etc/ld.so.conf', 0)
        self.dirs = list(dict.fromkeys(conf_dirs + list(DEFAULT_LIB_DIRS)))
        problems += self._strict(conf_files[1:] + self.dirs)
        listed = self._read_cache()
        problems += self._strict(listed)
        problems += self._closure([(p, ', which /etc/ld.so.preload names') for p in self._preload()])
        problems += self._closure([(p, ', an NSS module') for p in self._nss_modules()])
        return problems

    def _conf(self, path: str, depth: int) -> Tuple[List[str], List[str]]:
        """The files of ld.so.conf with its includes, and the library directories they name, in order."""
        if depth > 8:
            raise HostError(f'{path}: ld.so.conf includes nest too deep')
        files, dirs = [path], []
        for raw in (self.host.read(path) or '').splitlines():
            words = raw.split('#', 1)[0].split()
            if not words or words[0] == 'hwcap':
                continue
            if words[0] != 'include':
                dirs += [clean(d) for d in re.split(r'[\s:,=]+', ' '.join(words)) if d.startswith('/')]
                continue
            for pattern in words[1:]:
                for found in self._glob(pattern if pattern.startswith('/') else
                                        posixpath.join(posixpath.dirname(path), pattern)):
                    more_files, more_dirs = self._conf(found, depth + 1)
                    files += more_files
                    dirs += more_dirs
        return files, dirs

    def _glob(self, pattern: str) -> List[str]:
        folder, base = posixpath.split(clean(pattern))
        if any(c in folder for c in '*?['):
            raise HostError(f'{pattern}: a pattern in a directory name, which the checker does not expand')
        return [posixpath.join(folder, n) for n in self.host.listdir(folder) or [] if fnmatch.fnmatchcase(n, base)]

    def _read_cache(self) -> List[str]:
        """Every library path in /etc/ld.so.cache. The strings table holds each path NUL-terminated; a stray match
        names a path that is not there, which passes as absent under a directory that is root's alone."""
        data = self.host.read_bytes('/etc/ld.so.cache') or b''
        found = sorted({m.decode('ascii') for m in re.findall(rb'/[\x21-\x7e]+', data)
                        if b'.so' in m.rsplit(b'/', 1)[-1]})
        for path in found:
            self.cached.setdefault(posixpath.basename(path), []).append(path)
        return found

    def _preload(self) -> List[str]:
        out = []
        for word in re.split(r'[\s:]+', self.host.read('/etc/ld.so.preload') or ''):
            if word.startswith('/'):
                out.append(word)
            elif word:
                out += self._find(word, [])
        return out

    def _nss_modules(self) -> List[str]:
        services: List[str] = []
        text = self.host.read('/etc/nsswitch.conf')
        for raw in (text or '').splitlines():
            database, _, rest = raw.split('#', 1)[0].partition(':')
            if database.strip() in NSS_DATABASES:
                services += re.sub(r'\[[^\]]*\]', ' ', rest).split()
        if not services:
            services = ['compat', 'files']  # glibc's default for passwd and group when nsswitch.conf names none
        return [found for service in dict.fromkeys(services) for found in self._find(f'libnss_{service}.so.2', [])]

    def _find(self, name: str, first: List[str]) -> List[str]:
        """Every place the loader may take [name] from: the object's own directories, the cache and the library
        directories. Each one is checked, whichever the loader picks."""
        candidates = [posixpath.join(d, name) for d in first + self.dirs] + self.cached.get(name, [])
        return [p for p in dict.fromkeys(candidates) if self.trust.stat(p) is not None]

    def _closure(self, start: List[Tuple[str, str]]) -> List[str]:
        problems: List[str] = []
        seen: Set[str] = set()
        queue = list(start)
        while queue:
            path, via = queue.pop(0)
            if path in seen:
                continue
            seen.add(path)
            if len(seen) > MAX_OBJECTS:
                return problems + [f'{path}: more than {MAX_OBJECTS} objects on one loader route']
            why = self.trust.root_only(path)
            if why:
                problems.append(_label(path, why, via))
                continue
            found, more = self._needs(path)
            problems += more
            queue += found
        return problems

    @staticmethod
    def _object_dirs(path: str, origin: str, entries: Sequence[str]) -> Tuple[List[str], List[str]]:
        dirs, problems = [], []
        for d in entries:
            if '$' in d.replace('${ORIGIN}', '').replace('$ORIGIN', ''):
                problems.append(f'{path}: a library directory {d} that the checker cannot expand')
            else:
                # $ORIGIN is the object's real directory, so a lexical `..` after it names the same place.
                expanded = d.replace('${ORIGIN}', origin).replace('$ORIGIN', origin)
                dirs.append(posixpath.normpath(posixpath.join('/', expanded)))
        return dirs, problems

    def _needs(self, path: str) -> Tuple[List[Tuple[str, str]], List[str]]:
        final, _ = self.trust.resolve(path)
        obj = self.host.elf(final) if final else None
        if obj is None:
            return [], [f'{path}: neither an ELF object nor a #! script, so its loader route is unknown']
        found = [(obj.interp, f', the interpreter of {path}')] if obj.interp else []
        origin = posixpath.dirname(final or path)
        dirs, problems = self._object_dirs(path, origin, obj.runpath or obj.rpath)
        # Every RPATH and RUNPATH directory is root's alone, whether a library is found there or not: a library put
        # there later is loaded first. Both lists count, though the loader reads DT_RPATH only without DT_RUNPATH.
        both, more = self._object_dirs(path, origin, obj.rpath + obj.runpath)
        problems += [p for p in more if p not in problems]
        for d in dict.fromkeys(both):
            why = self.trust.root_only(d)
            if why:
                problems.append(_label(d, why, f', a library directory of {path}'))
        for name in obj.needed:
            places = [name] if '/' in name else self._find(name, dirs)
            if not places:
                problems.append(f'{path} needs {name}, which no library directory holds')
            found += [(p, f', which {path} loads') for p in places]
        return found, problems


def loader(host: Host) -> Loader:
    if 'loader' not in host.memo:
        host.memo['loader'] = Loader(host)
    return host.memo['loader']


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
    def __init__(self, host: Host, agent: Optional[Agent], options: Options = DEFAULT_OPTIONS) -> None:
        self.host = host
        self.agent = agent
        self.options = options
        self.trust = PathTrust(host, agent)

    def me(self) -> Agent:
        return self.trust.me()

    def has(self, name: str) -> bool:
        """Whether a binary of the command [name] is there."""
        return any(self.trust.stat(candidate) is not None for candidate in BINARIES[name])

    def command(self, name: str, *args: str) -> CommandResult:
        """Runs a named command after its binary and its loader route pass the root-only rule."""
        candidates = BINARIES[name]
        binary = next((c for c in candidates if self.trust.stat(c) is not None), None)
        if binary is None:
            raise HostError(f'{name} is not at {", ".join(candidates)}')
        problems = loader(self.host).route(binary)
        if problems:
            first = problems[0][len(binary) + 2:] if problems[0].startswith(f'{binary}: ') else problems[0]
            more = f' (and {len(problems) - 1} more below)' if len(problems) > 1 else ''
            raise HostError(f'will not run {binary}: {first}{more}', problems[1:])
        return self.host.run(binary, name, args)


class Proc(NamedTuple):
    pid: str
    name: str
    ids: Dict[str, Tuple[int, ...]]
    caps: Dict[str, int]


STATUS_IDS = ('Uid:', 'Gid:', 'Groups:')
STATUS_CAPS = ('CapEff:', 'CapPrm:', 'CapAmb:')


def parse_status(pid: str, text: str) -> Proc:
    name, ids, caps = '', {}, {}
    for line in text.splitlines():
        key, _, rest = line.partition('\t')
        if key == 'Name:':
            name = rest.strip()
        elif key in STATUS_IDS:
            ids[key] = tuple(int(v) for v in rest.split())
        elif key in STATUS_CAPS:
            caps[key[:-1]] = int(rest.strip() or '0', 16)
    return Proc(pid, name, ids, caps)


def processes(host: Host) -> List[Proc]:
    """Every process in /proc, read once per run. A process that ends between the list and the read is left out."""
    if 'processes' not in host.memo:
        table = []
        for pid in host.listdir('/proc') or []:
            if pid.isdigit():
                status = host.read(f'/proc/{pid}/status')
                if status:
                    table.append(parse_status(pid, status))
        host.memo['processes'] = table
    return host.memo['processes']


def read_agent(host: Host, user: str) -> Agent:
    """The agent's uid and every gid it holds or can take: its primary group, its group memberships, the groups
    gshadow lets it join, the groups of every live process that has the agent's uid as its real, effective, saved
    or file-system uid, and its subordinate id ranges. Also the capabilities of those processes."""
    ctx = Ctx(host, None)
    uid, primary = _passwd(ctx, user)
    if uid == 0:
        raise HostError(f'{user} has uid 0: the checks are about a user other than root')
    names, member_of = _groups(ctx, user)
    sources: Dict[int, Set[str]] = {primary: {'primary'}}

    def add(gids: Iterable[int], source: str) -> None:
        for gid in gids:
            sources.setdefault(gid, set()).add(source)

    add(member_of, 'member')
    add(_gshadow_gids(host, user, names), 'gshadow')
    mine = [p for p in processes(host) if uid in p.ids.get('Uid:', ())]
    for proc in mine:
        add(proc.ids.get('Gid:', ()) + proc.ids.get('Groups:', ()), 'live')
    return Agent(user, uid, tuple(sorted(sources)), sources, names,
                 _subids(host, '/etc/subuid', user, uid), _subids(host, '/etc/subgid', user, uid), len(mine),
                 _capabilities(host, mine))


def _passwd(ctx: Ctx, user: str) -> Tuple[int, int]:
    found = ctx.command('getent', 'passwd', user)
    if found.rc != 0 or not found.out.strip():
        raise HostError(f'getent passwd {user}: no such user')
    fields = found.out.strip().splitlines()[0].split(':')
    if len(fields) < 4 or not (fields[2].isdigit() and fields[3].isdigit()):
        raise HostError(f'getent passwd {user}: a line that does not parse')
    return int(fields[2]), int(fields[3])


def _groups(ctx: Ctx, user: str) -> Tuple[Dict[int, str], Set[int]]:
    """Every group's name, and the gids whose group (NSS) line names [user]."""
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


def _gshadow_gids(host: Host, user: str, names: Dict[int, str]) -> Set[int]:
    """The gids of groups that gshadow lets [user] take: it is an admin or a member, or the group has a password
    (newgrp gives the group to anyone who has it)."""
    by_name = {name: gid for gid, name in names.items()}
    found: Set[int] = set()
    for line in (host.read('/etc/gshadow') or '').splitlines():
        parts = line.split(':')
        if len(parts) < 4 or parts[0] not in by_name:
            continue
        password, admins, members = parts[1], parts[2].split(','), parts[3].split(',')
        if user in admins or user in members or (password and password[0] not in '!*'):
            found.add(by_name[parts[0]])
    return found


def _subids(host: Host, path: str, user: str, uid: int) -> Tuple[Tuple[int, int], ...]:
    out = []
    for number, raw in enumerate((host.read(path) or '').splitlines(), start=1):
        parts = raw.strip().split(':')
        if parts[0] not in (user, str(uid)):
            continue
        if len(parts) != 3 or not (parts[1].isdigit() and parts[2].isdigit()):
            raise HostError(f'{path} line {number} does not parse')
        out.append((int(parts[1]), int(parts[2])))
    return tuple(out)


def _capabilities(host: Host, mine: List[Proc]) -> Tuple[str, ...]:
    """Agent processes that hold a capability in the host user namespace. A capability that a process holds in a
    user namespace of its own does not reach the host's files."""
    home = host.readlink('/proc/1/ns/user')
    out = []
    for proc in mine:
        held = {key: value for key, value in proc.caps.items() if value}
        if not held:
            continue
        space = host.readlink(f'/proc/{proc.pid}/ns/user')
        if home is not None and space is not None and space != home:
            continue
        sets = ' '.join(f'{key}={value:016x}' for key, value in sorted(held.items()))
        out.append(f'pid {proc.pid} ({proc.name}): {sets}')
    return tuple(out)


def _ranges(ranges: Tuple[Tuple[int, int], ...]) -> str:
    return ','.join(f'{start}-{start + count - 1}' for start, count in ranges) or 'none'


def identity_result(agent: Agent) -> Result:
    expected = ('the agent is a user other than root, and no live agent process in the host user namespace holds a '
                'capability (CapEff, CapPrm or CapAmb)')
    measured = (f'uid {agent.uid}; {agent.processes} live process(es); subordinate uids {_ranges(agent.subuids)}; '
                f'subordinate gids {_ranges(agent.subgids)}; {len(agent.capabilities)} process(es) with a capability')
    status = 'REFUSE' if agent.capabilities else 'PASS'
    return Result('ID', status, 'identity', expected, measured, agent.capabilities)


def run_check(ctx: Ctx, check: str, fn: Callable[[Ctx], Result]) -> Result:
    try:
        return fn(ctx)
    except HostError as err:
        return Result(check, 'REFUSE', 'could not measure', 'every read answers', str(err), err.details)
    except Exception as err:  # a defect in the checker refuses the check; it never passes it
        return Result(check, 'REFUSE', 'could not measure', 'every read answers',
                      f'internal error: {type(err).__name__}: {err}', ())


def render(result: Result) -> List[str]:
    lines = [f'{result.check} {result.status} {result.title}: expected {result.expected}; measured {result.measured}']
    lines += [f'  {result.check} (info) {note}' for note in result.notes]
    lines += [f'  {result.check} {detail}' for detail in result.details]
    return lines


def first_word(result: CommandResult) -> str:
    lines = result.out.strip().splitlines()
    return lines[0].strip() if lines else ''


# --------------------------------------------------------------------------------------------------------------
# PF1: the root Docker daemon, read from its files only
# --------------------------------------------------------------------------------------------------------------

ALLOW_LIST = '/etc/purplemux/root-containers.allow'
DOCKER_DEFAULT_CAPS = frozenset({
    'CHOWN', 'DAC_OVERRIDE', 'FSETID', 'FOWNER', 'MKNOD', 'NET_RAW', 'SETGID', 'SETUID', 'SETFCAP', 'SETPCAP',
    'NET_BIND_SERVICE', 'SYS_CHROOT', 'KILL', 'AUDIT_WRITE',
})
#: A bind of one of these, or of a directory above one, opens root's files or this server's state.
PROTECTED = ('/etc', '/root', '/var/lib/purplemux')
DOCKER_UNIT = 'docker.service'
DAEMON_JSON = '/etc/docker/daemon.json'
DEFAULT_DATA_ROOT = '/var/lib/docker'
#: The fields PF1 reads. A container file without one of them refuses: PF1 never takes a default for it.
CONFIG_FIELDS = ('Name', 'Image', 'State', 'MountPoints', 'Config')
HOST_FIELDS = ('Privileged', 'PidMode', 'IpcMode', 'UTSMode', 'UsernsMode', 'CapAdd', 'Devices', 'RestartPolicy',
               'Binds')
MOUNT_FIELDS = ('Type', 'Destination', 'RW')
#: Mount types with no host path behind them.
NO_HOST_PATH = ('tmpfs', 'image', 'npipe')
#: dockerd flags that name its data root or its config file.
DOCKERD_FLAGS = {'--data-root': 'data-root', '--graph': 'data-root', '-g': 'data-root', '--config-file': 'config-file',
                 '--host': 'host', '-H': 'host'}
#: The only API endpoints that pass: socket activation (docker.socket hands over its sockets) and a unix socket,
#: whose path PF2 checks. Any other (tcp://, ssh://, a bare address) serves root to whoever reaches it.
SAFE_ENDPOINTS = ('fd://', 'unix://')
DOCKER_SOCKET_UNIT = 'docker.socket'
SOCKET_LISTEN_KEYS = ('ListenStream', 'ListenSequentialPacket', 'ListenDatagram')
#: The empty folders dockerd makes under <data-root>/plugins at each start. Anything else there is a plugin.
PLUGIN_SCAFFOLD = ('tmp', 'storage')


class Unreadable(Exception):
    """A container that PF1 cannot judge from its files: PF1 refuses it and never skips it."""


class Mount(NamedTuple):
    kind: str
    source: str
    target: str
    rw: bool
    volume: str = ''
    driver: str = ''


class Container(NamedTuple):
    name: str
    image: str
    image_ref: str
    running: bool
    restart: str
    host: dict
    mounts: Tuple[Mount, ...]


def unit_sources(ctx: Ctx, unit: str) -> Tuple[Optional[str], List[str]]:
    """The unit file systemd loads for [unit], and its drop-ins (its own and its type's) in the order systemd
    applies them: by file name, and a name in two folders counts once, from the folder with higher precedence."""
    fragment: Optional[str] = None
    dropins: Dict[str, str] = {}
    for base in UNIT_DIRS:
        path = posixpath.join(base, unit)
        if fragment is None and ctx.trust.stat(path) is not None:
            fragment = path
        for folder in (posixpath.join(base, unit.rsplit('.', 1)[-1] + '.d'), path + '.d'):
            for conf in ctx.host.listdir(folder) or []:
                if conf.endswith('.conf'):
                    dropins.setdefault(conf, posixpath.join(folder, conf))
    return fragment, [dropins[name] for name in sorted(dropins)]


def _unit_environment(ctx: Ctx, lines: List[Tuple[str, str]]) -> Dict[str, str]:
    env: Dict[str, str] = {}
    for key, value in lines:
        assignments: List[str] = []
        if key == 'Environment':
            assignments = shlex.split(value)
        elif key == 'EnvironmentFile':
            text = ctx.host.read(value.lstrip('-')) or ''
            assignments = [line.strip() for line in text.splitlines() if line.strip() and line.strip()[0] not in '#;']
        for item in assignments:
            name, eq, val = item.partition('=')
            if eq:
                words = shlex.split(val) if val.strip() else ['']
                env[name.strip()] = ' '.join(words)
    return env


def _expand(value: str, env: Dict[str, str]) -> List[str]:
    """The words of an Exec line as systemd forms them: `$NAME` splits into words, `${NAME}` stays one word, and a
    name that is not set is empty."""
    words: List[str] = []
    for word in shlex.split(value):
        alone = re.fullmatch(r'\$(\w+)', word)
        if alone:
            words += env.get(alone.group(1), '').split()
            continue
        words.append(re.sub(r'\$\{(\w+)\}|\$(\w+)', lambda m: env.get(m.group(1) or m.group(2), ''), word))
    return words


def _loaded_lines(ctx: Ctx, unit: str) -> List[Tuple[str, str]]:
    fragment, dropins = unit_sources(ctx, unit)
    return [line for file in ([fragment] if fragment else []) + dropins for line in _unit_lines(ctx, file)]


def dockerd_words(ctx: Ctx) -> List[List[str]]:
    """The words of each ExecStart of the loaded docker.service (an empty ExecStart= clears the earlier ones)."""
    lines = _loaded_lines(ctx, DOCKER_UNIT)
    env = _unit_environment(ctx, lines)
    commands: List[List[str]] = []
    for key, value in lines:
        if key == 'ExecStart':
            commands = commands + [_expand(value.lstrip('@-:+!'), env)] if value else []
    return commands


def dockerd_cmdlines(host: Host) -> List[Tuple[str, List[str]]]:
    """(pid, words) of each running dockerd, from /proc/<pid>/cmdline: what the daemon was started with."""
    out = []
    for proc in processes(host):
        if proc.name == 'dockerd':
            raw = host.read_bytes(f'/proc/{proc.pid}/cmdline')
            if raw is not None:
                out.append((proc.pid, [w.decode('utf-8', 'surrogateescape') for w in raw.split(b'\0') if w]))
    return out


def _dockerd_flags(words: List[str], where: str) -> Dict[str, List[str]]:
    found: Dict[str, List[str]] = {}
    index = 0
    while index < len(words):
        word = words[index]
        name, eq, value = word.partition('=')
        if name in DOCKERD_FLAGS:
            if not eq:
                index += 1
                if index >= len(words):
                    raise HostError(f'{where} ends at {word}')
                value = words[index]
            found.setdefault(DOCKERD_FLAGS[name], []).append(value)
        elif word[:2] in ('-g', '-H') and len(word) > 2:
            found.setdefault('data-root' if word[1] == 'g' else 'host', []).append(word[2:])
        index += 1
    return found


class DockerdConfig(NamedTuple):
    #: (where, flags) for each ExecStart of the loaded unit and each running dockerd's command line
    flags: List[Tuple[str, Dict[str, List[str]]]]
    #: (path, settings) for each config file named (--config-file, else /etc/docker/daemon.json) that is there
    files: List[Tuple[str, dict]]


def dockerd_config(ctx: Ctx) -> DockerdConfig:
    """What dockerd is told, from the loaded docker.service and from each running dockerd's command line (they can
    differ: a unit changed after the start, or a daemon started by hand). Every config file named is read."""
    sources = [(f'{DOCKER_UNIT} ExecStart', words) for words in dockerd_words(ctx)]
    sources += [(f'/proc/{pid}/cmdline', words) for pid, words in dockerd_cmdlines(ctx.host)]
    flags = [(where, _dockerd_flags(words, where)) for where, words in sources]
    files = []
    for path in dict.fromkeys([v for _, f in flags for v in f.get('config-file', [])] or [DAEMON_JSON]):
        text = ctx.host.read(path)
        if text is None:
            continue
        try:
            settings = json.loads(text)
        except ValueError as err:
            raise HostError(f'{path} is not JSON') from err
        if not isinstance(settings, dict):
            raise HostError(f'{path} is not a JSON object')
        files.append((path, settings))
    return DockerdConfig(flags, files)


def docker_data_roots(config: DockerdConfig) -> List[Tuple[str, str]]:
    """Each data root dockerd may use, with where it is named: --data-root (or -g, --graph) on a command line, and
    data-root (or the old graph) in a config file. Every root named counts. None named: /var/lib/docker."""
    roots = [(value, where) for where, flags in config.flags for value in flags.get('data-root', [])]
    roots += [(settings[key], f'{path} {key}') for path, settings in config.files for key in ('data-root', 'graph')
              if settings.get(key)]
    for value, where in roots:
        if not isinstance(value, str) or not value.startswith('/'):
            raise HostError(f'{where} names the data root {value!r}, which is not an absolute path')
    found = [(clean(value), where) for value, where in roots] or [(DEFAULT_DATA_ROOT, 'the default')]
    return list(dict.fromkeys(found))


def docker_endpoints(ctx: Ctx, config: DockerdConfig) -> List[Tuple[str, str]]:
    """(endpoint, where) for every API endpoint dockerd is told to serve: -H/--host on a command line, `hosts` in a
    config file, and each Listen line of the loaded docker.socket (an empty one clears the earlier ones). With none
    named, dockerd serves unix:///var/run/docker.sock."""
    found = [(value, where) for where, flags in config.flags for value in flags.get('host', [])]
    for path, settings in config.files:
        hosts = settings.get('hosts')
        if hosts is None:
            continue
        if not isinstance(hosts, list) or not all(isinstance(h, str) for h in hosts):
            raise HostError(f'{path} hosts is not a list of text')
        found += [(value, f'{path} hosts') for value in hosts]
    listens: List[Tuple[str, str]] = []
    for key, value in _loaded_lines(ctx, DOCKER_SOCKET_UNIT):
        if key in SOCKET_LISTEN_KEYS:
            listens = listens + [(value, f'{DOCKER_SOCKET_UNIT} {key}')] if value else []
    return found + listens


def endpoint_finding(value: str, where: str) -> Optional[str]:
    if where.startswith(f'{DOCKER_SOCKET_UNIT} '):
        safe = value.startswith('/')  # a socket unit's path is a unix socket, which PF2 checks; a port is not
    else:
        safe = value.startswith(SAFE_ENDPOINTS[0]) or (
            value.startswith(SAFE_ENDPOINTS[1]) and (value == 'unix://' or value[len('unix://'):].startswith('/')))
    if safe:
        return None
    return (f'{where}: the daemon serves its API at {value}: only fd:// and unix://<path> pass, because any local user '
            'who reaches another endpoint is root')


def plugin_findings(ctx: Ctx, root: str) -> List[str]:
    """A plugin under <data-root>/plugins: dockerd runs it as root, and this checker does not judge plugins. The
    empty folders dockerd makes there at start do not count; a file anywhere below them does."""
    base = posixpath.join(root, 'plugins')
    out = []
    for name in ctx.host.listdir(base) or []:
        path = posixpath.join(base, name)
        if name not in PLUGIN_SCAFFOLD:
            out.append(f'{path}: a Docker plugin, which this checker does not judge')
            continue
        stack = [path]
        while stack:
            current = stack.pop()
            st = ctx.trust.stat(current)
            if st is None:
                continue
            if st.kind != 'dir':
                out.append(f'{current}: a file under the plugin folders, so a plugin was installed')
                continue
            stack += [posixpath.join(current, n) for n in ctx.host.listdir(current) or []]
    return out


def _load(ctx: Ctx, folder: str, name: str) -> dict:
    text = ctx.host.read(posixpath.join(folder, name))
    if text is None:
        raise Unreadable(f'{name} is missing')
    try:
        data = json.loads(text)
    except ValueError as err:
        raise Unreadable(f'{name} is not JSON') from err
    if not isinstance(data, dict):
        raise Unreadable(f'{name} is not a JSON object')
    return data


def _require(data: dict, fields: Sequence[str], where: str) -> None:
    missing = [field for field in fields if field not in data]
    if missing:
        raise Unreadable(f'{where} has no {", ".join(missing)} field')


def _mount_points(points: Any) -> List[Mount]:
    if points is None:
        return []
    if not isinstance(points, dict):
        raise Unreadable('config.v2.json MountPoints is not an object')
    out = []
    for target, m in sorted(points.items()):
        if not isinstance(m, dict):
            raise Unreadable(f'config.v2.json mount {target} is not an object')
        _require(m, MOUNT_FIELDS, f'config.v2.json mount {target}')
        if m['Type'] == 'bind' and not m.get('Source'):
            raise Unreadable(f'config.v2.json mount {target} is a bind with no Source')
        if m['Type'] == 'volume' and not m.get('Name'):
            raise Unreadable(f'config.v2.json mount {target} is a volume with no Name')
        out.append(Mount(str(m['Type']), str(m.get('Source') or ''), str(m['Destination'] or target), bool(m['RW']),
                         str(m.get('Name') or ''), str(m.get('Driver') or '')))
    return out


def _binds(host_config: dict) -> List[Mount]:
    """HostConfig.Binds: `source:target[:options]`. A source that is not absolute names a volume."""
    out = []
    for bind in host_config['Binds'] or []:
        parts = str(bind).split(':')
        target = parts[1] if len(parts) > 1 else ''
        rw = 'ro' not in parts[2].split(',') if len(parts) > 2 else True
        if parts[0].startswith('/'):
            out.append(Mount('bind', parts[0], target, rw))
        else:
            out.append(Mount('volume', '', target, rw, parts[0], str(host_config.get('VolumeDriver') or 'local')))
    return out


def _host_mounts(host_config: dict) -> List[Mount]:
    """HostConfig.Mounts (`--mount`), which Docker leaves out of the file when there are none."""
    out = []
    for m in host_config.get('Mounts') or []:
        kind, source, rw = str(m.get('Type') or 'bind'), str(m.get('Source') or ''), not m.get('ReadOnly', False)
        if kind == 'volume':
            driver = ((m.get('VolumeOptions') or {}).get('DriverConfig') or {}).get('Name') or 'local'
            out.append(Mount(kind, '', str(m.get('Target') or ''), rw, source, str(driver)))
        else:
            out.append(Mount(kind, source, str(m.get('Target') or ''), rw))
    return out


def stored_container(ctx: Ctx, folder: str) -> Container:
    st = ctx.trust.stat(folder)
    if st is None or st.kind != 'dir':
        raise Unreadable('not a container directory')
    config = _load(ctx, folder, 'config.v2.json')
    host_config = _load(ctx, folder, 'hostconfig.json')
    _require(config, CONFIG_FIELDS, 'config.v2.json')
    _require(host_config, HOST_FIELDS, 'hostconfig.json')
    state, restart = config['State'], host_config['RestartPolicy']
    if not isinstance(state, dict) or 'Running' not in state:
        raise Unreadable('config.v2.json has no State.Running field')
    if not isinstance(restart, dict) or 'Name' not in restart:
        raise Unreadable('hostconfig.json has no RestartPolicy.Name field')
    mounts = _mount_points(config['MountPoints']) + _binds(host_config) + _host_mounts(host_config)
    return Container(str(config['Name']).lstrip('/'), str(config['Image'] or ''),
                     str((config['Config'] or {}).get('Image') or ''), bool(state['Running']),
                     str(restart['Name'] or 'no'), host_config, tuple(dict.fromkeys(mounts)))


def stored_containers(ctx: Ctx, root: str) -> Tuple[List[Container], List[str]]:
    """The containers under [root]/containers, and one problem line for each that PF1 cannot judge."""
    base = posixpath.join(root, 'containers')
    containers, problems = [], []
    for name in ctx.host.listdir(base) or []:
        folder = posixpath.join(base, name)
        try:
            containers.append(stored_container(ctx, folder))
        except Unreadable as err:
            problems.append(f'{folder}: {err}')
    return containers, problems


def read_allow_list(ctx: Ctx) -> Tuple[Set[Tuple[str, str]], Optional[str]]:
    """The owner's list: (name, image ID) pairs, and a reason when the file cannot be trusted."""
    st = ctx.trust.stat(ALLOW_LIST)
    if st is None:
        return set(), None
    unsafe = ctx.trust.control(ALLOW_LIST)
    if st.kind != 'file' or st.uid != 0 or unsafe:
        why = f'{st.kind}, {mode_text(st)}; {unsafe}' if unsafe else f'{st.kind}, {mode_text(st)}'
        return set(), f'{ALLOW_LIST} is not a file of root\'s alone ({why}); it counts as empty'
    pairs = set()
    for line in (ctx.host.read(ALLOW_LIST) or '').splitlines():
        parts = line.split('#', 1)[0].split()
        if len(parts) == 2:
            pairs.add((parts[0], _image_id(parts[1])))
    return pairs, None


def _image_id(value: str) -> str:
    return value if value.startswith('sha256:') else f'sha256:{value}'


NAMESPACE_FIELDS = ('PidMode', 'IpcMode', 'UTSMode', 'UsernsMode')


def _settings_findings(c: Container, allowed: Set[Tuple[str, str]]) -> List[str]:
    found = []
    listed = bool(c.image) and (c.name, _image_id(c.image)) in allowed
    if (c.running or c.restart not in ('no', '')) and not listed:
        state = 'running' if c.running else f'restart policy {c.restart}'
        found.append(f'{state}, and its name and image ID are not on the owner\'s list')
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


def _volume_device(text: str, what: str) -> Tuple[str, str]:
    """The host path a local volume's driver options mount (opts.json: MountType, MountOpts, MountDevice), or a
    problem when the device is not a host path the checker can judge."""
    try:
        opts = json.loads(text)
    except ValueError:
        return '', f'{what}: opts.json is not JSON'
    if not isinstance(opts, dict):
        return '', f'{what}: opts.json is not a JSON object'
    device, kind = str(opts.get('MountDevice') or ''), str(opts.get('MountType') or '')
    options = set(str(opts.get('MountOpts') or '').split(','))
    if not device or kind == 'tmpfs':
        return '', ''
    if device.startswith('/') and (options & {'bind', 'rbind'} or device.startswith('/dev/')):
        return device, ''
    return '', f'{what}: its driver options mount {kind or "?"} {device}, which the checker cannot judge'


def _volume_targets(ctx: Ctx, root: str, m: Mount) -> Tuple[List[Tuple[str, str]], List[str]]:
    what = f'volume {m.volume}'
    if m.driver not in ('', 'local'):
        return [], [f'{what}: driver {m.driver}, which the checker cannot judge']
    folder = posixpath.join(root, 'volumes', m.volume)
    if ctx.trust.stat(folder) is None:
        return [], [f'{what}: not in {root}/volumes, so the checker cannot judge it']
    targets = [(posixpath.join(folder, '_data'), what)]
    if m.source.startswith('/') and clean(m.source) != targets[0][0]:
        targets.append((m.source, what))
    text = ctx.host.read(posixpath.join(folder, 'opts.json'))
    if text is None:
        return targets, []
    device, problem = _volume_device(text, what)
    return targets + ([(device, f'{what} device')] if device else []), [problem] if problem else []


def mount_targets(ctx: Ctx, root: str, m: Mount) -> Tuple[List[Tuple[str, str]], List[str]]:
    """The host paths behind a container mount, each with a label, and a problem for a mount PF1 cannot judge."""
    if m.kind == 'bind':
        if m.source.startswith('/'):
            return [(m.source, 'mount')], []
        return [], [f'mount -> {m.target}: a bind with the source {m.source!r}, which is not absolute']
    if m.kind == 'volume':
        return _volume_targets(ctx, root, m)
    if m.kind in NO_HOST_PATH:
        return [], []
    return [], [f'mount -> {m.target}: a mount of type {m.kind}, which the checker cannot judge']


def container_findings(ctx: Ctx, root: str, c: Container, allowed: Set[Tuple[str, str]]) -> List[str]:
    label = f'{c.name} ({c.image_ref or "?"}, {c.image[:19] or "no image ID"})'
    found = [f'{label}: {finding}' for finding in _settings_findings(c, allowed)]
    for m in c.mounts:
        targets, problems = mount_targets(ctx, root, m)
        found += [f'{label}: {problem}' for problem in problems]
        for path, what in targets:
            why = _mount_finding(ctx, path, m.rw)
            if why:
                found.append(f'{label}: {what} {clean(path)} -> {m.target} ({"rw" if m.rw else "ro"}): {why}')
    return found


def _mount_finding(ctx: Ctx, path: str, rw: bool) -> Optional[str]:
    """Why a host path that a container mounts fails the check, or None. The path is judged as named and as
    resolved (links followed)."""
    source = clean(path)
    final, hidden = ctx.trust.resolve(source)
    st = ctx.trust.stat(final) if final else None
    if (st and st.kind == 'socket') or source.endswith('.sock'):
        return 'a socket'
    names = [source] + ([final] if final and final != source else [])
    protected = sorted({p for p in PROTECTED for n in names if _within(p, n) or (p != '/etc' and _within(n, p))})
    if protected or (rw and any(_within(n, '/etc') for n in names)):
        return f'opens {", ".join(protected) or final or source}'
    unsafe = ctx.trust.control(source)
    if unsafe:
        return f'the agent can write it: {unsafe}'
    if final and st and _setuid_route(ctx, final, st, hidden):
        return 'the agent can reach and run files from it on a mount without nosuid (a setuid file there runs as root)'
    return None


def _setuid_route(ctx: Ctx, final: str, st: Stat, hidden: Optional[str]) -> bool:
    """A file that the container's root makes setuid there runs as root for the agent: the agent can run files
    there, the visible mount (statvfs) does not carry nosuid, and the agent reaches it by a path. Exec needs a path:
    a directory the agent cannot search stops it, unless fs.protected_hardlinks is off (then a hard link reaches
    a setuid file)."""
    if ctx.host.nosuid(final) or not ctx.trust.allows(final, st, X):
        return False
    return hidden is None or (ctx.host.read('/proc/sys/fs/protected_hardlinks') or '').strip() != '1'


def unit_state(result: CommandResult) -> str:
    """`systemctl is-enabled` for a unit file that is not there: `not-found` on current systemd, and a `Failed to
    get unit file state ... No such file or directory` line on older systemd."""
    word = first_word(result)
    if word.startswith('Failed to get unit file state') and 'No such file or directory' in word:
        return 'not-found'
    return word


def dockerd_processes(host: Host) -> List[str]:
    return [f'pid {p.pid} (uid {",".join(str(u) for u in p.ids.get("Uid:", ())) or "?"})'
            for p in processes(host) if p.name == 'dockerd']


def check_pf1(ctx: Ctx) -> Result:
    expected = ('the API served only at fd:// or unix://<path>; no plugin; no running or restart-policy container '
                'off the owner\'s list (name and image ID), no privileged or host-namespace container, no added '
                'capability or device, no mount the agent can write or run setuid files from, no bind of a socket, /, '
                '/etc, /root or /var/lib/purplemux, no volume the checker cannot judge; a daemon that is not active '
                'has docker.socket masked and no dockerd process')
    state = first_word(ctx.command('systemctl', 'is-active', 'docker.service'))
    if state not in ('active', 'inactive', 'failed', 'unknown'):
        measured = f'docker.service is {state or "(no answer)"}: run again when it settles'
        return Result('PF1', 'REFUSE', 'docker', expected, measured, ())
    details: List[str] = []
    allowed, list_problem = read_allow_list(ctx)
    details += [list_problem] if list_problem else []
    how = f'docker.service {state}'
    if state != 'active':
        socket = unit_state(ctx.command('systemctl', 'is-enabled', 'docker.socket'))
        how += f'; docker.socket {socket or "(no answer)"}'
        if socket not in ('masked', 'not-found'):
            details.append(f'docker.service is {state} and docker.socket is {socket or "(no answer)"}, not masked: '
                           'a client call would start the daemon')
        details += [f'{proc}: a dockerd runs while docker.service is {state}' for proc in dockerd_processes(ctx.host)]
    config = dockerd_config(ctx)
    endpoints = docker_endpoints(ctx, config)
    details += [f for f in (endpoint_finding(value, where) for value, where in endpoints) if f]
    roots = docker_data_roots(config)
    count = 0
    for root, _where in roots:
        details += plugin_findings(ctx, root)
        containers, problems = stored_containers(ctx, root)
        details += problems
        count += len(containers) + len(problems)
        for c in containers:
            details += container_findings(ctx, root, c, allowed)
    disk = 'the files dockerd last wrote; the daemon runs' if state == 'active' else 'the files dockerd wrote'
    how += (f'; {len(endpoints)} API endpoint(s) named in {len(config.flags)} command line(s), '
            f'{len(config.files)} config file(s) and {DOCKER_SOCKET_UNIT}; '
            f'{count} container(s) read from disk under {", ".join(f"{r} ({w})" for r, w in roots)} ({disk}; '
            f'no docker client runs); {len(details)} finding(s)')
    return Result('PF1', 'REFUSE' if details else 'PASS', 'docker', expected, how, tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF2: unix sockets that accept
# --------------------------------------------------------------------------------------------------------------

#: The allow-list. A pattern ending in `/*` covers every socket below that directory.
SOCKET_ALLOW = (
    '/run/purplemux/agent.sock',
    '/run/dbus/system_bus_socket', '/var/run/dbus/system_bus_socket',
    '/run/systemd/journal/*',
    '/run/snapd.socket', '/run/snapd-snap.socket',
    '/run/tailscale/tailscaled.sock',
    '/run/systemd/userdb/*',
    '/run/systemd/resolve/*',
)
#: The agent's own runtime directories (`{uid}` is the agent's uid). A socket there passes only when the agent's
#: uid owns it, with its path resolved; any other socket there gets the normal rule.
AGENT_SOCKET_DIRS = ('/run/user/{uid}', '/tmp/tmux-{uid}')
#: Filesystem sockets added after a review, each by its exact path, with the reason. Never a pattern.
SOCKET_REVIEWED: Dict[str, str] = {
    '/run/systemd/notify': 'PID 1 reads sd_notify datagrams here. It takes the sender from the kernel '
                           '(SCM_CREDENTIALS) and acts only on a message from a process of a unit whose NotifyAccess= '
                           'admits it; it ignores any other sender.',
}

_ACCEPTCON = 0x10000


class UnixSocket(NamedTuple):
    flags: int
    kind: int
    state: str
    inode: str
    path: str


def unix_table(text: str) -> List[UnixSocket]:
    out = []
    for number, line in enumerate(text.splitlines()[1:], start=2):
        fields = line.split(None, 7)  # the path is the rest of the line: it can hold a space
        try:
            if len(fields) < 7 or not fields[6].isdigit():
                raise ValueError(line)
            out.append(UnixSocket(int(fields[3], 16), int(fields[4], 16), fields[5], fields[6],
                                  fields[7] if len(fields) > 7 else ''))
        except ValueError as err:
            raise HostError(f'/proc/net/unix line {number} does not parse') from err
    return out


def _accepts(sock: UnixSocket) -> bool:
    """A stream or seqpacket socket that listens; or a datagram socket with a name, which receives from any sender
    that can reach the name. Its St column reads 01 or 03 on a receiving socket (measured), so the state does not
    decide it."""
    listens = sock.kind in (1, 5) and bool(sock.flags & _ACCEPTCON) and sock.state == '01'
    return listens or sock.kind == 2


def _socket_allowed(path: str) -> bool:
    for pattern in SOCKET_ALLOW:
        if path == pattern or (pattern.endswith('/*') and path.startswith(pattern[:-1])):
            return True
    return False


def _agent_own_socket(ctx: Ctx, path: str) -> bool:
    uid = ctx.me().uid
    folders = [folder.replace('{uid}', str(uid)) for folder in AGENT_SOCKET_DIRS]
    if not any(path != folder and _within(path, folder) for folder in folders):
        return False
    final, _ = ctx.trust.resolve(path)
    st = ctx.trust.stat(final) if final else None
    return bool(st and final and st.uid == uid and any(_within(final, folder) for folder in folders))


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
    """(path, inode) of every unix socket that accepts, one entry for each path (PF6 starts from the named ones)."""
    text = ctx.host.read('/proc/net/unix')
    if text is None:
        raise HostError('/proc/net/unix is not there')
    out: Dict[str, str] = {}
    for sock in unix_table(text):
        if _accepts(sock) and sock.path:
            out.setdefault(sock.path, sock.inode)
    return list(out.items())


def other_network_namespaces(host: Host) -> List[str]:
    """One line for each network namespace other than the host's (PID 1's) that a process sits in. This version
    reads the host's socket table only, so each one refuses as not built."""
    home = host.readlink('/proc/1/ns/net')
    if home is None:
        raise HostError('/proc/1/ns/net is not there')
    found: Dict[str, List[str]] = {}
    for proc in processes(host):
        space = host.readlink(f'/proc/{proc.pid}/ns/net')
        if space is not None and space != home:
            found.setdefault(space, []).append(f'{proc.pid} {proc.name}')
    return [f'{space} (pids {", ".join(pids[:5])}{", ..." if len(pids) > 5 else ""}): a network namespace other '
            'than the host\'s; its socket table is not read in this version (not built)'
            for space, pids in sorted(found.items())]


def _socket_finding(ctx: Ctx, path: str) -> Optional[str]:
    if path.startswith('@'):
        # The kernel checks no permission on an abstract name. There is no reviewed list for them (design R3c-2).
        return 'an abstract socket: any process in its network namespace can connect'
    if not path.startswith('/'):
        return 'a relative path, so it cannot be checked'
    if path in SOCKET_REVIEWED or _socket_allowed(path) or _agent_own_socket(ctx, path):
        return None
    may, why = ctx.trust.agent_may(path, W)
    return f'the agent can connect: {why}' if may else None


def check_pf2(ctx: Ctx) -> Result:
    expected = ('every unix socket that accepts is on the allow-list, a reviewed path, the agent\'s own socket in its '
                'own runtime directory, or one the agent cannot connect to; no abstract socket; no '
                'process sits in another network namespace')
    text = ctx.host.read('/proc/net/unix')
    if text is None:
        raise HostError('/proc/net/unix is not there')
    table = unix_table(text)
    owners = _socket_owners(ctx)
    details = other_network_namespaces(ctx.host)
    seen: Set[str] = set()
    for sock in table:
        if not _accepts(sock) or not sock.path or sock.path in seen:
            continue
        seen.add(sock.path)
        why = _socket_finding(ctx, sock.path)
        if why:
            who = f' [{owners[sock.inode]}]' if sock.inode in owners else ''
            details.append(f'{sock.path}{who}: {why}')
    status = 'REFUSE' if details else 'PASS'
    return Result('PF2', status, 'sockets', expected,
                  f'{len(seen)} socket(s) that accept; {len(details)} finding(s)', tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF5: paths that root acts on (a partial scan: not built in this version)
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
PF5_PENDING = ('review r1 findings 7 to 9 (root\'s search paths and preload, every path key, the user rule) come in '
               'the next change')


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
    """A partial scan that always refuses as not built: its findings are real, its silence is not a verdict."""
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
    measured = (f'a partial scan, not a verdict ({PF5_PENDING}): {len(checked)} path(s) checked; {len(details)} the '
                f'agent controls; skipped as not root: {units.skipped_users} unit line(s), {cron_skipped} cron line(s)')
    return Result('PF5', 'REFUSE', 'not built', expected, measured, tuple(details))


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
    if trust.resolve(path)[1] is not None:
        return set()
    return {word for word, bit in (('read', R), ('write', W)) if trust.allows(path, st, bit)}


def _pf6_objects(ctx: Ctx) -> Iterable[Tuple[str, Stat]]:
    """Every object under the roots and every named socket that the agent reaches with its full gid set. Links
    are not followed: their targets are objects of their own. A directory that the agent owns is its own and is
    not entered."""
    seen: Set[str] = set()
    starts = list(PF6_ROOTS) + [path for path, _ in unix_sockets(ctx) if path.startswith('/')]
    for base in starts:
        final, hidden = ctx.trust.resolve(base)
        if final is None or hidden is not None:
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


def invocation_problem() -> Optional[str]:
    flags = (('-I', sys.flags.isolated), ('-S', sys.flags.no_site), ('-B', sys.flags.dont_write_bytecode))
    missing = [flag for flag, on in flags if not on]
    return f'run it as {INVOCATION} ...: {" ".join(missing)} missing' if missing else None


def self_check(host: Host) -> List[str]:
    """The interpreter, this program's files, their cached files and every mapped file must be root's alone:
    else root runs code that someone else can change."""
    trust = PathTrust(host, None)
    out = []
    for path in host.self_paths():
        if path.endswith(' (deleted)'):
            out.append(f'{path}: mapped from a file that is gone')
            continue
        why = trust.root_only(path)
        if why:
            out.append(_label(path, why))
    return out


def _select(parser: argparse.ArgumentParser, args: argparse.Namespace) -> Tuple[List[str], str]:
    if args.only is None:
        return list(GATES[args.gate]), args.gate.upper()
    checks = [c.strip().upper() for c in args.only.split(',') if c.strip()]
    unknown = [c for c in checks if c not in CHECKS]
    if unknown:
        parser.error(f'unknown checks: {", ".join(unknown)}')
    return checks, 'only:' + ','.join(checks)


def _report(host: Host, agent: Agent, checks: List[str], gate: str, options: Options) -> int:
    ctx = Ctx(host, agent, options)
    groups = ','.join(f'{g}({agent.group_names.get(g, "?")}:{"+".join(sorted(agent.sources[g]))})' for g in agent.gids)
    emit(f'{VERSION} mode={host.mode} agent={agent.name} uid={agent.uid} gids={groups} gate={gate}')
    results = [identity_result(agent)] + [run_check(ctx, name, CHECKS[name]) for name in checks]
    for result in results:
        for line in render(result):
            emit(line)
    refused = [r.check for r in results if r.status == 'REFUSE']
    reported = [r.check for r in results if r.status == 'REPORT']
    verdict = 'REFUSE' if refused else 'PASS'
    emit(f'RESULT {verdict} gate={gate} refused={",".join(refused) or "-"} reported={",".join(reported) or "-"} '
         f'mode={host.mode}')
    return 1 if refused else 0


def _run(args: argparse.Namespace, checks: List[str], gate: str) -> int:
    if args.fixture:
        with open(args.fixture, encoding='utf-8') as fh:
            host: Host = FixtureHost(json.load(fh))
    else:
        host = RealHost()

    def stop(reason: str, lines: Sequence[str] = ()) -> int:
        emit(f'{VERSION} mode={host.mode} agent={args.agent_user}')
        for line in lines:
            emit(line)
        emit(f'RESULT REFUSE gate={gate} reason="{reason}" mode={host.mode}')
        return 2

    problem = invocation_problem()
    if problem:
        return stop(problem)
    if not checks:
        return stop('no checks to run')
    try:
        untrusted = self_check(host)
    except HostError as err:
        untrusted = [str(err)]
    if untrusted:
        return stop('the checker\'s own files are not root\'s alone', [f'  SELF {line}' for line in untrusted])
    try:
        agent = read_agent(host, args.agent_user)
    except HostError as err:
        return stop(f'the agent user could not be read: {err}', [f'  AGENT {line}' for line in err.details])
    return _report(host, agent, checks, gate, Options(args.admin_user, args.previewer_user))


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog='preflight.py', description='Service-user preflight (read-only).')
    parser.add_argument('--agent-user', required=True, help='the service user the checks are about')
    parser.add_argument('--admin-user', default='', help='PF9 also lists this user\'s authorized_keys')
    parser.add_argument('--previewer-user', default='previewer', help='the user PF11 checks')
    parser.add_argument('--gate', choices=sorted(GATES), default='pf1-pf10')
    parser.add_argument('--only', help='a comma-separated list of checks, for a re-run of one; never the install gate')
    parser.add_argument('--fixture', help='a manifest of a described host (tests only)')
    args = parser.parse_args(argv)
    checks, gate = _select(parser, args)
    try:
        return _run(args, checks, gate)
    except Exception as err:  # a defect in the frame stops the run with a RESULT line, never a bare traceback
        emit(f'RESULT REFUSE gate={gate} reason="internal error: {type(err).__name__}: {err}" mode=unknown')
        return 2


if __name__ == '__main__':
    sys.exit(main())
