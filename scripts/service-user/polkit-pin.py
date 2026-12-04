"""Takes the pin of the stock polkit rules files of an Ubuntu release (preflight.py POLKIT_STOCK, check PF8) from the
archive only, never from a host's dpkg records. Each step is checked against the step before it:

  1. dists/<pocket>/InRelease of the release, -updates and -security: gpgv with the archive keyring, and its Suite
     must be that pocket (the archive key signs every suite, and the mirror is plain http).
  2. dists/<pocket>/Contents-<arch>.gz: its sha256 from the signed Release. It names the packages that ship a .rules
     file under a polkit rules folder.
  3. dists/<pocket>/<component>/binary-<arch>/Packages.gz: its sha256 from the signed Release. It names each version
     of those packages that the pocket lists now, with the .deb's file name and sha256.
  4. Each .deb: its sha256 from Packages. The data.tar is read in memory and never written to disk. For each .rules
     file under the two rules folders, the md5 of what polkitd reads there: a link that the package ships is followed
     inside the package.

The pin holds the versions that the indexes list when it is taken. A superseded version is not in it: a host with
an older version refuses until its package is upgraded, and a later version refuses until the pin is taken again.

    python3 -I scripts/service-user/polkit-pin.py <suite> [--mirror URL] [--keyring FILE] [--arch amd64] [--python]

It prints JSON (the pin, the index dates and each .deb read), or with --python the POLKIT_STOCK entry to paste. It
needs gpgv and the keyring (Ubuntu: ubuntu-keyring), and zstd for a .deb whose data.tar is zstd. It reads nothing
from the host but the keyring. A file:// mirror reads a local copy of the archive.
"""
import argparse
import gzip
import hashlib
import io
import json
import lzma
import posixpath
import subprocess
import sys
import tarfile
import urllib.request
from typing import Callable, Dict, Iterator, List, Set, Tuple

MIRROR = 'http://archive.ubuntu.com/ubuntu'
KEYRING = '/usr/share/keyrings/ubuntu-archive-keyring.gpg'
#: The folders polkitd reads rules from, as a .deb names them (no leading slash).
RULES_DIRS = ('etc/polkit-1/rules.d/', 'usr/share/polkit-1/rules.d/')
COMPONENTS = ('main', 'restricted', 'universe', 'multiverse')
#: Links followed inside one package before it is refused.
MAX_HOPS = 8

Fetch = Callable[[str], bytes]


class PinError(Exception):
    """A step that does not verify, or a package the pin cannot be taken from: nothing is printed."""


def fetch(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=300) as response:  # http(s) or file: the caller's mirror
        return response.read()


def release_sums(text: str) -> Dict[str, str]:
    """The SHA256 section of a Release file: index name -> sha256."""
    sums: Dict[str, str] = {}
    inside = False
    for line in text.splitlines():
        if not line.startswith(' '):
            inside = line.startswith('SHA256:')
            continue
        if inside:
            digest, _size, name = line.split()
            sums[name] = digest
    return sums


def release_field(text: str, name: str) -> str:
    for line in text.splitlines():
        if line.startswith(f'{name}:'):
            return line.split(':', 1)[1].strip()
    return ''


def signed_release(inrelease: bytes, keyring: str) -> str:
    """The text of an InRelease that gpgv verifies against [keyring], or PinError."""
    done = subprocess.run(['gpgv', '--keyring', keyring, '--output', '-'], input=inrelease, capture_output=True)
    if done.returncode != 0:
        raise PinError(f'gpgv refused the InRelease: {done.stderr.decode(errors="replace").strip()}')
    return done.stdout.decode()


def verified(data: bytes, want: str, what: str) -> bytes:
    got = hashlib.sha256(data).hexdigest()
    if got != want:
        raise PinError(f'{what}: sha256 {got} is not {want}, the one the step before it names')
    return data


