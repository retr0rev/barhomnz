"""
Generate the Barhomnz app icon set from the approved «الرفوف» mark.

Requires Pillow (`pip install pillow`). The 512-unit master is drawn at 2x
(1024 px) and downsampled with Lanczos.

Writes:
  src-tauri/icons/32x32.png
  src-tauri/icons/128x128.png
  src-tauri/icons/128x128@2x.png
  src-tauri/icons/icon.png      (512x512)
  src-tauri/icons/icon.ico      (multi-size: 16, 32, 48, 64, 128, 256)
"""
import os
from PIL import Image, ImageDraw

BASE = 512
S = 2  # master scale: 512 viewBox -> 1024 px
TOP = (0x58, 0x50, 0xEC)
BOTTOM = (0x3F, 0x38, 0xC9)
WHITE = (255, 255, 255, 255)
AMBER = (0xF5, 0x9E, 0x0B, 255)


def px(value: float) -> int:
    return round(value * S)


def rect(draw: ImageDraw.ImageDraw, x, y, w, h, r, fill):
    draw.rounded_rectangle(
        (px(x), px(y), px(x + w) - 1, px(y + h) - 1),
        radius=px(r),
        fill=fill,
    )


def diagonal_gradient(size: int) -> Image.Image:
    span = size - 1
    pixels = []
    for y in range(size):
        ty = y / span
        for x in range(size):
            t = (x / span + ty) / 2
            pixels.append(
                (
                    round(TOP[0] + (BOTTOM[0] - TOP[0]) * t),
                    round(TOP[1] + (BOTTOM[1] - TOP[1]) * t),
                    round(TOP[2] + (BOTTOM[2] - TOP[2]) * t),
                )
            )
    image = Image.new("RGB", (size, size))
    image.putdata(pixels)
    return image


def make_master() -> Image.Image:
    size = BASE * S
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))

    # Rounded tile filled with the diagonal indigo gradient.
    tile_mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(tile_mask).rounded_rectangle(
        (0, 0, size - 1, size - 1), radius=px(118), fill=255
    )
    img.paste(diagonal_gradient(size), (0, 0), tile_mask)

    # Subtle inner highlight following the tile edge.
    highlight = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(highlight).rounded_rectangle(
        (px(2), px(2), size - px(2) - 1, size - px(2) - 1),
        radius=px(116),
        outline=(255, 255, 255, 36),
        width=px(4),
    )
    img = Image.alpha_composite(img, highlight)

    # White «B» built from a spine and two stacked shelves.
    mark_mask = Image.new("L", (size, size), 0)
    md = ImageDraw.Draw(mark_mask)
    rect(md, 126, 118, 64, 276, 32, 255)
    rect(md, 158, 118, 196, 118, 46, 255)
    rect(md, 158, 260, 236, 134, 50, 255)
    rect(md, 196, 306, 140, 42, 21, 0)
    white = Image.new("RGBA", (size, size), WHITE)
    img.paste(white, (0, 0), mark_mask)

    # Amber shelf slot: the price tag accent.
    rect(ImageDraw.Draw(img), 196, 162, 104, 30, 15, AMBER)
    return img


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    icons_dir = os.path.join(here, "..", "src-tauri", "icons")
    os.makedirs(icons_dir, exist_ok=True)

    master = make_master()

    for name, size in [
        ("32x32.png", 32),
        ("128x128.png", 128),
        ("128x128@2x.png", 256),
        ("icon.png", 512),
    ]:
        master.resize((size, size), Image.LANCZOS).save(
            os.path.join(icons_dir, name), "PNG"
        )
        print(f"  wrote {name} ({size}x{size})")

    ico_source = master.resize((256, 256), Image.LANCZOS)
    ico_source.save(
        os.path.join(icons_dir, "icon.ico"),
        format="ICO",
        sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    print("  wrote icon.ico (16-256)")


if __name__ == "__main__":
    main()
