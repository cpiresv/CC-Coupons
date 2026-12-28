"""Draws synthetic app screens for the picture reader tests. They hold no account or payment data.

draw.py balance OUT AMOUNT        balance beside a larger lifetime-savings amount
draw.py card OUT TIMER            card authorization with a barcode, its timer and a timer outside the card
draw.py discount OUT TEXT [TEXT]  coupon image text, with another amount outside the image
"""
import sys
from pathlib import Path

import numpy as np
import zxingcpp
from PIL import Image, ImageDraw, ImageFont

fonts = Path(__file__).resolve().parents[2] / "public" / "fonts"


def font(size, bold=False):
    return ImageFont.truetype(str(fonts / ("manrope-bold.ttf" if bold else "manrope-regular.ttf")), size)


def screen():
    image = Image.new("RGB", (600, 1000), "white")
    return image, ImageDraw.Draw(image)


def text(draw, left, baseline, value, size, bold=False):
    draw.text((left, baseline), value, font=font(size, bold), fill="black", anchor="ls")


def balance(out, amount):
    image, draw = screen()
    text(draw, 30, 254, "Já ganhou 987,65 €", 24)
    text(draw, 360, 212, amount, 32, bold=True)
    text(draw, 350, 274, "Carregar saldo", 24)
    image.save(out, "PNG")


def card(out, timer):
    image, draw = screen()
    text(draw, 200, 338, "123456", 48)
    text(draw, 210, 868, timer, 48)
    text(draw, 20, 58, "15:30", 48)
    code = zxingcpp.create_barcode("123456789012", zxingcpp.BarcodeFormat.Code128).to_image(scale=1)
    image.paste(Image.fromarray(np.asarray(code)).resize((400, 140), Image.Resampling.NEAREST), (100, 410))
    image.save(out, "PNG")


def discount(out, value, other=None):
    image, draw = screen()
    text(draw, 30, 188, "99%", 48, bold=True)
    text(draw, 230, 408, value, 48, bold=True)
    if other:
        text(draw, 230, 508, other, 48, bold=True)
    image.save(out, "PNG")


if __name__ == "__main__":
    {"balance": balance, "card": card, "discount": discount}[sys.argv[1]](*sys.argv[2:])
