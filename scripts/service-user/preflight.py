"""Service-user preflight: checks that the service (agent) user cannot change what root runs, reads or listens on.
It only reads.

Root runs it before any install step, with the system interpreter, no site packages and no bytecode writes:

    /usr/bin/python3 -I -S -B preflight.py --agent-user <name> --admin-user <name>
                                           [--gate install|pf1-pf9|pf1-pf10|pf11] [--only PF1,PF2]

Without all three of -I, -S and -B it stops with exit 2. The install gate (the default: PF1-PF10, PF12 and PF13), and
the pf1-pf9 and pf1-pf10 gates, stop with exit 2 without --admin-user: PF7 reads that user's password and PF9 lists
its keys.

Output: a header line, an ID line (the agent's identity), one line per check (what it expected beside what it
measured), an indented line per finding, and one RESULT line. Exit 0: PASS. Exit 1: REFUSE. Exit 2: the checker
could not run (also a REFUSE). A check that cannot measure refuses: an unknown is never a pass. A defect in a check
refuses that check. Each printed character outside printable ASCII, and each backslash, is printed escaped
(\\xNN, \\uNNNN, \\\\), so a path cannot hide a control or bidi character in the report.

It never starts, installs or creates anything. It runs only these commands:

    getent passwd <user>                     the agent user, root, the admin user, the previewer user, and (PF5)
                                             each User= of a unit and each user of a cron line
    getent group
    systemctl is-active docker.service
    systemctl is-enabled docker.socket
    systemctl is-active tailscaled.service
    systemctl is-enabled tailscaled.service
    tailscale debug prefs                    while tailscaled runs; only OperatorUser and RunSSH are read or printed
    systemctl is-enabled lxd-installer.socket
    passwd -S <user>                         the agent user, the admin user, root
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

Read roots: /etc, /proc (each process's status, fd and ns links, exe, root, mountinfo and net/unix, tcp and tcp6
tables; kernel/core_pattern, kernel/modprobe and kernel/hotplug under /proc/sys), /run, /var/lib,
/var/spool/cron/crontabs/root, /boot/grub, /root (the authorized_keys files and the shell start files), the admin
user's home (its authorized_keys files), the Docker data roots, the unit, sysctl.d, modprobe.d and polkit folders
under /usr/local/lib, /usr/local/share, /usr/lib, /usr/share and /lib, the library directories of the loader route,
the directories of each command binary and of the interpreter's files, and each path a check names (a mount source,
a socket path, a path that root acts on), with each directory on the way: lstat, readlink and ACL reads there, and a
file read only where a check reads a file. PF6 and PF9 walk / and (PF6) each local file system: lstat, readlink and
ACL reads, and (PF9) the security.capability attribute of each executable file; the walk opens no file and enters no
mount point from above. PF12 reads the agent's CLI link (<agent home>/.local/bin/purplemux), the cli.js beside the
file that the link resolves to (as text: it never runs the CLI), and the links of the agent's four transcript folders.
PF13 reads /var/lib/systemd/linger/<agent>, each process's cmdline and cgroup under /proc, and the user unit search path
(the agent's ~/.config/systemd and ~/.local/share/systemd, /run/user/<uid>/systemd, /etc/xdg/systemd/user,
/etc/systemd/user, /run/systemd/user and the user folders under /usr/local and /usr) with each drop-in folder there;
a file there that resolves into procfs or sysfs is not read. It never reads a process's environment.
A sha256 is read of a TCP listener's executable at its host path (PF2), each polkit rules file that is not a stock file
of the release (PF8) and the previewer's path list (PF11); an md5 of each stock polkit rules file, against the pin of
the release that this program carries (PF8: taken from the archive's packages, never from dpkg's records, which
root can rewrite). The release is read from /etc/os-release (or /usr/lib/os-release).
A read never opens a device, a FIFO or a socket: it opens the path with O_PATH, checks the type with fstat, and
reopens /proc/self/fd/N read-only only for a regular file. Links are resolved by lstat and readlink, not by the
kernel, and no read enters a path at or under an autofs mount point (from mountinfo): such a path refuses.

snapd is never asked, in any state: a call to its socket starts a stopped snapd. A snap is read from its files: the
blobs in /var/lib/snapd/snaps, /snap/<name> and the snap-<name>-<revision>.mount units in /etc/systemd/system.

Checks: PF1 the root Docker daemon, PF2 unix sockets and TCP listeners in each network namespace, PF3 Tailscale,
PF4 LXD (files only), PF5 paths that root acts on, PF6 what each gid of the agent opens, PF7 passwords, sudo and its
PAM stacks, PF8 polkit, PF9 a report for the owner (it never refuses), PF10 the GRUB and root passwords and the boot
entries that open with no password, PF11 the previewer user's separation (its own gate), PF12 the agent's CLI takes a
service token file (--token-file), and a note for each transcript folder that a link takes out of the agent's home,
PF13 the runner unit (purplemux-agent.service) sees the agent's tmux server: the user manager and the tmux server in
the host /tmp, no unit line that gives the runner another /tmp or a TMUX_TMPDIR, and each process of the unit in the
same view.

--fixture <manifest.json> reads a described host instead of this one (the tests). Its RESULT line says
mode=fixture; only a mode=host result counts.
"""

from __future__ import annotations

import argparse
import base64
import errno
import fnmatch
import hashlib
import itertools
import json
import os
import posixpath
import re
import shlex
import stat as statmod
import struct
import subprocess
import sys
from typing import Any, Callable, Dict, Iterable, Iterator, List, NamedTuple, Optional, Sequence, Set, Tuple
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
#: The most command lines that one ExecStart of docker.service may give, one for each value that its variables can have
#: (#190 r3). A line past it is judged by a person: the checker refuses it and names it.
MAX_EXEC_EXPANSIONS = 1024
#: The most objects one loader route may hold before the checker stops reading it.
MAX_OBJECTS = 512

#: Where each command may live. The first candidate that exists runs.
BINARIES: Dict[str, Tuple[str, ...]] = {
    'getent': ('/usr/bin/getent', '/bin/getent'),
    'systemctl': ('/usr/bin/systemctl', '/bin/systemctl'),
    'tailscale': ('/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale'),
    'passwd': ('/usr/bin/passwd', '/bin/passwd'),
    'sudo': ('/usr/bin/sudo', '/bin/sudo'),
    'id': ('/usr/bin/id', '/bin/id'),
}

