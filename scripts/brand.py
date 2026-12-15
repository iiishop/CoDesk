"""CoDesk native artwork. Wails uses Windows icon group 3."""
from pathlib import Path
import plistlib
import struct
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
ICO = ROOT / "brand/codesk.ico"
ICNS = ROOT / "brand/codesk.icns"
SIZES = (256, 128, 64, 48, 40, 32, 24, 20, 16)


def frames(ico):
    if struct.unpack_from("<HHH", ico) != (0, 1, len(SIZES)):
        raise ValueError("unexpected ICO directory")
    for index, size in enumerate(SIZES):
        entry = 6 + 16 * index
        length, offset = struct.unpack_from("<II", ico, entry + 8)
        png = ico[offset:offset + length]
        if (len(png) != length or png[:8] != b"\x89PNG\r\n\x1a\n" or
                struct.unpack_from(">II", png, 16) != (size, size)):
            raise ValueError(f"invalid {size}px icon")
        yield size, png


def check_exports(wails):
    with tempfile.TemporaryDirectory() as directory:
        ico, icns = Path(directory) / ICO.name, Path(directory) / ICNS.name
        subprocess.run([wails, "generate", "icons", "-input", ROOT / "brand/codesk.png",
                        "-windowsfilename", ico, "-macfilename", icns,
                        "-sizes", ",".join(map(str, SIZES))], check=True)
        for target, expected in (
            (ICO, ico.read_bytes()), (ICNS, icns.read_bytes()),
            (ROOT / "internal/desktop/tray.png", dict(frames(ico.read_bytes()))[32]),
        ):
            if target.read_bytes() != expected:
                raise ValueError(f"stale native artwork: {target}")


def windows_resources(output, compiler="windres"):
    subprocess.run([compiler, "-F", "pe-x86-64", "-J", "rc", "-O", "coff", "-o", output],
                   cwd=ICO.parent, input=b'3 ICON "codesk.ico"\n', check=True)


def verify_windows(exe):
    # Follow PE32+ resource directories. Searching the whole EXE would also
    # match PNGs embedded by Go for the tray or WebView.
    pe = struct.unpack_from("<I", exe, 60)[0]
    if exe[pe:pe + 6] != b"PE\0\0\x64\x86":
        raise ValueError("expected x64 PE")
    count, header = struct.unpack_from("<H12xH", exe, pe + 6)
    resource = struct.unpack_from("<I", exe, pe + 24 + 112 + 16)[0]
    for i in range(count):
        section = pe + 24 + header + i * 40
        rva, length, start = struct.unpack_from("<III", exe, section + 12)
        if rva <= resource < rva + length:
            base = start + resource - rva
            break
    else:
        raise ValueError("missing PE resources")

    def entries(offset):
        directory = base + (offset & 0x7fffffff)
        n = sum(struct.unpack_from("<HH", exe, directory + 12))
        return dict(struct.iter_unpack("<II", exe[directory + 16:directory + 16 + n * 8]))

    def payload(offset):
        [leaf] = entries(offset).values()
        address, size = struct.unpack_from("<II", exe, base + leaf)
        pos = base + address - resource
        return exe[pos:pos + size]

    types = entries(0)
    groups, icons = entries(types[14]), entries(types[3])
    if set(groups) != {3} or len(icons) != len(SIZES):
        raise ValueError("unexpected PE icon groups or count")
    group = payload(groups[3])
    ico = ICO.read_bytes()
    if group[:6] != ico[:6]:
        raise ValueError("wrong group header")
    for index, (size, png) in enumerate(frames(ico)):
        entry = 6 + index * 14
        icon_id = struct.unpack_from("<H", group, entry + 12)[0]
        source = 6 + index * 16
        if group[entry:entry + 12] != ico[source:source + 12] or payload(icons[icon_id]) != png:
            raise ValueError(f"wrong PE icon at {size}px")


def verify_mac(plist, icon):
    if plistlib.loads(plist).get("CFBundleIconFile") != ICNS.name or icon != ICNS.read_bytes():
        raise ValueError("wrong macOS bundle icon")
