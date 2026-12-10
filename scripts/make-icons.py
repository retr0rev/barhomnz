"""
Generate the Barhomnz app icon without any image library.

Writes:
  src-tauri/icons/32x32.png
  src-tauri/icons/128x128.png
  src-tauri/icons/128x128@2x.png
  src-tauri/icons/icon.png      (512x512)
  src-tauri/icons/icon.ico      (PNG-embedded ICO, 256px)

The mark is the brand indigo (#4F46E5) tile with a white "B" monogram
drawn from a 16x16 bitmap and scaled with nearest-neighbour, so it stays
crisp at 32px. Pure stdlib: zlib for compression, struct for headers.
"""
import os
import struct
import zlib

INDIGO = (0x4F, 0x46, 0xE5, 255)
WHITE = (0xFF, 0xFF, 0xFF, 255)

# 16x16 "B" glyph, 1 = ink.
GLYPH = [
    "0000000000000000",
    "0001111111100000",
    "0001111111110000",
    "0001100000011000",
    "0001100000011000",
    "0001100000011000",
    "0001111111100000",
    "0001111111110000",
    "0001100000011000",
    "0001100000011000",
    "0001100000011000",
    "0001100000011000",
    "0001111111110000",
    "0001111111100000",
    "0000000000000000",
    "0000000000000000",
]


def build_pixels(size: int):
    """RGBA rows for a `size` square: indigo tile + centred white glyph."""
    scale = size // 16
    margin = (size - 16 * scale) // 2
    rows = []
    for y in range(size):
        row = bytearray()
        gy = (y - margin) // scale if scale else 0
        for x in range(size):
            gx = (x - margin) // scale if scale else 0
            inside = (
                0 <= gy < 16
                and 0 <= gx < 16
                and scale > 0
                and GLYPH[gy][gx] == "1"
            )
            row.extend(WHITE if inside else INDIGO)
        rows.append(bytes(row))
    return rows


def write_png(path: str, size: int):
    raw = b"".join(b"\x00" + row for row in build_pixels(size))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as handle:
        handle.write(png)
    return png


def write_ico(path: str, png_bytes: bytes, size: int = 256):
    """Single-image ICO with an embedded PNG (Vista+ format)."""
    header = struct.pack("<HHH", 0, 1, 1)  # reserved, type=icon, count
    entry = struct.pack(
        "<BBBBHHII",
        size if size < 256 else 0,  # width (0 means 256)
        size if size < 256 else 0,  # height
        0,  # palette colours
        0,  # reserved
        1,  # colour planes
        32,  # bits per pixel
        len(png_bytes),
        header.__len__() + 16,  # offset to image data
    )
    with open(path, "wb") as handle:
        handle.write(header + entry + png_bytes)


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    icons_dir = os.path.join(here, "..", "src-tauri", "icons")
    os.makedirs(icons_dir, exist_ok=True)

    for name, size in [
        ("32x32.png", 32),
        ("128x128.png", 128),
        ("128x128@2x.png", 256),
        ("icon.png", 512),
    ]:
        write_png(os.path.join(icons_dir, name), size)
        print(f"  wrote {name} ({size}x{size})")

    png256 = write_png(os.path.join(icons_dir, "_256.png"), 256)
    write_ico(os.path.join(icons_dir, "icon.ico"), png256, 256)
    os.remove(os.path.join(icons_dir, "_256.png"))
    print("  wrote icon.ico (256x256)")


if __name__ == "__main__":
    main()
