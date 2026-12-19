"""Write a reproducible extension ZIP from the verified distribution file list."""

from __future__ import annotations

import io
import sys
import zipfile
from pathlib import Path


def build_archive(root: Path, files: list[str]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name in sorted(files):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            # Stored entries avoid compressor-version differences across platforms.
            info.compress_type = zipfile.ZIP_STORED
            archive.writestr(info, (root / name).read_bytes())
    return buffer.getvalue()


def main() -> None:
    root, target = map(Path, sys.argv[1:3])
    files = sorted(sys.argv[3:])
    if not files or len(files) != len(set(files)):
        raise ValueError("expected a nonempty, unique distribution file list")
    data = build_archive(root, files)
    if data != build_archive(root, list(reversed(files))):
        raise ValueError("distribution ZIP is not reproducible")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if archive.namelist() != files or archive.testzip() is not None:
            raise ValueError("distribution ZIP failed integrity verification")
    target.write_bytes(data)


if __name__ == "__main__":
    main()
