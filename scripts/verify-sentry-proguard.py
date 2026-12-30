#!/usr/bin/env python3
"""Verify the Sentry ProGuard mapping association for a built artifact (#330).

Usage: verify-sentry-proguard.py <apk-or-aab>

Extracts the ProGuard UUID the Sentry Android Gradle plugin embedded in
the artifact (assets/sentry-debug-meta.properties, io.sentry.ProguardUuids;
AAB: base/assets/...) and asserts Sentry holds a proguard debug file with
that exact debug id. Uploading mapping.txt without the UUID would be an
orphan — this checks association, not mere file existence.

The dsyms list is queried with the documented `debug_id` filter, never
unfiltered: the unfiltered list is paginated newest-first, and the UUID
is mapping-content-derived, so an identical mapping re-uploads as the
same UUID and Sentry dedupes it — the file keeps its old position and
later native-symbol uploads push it off page 1, failing verification
for a mapping that is in fact associated (#330).

Env: SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT,
SENTRY_DISABLE_AUTO_UPLOAD. Token absent or upload disabled: prints a
warning naming the UUID that was NOT uploaded and exits 0 (fork PRs).
Token present but no matching file in Sentry: exit 1.
Python 3 stdlib only.
"""

import json
import os
import sys
import time
import urllib.parse
import urllib.request
import zipfile


def extract_uuids(path):
    uuids = []
    with zipfile.ZipFile(path) as zf:
        for name in zf.namelist():
            if name.endswith("sentry-debug-meta.properties"):
                text = zf.read(name).decode("utf-8", "replace")
                for line in text.splitlines():
                    if line.startswith("io.sentry.ProguardUuids="):
                        uuids += [u.strip() for u in line.split("=", 1)[1].split(",") if u.strip()]
    return uuids


def main(argv):
    if len(argv) != 2:
        print(__doc__)
        return 2
    path = argv[1]
    uuids = list(dict.fromkeys(extract_uuids(path)))
    if not uuids:
        print(f"::error::no Sentry ProGuard UUID embedded in {path} "
              "(sentry-debug-meta.properties missing — R8/Sentry plugin did not run)")
        return 1
    print(f"Embedded Sentry ProGuard UUID(s) in {path}: {', '.join(uuids)}")

    token = os.environ.get("SENTRY_AUTH_TOKEN", "")
    if not token or os.environ.get("SENTRY_DISABLE_AUTO_UPLOAD") == "true":
        print(f"::warning::Sentry mapping upload disabled/no token — UUID(s) "
              f"{', '.join(uuids)} were NOT uploaded; stacks from this build "
              "will stay obfuscated. Expected on fork PRs only.")
        return 0

    org = os.environ.get("SENTRY_ORG", "")
    project = os.environ.get("SENTRY_PROJECT", "")
    if not org or not project:
        print("::error::SENTRY_ORG/SENTRY_PROJECT unset — cannot verify mapping upload")
        return 1

    base = ("https://sentry.io/api/0/projects/"
            f"{urllib.parse.quote(org, safe='')}/"
            f"{urllib.parse.quote(project, safe='')}/files/dsyms/")
    matched = {}
    for attempt in range(6):
        for uuid in uuids:
            if uuid in matched:
                continue
            url = f"{base}?debug_id={urllib.parse.quote(uuid, safe='')}"
            req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    files = json.load(resp)
            except Exception as exc:  # noqa: BLE001 - report and retry
                print(f"Sentry API attempt {attempt + 1} for {uuid} failed: {exc}")
                continue
            for f in files if isinstance(files, list) else []:
                if isinstance(f, dict) and f.get("debugId") == uuid:
                    matched[uuid] = f
                    break
        if len(matched) == len(uuids):
            for uuid in uuids:
                f = matched[uuid]
                print(f"Sentry proguard file matched: debugId={f.get('debugId')} "
                      f"id={f.get('id')} name={f.get('name') or f.get('objectName')}")
            return 0
        if attempt < 5:
            time.sleep(10)
    unmatched = [u for u in uuids if u not in matched]
    print(f"::error::no Sentry proguard file with debug id {unmatched} for "
          f"{org}/{project} — mapping upload did not associate")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
