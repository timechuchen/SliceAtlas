"""Build a self-contained macOS app and a ZIP for sharing."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import Request, urlopen
from zipfile import ZipFile


MACOS = Path(__file__).resolve().parent
PROJECT = MACOS.parent
ARCHITECTURES = ("arm64", "x86_64")
PYTHON = "python3.12"
APP_NAME = "Slice Atlas.app"
ARCHIVE_NAME = "SliceAtlas-macOS-universal.zip"
SIGN = ("codesign", "--force", "--sign", "-", "--timestamp=none")


def run(*arguments, quiet=False):
    result = subprocess.run(arguments, capture_output=quiet, text=True)
    if result.returncode:
        if result.stderr:
            print(result.stderr, file=sys.stderr, end="")
        result.check_returncode()


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fetch(cache, name, entry):
    file = cache / name
    if file.is_file() and digest(file) == entry["sha256"]:
        return file
    with TemporaryDirectory(dir=cache) as stage:
        downloaded = Path(stage) / name
        request = Request(entry["url"], headers={"User-Agent": "SliceAtlas Build"})
        with urlopen(request, timeout=60) as response, downloaded.open("wb") as out:
            shutil.copyfileobj(response, out)
        if digest(downloaded) != entry["sha256"]:
            raise ValueError(f"SHA-256 mismatch: {name}")
        downloaded.replace(file)
    return file


def install_runtime(resources, downloads, arch):
    with TemporaryDirectory() as stage:
        with tarfile.open(downloads[f"python-{arch}.tar.gz"]) as runtime:
            runtime.extractall(stage, filter="data")
        prefix = resources / f"runtime-{arch}"
        shutil.move(Path(stage) / "python", prefix)

    stdlib = prefix / "lib" / PYTHON
    site_packages = stdlib / "site-packages"
    for path in (prefix / "include", prefix / "share" / "man", prefix / "lib" / "pkgconfig",
                 stdlib / "ensurepip", stdlib / "idlelib", *stdlib.glob("config-*-darwin"),
                 *site_packages.glob("pip*")):
        if path.is_dir():
            shutil.rmtree(path)
    for script in (prefix / "bin").iterdir():
        if script.name not in {"python", "python3", PYTHON}:
            script.unlink()
    with ZipFile(downloads[f"numpy-{arch}.whl"]) as numpy:
        numpy.extractall(site_packages)

    interpreter = prefix / "bin" / PYTHON
    extensions = [file for file in prefix.rglob("*") if not file.is_symlink() and file.is_file()
                  and file.suffix in {".so", ".dylib"}]
    run(*SIGN, interpreter, *sorted(extensions), quiet=True)


def build(dest, downloads):
    with TemporaryDirectory(dir=dest, prefix=".slice-atlas-") as stage:
        stage = Path(stage)
        contents = stage / "package" / APP_NAME / "Contents"
        resources = contents / "Resources"
        binary = contents / "MacOS" / "SliceAtlas"
        resources.mkdir(parents=True)
        binary.parent.mkdir()
        shutil.copy2(MACOS / "Info.plist", contents)
        shutil.copy2(MACOS / "SliceAtlas.icns", resources)
        for name in ("app.py", "figures.py", "mesh.py", "surface.py", "A1.fbx"):
            shutil.copy2(PROJECT / name, resources)
        (resources / "web").mkdir()
        for name in ("index.html", "style.css", "orbit.js", "textures.js", "workbench.js"):
            shutil.copy2(PROJECT / "web" / name, resources / "web")
        for arch in ARCHITECTURES:
            print(f"Packing {arch} runtime…", flush=True)
            install_runtime(resources, downloads, arch)
        run("xcrun", "clang", "-fobjc-arc", "-O2", "-mmacosx-version-min=13.0",
            "-arch", "arm64", "-arch", "x86_64", "-framework", "AppKit", "-framework", "WebKit",
            "-framework", "UniformTypeIdentifiers", MACOS / "SliceAtlas.m", "-o", binary)
        app = contents.parent
        run(*SIGN, app, quiet=True)
        run("codesign", "--verify", "--deep", "--strict", app)
        shutil.copy2(MACOS / "使用说明.txt", app.parent / "ReadMe.txt")
        archive = stage / ARCHIVE_NAME
        run("ditto", "-c", "-k", "--norsrc", app.parent, archive)
        app.rename(dest / APP_NAME)
        archive.rename(dest / ARCHIVE_NAME)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=PROJECT / "dist")
    parser.add_argument("--download-cache", type=Path, help="Reuse runtime archives after verifying their SHA-256")
    args = parser.parse_args()
    if sys.platform != "darwin" or sys.version_info < (3, 12):
        parser.error("Building requires macOS and Python 3.12 or newer.")
    dest = args.output.resolve()
    dest.mkdir(parents=True, exist_ok=True)
    if any((dest / name).exists() for name in (APP_NAME, ARCHIVE_NAME)):
        parser.error("Choose an output directory without a previous Slice Atlas build.")
    entries = json.loads((MACOS / "runtime-lock.json").read_text())
    with TemporaryDirectory() as stage:
        cache = args.download_cache or Path(stage)
        cache.mkdir(parents=True, exist_ok=True)
        with ThreadPoolExecutor(max_workers=len(entries)) as pool:
            jobs = {name: pool.submit(fetch, cache, name, entry) for name, entry in entries.items()}
            downloads = {name: job.result() for name, job in jobs.items()}
        build(dest, downloads)
    print(dest / ARCHIVE_NAME)


if __name__ == "__main__":
    main()
