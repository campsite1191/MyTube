#!/usr/bin/env python3
"""Bump an APK's android:versionCode/versionName without moving any other byte.

Used by the JS-hotswap release workflow, which repackages a previously
released APK. Android compares the installed versionCode on every install, so
each hotswap release must carry a higher versionCode than its base APK or
`adb install -r` fails with INSTALL_FAILED_VERSION_DOWNGRADE. The shared
r-number (max published + 1) is the single monotonic build sequence, so
hotswaps bump to it.

The manifest is a DEFLATED zip entry. Recompressing it at a different size
would shift every later entry and break the page alignment of the stored .so
libraries, so the entry keeps its exact byte span: the payload is deflated to
fit `compressed size + local extra field`, and the extra field grows with
zero padding so the payload still ends at the same absolute offset. Only the
CRC/size fields and the entry payload change; every other byte is untouched.

Safety: every structural surprise (missing entry, data-descriptor entry,
versionName shared with another string, versionCode not increasing) aborts
with a non-zero exit before the file is written. The candidate bytes are
re-verified in memory - manifest re-parsed, every other entry's CRC and offset
checked unchanged - before a single byte hits disk.

Exit codes: 0 success (versionName kept when the number cannot fit its
width), 1 structural/validation failure, 2 usage error.
"""

from __future__ import annotations

import argparse
import io
import struct
import sys
import zipfile
import zlib

MANIFEST_ENTRY = "AndroidManifest.xml"
# DEFLATE span constraint: data_start = 30 + nlen + elen, and the payload must
# end where the old one did, so csize' + elen' == csize + elen. Any deflated
# size at or below that budget works; the extra field absorbs the difference.

# ResXML chunk types (frameworks/base/include/androidfw/ResourceTypes.h).
RES_XML = 0x0003
RES_STRING_POOL = 0x0001
RES_XML_START_NAMESPACE = 0x0100
RES_XML_END_NAMESPACE = 0x0101
RES_XML_START_ELEMENT = 0x0102
RES_XML_END_ELEMENT = 0x0103
RES_XML_CDATA = 0x0104
UTF8_POOL_FLAG = 0x100
TYPE_STRING = 0x03
TYPE_INT_DEC = 0x10

# Deflate recipes; finished sizes vary by hundreds of bytes across the grid,
# so one of them is virtually always small enough to fit the entry budget.
DEFLATE_GRID = [
    (level, mem, strategy)
    for level in (9, 8, 7, 6, 5, 4, 3, 2, 1)
    for mem in (9, 8, 7, 6, 5, 4, 3, 2, 1)
    for strategy in (zlib.Z_DEFAULT_STRATEGY, zlib.Z_FILTERED, zlib.Z_RLE, zlib.Z_FIXED)
]


class ApkError(RuntimeError):
    """Structural surprise: abort before touching the file."""


def _u16(buf: bytes, off: int) -> int:
    return struct.unpack_from("<H", buf, off)[0]


def _u32(buf: bytes, off: int) -> int:
    return struct.unpack_from("<I", buf, off)[0]


def _utf8_len(data: bytes, pos: int) -> tuple[int, int]:
    """Read a UTF-8 string-pool length varint: 1 byte, or 2 when high bit set."""
    first = data[pos]
    if first & 0x80:
        return ((first & 0x7F) << 8) | data[pos + 1], pos + 2
    return first, pos + 1


class StringPool:
    """Read-only view over a ResXML string pool (UTF-16 or UTF-8 encoded)."""

    def __init__(self, data: bytes, off: int) -> None:
        chunk_type, _header_size, _size = struct.unpack_from("<HHI", data, off)
        if chunk_type != RES_STRING_POOL:
            raise ApkError(f"chunk at {off} is 0x{chunk_type:04x}, not a string pool")
        count, _styles, flags, strings_start, _styles_start = struct.unpack_from(
            "<IIIII", data, off + 8
        )
        self.data = data
        self.off = off
        self.count = count
        self.strings_start = strings_start
        self.utf8 = bool(flags & UTF8_POOL_FLAG)
        self.offsets = [_u32(data, off + 28 + 4 * i) for i in range(count)]

    def get(self, index: int) -> tuple[str, int, int]:
        """Return (value, byte offset of the characters, byte length)."""
        if index < 0 or index >= self.count:
            raise ApkError(f"string index {index} out of range (pool has {self.count})")
        pos = self.off + self.strings_start + self.offsets[index]
        if self.utf8:
            _char_len, pos = _utf8_len(self.data, pos)
            byte_len, pos = _utf8_len(self.data, pos)
            return self.data[pos : pos + byte_len].decode("utf-8"), pos, byte_len
        length = _u16(self.data, pos)
        if length & 0x8000:
            length = ((length & 0x7FFF) << 16) | _u16(self.data, pos + 2)
            pos += 4
        else:
            pos += 2
        return self.data[pos : pos + 2 * length].decode("utf-16-le"), pos, 2 * length