def rules_packages(contents: str) -> Set[str]:
    """The packages that Contents names for a .rules file under a rules folder (the section prefix dropped)."""
    found: Set[str] = set()
    for line in contents.splitlines():
        fields = line.rsplit(None, 1)
        if len(fields) != 2:
            continue
        path, owners = fields
        if path.startswith(RULES_DIRS) and path.endswith('.rules'):
            found |= {owner.rsplit('/', 1)[-1] for owner in owners.split(',')}
    return found


def stanzas(packages: str) -> Iterator[Dict[str, str]]:
    for block in packages.split('\n\n'):
        fields: Dict[str, str] = {}
        for line in block.splitlines():
            if line and not line[0].isspace() and ':' in line:
                key, value = line.split(':', 1)
                fields[key] = value.strip()
        if 'Package' in fields:
            yield fields


def _data_tar(deb: bytes) -> Tuple[str, bytes]:
    """The name and bytes of the data.tar member of a .deb (an ar archive)."""
    if deb[:8] != b'!<arch>\n':
        raise PinError('not a .deb: no ar header')
    at = 8
    while at + 60 <= len(deb):
        name = deb[at:at + 16].decode('ascii', 'replace').strip().rstrip('/')
        size = int(deb[at + 48:at + 58].decode('ascii').strip())
        body = deb[at + 60:at + 60 + size]
        at += 60 + size + (size % 2)
        if name.startswith('data.tar'):
            return name, body
    raise PinError('no data.tar in the .deb')


def _unzstd(data: bytes) -> bytes:
    try:
        from compression import zstd  # Python 3.14 and later
    except ImportError:
        done = subprocess.run(['zstd', '-dc'], input=data, capture_output=True)
        if done.returncode != 0:
            raise PinError(f'zstd: {done.stderr.decode(errors="replace").strip()}') from None
        return done.stdout
    return zstd.decompress(data)


def _tar_bytes(name: str, body: bytes) -> bytes:
    if name == 'data.tar':
        return body
    if name == 'data.tar.gz':
        return gzip.decompress(body)
    if name == 'data.tar.xz':
        return lzma.decompress(body)
    if name == 'data.tar.zst':
        return _unzstd(body)
    raise PinError(f'{name}: a compression this tool does not read')


def _member_path(name: str) -> str:
    return posixpath.normpath(name[2:] if name.startswith('./') else name.lstrip('/'))


def _followed(members: Dict[str, tarfile.TarInfo], path: str) -> Tuple[tarfile.TarInfo, str]:
    """The member that polkitd reads at [path], and how it gets there ('file' or the link): each link is followed inside
    the package. A link to a file the package does not hold, or a chain of more than MAX_HOPS links, is refused."""
    member, at, how = members[path], path, 'file'
    for _hop in range(MAX_HOPS):
        if member.issym():
            target = member.linkname
            at = _member_path(target) if target.startswith('/') else posixpath.normpath(
                posixpath.join(posixpath.dirname(at), target))
        elif member.islnk():
            target, at = member.linkname, _member_path(member.linkname)
        else:
            return member, how
        how = f'link -> {target}'
        if at not in members:
            raise PinError(f'/{path}: links to {target}, which the package does not hold')
        member = members[at]
    raise PinError(f'/{path}: more than {MAX_HOPS} links')


def deb_rules(deb: bytes) -> List[Tuple[str, str, str]]:
    """(path, md5, how) for each .rules file under a rules folder in the .deb, in path order. The md5 is of what
    polkitd reads there (_followed)."""
    name, body = _data_tar(deb)
    out = []
    with tarfile.open(fileobj=io.BytesIO(_tar_bytes(name, body)), mode='r:') as tar:
        members = {_member_path(m.name): m for m in tar.getmembers()}
        for path in sorted(members):
            if not (path.startswith(RULES_DIRS) and path.endswith('.rules')):
                continue
            member, how = _followed(members, path)
            handle = tar.extractfile(member) if member.isfile() else None
            if handle is None:
                raise PinError(f'/{path}: not a file or a link to a file')
            out.append((f'/{path}', hashlib.md5(handle.read()).hexdigest(), how))
    return out


