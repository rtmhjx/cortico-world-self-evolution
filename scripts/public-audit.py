"""Audit the bytes that will ship. Never print matched values or file contents."""
from collections import Counter
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile

source, kit = map(Path, sys.argv[1:3])
sys.path.insert(0, str(source / 'scripts'))
import privacy_audit as upstream

manifest = json.loads((kit / 'manifest.json').read_text(encoding='utf-8'))
rules = [(name, re.compile(pattern, flags)) for name, _, pattern, flags in upstream.PRIVACY_RULES]
known = {n.casefold() for n in json.loads((kit.parent / 'public-names.json').read_text(encoding='utf-8'))}
exceptions = Counter()
counts = Counter()


def permitted(key, path, rule, match):
    # The source project's check is stricter about other products' *names*
    # than the combined release, which has to identify those products. Keep
    # its email, key, host path, private IP and account checks for all files.
    if rule == 'private_codenames':
        if match.group().casefold().rstrip('_-') not in known:
            return False
        if key == 'peer':
            name = manifest['packages'][key]['name']
            return f'packages/{name}/{path}' in upstream.PUBLIC_HOST_EXAMPLES
        return key in {'desktop', 'mobile', 'kit'}
    if rule == 'private_env_prefix' and key == 'desktop' and path == 'scripts/win_cua_bridge.py':
        return match.group().endswith('_WIN_CUA_TOKEN')  # environment name, never a value
    return False


def scan(key, path, payload):
    text = path + '\n' + payload.decode('utf-8')
    if '\0' in text:
        raise ValueError(f'Unexpected binary file in {key}')
    for name, rule in rules:
        for match in rule.finditer(text):
            if not permitted(key, path, name, match):
                raise ValueError(f'Public release audit failed in {key}, rule {name}, line {text.count(chr(10), 0, match.start())}')
            exceptions[f'{key}.{name}'] += 1
    counts[key] += 1


for key, item in manifest['packages'].items():
    seen = {}
    folded = set()
    with tarfile.open(kit / 'packages' / item['file'], 'r:gz') as archive:
        for member in archive:
            path = PurePosixPath(member.name)
            if not member.isfile() or not member.name.startswith('package/') or '..' in path.parts or '\\' in member.name:
                raise ValueError('Non-regular or unsafe archive member')
            name = str(path.relative_to('package'))
            if name.casefold() in folded:
                raise ValueError('Duplicate archive member')
            folded.add(name.casefold())
            body = archive.extractfile(member).read()
            seen[name] = hashlib.sha256(body).hexdigest()
            scan(key, name, body)
    expected = (kit / 'inventory' / (item['file'] + '.sha256')).read_text(encoding='utf-8')
    if expected != ''.join(f'{seen[name]}  {name}\n' for name in sorted(seen)):
        raise ValueError(f'Archive contents differ from approved files for {key}')

# Manifest, documentation and commands are also public. Hashes are generated
# values and are compared above, not classified as phone numbers or addresses.
expected_files = {'SHA256SUMS'}
for item in manifest['packages'].values():
    expected_files.add('packages/' + item['file'])
    expected_files.add('inventory/' + item['file'] + '.sha256')

for file in (kit / 'toolkit').rglob('*'):
    if file.is_file():
        name = file.relative_to(kit).as_posix()
        expected_files.add(name)
        scan('toolkit', name, file.read_bytes())
if counts['toolkit'] != manifest['toolkit']['files']:
    raise ValueError('Toolkit file count differs from manifest')

documents = ['README.md', 'install.mjs', 'merge-workspace-config.mjs', 'LICENSE', 'verification.json', 'manifest.json']
documents.extend(file.relative_to(kit).as_posix() for file in (kit / 'LICENSES').rglob('*') if file.is_file())
expected_files.update(documents)
# audit.json is written by the packer only after a successful audit.
if {file.relative_to(kit).as_posix() for file in kit.rglob('*') if file.is_file()} != expected_files:
    raise ValueError('Unexpected files in public kit')
for name in documents:
    raw = (kit / name).read_bytes()
    if name.endswith('.json'):
        raw = re.sub(rb'"[A-Fa-f0-9]{40,64}"', b'"<digest>"', raw)
    scan('kit', name, raw)
print(json.dumps({'scannedFiles': counts, 'reviewedMatches': exceptions, 'rules': len(rules)}, sort_keys=True))