class ManifestInfo:
    """Where versionCode/versionName live inside a binary manifest."""

    def __init__(self) -> None:
        self.code_offset: int | None = None
        self.code_value = 0
        self.name_offset: int | None = None
        self.name_length = 0
        self.name_value = ""


def parse_manifest(data: bytes) -> tuple[StringPool, ManifestInfo]:
    """Locate the version attributes and confirm versionName is not shared."""
    if len(data) < 8 or _u16(data, 0) != RES_XML:
        raise ApkError("manifest is not a ResXML document")
    pool = StringPool(data, _u16(data, 2))
    code_idx = name_idx = None
    for i in range(pool.count):
        value, _off, _length = pool.get(i)
        if value == "versionCode" and code_idx is None:
            code_idx = i
        elif value == "versionName" and name_idx is None:
            name_idx = i
    if code_idx is None or name_idx is None:
        raise ApkError("manifest declares no versionCode/versionName attributes")

    info = ManifestInfo()
    # Every place a pool string index can appear, so we can prove the
    # versionName value string is referenced only by its own attribute.
    refs_by_index: dict[int, set[int]] = {}
    allowed_refs: set[int] = set()
    name_value_idx: int | None = None

    def note(index: int, offset: int) -> None:
        refs_by_index.setdefault(index, set()).add(offset)

    off = _u16(data, 2)
    while off + 8 <= len(data):
        chunk_type, header_size, size = struct.unpack_from("<HHI", data, off)
        if size < header_size or off + size > len(data):
            raise ApkError(f"bad chunk 0x{chunk_type:04x} at {off}")
        if chunk_type == RES_XML_START_ELEMENT:
            attr_start, attr_size, attr_count = struct.unpack_from("<HHH", data, off + 24)
            base = off + 16 + attr_start
            for a in range(attr_count):
                ao = base + a * attr_size
                attr_name = _u32(data, ao + 4)
                raw_idx = _u32(data, ao + 8)
                value_type = data[ao + 15]
                value_data = _u32(data, ao + 16)
                if attr_name == code_idx:
                    if value_type != TYPE_INT_DEC:
                        raise ApkError(f"versionCode has type 0x{value_type:02x}, not int")
                    info.code_offset = ao + 16
                    info.code_value = value_data
                elif attr_name == name_idx and name_value_idx is None:
                    if value_type != TYPE_STRING or raw_idx != value_data:
                        raise ApkError("versionName is not a plain shared string")
                    name_value_idx = value_data
                    info.name_value, info.name_offset, info.name_length = pool.get(value_data)
                    allowed_refs.update({ao + 8, ao + 16})
                if value_type == TYPE_STRING:
                    note(value_data, ao + 16)
                note(raw_idx, ao + 8)
        elif chunk_type in (RES_XML_START_NAMESPACE, RES_XML_END_NAMESPACE):
            note(_u32(data, off + 16), off + 16)
            note(_u32(data, off + 20), off + 20)
        elif chunk_type == RES_XML_END_ELEMENT:
            note(_u32(data, off + 20), off + 20)
        elif chunk_type == RES_XML_CDATA:
            note(_u32(data, off + 16), off + 16)
        off += size

    if info.code_offset is None or info.name_offset is None or name_value_idx is None:
        raise ApkError("version attributes not found on the <manifest> element")
    shared = refs_by_index.get(name_value_idx, set()) - allowed_refs
    if shared:
        raise ApkError(f"versionName value string is shared with {len(shared)} other field(s)")
    return pool, info


def fit_version_name(old_name: str, build_number: int) -> tuple[str, bool]:
    """Re-emit the trailing numeric component of `old_name` at its own width.

    Handles every scheme the builder has shipped: legacy `1.0.<n>`, the
    patch placeholder `1.0.0`, and the shared r-number form
    `1.0.0.<n zero-padded to 4>`. When `build_number` needs more digits than
    the base provides (the transition window while old bases are installed),
    the name is kept as-is and only versionCode moves.
    """
    parts = old_name.split(".")
    if len(parts) < 2 or not all(part.isdigit() for part in parts):
        return old_name, False
    suffix = str(build_number).zfill(len(parts[-1]))
    if len(suffix) > len(parts[-1]):
        return old_name, False
    return ".".join([*parts[:-1], suffix]), True


