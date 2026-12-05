#!/usr/bin/env python3
"""Build a native Linux x64 Electron archive from the pinned release and STILL app."""

import argparse
import gzip
import hashlib
import os
from pathlib import Path, PurePosixPath
import stat
import tarfile
import tempfile
import zipfile


ELECTRON_SHA256 = "9dafab2c57ce209f8f716f8f3e4fddd8ffe0820e2455bfbbfc00b0fc13e03a3b"
ARCHIVE_ROOT = PurePosixPath("Still-GStreamer")
LINUX_EXCLUDED_MAIN_FILES = frozenset({
    "backend.js",
    "backend-bootstrap.js",
    "backend-job.js",
    "cue-inspector.js",
    "cue-playback-guard.js",
    "cue-read-lease.js",
    "dac-authorization.js",
    "dac-authorization-store.js",
    "existing-context-scope.js",
    "foobar.js",
    "foobar-handoff.js",
    "foobar-output-connection.js",
    "foobar-session.js",
    "output-release-evidence.js",
    "owned-output-handoff.js",
    "player-spectrum.js",
    "public-installation.js",
    "spectrum-client.js",
})


def sha256(filename):
    digest = hashlib.sha256()
    with filename.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def portable_name(value):
    name = PurePosixPath(value)
    if name.is_absolute() or ".." in name.parts or "\\" in value:
        raise ValueError("Unexpected path in Electron release")
    return name


def add_electron(archive, filename):
    with zipfile.ZipFile(filename) as runtime:
        names = {item.filename for item in runtime.infolist()}
        if not {"electron", "chrome-sandbox", "libffmpeg.so"}.issubset(names):
            raise ValueError("The input is missing required Linux Electron files")
        for item in runtime.infolist():
            name = portable_name(item.filename)
            if name == PurePosixPath("resources/default_app.asar"):
                continue
            mode = item.external_attr >> 16
            relative = PurePosixPath("Still") if name == PurePosixPath("electron") else name
            member = tarfile.TarInfo(str(ARCHIVE_ROOT / relative))
            if item.is_dir():
                member.type = tarfile.DIRTYPE
                member.mode = 0o755
                archive.addfile(member)
            elif stat.S_ISLNK(mode):
                member.type = tarfile.SYMTYPE
                member.mode = 0o777
                member.linkname = str(portable_name(runtime.read(item).decode("utf-8")))
                archive.addfile(member)
            else:
                member.mode = (mode & 0o777) or 0o644
                if name in {PurePosixPath("electron"), PurePosixPath("chrome-sandbox"), PurePosixPath("chrome_crashpad_handler")}:
                    member.mode |= 0o111
                member.size = item.file_size
                with runtime.open(item) as source:
                    archive.addfile(member, source)


def add_file(archive, filename, relative, mode=0o644):
    if not filename.is_file() or filename.is_symlink():
        raise ValueError("Missing or linked application file: {}".format(filename))
    member = tarfile.TarInfo(str(ARCHIVE_ROOT / relative))
    member.mode = mode
    member.size = filename.stat().st_size
    with filename.open("rb") as source:
        archive.addfile(member, source)


def add_app(archive, app, helper_override=None):
    root = PurePosixPath("resources/app")
    files = [Path("package.json"), Path("package-lock.json"), Path("docs/gstreamer-playback.md"),
             Path("scripts/build-gstreamer-linux.sh")]
    for folder in ("src", "node_modules"):
        files.extend(
            item.relative_to(app)
            for item in (app / folder).rglob("*")
            if item.is_file()
            and not item.is_symlink()
            and not (item.parent == app / "src" / "main" and item.name in LINUX_EXCLUDED_MAIN_FILES)
        )
    native = app / "native/gstreamer"
    files.extend(item.relative_to(app) for item in native.iterdir() if item.suffix in {".c", ".h", ".mjs"})
    binary = Path("native/gstreamer/bin/linux-x64/still-gstreamer")
    helper_path = helper_override if helper_override is not None else app / binary
    with helper_path.open("rb") as helper:
        header = helper.read(20)
    if len(header) != 20 or header[:6] != b"\x7fELF\x02\x01" or header[18:20] != b"\x3e\x00":
        raise ValueError("The GStreamer helper must be a Linux x86-64 ELF")
    for item in sorted(files):
        if item.suffix.lower() in {".dll", ".exe", ".node"}:
            raise ValueError("An unexpected platform-specific module is in the Linux app: {}".format(item))
        add_file(archive, app / item, root / PurePosixPath(item.as_posix()), 0o755 if item.suffix == ".sh" else 0o644)
    add_file(archive, helper_path, root / PurePosixPath(binary.as_posix()), 0o755)
    add_file(archive, app / "docs/gstreamer-playback.md", PurePosixPath("START-HERE.md"))


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--electron-zip", required=True, type=Path)
    cli.add_argument("--output", required=True, type=Path)
    cli.add_argument("--helper", type=Path, help="Use a separately built Linux playback helper when staging the archive")
    args = cli.parse_args()
    if sha256(args.electron_zip) != ELECTRON_SHA256:
        cli.error("Electron release SHA-256 does not match v45.1.0 linux-x64")
    destination = args.output.resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    app = Path(__file__).resolve().parents[1]
    staging = None
    try:
        with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".still-linux-", delete=False) as work:
            staging = Path(work.name)
            with gzip.GzipFile(filename="", mode="wb", fileobj=work, compresslevel=6, mtime=0) as compressed:
                with tarfile.open(mode="w|", fileobj=compressed, format=tarfile.PAX_FORMAT) as archive:
                    add_electron(archive, args.electron_zip)
                    add_app(archive, app, args.helper)
        os.replace(staging, destination)
    finally:
        if staging is not None and staging.exists():
            staging.unlink()
    print("{}  {}".format(sha256(destination), destination))


if __name__ == "__main__":
    main()
