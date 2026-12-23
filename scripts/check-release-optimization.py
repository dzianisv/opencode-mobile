#!/usr/bin/env python3
"""CI guard for #330: R8 actually ran + 16 KB ELF alignment.

Usage: check-release-optimization.py <apk-or-aab> [mapping.txt]
       check-release-optimization.py --no-sentry-uuid <apk>

Fails (exit 1) when:
- no 64-bit .so found, or any arm64-v8a/x86_64 .so has a PT_LOAD segment
  with p_align < 0x4000 (16 KB page-size requirement), or a stored
  (uncompressed) 64-bit .so zip entry's data offset is not 16 KB aligned
- no classes*.dex found, or total uncompressed DEX > 18 MB
  (~75% of the 24.2 MB pre-R8 baseline; Play wants >=25% shrinking —
  investigate, do not raise the threshold to make CI green)
- mapping.txt given but missing or < 100 KB (R8 did not really run)
- --no-sentry-uuid: a Sentry ProGuard UUID is present (F-Droid flavor
  must ship none; see docs/android-release-optimization.md)

Python 3 stdlib only.
"""

import struct
import sys
import zipfile

MAX_DEX_BYTES = 18 * 1024 * 1024
MIN_MAPPING_BYTES = 100 * 1024
MIN_ALIGN = 0x4000
ABIS_64 = ("arm64-v8a", "x86_64")


def elf_load_aligns(data):
    """PT_LOAD p_align values of an ELF file (32/64-bit, either endian)."""
    if data[:4] != b"\x7fELF":
        return None
    is64 = data[4] == 2
    endian = "<" if data[5] == 1 else ">"
    if is64:
        phoff = struct.unpack_from(endian + "Q", data, 32)[0]
        phentsize = struct.unpack_from(endian + "H", data, 54)[0]
        phnum = struct.unpack_from(endian + "H", data, 56)[0]
    else:
        phoff = struct.unpack_from(endian + "I", data, 28)[0]
        phentsize = struct.unpack_from(endian + "H", data, 42)[0]
        phnum = struct.unpack_from(endian + "H", data, 44)[0]
    aligns = []
    for i in range(phnum):
        off = phoff + i * phentsize
        p_type = struct.unpack_from(endian + "I", data, off)[0]
        if p_type != 1:  # PT_LOAD
            continue
        if is64:
            aligns.append(struct.unpack_from(endian + "Q", data, off + 48)[0])
        else:
            aligns.append(struct.unpack_from(endian + "I", data, off + 28)[0])
    return aligns


def entry_data_offset(zf, info):
    """Offset of the entry's data in the zip file (local header parsed)."""
    zf.fp.seek(info.header_offset)
    header = zf.fp.read(30)
    name_len, extra_len = struct.unpack_from("<HH", header, 26)
    return info.header_offset + 30 + name_len + extra_len


def is_64bit_lib(name):
    parts = name.split("/")
    return (
        len(parts) >= 3
        and parts[-3] == "lib"
        and parts[-2] in ABIS_64
        and parts[-1].endswith(".so")
    )


def is_dex(name):
    base = name.rsplit("/", 1)[-1]
    return base.startswith("classes") and base.endswith(".dex") and (
        name.count("/") == 0 or name.startswith("base/dex/")
    )


def main(argv):
    args = [a for a in argv[1:] if not a.startswith("--")]
    flags = {a for a in argv[1:] if a.startswith("--")}
    if not args:
        print(__doc__)
        return 2
    path = args[0]
    mapping = args[1] if len(args) > 1 else None
    failures = []

    with zipfile.ZipFile(path) as zf:
        infos = zf.infolist()
        libs = [i for i in infos if is_64bit_lib(i.filename)]
        dex = [i for i in infos if is_dex(i.filename)]

        if not libs:
            failures.append(f"no 64-bit .so found in {path} (guard would pass vacuously)")
        for info in libs:
            aligns = elf_load_aligns(zf.read(info.filename))
            if not aligns:
                failures.append(f"{info.filename}: no PT_LOAD segments parsed")
                continue
            worst = min(aligns)
            status = "OK" if worst >= MIN_ALIGN else "UNALIGNED"
            print(f"ELF {status} align={worst:#x} {info.filename}")
            if worst < MIN_ALIGN:
                failures.append(
                    f"{info.filename}: PT_LOAD align {worst:#x} < 0x4000 (16 KB)"
                )
            if info.compress_type == zipfile.ZIP_STORED:
                offset = entry_data_offset(zf, info)
                if offset % MIN_ALIGN != 0:
                    failures.append(
                        f"{info.filename}: stored .so data offset {offset} "
                        "is not 16 KB aligned"
                    )

        if not dex:
            failures.append(f"no classes*.dex found in {path}")
        dex_total = sum(i.file_size for i in dex)
        for info in dex:
            print(f"DEX {info.file_size} {info.filename}")
        print(f"DEX total {dex_total} bytes ({dex_total / 1048576:.2f} MiB), "
              f"limit {MAX_DEX_BYTES} bytes")
        if dex and dex_total > MAX_DEX_BYTES:
            failures.append(
                f"DEX total {dex_total} > {MAX_DEX_BYTES}: R8 shrinking "
                "below 25% of the 24.2 MB baseline (or R8 did not run)"
            )

        if "--no-sentry-uuid" in flags:
            names = [i.filename for i in infos]
            uuid_files = [n for n in names if "sentry-debug-meta" in n]
            if uuid_files:
                failures.append(
                    f"Sentry ProGuard UUID present in F-Droid flavor: {uuid_files}"
                )
            else:
                print("Sentry UUID absent (F-Droid flavor) OK")

    if mapping is not None:
        try:
            with open(mapping, "rb") as fh:
                content = fh.read()
        except OSError as exc:
            failures.append(f"mapping file unreadable: {exc}")
            content = b""
        renamed = content.count(b" -> ")
        print(f"Mapping {mapping}: {len(content)} bytes, {renamed} renamed entries")
        if len(content) < MIN_MAPPING_BYTES:
            failures.append(
                f"mapping file {len(content)} bytes < {MIN_MAPPING_BYTES}: "
                "R8 did not really run"
            )

    for failure in failures:
        print(f"::error::{failure}")
    if failures:
        print(f"FAIL: {len(failures)} release-optimization check(s) failed for {path}")
        return 1
    print(f"PASS: release-optimization checks for {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
