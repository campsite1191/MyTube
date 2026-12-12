#!/usr/bin/env python3
"""Verify a signed APK's storage layout and page alignment.

zipalign's guarantees have to survive signing and repackaging: the userscript
asset and the resource table stay uncompressed, the resource table keeps its
4-byte alignment, and every native library is stored and aligned to a
4096-byte page so the loader can map it without copying. Both release
workflows run this against the APK they are about to publish, from a job that
holds no signing secret.

Exit codes: 0 all checks passed, 1 a check failed, 2 usage error.
"""

from __future__ import annotations

import argparse
import struct
import sys
import zipfile
from typing import BinaryIO

USERSCRIPT_ENTRY = "assets/userscript.js"
RESOURCE_TABLE_ENTRY = "resources.arsc"
RESOURCE_TABLE_ALIGNMENT = 4
NATIVE_LIBRARY_ALIGNMENT = 4096
LOCAL_HEADER_SIZE = 30


class ApkLayoutError(RuntimeError):
    """The APK does not have the storage layout a signed release needs."""


def data_offset(handle: BinaryIO, info: zipfile.ZipInfo) -> int:
    """Absolute offset of an entry's payload, read from its local header.

    The central directory's `header_offset` points at the local header, whose
    name and extra field lengths decide where the payload actually starts.
    """
    handle.seek(info.header_offset + 26)
    name_length, extra_length = struct.unpack("<HH", handle.read(4))
    return info.header_offset + LOCAL_HEADER_SIZE + name_length + extra_length


def _require_stored(info: zipfile.ZipInfo | None, entry: str, path: str) -> zipfile.ZipInfo:
    if info is None:
        raise ApkLayoutError(f"{entry} missing from {path}")
    if info.compress_type != zipfile.ZIP_STORED:
        raise ApkLayoutError(f"{entry} is not ZIP_STORED (compress_type {info.compress_type})")
    return info


def verify_apk(path: str) -> list[str]:
    """Check one APK and return a line per passed check.

    Raises `ApkLayoutError` on the first failed check, naming the entry and the
    offending offset, so the workflow log says what to fix.
    """
    try:
        with open(path, "rb") as handle, zipfile.ZipFile(handle, "r") as archive:
            infos = {info.filename: info for info in archive.infolist()}
            passed: list[str] = []

            # The userscript is mmapped out of the APK at startup, so it must
            # stay uncompressed for the loader to map it directly.
            _require_stored(infos.get(USERSCRIPT_ENTRY), USERSCRIPT_ENTRY, path)
            passed.append(f"{USERSCRIPT_ENTRY} stored uncompressed")

            table = _require_stored(infos.get(RESOURCE_TABLE_ENTRY), RESOURCE_TABLE_ENTRY, path)
            table_offset = data_offset(handle, table)
            if table_offset % RESOURCE_TABLE_ALIGNMENT:
                raise ApkLayoutError(
                    f"{RESOURCE_TABLE_ENTRY} misaligned: offset {table_offset} is not a multiple of "
                    f"{RESOURCE_TABLE_ALIGNMENT}"
                )
            passed.append(f"{RESOURCE_TABLE_ENTRY} stored uncompressed and {RESOURCE_TABLE_ALIGNMENT}-byte aligned")

            libraries = [info for name, info in infos.items() if name.endswith(".so")]
            if not libraries:
                raise ApkLayoutError(f"no .so libraries found in {path}")
            for library in libraries:
                _require_stored(library, library.filename, path)
                offset = data_offset(handle, library)
                if offset % NATIVE_LIBRARY_ALIGNMENT:
                    raise ApkLayoutError(
                        f"{library.filename} not {NATIVE_LIBRARY_ALIGNMENT}-byte aligned: offset {offset}"
                    )
            passed.append(f"{len(libraries)} .so libraries stored uncompressed and {NATIVE_LIBRARY_ALIGNMENT}-byte aligned")

            # Patch 01 stages the SSL certs the empty-trust-store fix depends
            # on; a build that stages none (or colliding basenames) would
            # publish green here and fail TLS on-device.
            certificates = [name for name in infos if name.startswith("assets/ssl/certs/")]
            if not certificates:
                raise ApkLayoutError(f"no assets/ssl/certs/* entries in {path}")
            basenames = [name.rsplit("/", 1)[-1] for name in certificates]
            if len(set(basenames)) != len(basenames):
                raise ApkLayoutError(f"duplicate assets/ssl/certs basenames in {path}")
            passed.append(f"{len(certificates)} ssl certificates staged with unique basenames")
            return passed
    except (OSError, zipfile.BadZipFile) as error:
        raise ApkLayoutError(f"cannot read {path}: {error}") from error


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Verify a signed APK's storage layout and page alignment.")
    parser.add_argument("apk", help="signed APK to check")
    args = parser.parse_args(argv)

    try:
        passed = verify_apk(args.apk)
    except ApkLayoutError as error:
        print(f"verify_apk: {error}", file=sys.stderr)
        return 1

    for line in passed:
        print(f"ok: {line}")
    print(f"APK storage & page alignment checks passed: {args.apk}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