ALL_CHECKS = ('PF1', 'PF2', 'PF3', 'PF4', 'PF5', 'PF6', 'PF7', 'PF8', 'PF9', 'PF10', 'PF11', 'PF12', 'PF13')
#: The install gate is the default: PF1-PF10, PF12 (S8a-3) and PF13 (S8a-4). PF11 has its own gate. pf1-pf9 and
#: pf1-pf10 keep the sets they had.
GATES: Dict[str, Tuple[str, ...]] = {
    'install': ALL_CHECKS[:10] + ('PF12', 'PF13'),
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
    #: The directory of the file system that the mount shows at [point], and the file system (major:minor).
    root: str = '/'
    device: str = ''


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
    """(mount point, per-mount options, file system type, root, device) for each mountinfo line, in its order: at one
    mount point, a later line is mounted on top of an earlier one."""
    out = []
    for number, line in enumerate(text.splitlines(), start=1):
        left, _, right = line.partition(' - ')
        fields = left.split()
        if len(fields) < 6:
            raise HostError(f'mountinfo line {number} does not parse')
        kinds = right.split()
        out.append(MountLine(clean(_unescape(fields[4])), tuple(fields[5].split(',')), kinds[0] if kinds else '',
                             clean(_unescape(fields[3])), fields[2]))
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

    def mounts(self) -> List[MountLine]:
        """This process's mounts (the host's: root runs the checker in the host's namespaces), read once."""
        raise NotImplementedError

    def automount_points(self) -> Tuple[str, ...]:
        if 'automount' not in self.memo:
            self.memo['automount'] = tuple(m.point for m in self.mounts() if m.fstype == 'autofs')
        return self.memo['automount']

    def mount_points(self) -> Set[str]:
        """Every mount point but /: a walk of one file system stops before each one, without an lstat there."""
        if 'mount_points' not in self.memo:
            self.memo['mount_points'] = {m.point for m in self.mounts()} - {'/'}
        return self.memo['mount_points']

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

    def sha256(self, path: str) -> Optional[str]:
        """The sha256 of a regular file of any size (links followed), or None."""
        raise NotImplementedError

    def acl(self, path: str) -> Optional[Acl]:
        raise NotImplementedError

    def nosuid(self, path: str) -> Optional[bool]:
        """Whether the mount that is visible at [path] (links followed) carries nosuid; None when unknown."""
        raise NotImplementedError

    def elf(self, path: str) -> Optional[Elf]:
        raise NotImplementedError

    def file_caps(self, path: str) -> Optional[bytes]:
        """The `security.capability` attribute of [path] (the link itself, never its target), or None."""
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
        #: directory path as named -> the same directory with every link resolved
        self._dirs: Dict[str, str] = {}

    def mounts(self) -> List[MountLine]:
        if 'mounts' not in self.memo:
            try:
                fd = os.open('/proc/self/mountinfo', os.O_RDONLY | os.O_CLOEXEC)
            except OSError as err:
                raise HostError(f'open /proc/self/mountinfo: {err.strerror}') from err
            try:
                text = _read_fd(fd, '/proc/self/mountinfo').decode('utf-8', 'surrogateescape')
            finally:
                os.close(fd)
            self.memo['mounts'] = parse_mountinfo(text)
        return self.memo['mounts']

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

    def sha256(self, path: str) -> Optional[str]:
        fd = self._open_regular(path)
        if fd is None:
            return None
        digest = hashlib.sha256()
        try:
            for chunk in iter(lambda: os.read(fd, 1 << 20), b''):
                digest.update(chunk)
        except OSError as err:
            raise HostError(f'read {path}: {err.strerror}') from err
        finally:
            os.close(fd)
        return digest.hexdigest()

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

    def file_caps(self, path: str) -> Optional[bytes]:
        try:
            return os.getxattr(self.real_path(path, False), 'security.capability', follow_symlinks=False)
        except OSError as err:
            if err.errno in (errno.ENODATA, errno.ENOTSUP, errno.ENOENT, errno.ENOTDIR):
                return None
            raise HostError(f'file capabilities of {path}: {err.strerror}') from err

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

    def _entry(self, path: str) -> Optional[dict]:
        self.guard(posixpath.normpath(path))
        return self.paths.get(posixpath.normpath(path))

    def mounts(self) -> List[MountLine]:
        if 'mounts' not in self.memo:
            entry = self.paths.get('/proc/self/mountinfo')
            self.memo['mounts'] = parse_mountinfo(entry.get('content', '')) if entry else []
        return self.memo['mounts']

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

    def sha256(self, path: str) -> Optional[str]:
        data = self.read_bytes(path)
        return None if data is None else hashlib.sha256(data).hexdigest()

    def acl(self, path: str) -> Optional[Acl]:
        entry = self._entry(path)
        if not entry or 'acl' not in entry:
            return None
        return acl_from_entries((tag, int(ident), int(perm, 8) if isinstance(perm, str) else int(perm))
                                for tag, ident, perm in entry['acl'])

    def nosuid(self, path: str) -> Optional[bool]:
        visible = _visible_mount(self.mounts(), posixpath.normpath(path))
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

    def file_caps(self, path: str) -> Optional[bytes]:
        entry = self._entry(path)
        return bytes.fromhex(entry['caps']) if entry and entry.get('caps') else None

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
        return self.grants(st, self._acl_of(path) if st.kind != 'link' else None, want)

    def grants(self, st: Stat, acl: Optional[Acl], want: int) -> bool:
        """[allows] for an object whose stat and ACL the caller read: nothing is cached."""
        if acl is None or st.kind == 'link':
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
#: dockerd's long flags that PF1 reads: the data root, the config file, the API endpoints and the user remap.
DOCKERD_FLAGS = {'--data-root': 'data-root', '--graph': 'data-root', '--config-file': 'config-file', '--host': 'host',
                 '--userns-remap': 'userns-remap'}
#: dockerd's one-letter flags that take a value (pflag), with what PF1 reads from it: -H an endpoint, -g the old
#: graph root; -G, -l, -p, -b and -s are read past. Any other letter takes no value (-D, -v), so the walk goes on to
#: the next letter: a letter that is not known reads more of the word, which is the safe side.
DOCKERD_SHORT_VALUES = {'H': 'host', 'g': 'data-root', 'G': '', 'l': '', 'p': '', 'b': '', 's': ''}
#: With userns-remap, dockerd keeps its state in <data-root>/<uid>.<gid>, the remapped root's ids (moby
#: setupRemappedRoot).
REMAPPED_ROOT = re.compile(r'^[0-9]+[.][0-9]+$')
#: The only API endpoints that pass: socket activation (a socket unit hands over its sockets) and a unix socket,
#: whose path PF2 checks. Any other (tcp://, ssh://, a bare address) serves root to whoever reaches it.
SAFE_ENDPOINTS = ('fd://', 'unix://')
DOCKER_SOCKET_UNIT = 'docker.socket'
SOCKET_LISTEN_KEYS = ('ListenStream', 'ListenSequentialPacket', 'ListenDatagram')
#: The empty folders dockerd makes under <data-root>/plugins at each start: tmp, and the content store's
#: storage/ingest (moby plugin.NewManager). Anything else there is a plugin.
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


#: An instance that no file names: `*` is in no unit's name.
ANY_INSTANCE = '*'


def unit_instance(unit: str) -> str:
    """The instance of a unit name (`one` of my@one.socket), or '' for a plain unit and for a template."""
    return unit.rpartition('.')[0].partition('@')[2]


def is_template(unit: str) -> bool:
    return unit.rpartition('.')[0].partition('@')[1:] == ('@', '')


def with_instance(unit: str, instance: str) -> str:
    """The instance [instance] of the template that [unit] is, or is an instance of."""
    stem, _, kind = unit.rpartition('.')
    return f'{stem.partition("@")[0]}@{instance}.{kind}'


def dropin_names(unit: str) -> List[str]:
    """The unit names whose drop-in folders (<name>.d) apply to [unit], most specific first, as systemd expands them
    (src/shared/dropin.c, unit_file_find_dirs, v259): the name; its template, if it is an instance; then the name
    cut after each dash, longest first (foo-bar-baz.socket: foo-bar-.socket, then foo-.socket), each expanded again.
    The type's own folder (socket.d) is not one of them: it applies after all of them."""
    names = [unit]
    stem, _, kind = unit.rpartition('.')
    prefix, at, instance = stem.partition('@')
    if at and instance:
        names += dropin_names(f'{prefix}@.{kind}')
    chopped = False
    while True:
        dash = prefix.rfind('-')
        if dash <= 0:  # no dash, or only a leading one
            return names
        if dash + 1 < len(prefix) or chopped:
            prefix = prefix[:dash + 1]
            break
        prefix, chopped = prefix[:dash], True  # a trailing dash: cut it off once and look again
    return names + dropin_names(f'{prefix}@{instance}.{kind}' if at and instance else f'{prefix}.{kind}')


def _applies(folder: str, unit: str) -> bool:
    """Whether the drop-in folder <folder>.d applies to [unit]. For a template: to the instance that the folder names,
    or to every instance."""
    name = with_instance(unit, unit_instance(folder) or ANY_INSTANCE) if is_template(unit) else unit
    return folder in dropin_names(name)


def unit_instances(ctx: Ctx) -> List[str]:
    """The instances that have drop-ins of their own and no unit file of their own: each one that a drop-in folder
    names (my-x@one.socket.d, or the dash prefix form my-@one.socket.d) and a template serves. Any other instance, one
    in a .wants folder or one started by hand, loads what its template is read with (unit_sources)."""
    found = unit_files(ctx)
    out = {with_instance(template, unit_instance(folder)) for template in found.fragments if is_template(template)
           for folder in found.dropins if unit_instance(folder) and _applies(folder, template)}
    return sorted(out - set(found.fragments))


def unit_aliases(ctx: Ctx) -> Dict[str, str]:
    """Each alias, and the unit name that its link names, as systemd maps them (src/shared/unit-file.c, v259): a link
    to a path in the search path is an alias of that path's name. A link to any other path is no alias: the file there
    is loaded under the link's name."""
    if 'unit_aliases' not in ctx.host.memo:
        aliases: Dict[str, str] = {}
        bases = set(UNIT_DIRS) | {ctx.trust.resolve(base)[0] or base for base in UNIT_DIRS}
        for name, files in unit_files(ctx).fragments.items():
            target = ctx.host.readlink(files[0])
            if not target:
                continue
            parent = posixpath.join(posixpath.dirname(files[0]), posixpath.dirname(target))
            folder = ctx.trust.resolve(parent)[0] or posixpath.normpath(parent)
            main = posixpath.basename(target)
            if unit_instance(name) and is_template(main):
                main = with_instance(main, unit_instance(name))
            if main != name and any(_within(folder, base) for base in bases):
                aliases[name] = main
        ctx.host.memo['unit_aliases'] = aliases
    return ctx.host.memo['unit_aliases']


def main_unit(ctx: Ctx, unit: str) -> str:
    """The unit that systemd loads for the name [unit]: an alias is followed to the unit it names, and an instance with
    no file of its own follows its template's alias. An instance that is an alias itself (a link of its own name beside
    an alias template) follows its own link, not the template's: systemd looks up the full name before the template."""
    aliases, fragments = unit_aliases(ctx), unit_files(ctx).fragments
    name = unit
    for _ in range(MAX_LINKS):
        template = with_instance(name, '') if unit_instance(name) and name not in fragments else name
        if template not in aliases:
            return name
        name = aliases[template] if template == name else with_instance(aliases[template], unit_instance(name))
    raise HostError(f'{unit}: too many links')


def may_name(ctx: Ctx, value: str, unit: str, target: str) -> bool:
    """Whether the unit name [value] in a setting of [unit] can name the unit [target] under any of its names. The
    specifiers made of the unit's own name are expanded; any other specifier, and the instance of a template, can be
    any text."""
    stem = unit.rpartition('.')[0]
    prefix = stem.partition('@')[0]
    known = {'%': '%', 'p': prefix, 'j': prefix.rpartition('-')[2]}
    if not is_template(unit):
        known.update(n=unit, N=stem, i=unit_instance(unit))
    parts = [known.get(part[1]) if at % 2 else part  # the odd ones are specifiers
             for at, part in enumerate(re.split('(%.)', value))]
    if None not in parts:
        return main_unit(ctx, ''.join(part or '' for part in parts)) == target
    pattern = ''.join('.*' if part is None else re.escape(part) for part in parts)
    names = [target] + [alias for alias in unit_aliases(ctx) if main_unit(ctx, alias) == target]
    return any(re.fullmatch(pattern, name) for name in names)


def alias_dropins(ctx: Ctx) -> List[Tuple[str, str]]:
    """(unit, finding) for each drop-in that applies to a socket or service unit only through an alias of it: systemd
    applies the drop-ins of every name of a unit, in no fixed order among the aliases, so this checker does not read
    them and refuses (#190 r1)."""
    found = unit_files(ctx)
    out = []
    for alias in sorted(unit_aliases(ctx)):
        unit = main_unit(ctx, alias)
        if not unit.endswith(('.service', '.socket')):
            continue
        out += [(unit, f'{file}: it applies to {unit} through its alias {alias}, and this checker does not read an '
                       f'alias\'s drop-ins: move it to {unit}.d')
                for folder, files in sorted(found.dropins.items()) for file in files
                if _applies(folder, alias) and not _applies(folder, unit)]
    return out


def unit_sources(ctx: Ctx, unit: str) -> Tuple[Optional[str], List[str]]:
    """The unit file systemd loads for [unit] (for an instance with no file of its own, its template's), and each
    drop-in in a folder that applies to it (src/shared/dropin.c, v259): the folder of each of dropin_names(unit) and
    the type's (socket.d), in each folder of the search path. A hidden file does not count. A drop-in that one of the
    same name shadows does count, and the order means nothing: a caller judges every line (loaded_lines).

    An alias is read under the name of the unit it names (main_unit). Drop-ins under an alias's own names are not
    read: alias_dropins refuses them. systemd loads no template, only its instances, so a template is read as an
    instance that no folder names."""
    unit = main_unit(ctx, unit)
    files = [posixpath.join(base, name) for name in [unit] + ([with_instance(unit, '')] if unit_instance(unit) else [])
             for base in UNIT_DIRS]
    fragment = next((path for path in files if ctx.trust.stat(path) is not None), None)
    names = dropin_names(with_instance(unit, ANY_INSTANCE) if is_template(unit) else unit)
    found = unit_files(ctx).dropins
    return fragment, [file for name in [*names, unit.rpartition('.')[2]] for file in found.get(name, [])
                      if not posixpath.basename(file).startswith('.')]


class LoadedLine(NamedTuple):
    key: str
    value: str
    where: str  # `<unit> <key>`, and the file when it is a drop-in
    own: bool  # from the unit's own file, not from a drop-in


def loaded_lines(ctx: Ctx, unit: str) -> List[LoadedLine]:
    """Every line of the unit's own section ([Socket] for a .socket unit) in its unit file and in each drop-in that
    applies. systemd ignores the settings that the callers read in any other section.

    The rule for PF1 and PF5 (#190 r2): a line never clears a refusal. They judge every value that any of these lines
    gives, and refuse if one of them refuses. No value wins over another, an empty value resets nothing, and a default
    counts unless the unit's own file replaces it. So they refuse more than systemd needs: a port that a later line
    resets, or a service whose only User= is in a drop-in. The finding names the line, and a person decides."""
    fragment, dropins = unit_sources(ctx, unit)
    section = unit.rpartition('.')[2].capitalize()
    return [LoadedLine(line.key, line.value, f'{unit} {line.key} in {file}', own)
            for file, own in ([(fragment, True)] if fragment else []) + [(file, False) for file in dropins]
            for line in parse_unit(_unit_text(ctx, file)) if line.section == section]


def _unit_environment(ctx: Ctx, lines: List[LoadedLine]) -> Dict[str, List[str]]:
    """Every value that a line gives each name, and the empty one for a name that the unit's own file does not set."""
    env: Dict[str, List[str]] = {}
    own: Set[str] = set()
    for line in lines:
        assignments: List[str] = []
        if line.key == 'Environment':
            assignments = shlex.split(line.value)
        elif line.key == 'EnvironmentFile' and line.value:
            text = ctx.host.read(line.value.lstrip('-')) or ''
            assignments = [raw.strip() for raw in text.splitlines() if raw.strip() and raw.strip()[0] not in '#;']
        for item in assignments:
            name, eq, val = item.partition('=')
            if eq:
                words = shlex.split(val) if val.strip() else ['']
                env.setdefault(name.strip(), []).append(' '.join(words))
                own.update([name.strip()] if line.own else [])
    return {name: values if name in own else values + [''] for name, values in env.items()}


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


def dockerd_words(ctx: Ctx) -> List[Tuple[LoadedLine, List[str]]]:
    """The words of each ExecStart of docker.service, once for each value that its variables can have. An empty one has
    no words, so it counts as dockerd with its defaults."""
    lines = loaded_lines(ctx, DOCKER_UNIT)
    env = _unit_environment(ctx, lines)
    out = []
    for line in lines:
        if line.key == 'ExecStart':
            names = sorted(set(re.findall(r'\$\{?(\w+)', line.value)))
            choices = [list(dict.fromkeys(env.get(name, ['']))) for name in names]
            count = 1
            for values in choices:
                count *= len(values)
            if count > MAX_EXEC_EXPANSIONS:
                raise HostError(f'{line.where} ({line.value[:200]}) gives {count} command lines, one for each value of '
                                f'{", ".join(names)}, more than {MAX_EXEC_EXPANSIONS}: judge it by hand')
            for values in itertools.product(*choices):
                out.append((line, _expand(line.value.lstrip('@-:+!'), dict(zip(names, values)))))
    return out


def dockerd_cmdlines(host: Host) -> List[Tuple[str, List[str]]]:
    """(pid, words) of each running dockerd, from /proc/<pid>/cmdline: what the daemon was started with."""
    out = []
    for proc in processes(host):
        if proc.name == 'dockerd':
            raw = host.read_bytes(f'/proc/{proc.pid}/cmdline')
            if raw is not None:
                out.append((proc.pid, [w.decode('utf-8', 'surrogateescape') for w in raw.split(b'\0') if w]))
    return out


def _next_word(words: List[str], index: int, where: str) -> str:
    if index >= len(words):
        raise HostError(f'{where} ends at {words[index - 1]}')
    return words[index]


def _short_flags(words: List[str], index: int, where: str, found: Dict[str, List[str]]) -> int:
    """One single-dash word as pflag reads it (`-DH tcp://x`, `-DHtcp://x`, `-H=tcp://x`): letter by letter, up to a
    letter that takes a value. The value is the rest of the word (after one `=`), else the next word. Returns the
    index of the last word read."""
    word = words[index]
    for at in range(1, len(word)):
        letter = word[at]
        if letter not in DOCKERD_SHORT_VALUES:
            continue
        rest = word[at + 1:]
        if rest.startswith('=') and len(rest) > 1:
            rest = rest[1:]
        if not rest:
            index += 1
            rest = _next_word(words, index, where)
        if DOCKERD_SHORT_VALUES[letter]:
            found.setdefault(DOCKERD_SHORT_VALUES[letter], []).append(rest)
        break
    return index


def _dockerd_flags(words: List[str], where: str) -> Dict[str, List[str]]:
    found: Dict[str, List[str]] = {}
    index = 1  # words[0] is the program
    while index < len(words):
        word = words[index]
        if word.startswith('--'):
            name, eq, value = word.partition('=')
            if name in DOCKERD_FLAGS:
                if not eq:
                    index += 1
                    value = _next_word(words, index, where)
                found.setdefault(DOCKERD_FLAGS[name], []).append(value)
        elif word.startswith('-') and len(word) > 1:
            index = _short_flags(words, index, where, found)
        index += 1
    return found


#: The settings of a config file that name the data root.
ROOT_KEYS = ('data-root', 'graph')


class DockerdConfig(NamedTuple):
    #: (where, flags) for each ExecStart of docker.service and each running dockerd's command line
    flags: List[Tuple[str, Dict[str, List[str]]]]
    #: (path, why) for each config file that a command line reads (--config-file, else /etc/docker/daemon.json), there
    #: or not
    paths: List[Tuple[str, str]]
    #: (path, settings) for each of them that is there
    files: List[Tuple[str, dict]]
    #: why dockerd may use the default data root: each command line that names none, in its flags or its config files
    default_root: List[str]


def dockerd_config(ctx: Ctx) -> DockerdConfig:
    """What dockerd is told, from docker.service and from each running dockerd's command line (they can differ: a unit
    changed after the start, or a daemon started by hand). Each command line is judged with the defaults that it
    leaves. With none in the unit's own file and none that runs, dockerd's defaults count on their own."""
    words = dockerd_words(ctx)
    running = [(f'/proc/{pid}/cmdline', command) for pid, command in dockerd_cmdlines(ctx.host)]
    flags = [(where, _dockerd_flags(command, where))
             for where, command in [(line.where, command) for line, command in words] + running]
    # (where, flags, why it leaves a default): why a command line uses a default config file or data root
    commands = [(where, found, f'{where} names none') for where, found in flags]
    if not running and not any(line.own for line, _ in words):
        own = unit_sources(ctx, DOCKER_UNIT)[0]
        missing = f'has no ExecStart in {own}' if own else 'has no unit file of its own'
        commands.append(('dockerd with no options', {}, f'{DOCKER_UNIT} {missing}, and no dockerd runs'))
    reads = [found.get('config-file') or [DAEMON_JSON] for _, found, _ in commands]
    why_read: Dict[str, str] = {}
    for (where, found, leaves), named in zip(commands, reads):
        for path in named:
            why_read.setdefault(path, f'{where} --config-file' if found.get('config-file')
                                else f'default config file: {leaves}')
    files: Dict[str, dict] = {}
    for path in why_read:
        text = ctx.host.read(path)
        if text is None:
            continue
        try:
            settings = json.loads(text)
        except ValueError as err:
            raise HostError(f'{path} is not JSON') from err
        if not isinstance(settings, dict):
            raise HostError(f'{path} is not a JSON object')
        files[path] = settings
    rooted = {path for path, settings in files.items() if any(settings.get(key) for key in ROOT_KEYS)}
    default_root = [f'default data root: {leaves}' for (_, found, leaves), named in zip(commands, reads)
                    if not (found.get('data-root') or rooted & set(named))]
    return DockerdConfig(flags, list(why_read.items()), list(files.items()), default_root)


def _named(config: DockerdConfig, flag: str, keys: Sequence[str]) -> List[Tuple[Any, str]]:
    """(value, where) of a setting on each command line and in each config file."""
    found: List[Tuple[Any, str]] = [(value, where) for where, flags in config.flags for value in flags.get(flag, [])]
    found += [(settings[key], f'{path} {key}') for path, settings in config.files for key in keys if settings.get(key)]
    return found


def docker_data_roots(ctx: Ctx, config: DockerdConfig) -> Tuple[List[Tuple[str, str]], List[str]]:
    """Each data root dockerd may use, with where it is named, and a problem for each root that PF1 cannot find.
    --data-root (or -g, --graph) on a command line, and data-root (or the old graph) in a config file: every root named
    counts, and /var/lib/docker for a command line that names none. Each <uid>.<gid> folder in a root is a root too:
    userns-remap keeps the state there (re-check r3, F1). With userns-remap set, a root with no such folder refuses."""
    roots = _named(config, 'data-root', ROOT_KEYS)
    for value, where in roots:
        if not isinstance(value, str) or not value.startswith('/'):
            raise HostError(f'{where} names the data root {value!r}, which is not an absolute path')
    named = list(dict.fromkeys((clean(value), where) for value, where in roots))
    named += [(DEFAULT_DATA_ROOT, '; '.join(config.default_root))] if config.default_root else []
    remap = [where for value, where in _named(config, 'userns-remap', ('userns-remap',)) if value]
    found, problems = [], []
    for root, where in named:
        remapped = sorted(n for n in ctx.host.listdir(root) or [] if REMAPPED_ROOT.match(n))
        found += [(root, where)] + [(posixpath.join(root, n), f'{where}, remapped') for n in remapped]
        if remap and not remapped:
            problems.append(f'userns-remap is set ({", ".join(remap)}), and {root} holds no <uid>.<gid> folder: the '
                            'remapped data root cannot be found')
    return list(dict.fromkeys(found)), problems


def docker_socket_units(ctx: Ctx) -> List[str]:
    """The socket units that can hand sockets to docker.service (re-check r3, F4): docker.socket, each unit that a
    Sockets= of docker.service names, and each socket unit that names docker.service, under any of its names, in a
    Service= or by its own name (the service it has with no Service=)."""
    words = [word for line in loaded_lines(ctx, DOCKER_UNIT) if line.key == 'Sockets' for word in line.value.split()]
    docker = main_unit(ctx, DOCKER_UNIT)
    units = {main_unit(ctx, unit) for unit in [*unit_files(ctx).fragments, *unit_instances(ctx)]}
    sockets = sorted(unit for unit in units if unit.endswith('.socket'))
    named = [unit for word in words
             for unit in ([u for u in sockets if may_name(ctx, word, DOCKER_UNIT, u)] if '%' in word else [word])]
    for unit in sockets:
        services = [line.value for line in loaded_lines(ctx, unit) if line.key == 'Service']
        if any(may_name(ctx, name, unit, docker) for name in [unit[:-len('.socket')] + '.service', *services]):
            named.append(unit)
    return list(dict.fromkeys([DOCKER_SOCKET_UNIT] + named))


def docker_endpoints(ctx: Ctx, config: DockerdConfig, units: List[str]) -> List[Tuple[str, str]]:
    """(endpoint, where) for every API endpoint dockerd is told to serve: -H/--host on a command line, `hosts` in a
    config file, and each Listen line of each socket unit in [units]. With none named, dockerd serves
    unix:///var/run/docker.sock."""
    found = [(value, where) for where, flags in config.flags for value in flags.get('host', [])]
    for path, settings in config.files:
        hosts = settings.get('hosts')
        if hosts is None:
            continue
        if not isinstance(hosts, list) or not all(isinstance(h, str) for h in hosts):
            raise HostError(f'{path} hosts is not a list of text')
        found += [(value, f'{path} hosts') for value in hosts]
    found += [(line.value, line.where) for unit in units for line in loaded_lines(ctx, unit)
              if line.key in SOCKET_LISTEN_KEYS and line.value]
    return list(dict.fromkeys(found))


def endpoint_finding(value: str, where: str) -> Optional[str]:
    if where.partition(' ')[2].partition(' ')[0] in SOCKET_LISTEN_KEYS:
        safe = value.startswith('/')  # a socket unit's path is a unix socket, which PF2 checks; a port is not
    else:
        safe = value.startswith(SAFE_ENDPOINTS[0]) or (
            value.startswith(SAFE_ENDPOINTS[1]) and (value == 'unix://' or value[len('unix://'):].startswith('/')))
    if safe:
        return None
    return (f'{where}: the daemon serves its API at {value}: only fd:// and unix://<path> pass, because any local user '
            'who reaches another endpoint is root')


def plugin_findings(ctx: Ctx, root: str) -> Tuple[List[str], List[str]]:
    """A plugin under <data-root>/plugins: dockerd runs it as root, and this checker does not judge plugins. The
    empty folders dockerd makes there at start do not count; a file anywhere below them does. Also each of those
    folders, which must be root's alone."""
    base = posixpath.join(root, 'plugins')
    out, folders = [], []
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
            folders.append(current)
            stack += [posixpath.join(current, n) for n in ctx.host.listdir(current) or []]
    return out, folders


def _unit_files_of(ctx: Ctx, unit: str) -> List[str]:
    """The files that configure [unit], an alias's own link first."""
    fragment, dropins = unit_sources(ctx, unit)
    links = unit_files(ctx).fragments[unit][:1] if unit in unit_aliases(ctx) else []
    return links + ([fragment] if fragment else []) + dropins


#: The files PF1 reads in each container folder and each volume folder.
STORE_FILES = {'containers': ('config.v2.json', 'hostconfig.json'), 'volumes': ('opts.json',)}


def data_root_reason(root: str, where: str) -> str:
    """Why PF1 reads a data root and what is below it: the line, the setting or the default that names it."""
    return f'data root {root}: {where}'


def pf1_reads(ctx: Ctx, config: DockerdConfig, roots: List[Tuple[str, str]],
              units: List[str]) -> List[Tuple[str, str]]:
    """(path, why) for every file and folder that PF1 reads, or whose absence it reads (re-check r3, F2): the unit
    files and drop-ins of docker.service and of its socket units, docker.service's environment files, each config file
    named, and in each data root the root, its containers, volumes and plugins folders, each container and volume
    folder and the files PF1 reads there. A path read for two reasons keeps the first."""
    reads = [(file, f'a unit file of {DOCKER_UNIT}') for file in _unit_files_of(ctx, DOCKER_UNIT)]
    reads += [(line.value.lstrip('-'), line.where) for line in loaded_lines(ctx, DOCKER_UNIT)
              if line.key == 'EnvironmentFile' and line.value]
    for unit in units:
        reads += [(file, f'a unit file of {unit}') for file in _unit_files_of(ctx, unit)]
    reads += config.paths
    for root, where in roots:
        why = data_root_reason(root, where)
        reads += [(root, why), (posixpath.join(root, 'plugins'), why)]
        for folder, files in STORE_FILES.items():
            base = posixpath.join(root, folder)
            reads.append((base, why))
            for name in ctx.host.listdir(base) or []:
                item = posixpath.join(base, name)
                reads += [(item, why)] + [(posixpath.join(item, file), why) for file in files]
    first: Dict[str, str] = {}
    for path, why in reads:
        first.setdefault(path, why)
    return list(first.items())


def read_findings(ctx: Ctx, reads: Iterable[Tuple[str, str]]) -> List[str]:
    """Each place where a path that PF1 reads is not root's alone (root_only, the strict form), with why PF1 reads it
    (#190 r3). A path whose fault an earlier one already gave is not listed again: a folder that fails fails each path
    below it."""
    out, seen = [], set()
    for path, source in reads:
        why = ctx.trust.root_only(path)
        if why and why not in seen:
            seen.add(why)
            out.append(f'{_label(path, why)}: PF1 reads it ({source}), so it must be root\'s alone')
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
    unsafe = ctx.trust.root_only(ALLOW_LIST)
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
    expected = ('every file and folder it reads is root\'s alone; the API served only at fd:// or unix://<path>; no '
                'plugin; no running or restart-policy container '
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
    units = docker_socket_units(ctx)
    endpoints = docker_endpoints(ctx, config, units)
    details += [f for f in (endpoint_finding(value, where) for value, where in endpoints) if f]
    details += [finding for unit, finding in alias_dropins(ctx)
                if unit.endswith('.socket') or unit == main_unit(ctx, DOCKER_UNIT)]
    roots, root_problems = docker_data_roots(ctx, config)
    details += root_problems
    count = 0
    scaffold: List[Tuple[str, str]] = []
    for root, where in roots:
        found, folders = plugin_findings(ctx, root)
        details += found
        scaffold += [(folder, data_root_reason(root, where)) for folder in folders]
        containers, problems = stored_containers(ctx, root)
        details += problems
        count += len(containers) + len(problems)
        for c in containers:
            details += container_findings(ctx, root, c, allowed)
    details += read_findings(ctx, pf1_reads(ctx, config, roots, units) + scaffold)
    disk = 'the files dockerd last wrote; the daemon runs' if state == 'active' else 'the files dockerd wrote'
    how += (f'; {len(endpoints)} API endpoint(s) named in {len(config.flags)} command line(s), '
            f'{len(config.files)} config file(s) and {", ".join(units)}; '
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
#: uid owns it, at its resolved path, and every process that holds it runs as the agent (design R3c-2, F4); any other
#: socket there gets the normal rule.
AGENT_SOCKET_DIRS = ('/run/user/{uid}', '/tmp/tmux-{uid}')
#: Filesystem sockets added after a review, each by its exact path, with the reason. Never a pattern.
SOCKET_REVIEWED: Dict[str, str] = {
    '/run/systemd/notify': 'PID 1 reads sd_notify datagrams here. It takes the sender from the kernel '
                           '(SCM_CREDENTIALS) and acts only on a message from a process of a unit whose NotifyAccess= '
                           'admits it; it ignores any other sender.',
}
#: TCP listeners added after a review of a host report (design R3c-5): port -> each (executable path, sha256, uids)
#: that may hold it; uids as the report prints them (`0`, or each distinct uid of the four, `101,0`). It ships empty.
#: The first host report will name at least sshd (22), systemd-resolved (53), tailscaled, the purplemux server and
#: docker-proxy for each published port; a reviewed commit adds them, and an upgrade that changes a binary's sha256,
#: or a holder that runs as another uid, makes PF2 refuse again.
TCP_REVIEWED: Dict[int, Tuple[Tuple[str, str, str], ...]] = {}

_ACCEPTCON = 0x10000
_TCP_LISTEN = '0A'


class UnixSocket(NamedTuple):
    flags: int
    kind: int
    state: str
    inode: str
    path: str


def unix_table(text: str, label: str) -> List[UnixSocket]:
    out = []
    for number, line in enumerate(text.splitlines()[1:], start=2):
        fields = line.split(None, 7)  # the path is the rest of the line: it can hold a space
        try:
            if len(fields) < 7 or not fields[6].isdigit():
                raise ValueError(line)
            out.append(UnixSocket(int(fields[3], 16), int(fields[4], 16), fields[5], fields[6],
                                  fields[7] if len(fields) > 7 else ''))
        except ValueError as err:
            raise HostError(f'{label} line {number} does not parse') from err
    return out


class TcpListener(NamedTuple):
    address: str
    port: int
    inode: str


def _tcp_address(text: str) -> str:
    """An address of /proc/net/tcp or tcp6: 32-bit words in host (little-endian) order."""
    raw = bytes.fromhex(text)
    if len(raw) == 4:
        return '.'.join(str(b) for b in raw[::-1])
    if len(raw) == 16:
        words = b''.join(raw[i:i + 4][::-1] for i in range(0, 16, 4))
        return '[' + ':'.join(words[i:i + 2].hex() for i in range(0, 16, 2)) + ']'
    raise ValueError(text)


def tcp_table(text: str, label: str) -> List[TcpListener]:
    """The listening sockets (state 0A) of a /proc/<pid>/net/tcp or tcp6 text."""
    out = []
    for number, line in enumerate(text.splitlines()[1:], start=2):
        fields = line.split()
        try:
            if len(fields) < 10 or not fields[9].isdigit():
                raise ValueError(line)
            if fields[3] == _TCP_LISTEN:
                address, _, port = fields[1].partition(':')
                out.append(TcpListener(_tcp_address(address), int(port, 16), fields[9]))
        except ValueError as err:
            raise HostError(f'{label} line {number} does not parse') from err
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


def _agent_process(ctx: Ctx, proc: Proc) -> bool:
    """A process with any uid of the agent (its subordinate range included): the agent can signal it, trace it and
    open its /proc/<pid>/root."""
    return any(ctx.trust.is_agent(uid) for uid in proc.ids.get('Uid:', ()))


def _only_agent(ctx: Ctx, proc: Proc) -> bool:
    """A process whose real, effective, saved and file-system uids are all the agent's."""
    uids = proc.ids.get('Uid:', ())
    return bool(uids) and all(ctx.trust.is_agent(uid) for uid in uids)


def _uids(proc: Proc) -> str:
    return ','.join(dict.fromkeys(str(uid) for uid in proc.ids.get('Uid:', ()))) or '?'


def _other_holders(ctx: Ctx, holders: List[Proc]) -> Optional[str]:
    """The holder rule (design R3c-2): None when every process that holds a socket runs only as the agent; otherwise
    the holders that do not, for the report. A socket that no process holds cannot be judged."""
    if not holders:
        return 'held by no process in /proc'
    others = [p for p in holders if not _only_agent(ctx, p)]
    if not others:
        return None
    names = ', '.join(f'{p.pid} {p.name} (uid {_uids(p)})' for p in others[:3])
    more = ', ...' if len(others) > 3 else ''
    return f'held by {names}{more}'


def _agent_own_socket(ctx: Ctx, path: str, holders: List[Proc]) -> bool:
    uid = ctx.me().uid
    folders = [folder.replace('{uid}', str(uid)) for folder in AGENT_SOCKET_DIRS]
    if not any(_within(path, folder) for folder in folders):
        return False
    final, _ = ctx.trust.resolve(path)
    st = ctx.trust.stat(final) if final else None
    owned = bool(st and final and st.uid == uid and any(_within(final, folder) for folder in folders))
    return owned and _other_holders(ctx, holders) is None


def socket_holders(host: Host) -> Dict[str, List[Proc]]:
    """inode -> the processes with a descriptor on that socket (a /proc/<pid>/fd link `socket:[inode]`), read once."""
    if 'holders' not in host.memo:
        table: Dict[str, List[Proc]] = {}
        for proc in processes(host):
            inodes = set()
            for fd in host.listdir(f'/proc/{proc.pid}/fd') or []:
                target = host.readlink(f'/proc/{proc.pid}/fd/{fd}') or ''
                if target.startswith('socket:[') and target.endswith(']'):
                    inodes.add(target[8:-1])
            for inode in sorted(inodes):
                table.setdefault(inode, []).append(proc)
        host.memo['holders'] = table
    return host.memo['holders']


def _namespace(host: Host, pid: str, kind: str) -> Optional[str]:
    return host.readlink(f'/proc/{pid}/ns/{kind}')


class NetSpace(NamedTuple):
    link: str  # net:[inode]
    home: bool  # PID 1's: the host's
    reader: str  # the pid whose /proc/<pid>/net tables are read
    unix: List[UnixSocket]


def network_spaces(ctx: Ctx) -> List[NetSpace]:
    """The host's network namespace (PID 1's) first, then each other one that a process sits in (design R3c-2, OP2),
    each with the unix socket table that a process in it reads."""
    host = ctx.host
    home = _namespace(host, '1', 'net')
    if home is None:
        raise HostError('/proc/1/ns/net is not there')
    members: Dict[str, List[Proc]] = {}
    for proc in processes(host):
        link = _namespace(host, proc.pid, 'net')
        if link is not None:
            members.setdefault(link, []).append(proc)
    readers = {home: ['1']}
    for link in sorted(set(members) - {home}):
        readers[link] = [p.pid for p in members[link]]
    spaces = []
    for link, pids in readers.items():
        for pid in pids:
            text = host.read(f'/proc/{pid}/net/unix')
            if text is not None:
                spaces.append(NetSpace(link, link == home, pid, unix_table(text, f'/proc/{pid}/net/unix')))
                break
        else:
            raise HostError(f'{link}: no process in it gives a unix socket table')
    return spaces


def _visible_mount(mounts: List[MountLine], path: str) -> Optional[MountLine]:
    visible: Optional[MountLine] = None
    for mount in mounts:
        if _within(path, mount.point) and (visible is None or len(mount.point) >= len(visible.point)):
            visible = mount  # the longest mount point; at one point, the later line is on top
    return visible


def host_path(ctx: Ctx, pid: str, path: str) -> Optional[str]:
    """[path] as process [pid] names it, as a path on the host: the mount that shows [path] to the process gives a
    file system (device) and a directory in it; a host mount of the same device that shows that directory gives the
    host path. None when no host mount shows it."""
    text = ctx.host.read(f'/proc/{pid}/mountinfo')
    if text is None:
        raise HostError(f'/proc/{pid}/mountinfo is not there')
    inner = _visible_mount(parse_mountinfo(text), path)
    if inner is None:
        return None
    within = clean(inner.root + '/' + path[len(inner.point.rstrip('/')):])
    best: Optional[MountLine] = None
    for mount in ctx.host.mounts():
        if mount.device == inner.device and _within(within, mount.root) and \
                (best is None or len(mount.root) >= len(best.root)):
            best = mount
    if best is None:
        return None
    return clean(best.point + '/' + within[len(best.root.rstrip('/')):])


def _agent_mount_spaces(ctx: Ctx) -> Set[str]:
    if 'agent_mnt' not in ctx.host.memo:
        found = {_namespace(ctx.host, p.pid, 'mnt') for p in processes(ctx.host) if _agent_process(ctx, p)}
        ctx.host.memo['agent_mnt'] = {link for link in found if link}
    return ctx.host.memo['agent_mnt']


def _host_socket_finding(ctx: Ctx, path: str, holders: List[Proc]) -> Optional[str]:
    if path in SOCKET_REVIEWED or _socket_allowed(path) or _agent_own_socket(ctx, path, holders):
        return None
    may, why = ctx.trust.agent_may(path, W)
    return f'the agent can connect: {why}' if may else None


def _view_finding(ctx: Ctx, sock: UnixSocket, holders: List[Proc], proc: Proc) -> Optional[str]:
    host = ctx.host
    mnt = _namespace(host, proc.pid, 'mnt')
    host_mnt = _namespace(host, '1', 'mnt')
    if mnt == host_mnt and host.readlink(f'/proc/{proc.pid}/root') == '/':
        return _host_socket_finding(ctx, sock.path, holders)
    if mnt != host_mnt and mnt in _agent_mount_spaces(ctx):
        # An agent process sees the socket by this path in its own mount namespace: only the holder rule holds.
        who = _other_holders(ctx, holders)
        return f'bound in the mount namespace of pid {proc.pid}, where an agent process runs, and {who}' \
            if who else None
    target = host_path(ctx, proc.pid, sock.path)
    if target is None:
        return None  # reached only through /proc/<pid>/root, which the kernel opens only for a process it may trace
    why = _host_socket_finding(ctx, target, holders)
    return f'at {target} on the host: {why}' if why else None


def _path_finding(ctx: Ctx, sock: UnixSocket, holders: List[Proc]) -> Optional[str]:
    """A filesystem socket is reached through its file, from any network namespace. /proc/net/unix gives the path as
    the binding process named it, so each distinct view of its holders (mount namespace and root) is checked."""
    if not holders:
        return 'held by no process in /proc, so the file it is bound to cannot be told'
    seen: Set[Tuple[Optional[str], Optional[str]]] = set()
    for proc in holders:
        view = (_namespace(ctx.host, proc.pid, 'mnt'), ctx.host.readlink(f'/proc/{proc.pid}/root'))
        if view in seen:
            continue
        seen.add(view)
        why = _view_finding(ctx, sock, holders, proc)
        if why:
            return why
    return None


class Exe(NamedTuple):
    host_path: Optional[str]  # the executable as a path on the host; None when it is not one
    label: str  # as the report prints it
    sha256: Optional[str]


def _exe(ctx: Ctx, proc: Proc) -> Exe:
    """The executable of [proc] at its host path, and its sha256 (review r2, ruling 4). /proc gives the path as the
    process sees it, so a process with another mount namespace or root is mapped through its mounts, as a socket
    path is. A deleted file, or a path that no host mount shows, is not read."""
    host = ctx.host
    path = host.readlink(f'/proc/{proc.pid}/exe') or ''
    if not path.startswith('/') or path.endswith(' (deleted)'):
        return Exe(None, path or '?', None)
    mapped: Optional[str] = path
    own_view = _namespace(host, proc.pid, 'mnt') != _namespace(host, '1', 'mnt') or \
        host.readlink(f'/proc/{proc.pid}/root') != '/'
    if own_view:
        try:
            mapped = host_path(ctx, proc.pid, path)
        except HostError:
            mapped = None
    if mapped is None:
        return Exe(None, f'{path}, which no host mount shows', None)
    label = path if mapped == path else f'{path} at {mapped} on the host'
    return Exe(mapped, label, host.sha256(mapped))


def _tcp_finding(ctx: Ctx, listener: TcpListener, holders: List[Proc]) -> Optional[str]:
    """OP4 (design R3c-5): a TCP listener passes when it has at least one holder and every holder runs only as the
    agent, or when each other holder's executable, sha256 and uids are pinned for that port (re-check r3, F6)."""
    if not holders:
        return ('held by no process in /proc (a kernel listener, such as nfsd, ksmbd or LIO), so its program cannot be '
                'checked')
    unpinned = []
    for proc in holders:
        if _only_agent(ctx, proc):
            continue
        exe = _exe(ctx, proc)
        if exe.sha256 is None or (exe.host_path, exe.sha256, _uids(proc)) not in TCP_REVIEWED.get(listener.port, ()):
            digest = exe.sha256 or 'not read'
            unpinned.append(f'{proc.pid} {proc.name} (uid {_uids(proc)}; {exe.label}; sha256 {digest})')
    if not unpinned:
        return None
    return f'held by {", ".join(unpinned)}: not a reviewed port and program'


def _unix_findings(ctx: Ctx, space: NetSpace, where: str) -> Tuple[List[str], int]:
    holders = socket_holders(ctx.host)
    details: List[str] = []
    seen: Set[str] = set()
    for sock in space.unix:
        if not _accepts(sock) or not sock.path or sock.path in seen:
            continue
        seen.add(sock.path)
        held = holders.get(sock.inode, [])
        names = ','.join(dict.fromkeys(p.name for p in held))
        if sock.path.startswith('@'):
            who = _other_holders(ctx, held)
            why = f'an abstract socket {who}: any process in its network namespace can connect' if who else None
            names = ''
        elif not sock.path.startswith('/'):
            why = 'a relative path, so it cannot be checked'
        else:
            why = _path_finding(ctx, sock, held)
        if why:
            details.append(f'{sock.path}{where}{f" [{names}]" if names else ""}: {why}')
    return details, len(seen)


def _tcp_findings(ctx: Ctx, space: NetSpace, where: str) -> Tuple[List[str], int]:
    listeners: Dict[Tuple[str, int], TcpListener] = {}
    for name in ('tcp', 'tcp6'):
        label = f'/proc/{space.reader}/net/{name}'
        text = ctx.host.read(label)
        if text is None:
            if name == 'tcp6':
                continue  # a kernel without IPv6 has no tcp6 table
            raise HostError(f'{label} is not there')
        for listener in tcp_table(text, label):
            listeners.setdefault((listener.address, listener.port), listener)
    holders = socket_holders(ctx.host)
    details = []
    for listener in listeners.values():
        why = _tcp_finding(ctx, listener, holders.get(listener.inode, []))
        if why:
            details.append(f'tcp {listener.address}:{listener.port}{where}: {why}')
    return details, len(listeners)


def check_pf2(ctx: Ctx) -> Result:
    expected = ('in each network namespace, each unix socket that accepts is on the allow-list, a reviewed path, the '
                'agent\'s own socket (in its runtime directory, held only by the agent), or one the agent cannot '
                'connect to at its host path; each abstract socket is held only by the agent; each TCP listener is '
                'held only by the agent, or its port and program (sha256) are reviewed')
    details: List[str] = []
    sockets = listeners = 0
    spaces = network_spaces(ctx)
    for space in spaces:
        where = '' if space.home else f' in {space.link}'
        found, count = _unix_findings(ctx, space, where)
        details += found
        sockets += count
        found, count = _tcp_findings(ctx, space, where)
        details += found
        listeners += count
    measured = (f'{len(spaces)} network namespace(s); {sockets} unix socket(s) that accept; {listeners} TCP '
                f'listener(s); {len(details)} finding(s)')
    return Result('PF2', 'REFUSE' if details else 'PASS', 'sockets', expected, measured, tuple(details))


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
#: Root's command search path where no file sets one: systemd's compiled default (with /sbin and /bin for a split
#: /usr) and cron's (/usr/bin:/bin). Finding 7.
DEFAULT_ROOT_PATH = ('/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin')
#: Files that root reads, or whose lines root runs or searches, outside a unit, cron line, udev rule or apt hook: every
#: absolute path on every line counts (finding 8: over-reach is the safe side). Root's search path is set here:
#: /etc/environment, login.defs (ENV_SUPATH), the shell start files, sudoers (secure_path), systemd's
#: DefaultEnvironment, the PATH of anacrontab and root's crontab (finding 7).
TOKEN_FILES = ('/etc/environment', '/etc/login.defs', '/etc/profile', '/etc/bash.bashrc', '/root/.profile',
               '/root/.bashrc', '/root/.bash_profile', '/etc/sudoers', '/etc/sudoers-rs', '/etc/ld.so.preload',
               '/etc/sysctl.conf', '/etc/ssh/sshd_config', '/etc/systemd/system.conf', '/etc/anacrontab',
               '/var/spool/cron/crontabs/root')
TOKEN_DIRS = ('/etc/profile.d', '/etc/sudoers.d', '/etc/pam.d', '/etc/ssh/sshd_config.d',
              '/etc/systemd/system.conf.d', '/run/systemd/system.conf.d', '/usr/local/lib/systemd/system.conf.d',
              '/usr/lib/systemd/system.conf.d', '/etc/sysctl.d', '/run/sysctl.d', '/usr/local/lib/sysctl.d',
              '/usr/lib/sysctl.d', '/lib/sysctl.d', '/etc/modprobe.d', '/run/modprobe.d', '/usr/local/lib/modprobe.d',
              '/usr/lib/modprobe.d', '/lib/modprobe.d')
UDEV_DIRS = ('/etc/udev/rules.d', '/run/udev/rules.d', '/usr/lib/udev/rules.d', '/lib/udev/rules.d')
UDEV_PROGRAM = re.compile(r'\b(?:RUN(?:\{[a-z]+\})?|PROGRAM|IMPORT\{program\})\s*[+!:]?=+\s*"([^"]*)"')
APT_HOOK = re.compile(r'([A-Za-z:]*(?:Pre-Invoke|Post-Invoke(?:-Success)?|Pre-Install-Pkgs))'
                      r'\s*(\{(?:[^{}]|\{[^{}]*\})*\}|"[^"]*")', re.IGNORECASE)
REVIEW_TREE = '/var/lib/purplemux-review'
#: The programs the running kernel starts as root, as set now (review r2, ruling 5): a core dump pipe, the module
#: loader and the uevent helper. A sysctl file sets them only at boot. core_pattern is required: every kernel has it.
LIVE_HELPERS = (('/proc/sys/kernel/core_pattern', True), ('/proc/sys/kernel/modprobe', False),
                ('/proc/sys/kernel/hotplug', False))
_ENV_LINE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*\s*=')


def _unassigned(token: str) -> str:
    """The value of an assignment (`--conf=/x`, `PATH=/x`, `DefaultEnvironment=PATH=/x`); a word that starts with /
    is a path as it is."""
    while '=' in token and not token.startswith('/'):
        token = token.split('=', 1)[1].strip('"\'')
    return token


def command_paths(text: str) -> List[str]:
    """Absolute paths in a line: each word that starts with /, after a redirection (`>/x`, `2>/x`), a pipe
    (`|/x`) or `=` (`--conf=/x`, `PATH=/x`), also inside a quoted word (`sh -c "..."`). A word with `:` is also a
    path list (`/a:/b`): the whole word and each part count. A word with `%` or `$` is expanded at run time: its
    directory before the first expansion is checked instead, because the agent that controls that directory controls
    every path below it."""
    try:
        words = shlex.split(text, comments=False, posix=True)
    except ValueError:
        words = text.split()
    found = []
    for word in words:
        for token in word.split():
            # A pipe after an assignment (`kernel.core_pattern=|/x`) runs /x (review r2, ruling 5).
            token = _unassigned(token.strip('"\';(),').lstrip('0123456789<>&|')).lstrip('|')
            for part in [token] + ([_unassigned(p) for p in token.split(':')] if ':' in token else []):
                cut = min((part.index(c) for c in '%$' if c in part), default=-1)
                if cut >= 0:
                    part = part[:cut].rsplit('/', 1)[0] if '/' in part[:cut] else ''
                if part.startswith('/'):
                    found.append(clean(part))
    return list(dict.fromkeys(found))


def _line_key(line: str) -> str:
    return re.split(r'[\s=]', line.strip(), maxsplit=1)[0][:40] or 'a line'


def token_paths(ctx: Ctx, files: Iterable[str]) -> List[Tuple[str, str]]:
    """Each file, and every absolute path on each of its lines that is not a comment."""
    out = []
    for file in files:
        text = ctx.host.read(file)
        if text is None:
            continue
        out.append((file, 'a file root reads'))
        for raw in text.replace('\\\n', ' ').splitlines():
            line = raw.strip()
            if not line or line.startswith(('#', ';', '//')) and not line.startswith(('#include', '@include')):
                continue
            out += [(path, f'{_line_key(line)} in {file}') for path in command_paths(line)]
    return out


def live_helper_paths(ctx: Ctx) -> List[Tuple[str, str]]:
    """Every absolute path in the live value of each kernel helper."""
    out = []
    for file, required in LIVE_HELPERS:
        text = ctx.host.read(file)
        if text is None:
            if required:
                raise HostError(f'{file} is not there')
            continue
        out += [(path, f'the live value of {file}') for path in command_paths(text.strip())]
    return out


def token_files(ctx: Ctx) -> List[str]:
    files = list(TOKEN_FILES)
    for base in TOKEN_DIRS:
        files += [posixpath.join(base, name) for name in ctx.host.listdir(base) or []]
    return files


class UnitFiles(NamedTuple):
    #: unit name -> its unit files, highest precedence first (the first is the one systemd loads)
    fragments: Dict[str, List[str]]
    #: unit name (or a drop-in folder's name without `.d`) -> its drop-ins in every folder of the search path
    dropins: Dict[str, List[str]]


def unit_files(ctx: Ctx) -> UnitFiles:
    """The unit files and drop-ins in the search path, listed once per run."""
    if 'unit_files' not in ctx.host.memo:
        ctx.host.memo['unit_files'] = _list_unit_files(ctx)
    return ctx.host.memo['unit_files']


def _list_unit_files(ctx: Ctx) -> UnitFiles:
    fragments: Dict[str, List[str]] = {}
    dropins: Dict[str, List[str]] = {}
    seen_dirs: Set[str] = set()
    for base in UNIT_DIRS:
        final, _ = ctx.trust.resolve(base)
        if final is None or final in seen_dirs:
            continue
        seen_dirs.add(final)
        for name in ctx.host.listdir(base) or []:
            path = posixpath.join(base, name)
            if name.endswith(UNIT_SUFFIXES):
                fragments.setdefault(name, []).append(path)
            elif name.endswith('.d'):
                confs = ctx.host.listdir(path)  # None for a file; systemd follows a link to a folder
                if confs is not None:
                    dropins.setdefault(name[:-2], []).extend(
                        posixpath.join(path, conf) for conf in sorted(confs) if conf.endswith('.conf'))
    return UnitFiles(fragments, dropins)


class UnitPaths(NamedTuple):
    paths: List[Tuple[str, str]]
    skipped: int


def _unit_text(ctx: Ctx, file: str) -> str:
    """The text of a unit file or drop-in that a listing named. A mask (a link to /dev/null) and a dangling link are
    empty. A file that is gone since the listing is not: its lines are unknown, so the check refuses."""
    text = ctx.host.read(file)
    if text is None and ctx.host.lstat(file) is None:
        raise HostError(f'{file} was listed, and is gone: run again')
    return text or ''


def _unit_lines(ctx: Ctx, file: str) -> List[Tuple[str, str]]:
    return parse_unit_lines(_unit_text(ctx, file))


class UnitLine(NamedTuple):
    section: Optional[str]  # '' before the first header; None after a header with no closing bracket
    key: str
    value: str


#: One line end as systemd reads it (src/basic/fileio.c, read_line): \n, \r and NUL, each at most once.
_UNIT_LINE_END = re.compile('(?:\r\n?|\n\r?)\0?|\0')
_UNIT_SPACE = ' \t\n\r'


def parse_unit(text: str) -> List[UnitLine]:
    """The assignments of a unit file's text with their sections, as systemd reads them (src/shared/conf-parser.c,
    v259). A comment line is dropped first, inside a continued line too. Then a line that ends in an odd number of
    backslashes is joined with the next. A header with no closing bracket ends the file for systemd: the lines after
    it have no section."""
    out: List[UnitLine] = []
    section: Optional[str] = ''
    joined, bom, ended = '', False, False
    for raw in _UNIT_LINE_END.split(text) + ['']:  # the last one ends a line that the file leaves open
        if raw.lstrip(_UNIT_SPACE).startswith(('#', ';')):
            continue
        if not bom and raw.startswith('\ufeff'):
            raw, bom = raw[1:], True
        joined += raw
        if (len(joined) - len(joined.rstrip('\\'))) % 2:
            joined = joined[:-1] + ' '
            continue
        line, joined = joined.strip(_UNIT_SPACE), ''
        if line.startswith('['):
            ended = ended or not line.endswith(']')
            section = None if ended else line[1:-1]
        elif '=' in line:
            key, _, value = line.partition('=')
            out.append(UnitLine(section, key.strip(_UNIT_SPACE), value.strip(_UNIT_SPACE)))
    return out


def parse_unit_lines(text: str) -> List[Tuple[str, str]]:
    """The (key, value) assignments of a unit file's text in every section."""
    return [(line.key, line.value) for line in parse_unit(text)]


def _yes(value: str) -> bool:
    return value.lower() in ('yes', 'true', '1', 'on')


def user_kind(ctx: Ctx, user: str) -> str:
    """'root', 'agent' or 'other' for a User= value or a cron user (finding 9). An empty value, and one with a `%`
    specifier, count as root. A name is resolved through NSS, so a uid-0 alias is root."""
    memo = ctx.host.memo.setdefault('user_kind', {})
    if user not in memo:
        if user in ('', 'root') or '%' in user:
            uid: Optional[int] = 0
        elif user.isdigit():
            uid = int(user)
        else:
            fields = _passwd_line(ctx, user)
            uid = int(fields[2]) if fields else None
        memo[user] = 'root' if uid == 0 else 'agent' if uid == ctx.me().uid else 'other'
    return memo[user]


#: Settings that give a unit more than its user holds (review r2, ruling 2), by any value.
UNIT_GRANT_LISTS = ('AmbientCapabilities', 'SupplementaryGroups')
#: Settings that hand the unit credentials that root reads, or a file that the service manager opens as root
#: (review r3, B): any value grants.
UNIT_GRANT_CREDENTIALS = ('LoadCredential', 'LoadCredentialEncrypted', 'SetCredential', 'SetCredentialEncrypted',
                          'ImportCredential', 'OpenFile')
#: Standard streams: the service manager opens a `file:`, `append:` or `truncate:` path as root (review r3, B).
UNIT_GRANT_STREAMS = ('StandardInput', 'StandardOutput', 'StandardError')
_STREAM_FILE = re.compile(r'^(file|append|truncate):')


def _agent_primary(ctx: Ctx) -> Optional[int]:
    agent = ctx.me()
    return next((g for g in agent.gids if 'primary' in agent.sources.get(g, ())), None)


def _group_grants(ctx: Ctx, group: str) -> bool:
    """Whether a unit's `Group=` gives more than the agent's own primary group. A name that does not resolve counts."""
    if not group:
        return False
    names = {name: gid for gid, name in ctx.me().group_names.items()}
    gid = int(group) if group.isdigit() else names.get(group)
    return gid is None or gid != _agent_primary(ctx)


def _line_grants(ctx: Ctx, line: LoadedLine) -> bool:
    if line.key in UNIT_GRANT_LISTS + UNIT_GRANT_CREDENTIALS:
        return bool(line.value)
    if line.key in UNIT_GRANT_STREAMS:
        return bool(_STREAM_FILE.match(line.value))
    return line.key == 'Group' and _group_grants(ctx, line.value)


class ServiceUser(NamedTuple):
    #: why the Exec lines run as root, or with more than the agent holds; '' when every Exec line without a prefix runs
    #: as the agent and gets nothing more
    root_cause: str
    #: the PermissionsStartOnly= line that counts (only ExecStart runs as the user), or ''
    start_only: str


#: What a drop-in folder that no unit file of its own name loads is judged as.
ROOT_USER = ServiceUser('judged as root: no unit of this name loads it (a type or prefix folder)', '')
_FALSE = ('0', 'no', 'n', 'false', 'f', 'off')


def service_user(ctx: Ctx, unit: str) -> ServiceUser:
    """Whether a service runs as the agent itself, by the rule of loaded_lines, and if not, why (#190 r3): its own file
    gives User=, every User= that applies is the agent, and no line gives more (a capability, a group other than the
    agent's own, a credential, or a file that the service manager opens). DynamicUser= decides nothing. Any
    PermissionsStartOnly= that is not plainly false counts."""
    lines = loaded_lines(ctx, unit)
    users = [line for line in lines if line.key == 'User']
    other = next((line for line in users if user_kind(ctx, line.value) != 'agent'), None)
    grant = next((line for line in lines if _line_grants(ctx, line)), None)
    if not any(line.own for line in users):
        own = unit_sources(ctx, unit)[0]
        cause = f'judged as root: no User= in {own}' if own else 'judged as root: no unit file of its own'
    elif other:
        cause = f'judged as root: {other.where} is {other.value!r}, not the agent'
    elif grant:
        cause = f'judged as root: {grant.where} gives more than the agent holds'
    else:
        cause = ''
    start_only = next((line.where for line in lines
                       if line.key == 'PermissionsStartOnly' and line.value.lower() not in _FALSE), '')
    return ServiceUser(cause, start_only)


def exec_cause(user: ServiceUser, key: str, prefix: str) -> str:
    """Why an Exec line is judged as root (#190 r3), or '' when it runs as the agent itself (finding 9) and gets nothing
    more than the agent holds (review r2, ruling 2): then its paths give the agent nothing. A `+` or `!` prefix runs it
    with full privileges, and PermissionsStartOnly=yes runs every Exec line but ExecStart as root."""
    if user.root_cause:
        return user.root_cause
    if '+' in prefix or '!' in prefix:
        return f'judged as root: its {prefix} prefix runs it with full privileges'
    if user.start_only and key != 'ExecStart':
        return f'judged as root: {user.start_only} runs it as root'
    return ''


def unit_paths(ctx: Ctx) -> UnitPaths:
    """Each unit file and drop-in, and every absolute path on each of its lines (finding 8). The user comes from the
    unit file systemd loads and every drop-in that applies to it (service_user); only Exec lines are skipped by it. A
    shadowed unit file or drop-in is checked too, under the same user rule. A unit is judged with every file it loads:
    an instance with its template's, whether it has a unit file of its own or only a drop-in folder names it
    (unit_instances). A drop-in folder with no unit of its name (a type or prefix folder such as `service.d`) counts as
    root."""
    found = unit_files(ctx)
    loaded = {*found.fragments, *unit_instances(ctx)}
    out: List[Tuple[str, str]] = []
    skipped: Set[Tuple[str, int]] = set()  # a template's line counts once, however many instances skip it
    for unit in sorted(loaded | set(found.dropins), key=lambda name: (name in loaded, name)):
        files = found.fragments.get(unit, []) + found.dropins.get(unit, [])
        files += _unit_files_of(ctx, unit) if unit in loaded else []
        by_file = {file: _unit_lines(ctx, file) for file in files}
        user = service_user(ctx, unit) if unit in loaded else ROOT_USER
        for file, lines in by_file.items():
            out.append((file, f'unit file of {unit}'))
            for at, (key, value) in enumerate(lines):
                prefix = re.match(r'^[@\-:+!~]*', value).group(0) if key.startswith('Exec') else ''
                cause = exec_cause(user, key, prefix) if key.startswith('Exec') else ''
                if key.startswith('Exec') and not cause:
                    skipped.add((file, at))
                    continue
                source = f'{key} in {file}' + (f'; {cause}' if cause else '')
                out += [(path, source) for path in command_paths(value[len(prefix):].lstrip('-'))]
    return UnitPaths(out, len(skipped))


def cron_paths(ctx: Ctx) -> Tuple[List[Tuple[str, str]], int]:
    """/etc/crontab and /etc/cron.d: every path on an environment line (PATH=, SHELL=), and on each job line whose
    user is not the agent itself (finding 9). Root's crontab and anacrontab are token files."""
    out = []
    skipped = 0
    files = ['/etc/crontab'] + [posixpath.join('/etc/cron.d', n) for n in ctx.host.listdir('/etc/cron.d') or []]
    for file in files:
        for raw in (ctx.host.read(file) or '').splitlines():
            line = raw.strip()
            if not line or line.startswith('#'):
                continue
            if _ENV_LINE.match(line):
                out += [(p, f'{_line_key(line)} in {file}') for p in command_paths(line)]
                continue
            fields = line.split()
            if line.startswith('@'):
                user, command = (fields[1], ' '.join(fields[2:])) if len(fields) > 2 else ('', '')
            else:
                user, command = (fields[5], ' '.join(fields[6:])) if len(fields) > 6 else ('', '')
            if user_kind(ctx, user) == 'agent':
                skipped += 1
                continue
            out += [(p, f'a cron line of {user} in {file}') for p in command_paths(command)]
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


def tree(ctx: Ctx, base: str) -> List[str]:
    """Every path under [base], links not followed, [base] first. A mount below [base] is entered: a bind mount there
    shows its source's owner and mode."""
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
    expected = ('the agent cannot write, replace or create any path under /etc or under '
                f'{REVIEW_TREE}, any directory on root\'s command search path, or any path that a unit, a cron line '
                '(other than the agent\'s own), a udev rule, ld.so.conf, an apt hook, or a file root reads names')
    targets: List[Tuple[str, str]] = [(p, '/etc') for p in tree(ctx, '/etc')]
    targets += [(p, 'root\'s default command search path') for p in DEFAULT_ROOT_PATH]
    units = unit_paths(ctx)
    cron, cron_skipped = cron_paths(ctx)
    targets += units.paths + cron + udev_paths(ctx) + ld_so_paths(ctx) + apt_hook_paths(ctx)
    targets += token_paths(ctx, token_files(ctx)) + live_helper_paths(ctx)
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
    unread = [finding for _unit, finding in alias_dropins(ctx)]
    measured = (f'{len(checked)} path(s) checked; {len(details)} the agent controls; skipped as the agent\'s own: '
                f'{units.skipped} unit Exec line(s), {cron_skipped} cron line(s)'
                + (f'; {len(unread)} drop-in(s) under an alias, not read' if unread else ''))
    details += unread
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
TAILSCALE_STATE = '/var/lib/tailscale/tailscaled.state'
SNAP_BLOBS = '/var/lib/snapd/snaps'
#: snapd writes a mount unit for each snap revision here: snap-<name>[_<instance>]-<revision>.mount.
SNAP_MOUNT_UNITS = '/etc/systemd/system'


def _snap_signs(ctx: Ctx, name: str) -> List[str]:
    """The files of the snap [name] and of each parallel instance (`name_x`), read with no call to snapd: a call to
    its socket starts a stopped snapd. A blob is `<name>[_<instance>]_<revision>.snap`."""
    signs = [f'{SNAP_BLOBS}/{n}' for n in ctx.host.listdir(SNAP_BLOBS) or [] if n.startswith(f'{name}_')]
    signs += [f'/snap/{n}' for n in ctx.host.listdir('/snap') or [] if n == name or n.startswith(f'{name}_')]
    signs += [f'{SNAP_MOUNT_UNITS}/{n}' for n in ctx.host.listdir(SNAP_MOUNT_UNITS) or []
              if n.endswith('.mount') and (n.startswith(f'snap-{name}-') or n.startswith(f'snap-{name}_'))]
    return signs


def tailscale_signs(ctx: Ctx) -> Tuple[List[str], bool]:
    """Each sign that Tailscale is on the host, and whether tailscaled runs (ruling 6): the unit's state and unit file
    state, a tailscaled process, the state file, the socket and the snap's files."""
    active = _first_line(ctx.command('systemctl', 'is-active', 'tailscaled.service').out)
    enabled = _first_line(ctx.command('systemctl', 'is-enabled', 'tailscaled.service').out)
    procs = [p.pid for p in processes(ctx.host) if p.name == 'tailscaled']
    signs = []
    if active != 'inactive':
        signs.append(f'tailscaled.service {active}')
    if not _unit_absent(enabled):
        signs.append(f'tailscaled.service {enabled}')
    if procs:
        signs.append(f'tailscaled pid {",".join(procs)}')
    signs += [path for path in (TAILSCALE_STATE, TAILSCALE_SOCKET) if ctx.trust.stat(path) is not None]
    signs += _snap_signs(ctx, 'tailscale')
    return signs, active == 'active' or bool(procs)


def check_pf3(ctx: Ctx) -> Result:
    expected = 'no Tailscale operator user, and Tailscale SSH off'
    signs, running = tailscale_signs(ctx)
    if not signs:
        return Result('PF3', 'PASS', 'tailscale', expected,
                      'Tailscale is not there (no unit, process, state file, socket or snap)', ())
    present = f'present ({"; ".join(signs)})'
    if not ctx.has('tailscale'):
        known = ', '.join(BINARIES['tailscale'])
        return Result('PF3', 'REFUSE', 'tailscale', expected, f'{present}; no command',
                      (f'Tailscale is there, but its command is at no known path ({known}): its settings cannot be '
                       'read',))
    if not running:
        return Result('PF3', 'REFUSE', 'tailscale', expected, f'{present}; not running',
                      ('Tailscale is there, but tailscaled does not run: its settings cannot be read',))
    found = ctx.command('tailscale', 'debug', 'prefs')
    if found.rc != 0 or '{' not in found.out:
        raise HostError(f'tailscale debug prefs: exit {found.rc}: {_first_line(found.out)}')
    try:
        prefs = json.loads(found.out[found.out.index('{'):])
    except ValueError as err:
        raise HostError('tailscale debug prefs: output that is not JSON') from err
    # Only these two fields are read or printed.
    operator = str(prefs.get('OperatorUser') or '')
    ssh = bool(prefs.get('RunSSH'))
    details = []
    if operator:
        details.append(f'the operator user is {operator}: it can change Tailscale settings')
    if ssh:
        details.append('Tailscale SSH is on: its server runs as root')
    measured = f'{present}; operator {operator or "(none)"}; SSH {"on" if ssh else "off"}'
    return Result('PF3', 'REFUSE' if details else 'PASS', 'tailscale', expected, measured, tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF4: LXD
# --------------------------------------------------------------------------------------------------------------

#: The data directories of the LXD snap (and of a parallel instance, `lxd_x`, under /var/snap) and of the older deb.
LXD_DATA = '/var/lib/lxd'


def check_pf4(ctx: Ctx) -> Result:
    """From files only, in every state of snapd (the builder's decision, accepted): snapd is never asked."""
    expected = 'no lxd-installer.socket unit, no lxd snap (or instance), and no LXD socket or data directory'
    details = []
    unit = _first_line(ctx.command('systemctl', 'is-enabled', 'lxd-installer.socket').out)
    if not _unit_absent(unit):
        details.append(f'lxd-installer.socket is {unit}')
    snap = _snap_signs(ctx, 'lxd')
    details += [f'{path} is there: an lxd snap' for path in snap]
    data = [f'/var/snap/{n}' for n in ctx.host.listdir('/var/snap') or [] if n == 'lxd' or n.startswith('lxd_')]
    for path in data + [LXD_DATA]:
        if ctx.trust.stat(path) is not None:
            details.append(f'{path} is there: LXD data')
    measured = f'lxd-installer.socket {unit}; {len(snap)} lxd snap file(s); {len(data)} snap data folder(s)'
    return Result('PF4', 'REFUSE' if details else 'PASS', 'lxd', expected, measured, tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF6: what each gid of the agent opens
# --------------------------------------------------------------------------------------------------------------

#: The file system types PF6 walks: each one holds local files whose owner and mode the kernel checks. Any other
#: mount (proc, sysfs, cgroup, overlay, fuse, a network file system, ...) is counted by type and not walked.
PF6_FSTYPES = ('tmpfs', 'devtmpfs', 'ramfs', 'ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'vfat', 'f2fs')
LOG_ROOTS = ('/var/log', '/run/log')
PF6_MAX_LINES = 20


def _pf6_bases(ctx: Ctx) -> Tuple[List[str], Dict[str, int]]:
    """/ and each mount point of a local type (the type on top at each point), and the count of the other mounts by
    type."""
    on_top: Dict[str, str] = {}
    for mount in ctx.host.mounts():
        on_top[mount.point] = mount.fstype
    bases, other = ['/'], {}
    for point, fstype in on_top.items():
        if point == '/':
            continue
        if fstype in PF6_FSTYPES:
            bases.append(point)
        else:
            other[fstype] = other.get(fstype, 0) + 1
    return bases, other


class Pf6Object(NamedTuple):
    path: str
    st: Stat
    acl: Optional[Acl]
    #: For each engine (the full gid set first, then the set without each gid, then the set with none of them): can
    #: the agent reach the object, by searching every directory on the way?
    reach: Tuple[bool, ...]


def pf6_objects(ctx: Ctx, engines: List[PathTrust]) -> Iterator[Pf6Object]:
    """Every object on / and on each local mount, links not followed, mount points not entered from above (each is
    walked from its own base). Nothing is cached: the walk can meet a million paths."""
    bases, _ = _pf6_bases(ctx)
    points = ctx.host.mount_points()
    for base in bases:
        st = ctx.host.lstat(base)
        if st is None or st.kind != 'dir':
            continue
        stack = [(base, st, tuple(engine.resolve(base)[1] is None for engine in engines))]
        while stack:
            path, st, reach = stack.pop()
            acl = ctx.host.acl(path)
            yield Pf6Object(path, st, acl, reach)
            if st.kind != 'dir':
                continue
            inner = tuple(reach[i] and engines[i].grants(st, acl, X) for i in range(len(engines)))
            for name in ctx.host.listdir(path) or []:
                child = posixpath.join(path, name)
                child_st = None if child in points else ctx.host.lstat(child)
                if child_st is not None and child_st.kind != 'link':
                    stack.append((child, child_st, inner))


def _pf6_access(engine: PathTrust, item: Pf6Object, reach: bool) -> Set[str]:
    """Read needs reach. Write counts behind a directory the agent cannot search (a bind mount, a hard link or an
    open descriptor reaches the object); a directory needs search too, to change its entries."""
    out = set()
    if reach and engine.grants(item.st, item.acl, R):
        out.add('read')
    if engine.grants(item.st, item.acl, W | X if item.st.kind == 'dir' else W):
        out.add('write')
    return out


class GidTally:
    """What each gid adds, and what the gids add only together (review r2, ruling 3): log reads are counted, every
    other access is listed."""

    def __init__(self, agent: Agent):
        self.gids = list(agent.gids)
        self.together = -1  # a key no gid can take (review r3, C)
        self.names = {g: f'gid {g} ({agent.group_names.get(g, "?")}; {"+".join(sorted(agent.sources.get(g, ())))})'
                      for g in self.gids}
        self.names[self.together] = f'gids together ({",".join(str(g) for g in self.gids)})'
        self.logs = {key: 0 for key in self.names}
        self.more: Dict[int, List[str]] = {key: [] for key in self.names}

    def add(self, key: int, item: Pf6Object, gained: Set[str]) -> None:
        if not gained:
            return
        if gained == {'read'} and any(_within(item.path, base) for base in LOG_ROOTS):
            self.logs[key] += 1
        else:
            self.more[key].append(f'{item.path} ({item.st.kind}, {mode_text(item.st)}): {"+".join(sorted(gained))}')

    def judge(self, engines: List[PathTrust], item: Pf6Object, full: Set[str]) -> None:
        """Each gid's gain (full access minus access without it), then what only the set without any gid loses."""
        alone: Set[str] = set()
        for index, g in enumerate(self.gids, start=1):
            gained = full - _pf6_access(engines[index], item, item.reach[index])
            alone |= gained
            self.add(g, item, gained)
        last = len(engines) - 1
        self.add(self.together, item, full - _pf6_access(engines[last], item, item.reach[last]) - alone)

    def lines(self) -> Tuple[List[str], List[str]]:
        notes, details = [], []
        for key, name in self.names.items():
            notes.append(f'{name}: {self.logs[key]} log read(s); {len(self.more[key])} other')
            details += [f'{name}: {line}' for line in self.more[key][:PF6_MAX_LINES]]
            if len(self.more[key]) > PF6_MAX_LINES:
                details.append(f'{name}: and {len(self.more[key]) - PF6_MAX_LINES} more')
        return notes, details


def check_pf6(ctx: Ctx) -> Result:
    expected = ('each gid of the agent (primary, member, gshadow or live), and its gids together, open nothing beyond '
                'log reads, on / and each local file system')
    agent = ctx.me()
    gids = list(agent.gids)
    engines = [ctx.trust] + [PathTrust(ctx.host, agent._replace(gids=tuple(x for x in agent.gids if x != g)), ctx.trust)
                             for g in gids]
    # Last, the set with none of the gids: access that two gids each give alone goes only when both go.
    engines.append(PathTrust(ctx.host, agent._replace(gids=()), ctx.trust))
    tally = GidTally(agent)
    count = 0
    for item in pf6_objects(ctx, engines):
        if item.st.uid == agent.uid:
            continue  # the agent's own: a gid adds nothing to the owner's class
        full = _pf6_access(ctx.trust, item, item.reach[0])
        count += 1 if item.reach[0] else 0
        if full:
            tally.judge(engines, item, full)
    notes, details = tally.lines()
    _, other = _pf6_bases(ctx)
    skipped = ', '.join(f'{n} {t}' for t, n in sorted(other.items())) or 'none'
    measured = (f'{len(gids)} gid(s); {count} object(s) the agent reaches; {len(details)} beyond a log read; mounts '
                f'not walked: {skipped}')
    return Result('PF6', 'REFUSE' if details else 'PASS', 'gids', expected, measured, tuple(details), tuple(notes))


# --------------------------------------------------------------------------------------------------------------
# PF7: the agent's password, sudo rules and sudo timestamps
# --------------------------------------------------------------------------------------------------------------

#: The one sudo rule the agent keeps: the deploy helper, as `sudo -l -U` prints it.
SUDO_ALLOWED = ('(root) NOPASSWD: /usr/local/sbin/purplemux-deploy',)
#: sudo-rs keeps a record per uid; sudo keeps one per user name.
SUDO_TIMESTAMPS = ('/var/run/sudo-rs/ts/{uid}', '/run/sudo/ts/{user}')
#: sudo-rs reads /etc/sudoers-rs when it exists, else /etc/sudoers; both are read (review r3, A: over-reach is the
#: safe side).
SUDOERS_ROOTS = ('/etc/sudoers-rs', '/etc/sudoers')
NSSWITCH = '/etc/nsswitch.conf'
#: The PAM auth modules that only ask for a password, or deny, delay, count failures or set the environment
#: (review r1, ruling 8). pam_permit passes only when it is not `sufficient` and comes after pam_unix.
PAM_PASSWORD_MODULES = ('pam_unix.so', 'pam_deny.so', 'pam_permit.so', 'pam_faildelay.so', 'pam_faillock.so',
                        'pam_env.so', 'pam_nologin.so', 'pam_cap.so')
_PAM_LINE = re.compile(r'^-?(\w+)\s+(\[[^\]]*\]|\S+)\s+(\S+)')
_SUDOERS_INCLUDE = re.compile(r'^[#@](include|includedir)\s+(.+)$')
_SUDOERS_GROUP = re.compile(r'%(?:#(\d+)|:?([A-Za-z_][\w.-]*))')


class PamLine(NamedTuple):
    control: str
    module: str
    file: str


def pam_auth(ctx: Ctx, service: str, depth: int = 0) -> List[PamLine]:
    """The auth stack of a PAM service, with @include, include and substack expanded. A service with no file uses
    the `other` service, as libpam does. An included file that is not there adds nothing: libpam then fails the
    stack, which denies."""
    if depth > 10:
        raise HostError(f'/etc/pam.d/{service}: includes nest too deep')
    file = f'/etc/pam.d/{service}'
    text = ctx.host.read(file)
    if text is None and depth == 0:
        text = ctx.host.read('/etc/pam.d/other')
        if text is None:
            raise HostError(f'{file} and /etc/pam.d/other are not there')
        file = '/etc/pam.d/other'
    out: List[PamLine] = []
    if text is None:
        return out
    for raw in text.replace('\\\n', ' ').splitlines():
        line = raw.split('#', 1)[0].strip()
        if line.startswith('@include'):
            out += pam_auth(ctx, line.split()[1], depth + 1) if len(line.split()) > 1 else []
            continue
        found = _PAM_LINE.match(line)
        if not found or found.group(1) != 'auth':
            continue
        control, module = found.group(2), found.group(3)
        if control in ('include', 'substack'):
            out += pam_auth(ctx, module, depth + 1)
        else:
            out.append(PamLine(control, posixpath.basename(module), file))
    return out


def pam_findings(ctx: Ctx, service: str) -> List[str]:
    """Why the auth stack of [service] can pass without the user's password, or [] (review r1, ruling 8)."""
    stack = pam_auth(ctx, service)
    out = [f'PAM {service}: {line.module} ({line.control}) in {line.file} is not a password module'
           for line in stack if line.module not in PAM_PASSWORD_MODULES]
    modules = [line.module for line in stack]
    if 'pam_unix.so' not in modules:
        out.append(f'PAM {service}: no pam_unix.so in its auth stack')
    first_unix = modules.index('pam_unix.so') if 'pam_unix.so' in modules else len(modules)
    for index, line in enumerate(stack):
        if line.module == 'pam_permit.so' and (line.control == 'sufficient' or index < first_unix):
            out.append(f'PAM {service}: pam_permit.so ({line.control}) in {line.file} can pass without a password')
    return out


def all_sudoers(ctx: Ctx) -> List[Tuple[str, List[str]]]:
    """Each sudoers file of both roots (SUDOERS_ROOTS), with its lines; a file that does not read is skipped."""
    seen: Set[str] = set()
    return [found for root in SUDOERS_ROOTS for found in sudoers_files(ctx, root, seen)]


def sudoers_files(ctx: Ctx, file: str, seen: Optional[Set[str]] = None) -> List[Tuple[str, List[str]]]:
    """Each sudoers file with its lines (continuations joined, comments removed), includes followed as sudo does:
    `#include`/`@include` (relative to the file's folder) and `#includedir`/`@includedir` (each file whose name
    has no `.` and does not end in `~`). Each file is read once. A line that starts with `#` and a digit is a uid,
    not a comment."""
    seen = set() if seen is None else seen
    text = None if file in seen else ctx.host.read(file)
    seen.add(file)
    if text is None:
        return []
    lines, found = [], []
    for raw in text.replace('\\\n', ' ').splitlines():
        line = raw.strip()
        include = _SUDOERS_INCLUDE.match(line)
        if include:
            target = include.group(2).strip().strip('"')
            target = clean(target if target.startswith('/') else posixpath.join(posixpath.dirname(file), target))
            if include.group(1) == 'include':
                found += sudoers_files(ctx, target, seen)
            else:
                for name in ctx.host.listdir(target) or []:
                    if '.' not in name and not name.endswith('~'):
                        found += sudoers_files(ctx, posixpath.join(target, name), seen)
            continue
        if line.startswith('#') and not re.match(r'^#\d', line):
            continue
        if line:
            lines.append(line)
    return [(file, lines)] + found


def sudoers_group_findings(ctx: Ctx) -> List[str]:
    """Each group named in sudoers (`%name`, `%:name`, `%#gid`) that the agent holds (review r1, ruling 1): a gid
    that only a live process holds is not in the group database, so `sudo -l` does not show its rules."""
    agent = ctx.me()
    by_name = {name: gid for gid, name in agent.group_names.items() if gid in agent.gids}
    out = []
    for file, lines in all_sudoers(ctx):
        for line in lines:
            for gid_text, name in _SUDOERS_GROUP.findall(line):
                gid = int(gid_text) if gid_text else by_name.get(name)
                if gid is not None and gid in agent.gids:
                    sources = '+'.join(sorted(agent.sources.get(gid, ())))
                    out.append(f'{file} names %{"#" + gid_text if gid_text else name}, a group the agent holds '
                               f'(gid {gid}; {sources})')
    return list(dict.fromkeys(out))


_SUDO_DEFAULTS = re.compile(r'^Defaults(?:([:@>!])\s*([^\s,]+(?:\s*,\s*[^\s,]+)*))?\s+(.+)$')
_SUDO_PARAM = re.compile(r'^(!*)\s*([A-Za-z_]+)\s*(\+=|-=|=)?\s*(.*)$')
_SUDO_USER_GROUP = re.compile(r'^%(?:#(\d+)|:?(.+))$')


def _sudo_params(text: str) -> List[str]:
    """The parameters of a Defaults line, split at each comma outside double quotes."""
    out, quoted, current = [], False, ''
    for char in text:
        if char == '"':
            quoted = not quoted
        if char == ',' and not quoted:
            out.append(current.strip())
            current = ''
        else:
            current += char
    return [param for param in out + [current.strip()] if param]


def _defaults_apply(ctx: Ctx, kind: Optional[str], names: str) -> bool:
    """Whether a Defaults line can apply to the agent's sudo: a global, host, runas or command one does; a user one
    does when its list names the agent, its uid, a group it holds, ALL, an alias, a netgroup or a negation."""
    if kind != ':':
        return True
    agent = ctx.me()
    held = {agent.group_names[g] for g in agent.gids if g in agent.group_names}
    for item in (name.strip() for name in names.split(',')):
        group = _SUDO_USER_GROUP.match(item)
        if item.startswith(('!', '+')) or item in ('ALL', agent.name, f'#{agent.uid}'):
            return True
        if re.match(r'^[A-Z][A-Z0-9_]*$', item):
            return True  # a User_Alias: it can name the agent
        if group and (int(group.group(1)) in agent.gids if group.group(1) else group.group(2) in held):
            return True
    return False


def _keeps_environment(param: str) -> bool:
    """A Defaults parameter that keeps or sets the caller's environment for the command: `!env_reset`, `setenv`, a
    value added to `env_keep` or `env_check`, or an `env_file` or `restricted_env_file`."""
    match = _SUDO_PARAM.match(param)
    if not match:
        return False
    negated, name, op, value = len(match.group(1)) % 2 == 1, match.group(2), match.group(3), match.group(4)
    value = value.strip().strip('"').strip()
    if name == 'env_reset':
        return negated
    if name == 'setenv':
        return not negated
    if name in ('env_keep', 'env_check'):
        return op in ('=', '+=') and bool(value)
    if name in ('env_file', 'restricted_env_file'):
        return op == '=' and bool(value)
    return False


def sudo_defaults_findings(ctx: Ctx) -> List[str]:
    """Each Defaults parameter, global or for the agent, that keeps or sets the caller's environment beyond the stock
    set (review r2, ruling 6): a kept variable reaches the deploy helper as root."""
    out = []
    for file, lines in all_sudoers(ctx):
        for line in lines:
            match = _SUDO_DEFAULTS.match(line)
            if not match or not _defaults_apply(ctx, match.group(1), match.group(2) or ''):
                continue
            scope = f'Defaults{match.group(1) or ""}{match.group(2) or ""}'
            out += [f'{file}: {scope} {param}: sudo keeps or sets the caller\'s environment'
                    for param in _sudo_params(match.group(3)) if _keeps_environment(param)]
    return list(dict.fromkeys(out))


def nsswitch_sudoers(ctx: Ctx) -> str:
    """The sources of the `sudoers:` line of nsswitch.conf; `files` when there is no such line."""
    for raw in (ctx.host.read(NSSWITCH) or '').splitlines():
        line = raw.split('#', 1)[0]
        if line.strip().startswith('sudoers:'):
            return ' '.join(line.split(':', 1)[1].split()) or 'files'
    return 'files'


def _password_findings(ctx: Ctx) -> Tuple[List[str], str]:
    user = ctx.me().name
    status = passwd_status(ctx, user)
    out = [] if status in ('L', 'LK') else [f'passwd -S {user}: {status}, not locked']
    admin = ctx.options.admin_user
    if admin:
        admin_status = passwd_status(ctx, admin)
        if admin_status in ('NP', ''):
            out.append(f'passwd -S {admin}: {admin_status or "(empty)"}: no password, so `su - {admin}` with nullok '
                       'needs none')
        status += f'; {admin} {admin_status}'
    return out, status


def check_pf7(ctx: Ctx) -> Result:
    agent = ctx.me()
    user = agent.name
    expected = (f'{user}\'s password locked (L) and the admin user\'s set; sudo reads only files; the sudo and sudo-i '
                'auth stacks ask for a password; no sudo rule but the deploy helper\'s, whose command only root can '
                'change; no sudoers group that the agent holds; no sudo Defaults that keeps or sets the caller\'s '
                'environment; no sudo timestamp record')
    details, status = _password_findings(ctx)
    sources = nsswitch_sudoers(ctx)
    rules: List[str] = []
    if sources != 'files':
        details.append(f'{NSSWITCH} sudoers: {sources}: sudo reads rules from outside the files, so sudo is not asked')
    else:
        rules = sudo_rules(ctx, user)
        details += [f'a sudo rule: {rule}' for rule in rules if rule not in SUDO_ALLOWED]
        for rule in rules:
            if rule in SUDO_ALLOWED:
                details += [f'the deploy helper {path}: {why}' for path in command_paths(rule.split(':', 1)[1])
                            for why in [ctx.trust.control(path)] if why]
    details += pam_findings(ctx, 'sudo') + pam_findings(ctx, 'sudo-i')
    details += sudoers_group_findings(ctx) + sudo_defaults_findings(ctx)
    for pattern in SUDO_TIMESTAMPS:
        path = pattern.format(uid=agent.uid, user=user)
        if ctx.trust.resolve(path)[0] is not None:
            details.append(f'{path}: a sudo timestamp record')
    notes = () if ctx.options.admin_user else ('admin user not given: its password is not read',)
    measured = f'password {status}; sudoers from {sources}; {len(rules)} sudo rule(s)'
    return Result('PF7', 'REFUSE' if details else 'PASS', 'password and sudo', expected, measured, tuple(details),
                  notes)


# --------------------------------------------------------------------------------------------------------------
# PF8: polkit
# --------------------------------------------------------------------------------------------------------------

#: polkitd reads rules from these folders (review r1, ruling 4: all four).
POLKIT_RULE_DIRS = ('/etc/polkit-1/rules.d', '/run/polkit-1/rules.d', '/usr/local/share/polkit-1/rules.d',
                    '/usr/share/polkit-1/rules.d')
POLKIT_PKLA_DIRS = ('/etc/polkit-1/localauthority', '/var/lib/polkit-1/localauthority')
POLKIT_ACTIONS = '/usr/share/polkit-1/actions'
#: Rules files that are not stock files of the release, added after a review of a host report: path -> sha256. Empty:
#: every such file refuses, whatever its text (review r2, PF8 ruling (c)). A changed file has another sha256, so it
#: refuses again. A stock path is judged by its pin, never by this list.
RULES_REVIEWED: Dict[str, str] = {}
#: Where the release is named (os-release(5)): the first file that reads.
OS_RELEASE = ('/etc/os-release', '/usr/lib/os-release')
#: The stock polkit rules files of each Ubuntu release, by VERSION_CODENAME: path -> the md5 of what polkitd reads
#: there (for a link that the package ships, its target), in each package version that the indexes of the release,
#: -updates and -security listed when the pin was taken. A superseded version is not in the pin. Taken from the
#: archive's .deb files, verified from the signed InRelease down, never from a host's dpkg records: root can rewrite
#: those (S8a-2 r3), so a rewritten record no longer clears a planted rule. A package older or newer than the pin
#: refuses until it is upgraded or the pin is taken again. A release with no pin refuses.
#: resolute: taken with `python3 -I scripts/service-user/polkit-pin.py resolute --python` (it prints this entry), from
#: the indexes dated 23 Apr 2026 17:07Z (resolute), 04 Dec 2026 09:03Z (-updates) and 04 Dec 2026 05:43Z (-security):
#: 67 .deb files, 50 paths, 53 md5 values.
#: The limit of S1-design §R3-2 stands: root access planted elsewhere is not closed by this; only a reinstall from
#: install media is the full answer.
_STOCK_DIR = '/usr/share/polkit-1/rules.d'
POLKIT_STOCK: Dict[str, Dict[str, Tuple[str, ...]]] = {
    'resolute': {
        f'{_STOCK_DIR}/01-unity-greeter.rules': ('b258c3717af38210e4423fd7f818fc4d',),
        f'{_STOCK_DIR}/10-systemd-logind-root-ignore-inhibitors.rules': ('3b37ca6c6d3e7945e2214d2bb7253d64',),
        f'{_STOCK_DIR}/20-gdm.rules': ('d22fb711306854d90a8b3543946ceaf4',),
        f'{_STOCK_DIR}/20-gnome-initial-setup.rules': ('8a0f66740ab23630012855c57e6e3312',),
        f'{_STOCK_DIR}/20-gnome-remote-desktop.rules': ('efcc4b787ffeb12346739ec26540c437',),
        f'{_STOCK_DIR}/49-ubuntu-admin.rules': ('d409d937357948631c07ffa1fe77b253',),
        f'{_STOCK_DIR}/50-com.lomiri.AccountsService.rules': ('8538336dd42ac5c322fba4ba35b69b0f',),
        f'{_STOCK_DIR}/50-com.lomiri.TelephonyServiceApprover.rules': ('4aa0068c076105c72ca604c06779c4e2',),
        f'{_STOCK_DIR}/50-com.lomiri.wizard.rules': ('3e81a285bec585d2a379b952bfdc807c',),
        f'{_STOCK_DIR}/50-default.rules': ('62a5bcae7b67280c4a52b8d167e8c825',),
        f'{_STOCK_DIR}/50-freedombox-firewalld.rules': ('132aae18afc35378e1c8cbef63feca2c',),
        f'{_STOCK_DIR}/50-freedombox-network-manager.rules': ('d4c4ae4e7a83bce0b31f14cbc4d53f2c',),
        f'{_STOCK_DIR}/50-freedombox-udisks2.rules': ('0be696386a165042fcf818fe073bcf2f',),
        f'{_STOCK_DIR}/50-org.Arctica-Project.arctica-greeter.rules': ('2e5860443ecd75d500d85f33deabb3b2',),
        f'{_STOCK_DIR}/50-org.ayatana.indicator.a11y.AccountsService.rules': ('345e06e5e3f5ceb57cdc416432ae7732',),
        f'{_STOCK_DIR}/50-org.ayatana.indicator.display.AccountsService.rules': ('2deb2453daef7a42ea6bcaaca9669670',),
        f'{_STOCK_DIR}/50-org.ayatana.indicator.keyboard.AccountsService.rules': ('6df9b3f8b6adb4701e0d636bd0e2bd0d',),
        f'{_STOCK_DIR}/50-org.ayatana.indicator.sound.AccountsService.rules': ('0bd1fc55149a6dee6cd925fa9da50893',),
        f'{_STOCK_DIR}/60-libvirt.rules': ('98895e717c9d2b674b9e0cec45339155',),
        f'{_STOCK_DIR}/blueman.rules': ('503f618c0491653b5f9eb866b2ad3a7f',),
        f'{_STOCK_DIR}/budgie-control-center.rules': ('d8f41f6ac9c26bc8382ea752cd3dca81',),
        f'{_STOCK_DIR}/com.endlessm.ParentalControls.rules': ('2b03b28c0f02f8fb7e6fd7033974c213',),
        f'{_STOCK_DIR}/com.kylin.enable-hibernate.rules': ('b0e031f7c265bf20c2970c16977f8608',),
        f'{_STOCK_DIR}/com.ubuntu.desktop.rules': ('2369d72f6e1f356559426f1d73ef67b0',),
        f'{_STOCK_DIR}/com.zoneminder.systemctl.rules': ('176294d55f322804317befe0c8129348',),
        f'{_STOCK_DIR}/dev.tchx84.Portfolio.rules': ('67325fdb4c637dcf01f62f0a43035e53',),
        f'{_STOCK_DIR}/empower.rules': ('7b69775e38c751e0b55db6023dde6094',),
        f'{_STOCK_DIR}/gamemode.rules': ('39c398d282aa93691f3c5e7c6f6fca62',),
        f'{_STOCK_DIR}/gnome-control-center.rules': ('e95762bbf303c9852a56e3ab0ba1eb1b',),
        f'{_STOCK_DIR}/libvirt-dbus.rules': ('0787b3f00143afcec060d1ea4f767bd2',),
        f'{_STOCK_DIR}/lomiri-greeter.rules': ('7dd3884efeeeed55f7e46fd29bc522be',),
        f'{_STOCK_DIR}/net.openvpn.v3.rules': ('05270708a5d96626b448779de25ac6d4',),
        f'{_STOCK_DIR}/org.a11y.brlapi.rules': ('047fd954b31c4e4266aeb44d08628d36',),
        f'{_STOCK_DIR}/org.erikreider.swayosd.rules': ('4eb0efe30a85fb87a1d5117e1d8ecdbc',),
        f'{_STOCK_DIR}/org.freedesktop.Flatpak.rules': ('ee12b69e06738a3157e81528293509d2',),
        f'{_STOCK_DIR}/org.freedesktop.GeoClue2.rules': ('f8869ec2e64e7c34445e0647089b8f94',),
        f'{_STOCK_DIR}/org.freedesktop.NetworkManager.rules': ('cb4255cab7a65e2c5796b36478044430',),
        f'{_STOCK_DIR}/org.freedesktop.bolt.rules': ('23ec4f47aa26dff72e764f705df8e530',),
        f'{_STOCK_DIR}/org.freedesktop.fwupd.rules':
            ('549eeff1babad95e701eab8c21c3b3c3', 'ae8bdbb690bfe2303bd39b6188098c88',),
        f'{_STOCK_DIR}/org.freedesktop.packagekit.rules': ('09ca10c54a2a60c45fae3cf9f78a5cba',),
        f'{_STOCK_DIR}/org.gtk.vfs.file-operations.rules': ('6d3318214e4206439efce4fe0c312086',),
        f'{_STOCK_DIR}/org.rnd2.cpupower-gui.rules':
            ('1674db07628720c6858179d7efba92d1', 'ab1aaf30da423da164e6cb40f0e3c97c',),
        f'{_STOCK_DIR}/org.rpm.dnf.v0.rules': ('48948bbd39957d0ba07838593464f118',),
        f'{_STOCK_DIR}/org.usbguard1.rules': ('a10e9963bb83b8299fcd571393fcac64',),
        f'{_STOCK_DIR}/sms4you.rules': ('9e6f3aab765cc7bfb020f16060c9b8c0',),
        f'{_STOCK_DIR}/sssd-pcsc.rules': ('b99f547401ba7f511a16a4e3ae955f41',),
        f'{_STOCK_DIR}/sssd-realmd.rules': ('173e870925ebe33344efa765445abe9d',),
        f'{_STOCK_DIR}/systemd-networkd.rules':
            ('6395ad998fddbda00908075d08735d37', '8f9cd6290cfcb9eb7becb456b7053643',),
        f'{_STOCK_DIR}/unity-control-center.rules': ('31f25ed75c3d7c71752cf6049bea4a26',),
        f'{_STOCK_DIR}/xrdp-colord.rules': ('335a2303622ef5d8245e5311fc581063',),
    },
}
#: Actions with a `yes` default, added after a review of a host report: id -> (allow_any, allow_inactive,
#: allow_active) as reviewed (review r1, ruling 10). Empty: every such action refuses.
ACTIONS_REVIEWED: Dict[str, Tuple[str, str, str]] = {}
_JS_CALL = re.compile(r'polkit\s*\.\s*(addRule|addAdminRule)\s*\(')
_JS_YES = re.compile(r'\byes\b', re.IGNORECASE)
_JS_IDENTITY = re.compile(r'["\']unix-(user|group|netgroup):([^"\']+)["\']')


class PolkitRule(NamedTuple):
    file: str
    kind: str  # addRule or addAdminRule
    identities: List[Tuple[str, str]]


class Polkit(NamedTuple):
    rules: List[PolkitRule]
    #: Every rules file polkitd reads.
    files: List[str]
    #: Each file with a yes (polkit.Result.YES, or `yes` in any case) anywhere outside a comment: a second signal only.
    yes_files: Set[str]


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


def polkit_rules(ctx: Ctx) -> Polkit:
    """The rules of every rules file, every file, and each file that holds a yes anywhere outside a comment (a named
    function or a variable outside the addRule call can return it, review r2, ruling 1)."""
    rules, files, yes_files = [], [], set()
    for base in POLKIT_RULE_DIRS:
        for name in ctx.host.listdir(base) or []:
            if not name.endswith('.rules'):
                continue
            file = posixpath.join(base, name)
            files.append(file)
            text = strip_js_comments(ctx.host.read(file) or '')
            if _JS_YES.search(text):
                yes_files.add(file)
            for call in _JS_CALL.finditer(text):
                rules.append(PolkitRule(file, call.group(1), _JS_IDENTITY.findall(_js_body(text, call.end()))))
    return Polkit(rules, files, yes_files)


def _identity_applies(identity: str, user: str, groups: Set[str]) -> bool:
    """Whether a polkit identity (`unix-user:x`, `unix-group:x`, a pattern in a pkla file) can name the agent. A
    netgroup cannot be resolved here, so it counts."""
    if identity.startswith('unix-netgroup:'):
        return True
    names = [f'unix-user:{user}'] + [f'unix-group:{g}' for g in sorted(groups)]
    return any(fnmatch.fnmatchcase(name, identity) for name in names)


def os_release(ctx: Ctx) -> Dict[str, str]:
    """The fields of the first os-release file that reads (KEY=VALUE, the value unquoted)."""
    for path in OS_RELEASE:
        text = ctx.host.read(path)
        if text is None:
            continue
        fields = {}
        for line in text.splitlines():
            key, eq, value = line.strip().partition('=')
            if eq and re.match(r'^[A-Z0-9_]+$', key):
                try:
                    words = shlex.split(value)
                except ValueError:
                    words = []
                fields[key] = words[0] if len(words) == 1 else ''
        return fields
    raise HostError(f'no os-release file reads ({", ".join(OS_RELEASE)}), so the release is not known')


def polkit_pin(ctx: Ctx) -> Tuple[str, Optional[Dict[str, Tuple[str, ...]]]]:
    """The release as os-release names it, and the pin of its stock rules files: None for a release with no pin."""
    fields = os_release(ctx)
    name = ' '.join(v for v in (fields.get('ID', ''), fields.get('VERSION_ID', '')) if v) or 'an unnamed release'
    codename = fields.get('VERSION_CODENAME', '')
    name = f'{name} ({codename})' if codename else name
    pin = POLKIT_STOCK.get(codename) if fields.get('ID') == 'ubuntu' and codename else None
    return name, pin


def rules_file_problem(ctx: Ctx, file: str, pin: Dict[str, Tuple[str, ...]]) -> Tuple[str, Optional[str]]:
    """How a rules file passes ('stock' or 'reviewed'), or why it refuses (S8a-3). A rule can build a yes with no yes
    token, so no reading of the text can clear a file (review r2, PF8 ruling (c)). A stock path passes only with an md5
    of the release's pin: a forged dpkg record cannot clear it, and an edit always refuses. Every other file needs its
    sha256 in RULES_REVIEWED, whatever its text."""
    if file in pin:
        data = ctx.host.read_bytes(file)
        digest = None if data is None else hashlib.md5(data).hexdigest()
        if digest in pin[file]:
            return 'stock', None
        return 'refused', (f'changed stock file: md5 {digest or "not read"} is not in the pin (the versions the '
                           'release\'s indexes listed when it was taken): upgrade the package, or take the pin again '
                           'with scripts/service-user/polkit-pin.py')
    digest = ctx.host.sha256(file)
    if digest is not None and RULES_REVIEWED.get(file) == digest:
        return 'reviewed', None
    return 'refused', f'not a stock file of the release, and the file (sha256 {digest or "not read"}) is not reviewed'


def rules_file_findings(ctx: Ctx, polkit: Polkit) -> Tuple[List[str], str]:
    """A finding for each rules file that is neither a stock file with a pinned md5 nor reviewed, one for a release
    with no pin, and the measured text: the release, how each file passed, and the files with a yes outside a comment
    (the second signal)."""
    release, pin = polkit_pin(ctx)
    out, passed = [], {'stock': 0, 'reviewed': 0}
    if pin is None:
        out.append(f'{release} has no pin of its stock polkit rules files, so no rules file can pass as stock: the '
                   'pin is taken from the release\'s archive packages, never from the host')
    for file in sorted(polkit.files):
        how, why = rules_file_problem(ctx, file, pin or {})
        if why is None:
            passed[how] += 1
        else:
            out.append(f'{file}: {why}{"; it holds a yes outside a comment" if file in polkit.yes_files else ""}')
    yes = ', '.join(sorted(polkit.yes_files)) or 'no file'
    pinned = f'{len(pin)} pinned' if pin is not None else 'no pin'
    measured = (f'{len(polkit.rules)} rule(s) in {len(polkit.files)} file(s) on {release} ({pinned}), '
                f'{passed["stock"]} stock with a pinned md5 and {passed["reviewed"]} reviewed by sha256; a yes outside '
                f'a comment in {yes}')
    return out, measured


def rule_findings(ctx: Ctx, polkit: Polkit, user: str, groups: Set[str]) -> List[str]:
    """Each rules file that does not pass (rules_file_problem), and each admin rule that names the agent or one of
    its groups (review r1, ruling 4)."""
    out = rules_file_findings(ctx, polkit)[0]
    for rule in polkit.rules:
        if rule.kind == 'addAdminRule':
            named = [f'unix-{kind}:{name}' for kind, name in rule.identities
                     if _identity_applies(f'unix-{kind}:{name}', user, groups)]
            if named:
                out.append(f'{rule.file}: an admin rule names {", ".join(named)}')
    return list(dict.fromkeys(out))


def _pkla_files(ctx: Ctx) -> List[str]:
    files = []
    for base in POLKIT_PKLA_DIRS:
        files += [p for p in tree(ctx, base) if p.endswith('.pkla')]
    return files


def pkla_yes(ctx: Ctx, user: str, groups: Set[str]) -> List[str]:
    """Local-authority entries with a `yes` result whose identity patterns (fnmatch) can name the agent."""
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
            identities = [i.strip() for i in section.get('Identity', '').split(';') if i.strip()]
            named = [i for i in identities if _identity_applies(i, user, groups)]
            yes = [k for k in ('ResultAny', 'ResultInactive', 'ResultActive') if section.get(k, '').lower() == 'yes']
            if named and yes:
                out.append(f'{file} [{section["name"]}]: {",".join(yes)}=yes for {";".join(named)}')
    return out


def polkit_yes_actions(ctx: Ctx) -> Tuple[int, List[str]]:
    """The number of actions read, and each action with a `yes` default whose three defaults are not reviewed."""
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
            values = tuple((defaults.findtext(tag) or '').strip() if defaults is not None else ''
                           for tag in ('allow_any', 'allow_inactive', 'allow_active'))
            ident = action.get('id', '?')
            if 'yes' in values and ACTIONS_REVIEWED.get(ident) != values:
                out.append(f'{ident} ({name}): any={values[0]} inactive={values[1]} active={values[2]}, not reviewed')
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
    expected = ('each polkit rules file is a stock file of the host\'s release with an md5 that its pin holds, or is '
                'reviewed by sha256; no admin rule or local-authority yes names the agent or its groups; every action '
                'whose default is yes is reviewed with its three defaults; the polkit-1 auth stack asks for a '
                'password; the agent cannot change a rule or an action')
    user, groups = ctx.agent.name, _agent_group_names(ctx)
    polkit = polkit_rules(ctx)
    details = rule_findings(ctx, polkit, user, groups)
    details += pkla_yes(ctx, user, groups)
    actions, unreviewed = polkit_yes_actions(ctx)
    details += unreviewed + pam_findings(ctx, 'polkit-1') + polkit_files_unsafe(ctx)
    measured = (f'{rules_file_findings(ctx, polkit)[1]}; {actions} action(s); {len(unreviewed)} unreviewed yes '
                'default(s)')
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
#: Linux capability names by number (linux/capability.h), for the report of file capabilities.
CAP_NAMES = ('chown', 'dac_override', 'dac_read_search', 'fowner', 'fsetid', 'kill', 'setgid', 'setuid', 'setpcap',
             'linux_immutable', 'net_bind_service', 'net_broadcast', 'net_admin', 'net_raw', 'ipc_lock', 'ipc_owner',
             'sys_module', 'sys_rawio', 'sys_chroot', 'sys_ptrace', 'sys_pacct', 'sys_admin', 'sys_boot', 'sys_nice',
             'sys_resource', 'sys_time', 'sys_tty_config', 'mknod', 'lease', 'audit_write', 'audit_control',
             'setfcap', 'mac_override', 'mac_admin', 'syslog', 'wake_alarm', 'block_suspend', 'audit_read', 'perfmon',
             'bpf', 'checkpoint_restore')
SSHD_CONFIGS = ('/etc/ssh/sshd_config', '/etc/ssh/sshd_config.d')
DEFAULT_KEY_FILES = ('.ssh/authorized_keys', '.ssh/authorized_keys2')


def dpkg_lists(ctx: Ctx) -> Dict[str, Set[str]]:
    """Every path a package lists (dpkg's *.list files), with the packages that list it: each file's stem, `name` or
    `name:arch`. Read once for each host."""
    if 'dpkg_lists' not in ctx.host.memo:
        names = ctx.host.listdir(DPKG_INFO)
        if names is None:
            raise HostError(f'{DPKG_INFO} is not there')
        lists: Dict[str, Set[str]] = {}
        for name in names:
            if name.endswith('.list'):
                for line in (ctx.host.read(posixpath.join(DPKG_INFO, name)) or '').splitlines():
                    if line.startswith('/'):
                        lists.setdefault(line, set()).add(name[:-len('.list')])
        ctx.host.memo['dpkg_lists'] = lists
    return ctx.host.memo['dpkg_lists']


def dpkg_owned(ctx: Ctx) -> Set[str]:
    """Every path a package lists (dpkg's *.list files), and every diversion target."""
    owned = set(dpkg_lists(ctx))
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




def capability_text(data: bytes) -> str:
    """A `security.capability` value (struct vfs_cap_data, little-endian) as its permitted capabilities and the
    effective flag."""
    if len(data) < 12:
        return f'a value of {len(data)} byte(s) that does not decode'
    magic, low = struct.unpack_from('<II', data, 0)
    high = struct.unpack_from('<I', data, 12)[0] if len(data) >= 20 else 0
    permitted = low | high << 32
    names = [CAP_NAMES[i] if i < len(CAP_NAMES) else f'cap{i}' for i in range(64) if permitted >> i & 1]
    flags = 'effective and permitted' if magic & 1 else 'permitted'
    return f'{",".join(names) or "none"} ({flags})'


class SpecialFile(NamedTuple):
    path: str
    st: Stat
    caps: Optional[bytes]


def special_files(ctx: Ctx) -> Tuple[List[SpecialFile], List[str]]:
    """Every setuid or setgid file, and every executable file with file capabilities, on the root file system (one
    device, as with -xdev), and each path that could not be read. A mount point (from mountinfo) is skipped before
    any lstat of it (review r1, ruling 9). The walk does not cache: it can meet a million paths."""
    root = ctx.host.lstat('/')
    if root is None:
        raise HostError('/ is not there')
    points = ctx.host.mount_points()
    found, unread = [], []
    stack = ['/']
    while stack:
        path = stack.pop()
        if path in points:
            continue
        try:
            st = ctx.host.lstat(path)
            if st is None or st.dev != root.dev:
                continue
            if st.kind == 'dir':
                stack += [posixpath.join(path, n) for n in ctx.host.listdir(path) or []]
            elif st.kind == 'file':
                caps = ctx.host.file_caps(path) if st.mode & 0o111 else None
                if st.mode & 0o6000 or caps:
                    found.append(SpecialFile(path, st, caps))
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


def authorized_key_files(ctx: Ctx) -> List[str]:
    """Every AuthorizedKeysFile value in sshd_config and sshd_config.d (each Match block too: over-reach is the safe
    side for a list), or sshd's default two files."""
    files = [SSHD_CONFIGS[0]] + [posixpath.join(SSHD_CONFIGS[1], n) for n in ctx.host.listdir(SSHD_CONFIGS[1]) or []
                                 if n.endswith('.conf')]
    found: List[str] = []
    for file in files:
        for raw in (ctx.host.read(file) or '').splitlines():
            words = raw.split('#', 1)[0].split()
            if words and words[0].lower() == 'authorizedkeysfile':
                found += [w for w in words[1:] if w.lower() != 'none']
    return list(dict.fromkeys(found)) or list(DEFAULT_KEY_FILES)


def _key_path(pattern: str, user: str, uid: str, home: str) -> str:
    """sshd's tokens: %h the home, %u the user, %U the uid, %% a percent sign; a relative path is under the home."""
    path = re.sub(r'%[%hUu]', lambda m: {'%%': '%', '%h': home, '%u': user, '%U': uid}[m.group(0)], pattern)
    return path if path.startswith('/') else posixpath.join(home, path)


def authorized_keys(ctx: Ctx, user: str, patterns: List[str]) -> List[str]:
    fields = _passwd_line(ctx, user)
    if fields is None:
        return [f'{user}: no such user']
    out = []
    for pattern in patterns:
        path = _key_path(pattern, user, fields[2], fields[5])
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
    found, unread = special_files(ctx)
    special = [f for f in found if not package_owns(f.path, owned)]
    lines = [f'setuid or setgid, not from a package: {f.path} ({mode_text(f.st)})' for f in special
             if f.st.mode & 0o6000]
    lines += [f'file capabilities, not from a package: {f.path} ({mode_text(f.st)}): {capability_text(f.caps)}'
              for f in special if f.caps]
    special_count = len(lines)
    lines += unread
    patterns = authorized_key_files(ctx)
    keys = authorized_keys(ctx, 'root', patterns)
    admin = ctx.options.admin_user
    if admin:
        keys += authorized_keys(ctx, admin, patterns)
    else:
        keys.append('admin user not given: its authorized_keys are not read')
    lines += keys
    sudoers = sudoers_d(ctx)
    lines += sudoers
    units = unowned_units(ctx, owned)
    lines += units
    measured = (f'{special_count} setuid, setgid or capability file(s) not from a package; {len(unread)} path(s) not '
                f'read; {len(keys)} authorized_keys line(s) ({" ".join(patterns)}); {len(sudoers)} sudoers.d '
                f'line(s); {len(units)} unit(s) not from a package')
    return Result('PF9', 'REPORT', 'report', 'a list the owner reads once; this check does not refuse', measured,
                  tuple(lines))


# --------------------------------------------------------------------------------------------------------------
# PF10: the GRUB password, no open rescue boot, a root password
# --------------------------------------------------------------------------------------------------------------

GRUB_CFG = '/boot/grub/grub.cfg'
GRUB_CUSTOM = '/boot/grub/custom.cfg'
_GRUB_BLOCK = re.compile(r'''^(menuentry|submenu)\s+(?:'([^']*)'|"([^"]*)"|(\S+))(.*?)\{?\s*$''')
#: Kernel arguments that give a shell or a single-user boot with no password (review r1, ruling 7).
RESCUE_WORDS = ('single', 's', 'S', '1', '-s', 'recovery', 'rescue', 'emergency', 'rd.break', 'rd.shell',
                'rd.emergency', 'rd.rescue', 'systemd.debug_shell', 'systemd.debug-shell')
RESCUE_PREFIXES = ('init=', 'rdinit=', 'rd.break=', 'rd.shell=', 'systemd.unit=rescue', 'systemd.unit=emergency',
                   'systemd.debug_shell=', 'systemd.debug-shell=')


class GrubEntry(NamedTuple):
    title: str
    options: str
    #: Its own --unrestricted, or that of a submenu around it.
    unrestricted: bool
    linux: Tuple[str, ...]


def grub_entries(text: str) -> List[GrubEntry]:
    """Each menuentry with its options, whether it opens with no password, and its `linux` arguments."""
    out: List[GrubEntry] = []
    stack: List[Tuple[str, str, str, bool]] = []  # kind, title, options, unrestricted (with the frames around)
    linux: Dict[int, List[str]] = {}
    for raw in text.splitlines():
        line = raw.strip()
        block = _GRUB_BLOCK.match(line)
        if block and line.endswith('{'):
            title = next((g for g in block.group(2, 3, 4) if g is not None), '')
            inherited = bool(stack and stack[-1][3])
            stack.append((block.group(1), title, block.group(5), inherited or '--unrestricted' in block.group(5)))
            linux[len(stack)] = []
        elif line == '}' and stack:
            kind, title, options, unrestricted = stack.pop()
            words = linux.pop(len(stack) + 1, [])
            if kind == 'menuentry':
                out.append(GrubEntry(title, options, unrestricted, tuple(words)))
        elif stack and re.match(r'^linux(16|efi)?\s', line):
            linux[len(stack)] += line.split()[2:]
    return out


def _rescue_words(words: Iterable[str]) -> List[str]:
    return [w for w in words if w in RESCUE_WORDS or w.startswith(RESCUE_PREFIXES)]


def check_pf10(ctx: Ctx) -> Result:
    expected = ('grub.cfg sets superusers and a password_pbkdf2; no recovery entry; no entry that opens with no '
                'password boots to a shell or single-user mode; root\'s password is set (P)')
    text = ctx.host.read(GRUB_CFG)
    if text is None:
        raise HostError(f'{GRUB_CFG} is not there')
    text += '\n' + (ctx.host.read(GRUB_CUSTOM) or '')
    lines = [line.strip() for line in text.splitlines()]
    superusers = any(re.match(r'^set\s+superusers=', line) for line in lines)
    password = any(re.match(r'^password_pbkdf2\s', line) for line in lines)
    entries = grub_entries(text)
    details, notes = [], []
    if not superusers:
        details.append('no `set superusers` line')
    if not password:
        details.append('no password_pbkdf2 line')
    details += [f'a recovery entry: {e.title}' for e in entries if 'recovery mode' in e.title.lower()]
    for entry in entries:
        rescue = _rescue_words(entry.linux)
        if entry.unrestricted and rescue:
            details.append(f'{entry.title}: opens with no GRUB password and boots with {" ".join(rescue)}')
        linux = '--class gnu-linux' in entry.options
        if linux and not entry.unrestricted:
            notes.append(f'{entry.title}: no --unrestricted, so an unattended reboot stops at the GRUB password')
        if not linux and entry.unrestricted:
            notes.append(f'{entry.title}: --unrestricted, so it opens with no GRUB password')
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

#: The paths the review job runs and reads, one a line; a directory counts with everything under it. The installer
#: writes it; only root may change it. It adds paths: the checker also works out the previewer's own (the S8
#: decision, accepted with conditions).
PREVIEWER_PATHS = '/etc/purplemux/previewer.paths'
#: The tools the review job runs, looked for in each directory of the previewer's PATH.
PREVIEWER_TOOLS = ('node', 'git', 'claude')
DEFAULT_LOGIN_PATH = ('/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin')


def _environment_paths(ctx: Ctx) -> List[str]:
    """The directories of PATH in /etc/environment: an earlier one that the agent can write shadows a binary."""
    for raw in (ctx.host.read('/etc/environment') or '').splitlines():
        line = raw.strip()
        if line.startswith('PATH='):
            return [d for d in line[5:].strip('"\'').split(':') if d.startswith('/')]
    return []


def previewer_paths(ctx: Ctx, home: str, shell: str, listed: List[str]) -> List[str]:
    """Every path the previewer runs or reads: its shell, its home (every entry), /etc/environment, each PATH
    directory (/etc/environment's, the default and ~/.local/bin) with node, git and claude in it, and each listed
    path with every entry under it."""
    path_dirs = list(dict.fromkeys(_environment_paths(ctx) + list(DEFAULT_LOGIN_PATH) +
                                   [posixpath.join(home, '.local/bin')]))
    out = [shell, '/etc/environment'] + tree(ctx, home) + path_dirs
    out += [posixpath.join(d, tool) for d in path_dirs for tool in PREVIEWER_TOOLS]
    for path in listed:
        out += tree(ctx, path) or [path]
    return list(dict.fromkeys(out))


def _previewer_identity(ctx: Ctx, user: str, fields: List[str]) -> List[str]:
    uid, primary = int(fields[2]), int(fields[3])
    out = []
    if uid == 0 or ctx.trust.is_agent(uid):
        out.append(f'{user} has uid {uid}: {"root" if uid == 0 else "the agent"}')
    if primary in ctx.me().gids:
        out.append(f'{user}\'s primary gid {primary} is a gid the agent holds')
    return out


def check_pf11(ctx: Ctx) -> Result:
    user = ctx.options.previewer_user
    expected = (f'{user} is not root or the agent and shares no primary gid with it; it has no extra group, no sudo '
                f'rule and no polkit rule; the list of its paths is root\'s and not empty; the agent cannot change a '
                f'path that {user} runs or reads')
    fields = _passwd_line(ctx, user)
    if fields is None:
        raise HostError(f'getent passwd {user}: no such user')
    primary, home, shell = int(fields[3]), fields[5], fields[6]
    found = ctx.command('id', '-G', user)
    if found.rc != 0:
        raise HostError(f'id -G {user}: exit {found.rc}')
    gids = {int(g) for g in found.out.split() if g.isdigit()}
    names = {ctx.agent.group_names[g] for g in gids if g in ctx.agent.group_names}
    details = _previewer_identity(ctx, user, fields)
    details += [f'{user} is in group {g} ({ctx.agent.group_names.get(g, "?")})' for g in sorted(gids - {primary})]
    details += [f'a sudo rule: {rule}' for rule in sudo_rules(ctx, user)]
    details += rule_findings(ctx, polkit_rules(ctx), user, names) + pkla_yes(ctx, user, names)
    listed, problem = _root_list(ctx, PREVIEWER_PATHS)
    if problem:
        details.append(f'{problem}: the paths {user} runs cannot be checked')
    elif not listed:
        details.append(f'{PREVIEWER_PATHS} lists no path')
    paths = previewer_paths(ctx, home, shell, listed or [])
    for path in paths:
        why = ctx.trust.control(path)
        if why:
            details.append(f'{path}: {why}')
    digest = ctx.host.sha256(PREVIEWER_PATHS) if listed is not None else None
    measured = (f'{len(gids)} group(s); {PREVIEWER_PATHS} sha256 {digest or "not read"}; {len(paths)} path(s) '
                f'checked; {len(details)} finding(s)')
    return Result('PF11', 'REFUSE' if details else 'PASS', 'previewer', expected, measured, tuple(details))


# --------------------------------------------------------------------------------------------------------------
# PF12: the agent's CLI and transcript folders
# --------------------------------------------------------------------------------------------------------------

#: The agent's CLI, under its home: where the deploy links it (scripts/deploy-live.sh, CLI_LINK). The service timers
#: run it with their token files (S1-design §4).
CLI_LINK = '.local/bin/purplemux'
#: The code the CLI entry loads for each command: bin/purplemux.js requires ./cli.js from its own real folder.
CLI_CODE = 'cli.js'
#: The help lines that mark the global --token-file flag in bin/cli.js (since #121), oldest first. A CLI with none of
#: them predates the flag: in release 55b6b72e2393 only the ledger commands take --token-file, so a note sent with a
#: token file fails. Append-only: a release that rewords the help adds its line here, and a line stays while a release
#: that prints it can be installed.
TOKEN_FILE_MARKERS = ('--token-file FILE (a service token',)
#: The file systems whose files are kernel interfaces, not files: a read of one can take what it reads (/proc/kmsg).
PSEUDO_FS = (('/proc', 'proc'), ('/sys', 'sysfs'))
#: The folders under the agent's home that the server reads transcripts from (src/lib/path-validation.ts). With an
#: agent user, a folder whose real path leaves the real agent home reads nothing (S5e r1 F1).
TRANSCRIPT_ROOTS = ('.claude/projects', '.codex/sessions', '.grok/sessions', '.purplemux/workspaces')


def cli_problem(ctx: Ctx, home: str) -> Tuple[Optional[str], str]:
    """Why the agent's CLI cannot take a service token file (None when it can), and what was read. The CLI is read as
    text and never run: it is the agent's file, and root runs nothing that the agent can change."""
    link = posixpath.join(home, CLI_LINK)
    entry = ctx.trust.resolve(link)[0]
    if entry is None:
        return (f'no CLI at {link}, so a service token file has no CLI that reads it with --token-file',
                f'no CLI at {link}')
    code = posixpath.join(posixpath.dirname(entry), CLI_CODE)
    real = ctx.trust.resolve(code)[0]
    if real is None:
        return f'{code}, the code the CLI at {link} loads, is not there', f'{link} is {entry}; {code} not there'
    pseudo = pseudo_fs(ctx, real)
    if pseudo is not None:
        return (f'{code}, the code the CLI at {link} loads, resolves to {real}, on {pseudo}: the checker reads no '
                'file there, because a read of a kernel file can take what it reads', f'{code} is {real}, not read')
    text = ctx.host.read(real)
    if text is None:
        return f'{code}, the code the CLI at {link} loads, is not a file', f'{code} is {real}, not a file'
    if not any(marker in text for marker in TOKEN_FILE_MARKERS):
        return (f'the CLI at {link} ({code}) predates the global --token-file flag (its help has no '
                f'"{TOKEN_FILE_MARKERS[-1]}"), so each note a timer sends with a token file fails: install a release '
                'with the flag before a service token file is written', f'{code} without the flag')
    return None, f'{code} with the flag'


def pseudo_fs(ctx: Ctx, real: str) -> Optional[str]:
    """The procfs or sysfs that holds the real path [real] ('proc at /proc', say), or None. Both the usual places and
    every such mount in the mount table count."""
    kinds = {fstype for _point, fstype in PSEUDO_FS}
    places = list(PSEUDO_FS) + [(m.point, m.fstype) for m in ctx.host.mounts() if m.fstype in kinds]
    for point, fstype in places:
        if _within(real, point):
            return f'{fstype} at {point}'
    return None


def linked_roots(ctx: Ctx, home: str) -> List[str]:
    """A note for each transcript folder whose real path leaves the agent's real home: under the flag the server reads
    no transcript there (S5e r1 F1). A link inside the home reads as before. A link loop makes the measure unknown, so
    PF12 refuses (HostError)."""
    real_home = ctx.trust.resolve(home)[0]
    if real_home is None:
        raise HostError(f'{home}, the agent\'s home, is not there')
    out = []
    for root in TRANSCRIPT_ROOTS:
        path, real, there = landing(ctx, home, real_home, root)
        if _within(real, real_home):
            continue
        how = f'resolves to {real}' if there else f'links to {real}, which is not there now'
        out.append(f'{path} {how}, outside the agent\'s home ({real_home}): under the flag the server reads no '
                   'transcript there, so those sessions do not show')
    return out


def landing(ctx: Ctx, home: str, real_home: str, root: str) -> Tuple[str, str, bool]:
    """Where the transcript folder [root] under [home] lands: the path judged, its real path, and whether it is there.
    The folders are walked from the home. At a folder that is not there, its parent is judged: the folder is made where
    the parent points. At a link to nothing (a disk that is not mounted, say), the path that the link names is judged.
    """
    shown, real = home, real_home
    for name in root.split('/'):
        path = posixpath.join(shown, name)
        found = ctx.trust.resolve(path)[0]
        if found is not None:
            shown, real = path, found
            continue
        if ctx.host.readlink(posixpath.join(real, name)) is None:
            return shown, real, True
        return path, named_by(ctx, posixpath.join(real, name)), False
    return shown, real, True


def named_by(ctx: Ctx, link: str) -> str:
    """The path that the link to nothing at [link] names: each further link on the way is followed while the folder
    that holds it is there. A loop raises HostError."""
    at = link
    for _hop in range(MAX_LINKS):
        target = ctx.host.readlink(at)
        if target is None:
            return at
        aim = posixpath.normpath(posixpath.join(posixpath.dirname(at), target))
        parent = ctx.trust.resolve(posixpath.dirname(aim))[0]
        at = aim if parent is None else posixpath.join(parent, posixpath.basename(aim))
    raise HostError(f'{link}: too many links')


def check_pf12(ctx: Ctx) -> Result:
    user = ctx.agent.name
    expected = (f'the CLI at ~{user}/{CLI_LINK} has the global --token-file flag (read from its help text; the CLI is '
                f'never run); a note names each transcript folder that a link takes out of the agent\'s home')
    fields = _passwd_line(ctx, user)
    if fields is None:
        raise HostError(f'getent passwd {user}: no such user')
    home = fields[5]
    problem, cli = cli_problem(ctx, home)
    notes = linked_roots(ctx, home)
    measured = f'{cli}; {len(notes)} of {len(TRANSCRIPT_ROOTS)} transcript folder(s) outside {home}'
    return Result('PF12', 'REFUSE' if problem else 'PASS', 'CLI and folders', expected, measured,
                  (problem,) if problem else (), tuple(notes))


# --------------------------------------------------------------------------------------------------------------
# PF13: the runner unit's view of the agent's tmux server (S8a-4)
# --------------------------------------------------------------------------------------------------------------

RUNNER_UNIT = 'purplemux-agent.service'
#: The one folder that may hold the runner's unit file: the installer copies it there, owned by root.
RUNNER_UNIT_HOME = '/etc/systemd/user'
LINGER_DIR = '/var/lib/systemd/linger'
#: Every tmux call of purplemux is `tmux -L purple`: the socket is ${TMUX_TMPDIR:-/tmp}/tmux-<uid>/purple.
TMUX_SOCKET_NAME = 'purple'
#: The values of PrivateTmp= that keep the host /tmp (an empty value resets the option to its default, no).
PRIVATE_TMP_OFF = ('', 'no', 'false', '0', 'off')
#: The options whose paths can hide, cover or freeze the tmux socket folder.
PATH_OPTIONS = ('TemporaryFileSystem', 'BindPaths', 'BindReadOnlyPaths', 'InaccessiblePaths', 'ReadOnlyPaths',
                'MountImages')


def user_unit_dirs(home: str, uid: int) -> Tuple[str, ...]:
    """The unit search path of a user manager, highest precedence first (systemd.unit(5), "User Unit Search Path"),
    with the XDG defaults: the manager's environment is not read, so a changed XDG_CONFIG_DIRS, XDG_DATA_DIRS or
    SYSTEMD_UNIT_PATH is out of this check's sight."""
    run = f'/run/user/{uid}/systemd'
    return (f'{home}/.config/systemd/user.control', f'{run}/user.control', f'{run}/transient',
            f'{run}/generator.early', f'{home}/.config/systemd/user', '/etc/xdg/systemd/user', '/etc/systemd/user',
            f'{run}/user', '/run/systemd/user', f'{run}/generator', f'{home}/.local/share/systemd/user',
            '/usr/local/share/systemd/user', '/usr/share/systemd/user', '/usr/local/lib/systemd/user',
            '/usr/lib/systemd/user', f'{run}/generator.late')


def dropin_folders(unit: str) -> List[str]:
    """The drop-in folder names that apply to [unit]: its type's (service.d), one for each dash prefix of its name
    (purplemux-.service.d) and its own (purplemux-agent.service.d), most generic first."""
    return [f'{unit.rpartition(".")[2]}.d'] + [f'{name}.d' for name in reversed(dropin_names(unit))]


class UserUnit(NamedTuple):
    #: Each file of the unit's name in the search path, the one systemd loads first.
    fragments: List[str]
    #: Each .conf file in each drop-in folder that applies.
    dropins: List[str]


def user_unit_sources(ctx: Ctx, unit: str, home: str, uid: int) -> UserUnit:
    """Every file that can configure the user unit [unit]. A drop-in that one of the same name in a folder of higher
    precedence shadows is read too: a wrong guess of which one wins could hide a line, and an extra line can only
    refuse."""
    fragments: List[str] = []
    dropins: List[str] = []
    for base in user_unit_dirs(home, uid):
        path = posixpath.join(base, unit)
        if ctx.host.lstat(path) is not None:
            fragments.append(path)
        for folder in dropin_folders(unit):
            where = posixpath.join(base, folder)
            dropins += [posixpath.join(where, name) for name in ctx.host.listdir(where) or [] if name.endswith('.conf')]
    return UserUnit(fragments, dropins)


def agent_text(ctx: Ctx, path: str) -> Tuple[Optional[str], Optional[str]]:
    """The text of [path], a file the agent can change, with its links followed (None when it is not there); or why
    it is not read: a file on procfs or sysfs is never read, because a read of a kernel file can take what it reads."""
    real = ctx.trust.resolve(path)[0]
    if real is None:
        return None, None
    pseudo = pseudo_fs(ctx, real)
    if pseudo is not None:
        return None, f'{path} resolves to {real}, on {pseudo}: not read'
    return ctx.host.read(real), None


def expand_specifiers(value: str, home: str, uid: int, user: str) -> Optional[str]:
    """[value] with the user unit specifiers that can name a path expanded (%T as /tmp: the manager's TMPDIR is not
    read); None when it holds another specifier, which this check does not judge."""
    table = {'%': '%', 'h': home, 't': f'/run/user/{uid}', 'T': '/tmp', 'V': '/var/tmp', 'U': str(uid), 'u': user}
    if any(m.group(1) not in table for m in re.finditer(r'%(.?)', value)):
        return None
    return re.sub(r'%(.)', lambda m: table[m.group(1)], value)


def option_targets(key: str, value: str) -> List[str]:
    """The paths in the unit's mount namespace that a value of the path option [key] changes."""
    out = []
    for word in shlex.split(value):
        word = word.lstrip('-+')
        fields = word.split(':')
        if key in ('BindPaths', 'BindReadOnlyPaths'):
            out.append(fields[1] if len(fields) > 1 else fields[0])
        elif key == 'MountImages':
            out.append(fields[1] if len(fields) > 1 else '')
        elif key == 'TemporaryFileSystem':
            out.append(fields[0])
        else:
            out.append(word)
    return out


def _environment_names(ctx: Ctx, key: str, value: str, home: str, uid: int, user: str) -> Tuple[Set[str], str]:
    """The names that an Environment, EnvironmentFile or PassEnvironment line gives the unit, or why they are
    unknown."""
    if key == 'PassEnvironment':
        return set(value.split()), ''
    if key == 'Environment':
        items = shlex.split(value)
    else:
        path = expand_specifiers(value.lstrip('-'), home, uid, user)
        if path is None or not path.startswith('/'):
            return set(), f'names {value}, which this check cannot place'
        text, why = agent_text(ctx, path)
        if why:
            return set(), why
        items = [line.strip() for line in (text or '').splitlines() if line.strip() and line.strip()[0] not in '#;']
    return {item.partition('=')[0].strip() for item in items if '=' in item}, ''


def runner_line_problem(ctx: Ctx, key: str, value: str, home: str, uid: int, user: str) -> Optional[str]:
    """Why the loaded line `key=value` would stop the runner from seeing the agent's tmux server; None when it
    does not."""
    folder = f'/tmp/tmux-{uid}'
    try:
        if key == 'PrivateTmp' and value.lower() not in PRIVATE_TMP_OFF:
            return 'gives the runner its own /tmp'
        if key == 'DynamicUser' and _yes(value):
            return 'runs the runner as another uid, with its own /tmp'
        if key in ('RootDirectory', 'RootImage') and value:
            return 'gives the runner another root, so another /tmp'
        if key == 'ProtectSystem' and value.lower() == 'strict':
            return 'makes /tmp read-only for the runner, so tmux cannot make its socket'
        if key in PATH_OPTIONS:
            for target in option_targets(key, value):
                path = expand_specifiers(target, home, uid, user)
                if path is None or not path.startswith('/'):
                    return f'names {target or "no mount point"}, which this check cannot place'
                if _within(folder, clean(path)) or _within(clean(path), folder):
                    return f'changes {clean(path)}, at or around the tmux socket folder {folder}'
        if key in ('Environment', 'EnvironmentFile', 'PassEnvironment'):
            names, why = _environment_names(ctx, key, value, home, uid, user)
            if why:
                return why
            if 'TMUX_TMPDIR' in names:
                return 'sets TMUX_TMPDIR, so tmux looks for its server outside /tmp'
    except ValueError as err:
        return f'does not parse ({err})'
    return None


def seen_on_host(ctx: Ctx, pid: str, path: str) -> Optional[str]:
    """[path] as process [pid] names it, as a host path: the path itself for a process in the host's mount namespace
    and root, else through its mountinfo (host_path)."""
    mnt = _namespace(ctx.host, pid, 'mnt')
    if mnt is not None and mnt == _namespace(ctx.host, '1', 'mnt') and ctx.host.readlink(f'/proc/{pid}/root') == '/':
        return path
    return host_path(ctx, pid, path)


class TmuxServer(NamedTuple):
    #: The socket path as its process bound it.
    path: str
    #: The socket path as the host names it, once for each view (mount namespace and root) of its holders.
    on_host: Tuple[Optional[str], ...]
    pids: Tuple[str, ...]


def purple_servers(ctx: Ctx, uid: int) -> List[TmuxServer]:
    """Each listening stream socket named tmux-<uid>/purple, in each network namespace: a tmux server of the agent
    for `-L purple`, wherever its TMUX_TMPDIR put it."""
    holders = socket_holders(ctx.host)
    out: List[TmuxServer] = []
    seen: Set[str] = set()
    for space in network_spaces(ctx):
        for sock in space.unix:
            if sock.kind != 1 or not _accepts(sock) or sock.inode in seen:
                continue
            if posixpath.basename(sock.path) != TMUX_SOCKET_NAME or \
                    posixpath.basename(posixpath.dirname(sock.path)) != f'tmux-{uid}':
                continue
            seen.add(sock.inode)
            procs = holders.get(sock.inode, [])
            views = tuple(dict.fromkeys(seen_on_host(ctx, p.pid, sock.path) for p in procs))
            out.append(TmuxServer(sock.path, views, tuple(p.pid for p in procs)))
    return out


def tmux_view(servers: List[TmuxServer], socket: str) -> Tuple[List[str], List[str], str]:
    """The findings, the notes and the measure for the agent's tmux servers: the runner, with TMUX_TMPDIR unset in
    the host /tmp, finds only a server at [socket] on the host."""
    findings: List[str] = []
    notes: List[str] = []
    live = [s for s in servers if s.on_host == (socket,)]
    for server in servers:
        if server in live:
            continue
        who = f'pid {", ".join(server.pids)}' if server.pids else 'no process'
        where = ', '.join(view or 'no host path' for view in server.on_host) or 'no host path'
        if server.path == socket:
            findings.append(f'the tmux server that {who} holds binds {socket} in its own view, which is {where} on the '
                            'host: the runner, in the host /tmp, would not find it')
        elif live:
            notes.append(f'another tmux server for -L purple listens at {server.path} ({where} on the host; {who}); '
                         f'the runner uses the one at {socket}')
        else:
            findings.append(f'no tmux server listens at {socket} on the host, but the one that {who} holds listens '
                            f'at {server.path} ({where} on the host): the runner, with TMUX_TMPDIR unset, would not '
                            'find it')
    if not servers:
        notes.append(f'no tmux server listens for -L purple: the runner starts the only one, at {socket}')
    measured = f'the tmux server at {socket}' if live else ('no tmux server' if not servers else f'none at {socket}')
    return findings, notes, measured


def _cmdline(host: Host, pid: str) -> List[str]:
    raw = host.read_bytes(f'/proc/{pid}/cmdline') or b''
    return [word.decode('utf-8', 'surrogateescape') for word in raw.split(bytes(1)) if word]


def user_managers(ctx: Ctx, uid: int) -> List[Proc]:
    """Each running `systemd --user` whose four uids are [uid]."""
    out = []
    for proc in processes(ctx.host):
        uids = proc.ids.get('Uid:', ())
        if proc.name != 'systemd' or not uids or any(u != uid for u in uids):
            continue
        words = _cmdline(ctx.host, proc.pid)
        if words and posixpath.basename(words[0]) == 'systemd' and '--user' in words[1:]:
            out.append(proc)
    return out


def unit_processes(ctx: Ctx, unit: str) -> List[Proc]:
    """Each process whose cgroup (/proc/<pid>/cgroup, v1 or v2) is [unit]'s or one below it."""
    out = []
    for proc in processes(ctx.host):
        text = ctx.host.read(f'/proc/{proc.pid}/cgroup') or ''
        if any(unit in line.split(':', 2)[-1].split('/') for line in text.splitlines()):
            out.append(proc)
    return out


def unit_findings(ctx: Ctx, unit: UserUnit, home: str, uid: int, user: str) -> List[str]:
    findings = []
    allowed = posixpath.join(RUNNER_UNIT_HOME, RUNNER_UNIT)
    for fragment in unit.fragments:
        st = ctx.host.lstat(fragment)
        if fragment != allowed or (st is not None and st.kind == 'link'):
            how = 'is a link' if fragment == allowed else f'is outside {RUNNER_UNIT_HOME}'
            findings.append(f'{fragment}: a unit file of that name {how}: only the copy that the installer puts in '
                            f'{RUNNER_UNIT_HOME}, owned by root, may define the runner')
    for file in unit.fragments[:1] + unit.dropins:
        text, why = agent_text(ctx, file)
        if why:
            findings.append(why)
            continue
        for key, value in parse_unit_lines(text or ''):
            problem = runner_line_problem(ctx, key, value, home, uid, user)
            if problem:
                findings.append(f'{file}: {key}={value} {problem}')
    return findings


def check_pf13(ctx: Ctx) -> Result:
    agent = ctx.me()
    user, uid = agent.name, agent.uid
    socket = f'/tmp/tmux-{uid}/purple'
    expected = (f'linger on and one user manager of {user}, which sees the host /tmp; the agent\'s tmux server for -L '
                f'purple at {socket} on the host; no line of {RUNNER_UNIT} or of a drop-in for it that gives the '
                f'runner another /tmp, changes {posixpath.dirname(socket)} or sets TMUX_TMPDIR, and its file only in '
                f'{RUNNER_UNIT_HOME}; each process of the unit sees {socket} at that path')
    fields = _passwd_line(ctx, user)
    if fields is None:
        raise HostError(f'getent passwd {user}: no such user')
    home = fields[5]
    linger = ctx.host.lstat(posixpath.join(LINGER_DIR, user)) is not None
    managers = user_managers(ctx, uid)
    if not linger or len(managers) != 1:
        blind = [] if linger else [f'{LINGER_DIR}/{user} is not there: with linger off, no user manager starts the '
                                   'runner after a reboot']
        if len(managers) != 1:
            pids = f' (pids {", ".join(p.pid for p in managers)})' if managers else ''
            blind.append(f'{len(managers)} user managers (systemd --user) of uid {uid} run{pids}, not one: the '
                         'runner\'s view cannot be told')
        measured = f'cannot measure: linger {"on" if linger else "off"}, {len(managers)} user manager(s)'
        return Result('PF13', 'REFUSE', 'runner tmux view', expected, measured, tuple(blind))
    manager = managers[0]
    findings: List[str] = []
    tmp = seen_on_host(ctx, manager.pid, '/tmp')
    if tmp != '/tmp':
        findings.append(f'the user manager (pid {manager.pid}) sees /tmp as {tmp or "no host path"} on the host: each '
                        'unit it starts does too')
    tmux_findings, notes, tmux_text = tmux_view(purple_servers(ctx, uid), socket)
    findings += tmux_findings
    unit = user_unit_sources(ctx, RUNNER_UNIT, home, uid)
    findings += unit_findings(ctx, unit, home, uid, user)
    if not unit.fragments:
        notes.append(f'{RUNNER_UNIT} is not installed: the {len(unit.dropins)} drop-in(s) that would apply to it '
                     'were read')
    members = unit_processes(ctx, RUNNER_UNIT)
    for proc in members:
        seen = seen_on_host(ctx, proc.pid, socket)
        if seen != socket:
            findings.append(f'pid {proc.pid} ({proc.name}) of {RUNNER_UNIT} sees {socket} as {seen or "no host path"} '
                            'on the host')
    loaded = unit.fragments[0] if unit.fragments else 'not installed'
    measured = (f'user manager pid {manager.pid}; {tmux_text}; unit {loaded} with {len(unit.dropins)} drop-in(s); '
                f'{len(members)} process(es) in the unit; {len(findings)} finding(s)')
    return Result('PF13', 'REFUSE' if findings else 'PASS', 'runner tmux view', expected, measured, tuple(findings),
                  tuple(notes))


# --------------------------------------------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------------------------------------------

CHECKS: Dict[str, Callable[[Ctx], Result]] = {
    'PF1': check_pf1, 'PF2': check_pf2, 'PF3': check_pf3, 'PF4': check_pf4, 'PF5': check_pf5, 'PF6': check_pf6,
    'PF7': check_pf7, 'PF8': check_pf8, 'PF9': check_pf9, 'PF10': check_pf10, 'PF11': check_pf11, 'PF12': check_pf12,
    'PF13': check_pf13,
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
    if args.only is None and args.gate != 'pf11' and not args.admin_user:
        return stop(f'the {args.gate} gate needs --admin-user: PF7 reads its password and PF9 its keys')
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
    parser.add_argument('--admin-user', default='',
                        help='PF7 reads this user\'s password and PF9 lists its authorized_keys; the install, '
                             'pf1-pf9 and pf1-pf10 gates need it')
    parser.add_argument('--previewer-user', default='previewer', help='the user PF11 checks')
    parser.add_argument('--gate', choices=sorted(GATES), default='install')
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