def take_pin(suite: str, mirror: str, keyring: str, arch: str = 'amd64', get: Fetch = fetch) -> dict:
    """The pin of [suite] and what it was taken from. Every step verifies, or PinError."""
    pockets = (suite, f'{suite}-updates', f'{suite}-security')
    releases: Dict[str, str] = {}
    wanted: Set[str] = set()
    for pocket in pockets:
        releases[pocket] = signed_release(get(f'{mirror}/dists/{pocket}/InRelease'), keyring)
        named = release_field(releases[pocket], 'Suite')
        if named != pocket:  # another suite's InRelease is signed by the same key: it must not stand in for this one
            raise PinError(f'{pocket}: the signed Release is for suite {named or "(none)"}, not {pocket}')
        sums = release_sums(releases[pocket])
        name = f'Contents-{arch}.gz'
        if name not in sums:
            raise PinError(f'{pocket}: the signed Release names no {name}')
        contents = verified(get(f'{mirror}/dists/{pocket}/{name}'), sums[name], f'{pocket} {name}')
        wanted |= rules_packages(gzip.decompress(contents).decode('utf-8', 'replace'))
    pin: Dict[str, Set[str]] = {}
    sources = []
    for pocket in pockets:
        sums = release_sums(releases[pocket])
        for component in COMPONENTS:
            name = f'{component}/binary-{arch}/Packages.gz'
            if name not in sums:
                raise PinError(f'{pocket}: the signed Release names no {name}')
            index = verified(get(f'{mirror}/dists/{pocket}/{name}'), sums[name], f'{pocket} {name}')
            for fields in stanzas(gzip.decompress(index).decode('utf-8', 'replace')):
                if fields['Package'] not in wanted or fields.get('Architecture') not in (arch, 'all'):
                    continue
                url = f"{mirror}/{fields['Filename']}"
                files = deb_rules(verified(get(url), fields['SHA256'], url))
                sources.append({'pocket': pocket, 'package': fields['Package'], 'version': fields['Version'],
                                'url': url, 'sha256': fields['SHA256'], 'files': files})
                for path, md5, _how in files:
                    pin.setdefault(path, set()).add(md5)
    return {'suite': suite, 'mirror': mirror, 'indexes': {p: release_field(t, 'Date') for p, t in releases.items()},
            'pin': {path: sorted(md5s) for path, md5s in sorted(pin.items())}, 'sources': sources}


def python_entry(result: dict) -> str:
    """The POLKIT_STOCK entry for preflight.py, in its layout: one path a line, and the values on a line of their own
    when the line would pass 120 columns."""
    stock = '/usr/share/polkit-1/rules.d/'
    lines = [f"    '{result['suite']}': {{"]
    for path, md5s in result['pin'].items():
        key = f"f'{{_STOCK_DIR}}/{path[len(stock):]}'" if path.startswith(stock) else repr(path)
        values = f"({' '.join(repr(m) + ',' for m in md5s)})"
        line = f'        {key}: {values},'
        lines += [line] if len(line) <= 120 else [f'        {key}:', f'            {values},']
    lines.append('    },')
    return '\n'.join(lines)


def main(argv: List[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('suite', help='the release codename, e.g. resolute')
    parser.add_argument('--mirror', default=MIRROR)
    parser.add_argument('--keyring', default=KEYRING)
    parser.add_argument('--arch', default='amd64')
    parser.add_argument('--python', action='store_true', help='print the POLKIT_STOCK entry, not JSON')
    args = parser.parse_args(argv)
    try:
        result = take_pin(args.suite, args.mirror.rstrip('/'), args.keyring, args.arch)
    except PinError as err:
        print(f'polkit-pin: {err}', file=sys.stderr)
        return 1
    print(python_entry(result) if args.python else json.dumps(result, indent=1))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