def patch_manifest(
    pool: StringPool, info: ManifestInfo, data: bytes, code: int, name: str | None
) -> bytes:
    """Return same-length manifest bytes with the version fields rewritten."""
    code_offset = info.code_offset
    name_offset = info.name_offset
    if code_offset is None or name_offset is None:
        raise ApkError("manifest version offsets were not resolved")
    new = bytearray(data)
    struct.pack_into("<I", new, code_offset, code)
    if name is not None and name != info.name_value:
        encoded = name.encode("utf-8" if pool.utf8 else "utf-16-le")
        if len(encoded) != info.name_length:
            raise ApkError(
                f"versionName {name!r} is {len(encoded)} bytes, base is {info.name_length}"
            )
        new[name_offset : name_offset + info.name_length] = encoded
    if len(new) != len(data):
        raise ApkError("manifest length changed")
    return bytes(new)


def _deflate(buf: bytes, level: int, mem: int, strategy: int, flush: int) -> bytes:
    compressor = zlib.compressobj(level, zlib.DEFLATED, -15, mem, strategy)
    return compressor.compress(buf) + compressor.flush(flush)


def craft_entry_payload(buf: bytes, old_csize: int, old_elen: int) -> tuple[bytes, int]:
    """Deflate `buf` into the entry's byte budget without moving its end.

    Returns (payload, new_local_extra_length). Payload plus extra field must
    keep their combined length (`old_csize + old_elen`), so any deflate output
    at or below that budget is valid: the extra field grows with zero padding
    to absorb the difference. The largest fitting output is chosen so the
    extra field stays as close to its original length as possible.
    """
    budget = old_csize + old_elen
    best: bytes | None = None
    for level, mem, strategy in DEFLATE_GRID:
        stream = _deflate(buf, level, mem, strategy, zlib.Z_FINISH)
        if len(stream) > budget or (best is not None and len(stream) <= len(best)):
            continue
        if zlib.decompress(stream, -15) != buf:
            raise ApkError("deflate round-trip mismatch")
        best = stream
    if best is None:
        raise ApkError(f"cannot deflate manifest into the {budget}-byte entry budget")
    return best, budget - len(best)


def _snapshot(zf: zipfile.ZipFile) -> dict[str, tuple[int, int, int, int, int]]:
    """CRC, sizes, offset and method of every entry except the manifest."""
    return {
        i.filename: (i.CRC, i.compress_size, i.file_size, i.header_offset, i.compress_type)
        for i in zf.infolist()
        if i.filename != MANIFEST_ENTRY
    }


