"""Reproducible desktop build and release-asset verification."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

import brand
import regression

ROOT = Path(__file__).resolve().parent.parent
VERSION = (ROOT / "VERSION").read_text(encoding="ascii").strip()
SEMVER = re.compile(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)"
                    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?", re.ASCII)
PLATFORMS = ("macos-arm64", "windows-x64")
MAX_ZIP = 300 * 1024**2

def run(*args, cwd=ROOT, env=None):
    subprocess.run(args, cwd=cwd, env=env, check=True)

def capture(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()

def meta(tag=None):
    match = SEMVER.fullmatch(VERSION)
    if not match or (match[1] and any(p.isnumeric() and len(p) > 1 and p[0] == "0"
                                   for p in match[1].split("."))):
        raise ValueError("VERSION must be a canonical SemVer without build metadata")
    if tag is not None and tag != f"v{VERSION}":
        raise ValueError(f"tag {tag!r} does not match VERSION {VERSION}")
    print(VERSION)

def prepare(check):
    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if not npm:
        raise RuntimeError("npm is required to build CoDesk")
    for directory in ("sidecar", "frontend"):
        args = ["ci", "--no-audit", "--no-fund"]
        if directory == "sidecar":
            args += ["--omit=dev", "--ignore-scripts", "--no-bin-links"]
        run(npm, *args, cwd=ROOT / directory)
    (ROOT / "frontend/dist").mkdir(exist_ok=True)
    placeholder = ROOT / "frontend/dist/.gitkeep"
    placeholder.touch()
    version = capture("go", "list", "-m", "-f", "{{.Version}}", "github.com/wailsapp/wails/v3")
    wails = ROOT / "bin" / ("wails3.exe" if os.name == "nt" else "wails3")
    if not wails.exists() or subprocess.run(
            [wails, "version"], cwd=ROOT, text=True, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, check=True).stdout.strip() != version:
        run("go", "install", f"github.com/wailsapp/wails/v3/cmd/wails3@{version}",
            env={**os.environ, "GOBIN": str(wails.parent)})
    if check:
        brand.check_exports(wails)
    run(wails, "generate", "bindings", "-ts", "-i", "-d", "frontend/bindings")
    for binding in (ROOT / "frontend/bindings").rglob("*.ts"):
        content = binding.read_bytes().replace(b"\r\n", b"\n")
        binding.write_bytes(content.rstrip() + b"\n")
    if check:
        for script in ("lint", "typecheck"):
            run(npm, "run", script, cwd=ROOT / "frontend")
        with tempfile.TemporaryDirectory() as tmp:
            report = Path(tmp).resolve() / "vitest.json"
            run(npm, "run", "test", "--", "--reporter=default", "--reporter=json",
                f"--outputFile.json={report}", cwd=ROOT / "frontend")
            files, cases = regression.vitest(report)
            print(f"L1 Vitest {files} files {cases} passed")
    run(npm, "run", "build", cwd=ROOT / "frontend")
    placeholder.touch()
    if check:
        regression.service()
        regression.browsers()
    return wails

def package_tests(platform):
    # Windows workspace tests reached 559s on a passing runner and hit Go's
    # 600s per-binary default on another. Keep half the 30m job for other steps.
    timeout = ["-timeout=15m"] if platform == "windows-x64" else []
    run("go", "test", "-parallel=4", "-count=1", "-v", *timeout, ".", "./internal/...")

def check():
    regression.inventory()
    # Both package targets consume these same checked-in exports.
    run(sys.executable, "-m", "unittest", "discover", "-s", "scripts")
    run(sys.executable, "scripts/check_document_policy.py")
    run("go", "test", "-count=1", "./scripts/check-cleanup")
    run("go", "run", "./scripts/check-cleanup")
    prepare(True)
    # Bound concurrent SQLite/Pi fixtures on large hosts. The package timeout
    # covers the whole race suite, including sidecar startup for each fixture.
    run("go", "test", "-parallel=4", "-race", "-timeout=25m", "./...")
    run("git", "diff", "--exit-code", "--", "frontend/bindings")
    if capture("git", "ls-files", "--others", "--exclude-standard", "frontend/bindings"):
        raise ValueError("generated bindings include untracked files")

def layout(platform):
    if platform == "macos-arm64":
        return ("CoDesk.app", "Contents/MacOS/CoDesk", "Contents/Resources")
    if platform == "windows-x64":
        return ("CoDesk", "CoDesk.exe", "")
    raise ValueError(f"unsupported platform {platform}")

def asset_name(platform):
    return f"CoDesk-{VERSION}-{platform}.zip"

def package(platform):
    meta()
    native = capture("go", "env", "GOHOSTOS", "GOHOSTARCH").splitlines()
    if native != (["darwin", "arm64"] if platform == "macos-arm64" else ["windows", "amd64"]):
        raise ValueError(f"{platform} must be packaged on its native runner, got {native}")
    wails = prepare(False)
    package_tests(platform)
    out = ROOT / "dist"
    out.mkdir(exist_ok=True)
    outer, executable, resources = layout(platform)
    with tempfile.TemporaryDirectory(prefix="codesk-package-") as staging:
        staging = Path(staging)
        base = staging / outer
        exe = base / executable
        exe.parent.mkdir(parents=True)
        resource_dir = base / resources
        resource_dir.mkdir(parents=True, exist_ok=True)
        sidecar = resource_dir / "sidecar"
        sidecar.mkdir()
        for name in ("host.mjs", "model.mjs", "package.json", "package-lock.json"):
            shutil.copy2(ROOT / "sidecar" / name, sidecar)
        shutil.copytree(ROOT / "sidecar/node_modules", sidecar / "node_modules")
        (resource_dir / "portable.json").write_text(json.dumps({
            "app": "CoDesk", "platform": platform, "version": VERSION,
        }), encoding="utf-8")
        ldflags = "-s -w"
        if platform == "windows-x64":
            ldflags += " -H=windowsgui"
        build = ["go", "build", "-trimpath", "-tags", "production", "-ldflags", ldflags, "-o", exe, "."]
        if platform == "windows-x64":
            syso = ROOT / "codesk_windows_amd64.syso"
            syso.touch(exist_ok=False)
            try:
                brand.windows_resources(syso)
                run(*build)
            finally:
                syso.unlink()
        else:
            run(*build)
        if platform == "macos-arm64":
            shutil.copy2(brand.ICNS, resource_dir / brand.ICNS.name)
            with (base / "Contents/Info.plist").open("wb") as file:
                plistlib.dump({
                    "CFBundleIconFile": brand.ICNS.name,
                    "CFBundleName": "CoDesk", "CFBundleDisplayName": "CoDesk",
                    "CFBundleExecutable": "CoDesk", "CFBundleIdentifier": "com.iiishop.codesk",
                    "CFBundlePackageType": "APPL", "LSMinimumSystemVersion": "13.0",
                    "CFBundleVersion": VERSION.split("-")[0],
                    "CFBundleShortVersionString": VERSION.split("-")[0],
                    "NSHighResolutionCapable": True,
                }, file)
            run("codesign", "--force", "--sign", "-", base)
            run("codesign", "--verify", "--deep", "--strict", "--verbose=2", base)
        else:
            run(wails, "generate", "webview2bootstrapper", "-dir", base)
        archive = out / asset_name(platform)
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as bundle:
            for file in sorted(base.rglob("*")):
                if file.is_symlink():
                    raise ValueError(f"unexpected symbolic link in portable payload: {file}")
                if file.is_file():
                    bundle.write(file, file.relative_to(staging).as_posix())
        validate_zip(archive, platform)
        with tempfile.TemporaryDirectory(prefix="codesk-extracted-") as scratch:
            extracted = Path(scratch) / "payload"
            run("go", "run", "./scripts/extract-zip", archive, extracted)
            if platform == "macos-arm64":
                run("codesign", "--verify", "--deep", "--strict", Path(extracted) / outer)
            smoke_exe = Path(extracted) / outer / executable
            # Exercise the extracted executable through the real sandbox launcher.
            run("go", "test", "-count=1", "-v", "-run=^TestMarkdownWorker$", "./internal/extract",
                env={**os.environ, "CODESK_TEST_PACKAGED_WORKER": str(smoke_exe)})
            # GitHub Windows runners can lack an interactive desktop for WebView2.
            if os.environ.get("CODESK_PACKAGE_UI_SMOKE") == "1":
                run(smoke_exe, "--smoke-ui")

def validate_zip(file, platform):
    size = file.stat().st_size
    if not 1 * 1024**2 <= size <= MAX_ZIP:
        raise ValueError(f"size gate rejected {file.name}: {size} bytes")
    outer, executable, resources = layout(platform)
    resources = f"{outer}/{resources}/".replace("//", "/")
    with zipfile.ZipFile(file) as archive:
        if len(set(archive.namelist())) != len(archive.namelist()):
            raise ValueError("duplicate ZIP entry")
        bad = archive.testzip()
        if bad:
            raise ValueError(f"corrupt ZIP entry {bad}")
        required = [f"{outer}/{executable}", resources + "portable.json", resources + "sidecar/host.mjs",
                    resources + "sidecar/model.mjs", resources + "sidecar/package-lock.json",
                    resources + "sidecar/node_modules/@earendil-works/pi-coding-agent/package.json"]
        if platform == "windows-x64":
            brand.verify_windows(archive.read(f"{outer}/{executable}"))
            required.append(f"{outer}/MicrosoftEdgeWebview2Setup.exe")
        else:
            brand.verify_mac(archive.read(f"{outer}/Contents/Info.plist"),
                             archive.read(resources + brand.ICNS.name))
            required += [f"{outer}/Contents/Info.plist", f"{outer}/Contents/_CodeSignature/CodeResources"]
        if any(archive.getinfo(name).file_size == 0 for name in required):
            raise ValueError("empty required ZIP member")
        if any(Path(name).name.lower() in {"node", "node.exe"} for name in archive.namelist()):
            raise ValueError("portable archive contains a Node binary")
    print(f"size gate PASS {file.name} ({size} bytes, allowed 1048576 to {MAX_ZIP})")

def checksums(directory, verify):
    expected = {asset_name(platform) for platform in PLATFORMS} | ({"SHA256SUMS"} if verify else set())
    if {entry.name for entry in directory.iterdir()} != expected:
        raise ValueError(f"unexpected assets in {directory}")
    lines = []
    for platform in PLATFORMS:
        path = directory / asset_name(platform)
        validate_zip(path, platform)
        with path.open("rb") as file:
            digest = hashlib.file_digest(file, "sha256").hexdigest()
        lines.append(f"{digest}  {path.name}\n")
    output = "".join(lines).encode("ascii")
    manifest = directory / "SHA256SUMS"
    if verify:
        if manifest.read_bytes() != output:
            raise ValueError("re-downloaded assets differ from SHA256SUMS")
    else:
        manifest.write_bytes(output)
    print(output.decode("ascii"), end="")

def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check")
    commands.add_parser("meta").add_argument("--tag")
    commands.add_parser("package").add_argument("platform", choices=PLATFORMS)
    checksum = commands.add_parser("checksums")
    checksum.add_argument("directory", type=Path)
    checksum.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    if args.command == "check":
        check()
    elif args.command == "meta":
        meta(args.tag)
    elif args.command == "package":
        package(args.platform)
    else:
        checksums(args.directory, args.verify)

if __name__ == "__main__":
    main()