def patch_apk(path: str, build_number: int) -> tuple[int, str, str, bool]:
    """Rewrite the manifest entry of `path` in place.

    Returns (old_code, old_name, new_name, name_changed).
    """
    with open(path, "rb") as handle:
        raw = bytearray(handle.read())
    with zipfile.ZipFile(io.BytesIO(bytes(raw))) as zf:
        if MANIFEST_ENTRY not in zf.namelist():
            raise ApkError(f"{MANIFEST_ENTRY} missing from {path}")
        entry = zf.getinfo(MANIFEST_ENTRY)
        snapshot = _snapshot(zf)
        old_manifest = zf.read(MANIFEST_ENTRY)

    header_offset = entry.header_offset
    sig, _ver, local_flags, method, _mtime, _mdate, _lcrc, _lcsize, _lusize, nlen, elen = (
        struct.unpack_from("<IHHHHHIIIHH", raw, header_offset)
    )
    if sig != 0x04034B50:
        raise ApkError("manifest local header signature mismatch")
    if local_flags & 0x08:
        raise ApkError("manifest uses a data descriptor; unsupported")
    if bytes(raw[header_offset + 30 : header_offset + 30 + nlen]) != MANIFEST_ENTRY.encode():
        raise ApkError("manifest local header name mismatch")
    old_csize = entry.compress_size
    if method == 0 and entry.file_size != old_csize:
        raise ApkError("stored manifest with mismatched sizes")
    data_start = header_offset + 30 + nlen + elen
    data_end = data_start + old_csize

    pool, info = parse_manifest(old_manifest)
    old_code, old_name = info.code_value, info.name_value
    if build_number <= old_code:
        raise ApkError(f"versionCode {build_number} is not greater than installed {old_code}")
    new_name, name_changed = fit_version_name(old_name, build_number)
    new_manifest = patch_manifest(
        pool, info, old_manifest, build_number, new_name if name_changed else None
    )

    if method == 0:
        payload, new_elen = new_manifest, elen
    else:
        payload, new_elen = craft_entry_payload(new_manifest, old_csize, elen)
    new_data_start = header_offset + 30 + nlen + new_elen
    if new_data_start + len(payload) != data_end:
        raise ApkError("manifest payload would not end at the original offset")

    new_crc = zlib.crc32(new_manifest) & 0xFFFFFFFF
    extra = bytes(raw[header_offset + 30 + nlen : data_start])
    delta = new_elen - elen
    new_extra = extra + b"\x00" * delta if delta >= 0 else extra[:new_elen]
    out = bytearray()
    out += raw[: header_offset + 14]
    out += struct.pack("<I", new_crc)
    # Local csize tracks the (possibly re-sized) payload; usize is unchanged
    # because the patched manifest keeps its exact length.
    out += struct.pack("<II", len(payload), len(new_manifest))
    out += struct.pack("<HH", nlen, new_elen)
    out += raw[header_offset + 30 : header_offset + 30 + nlen]
    out += new_extra
    out += payload
    out += raw[data_end:]
    if len(out) != len(raw):
        raise ApkError("patched APK changed size")

    # Central directory sits past data_end at identical offsets; only the
    # manifest's CRC field there needs updating.
    eocd = raw.rfind(b"PK\x05\x06")
    if eocd < 0:
        raise ApkError("zip end-of-central-directory not found")
    pos = _u32(raw, eocd + 16)
    patched_cd = False
    while pos + 46 <= len(raw) and _u32(raw, pos) == 0x02014B50:
        cd_nlen = _u16(raw, pos + 28)
        if bytes(raw[pos + 46 : pos + 46 + cd_nlen]) == MANIFEST_ENTRY.encode():
            out[pos + 16 : pos + 28] = struct.pack(
                "<III", new_crc, len(payload), len(new_manifest)
            )
            patched_cd = True
            break
        pos += 46 + cd_nlen + _u16(raw, pos + 30) + _u16(raw, pos + 32)
    if not patched_cd:
        raise ApkError("manifest central-directory record not found")

    # Verify in memory before a single byte reaches disk.
    with zipfile.ZipFile(io.BytesIO(bytes(out))) as zf:
        if zf.testzip() is not None:
            raise ApkError("patched APK fails CRC checks")
        check = parse_manifest(zf.read(MANIFEST_ENTRY))[1]
        if check.code_value != build_number:
            raise ApkError(f"re-read versionCode is {check.code_value}, want {build_number}")
        want_name = new_name if name_changed else old_name
        if check.name_value != want_name:
            raise ApkError(f"re-read versionName is {check.name_value!r}, want {want_name!r}")
        if _snapshot(zf) != snapshot:
            raise ApkError("another zip entry changed while patching the manifest")

    with open(path, "wb") as handle:
        handle.write(out)
    return old_code, old_name, new_name, name_changed


def show(path: str) -> tuple[int, str]:
    try:
        with zipfile.ZipFile(path) as zf:
            data = zf.read(MANIFEST_ENTRY)
    except (KeyError, zipfile.BadZipFile) as error:
        raise ApkError(f"cannot read {MANIFEST_ENTRY} from {path}: {error}") from error
    info = parse_manifest(data)[1]
    return info.code_value, info.name_value


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    bump = sub.add_parser("bump", help="rewrite versionCode/versionName in place")
    bump.add_argument("apk")
    bump.add_argument("build_number", type=int)
    show_parser = sub.add_parser("show", help="print the current version fields")
    show_parser.add_argument("apk")
    args = parser.parse_args(argv)

    try:
        if args.command == "show":
            code, name = show(args.apk)
            print(f"version_code={code}")
            print(f"version_name={name}")
            return 0
        old_code, old_name, new_name, name_changed = patch_apk(args.apk, args.build_number)
        print(f"version_code: {old_code} -> {args.build_number}")
        if name_changed:
            print(f"version_name: {old_name} -> {new_name}")
        else:
            print(f"version_name: kept {old_name!r} (r{args.build_number} does not fit its width)")
        print(f"verified: {MANIFEST_ENTRY} span preserved; all other entries unchanged")
        return 0
    except (ApkError, OSError, zipfile.BadZipFile) as error:
        print(f"set_apk_version: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
