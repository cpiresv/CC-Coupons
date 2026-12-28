"""Reads the official app's pictures on this computer, without a network.

Each command prints one JSON answer. A picture that is not clear exits with an error; nothing is guessed.
"""
import json
import math
import re
import sys
import unicodedata
from functools import cache
from pathlib import Path

import numpy as np
import zxingcpp
from PIL import Image
from rapidocr import RapidOCR


class Unclear(Exception):
    pass


@cache
def engine():
    return RapidOCR(params={"Global.log_level": "error"})


def text_lines(image):
    """Recognized lines as (text, confidence, [left, top, right, bottom]) in pixels."""
    result = engine()(image.convert("RGB"))
    boxes = [] if result.boxes is None else result.boxes
    return [(unicodedata.normalize("NFC", text).strip(), float(score),
             [min(p[0] for p in box), min(p[1] for p in box), max(p[0] for p in box), max(p[1] for p in box)])
            for box, text, score in zip(boxes, result.txts or [], result.scores or [])]


def region(image, values):
    """The app's bounds [left, top, right, bottom, screen width, screen height] in picture pixels."""
    try:
        values = [float(value) for value in values]
    except ValueError:
        raise Unclear("bounds")
    if len(values) != 6 or not all(math.isfinite(v) and v >= 0 for v in values) or values[4] <= 0 or values[5] <= 0:
        raise Unclear("bounds")
    sx, sy = image.width / values[4], image.height / values[5]
    box = [math.floor(values[0] * sx), math.floor(values[1] * sy), math.ceil(values[2] * sx), math.ceil(values[3] * sy)]
    if box[2] <= box[0] or box[3] <= box[1] or box[2] > image.width or box[3] > image.height:
        raise Unclear("bounds")
    return box


def overlap(inner, outer):
    width = min(inner[2], outer[2]) - max(inner[0], outer[0])
    height = min(inner[3], outer[3]) - max(inner[1], outer[1])
    return max(width, 0) * max(height, 0)


def area(box):
    return (box[2] - box[0]) * (box[3] - box[1])


def balance(args):
    """Only the home screen's balance region, never lifetime savings or offers."""
    if len(args) not in (7, 8):
        raise Unclear("arguments")
    image = Image.open(args[0])
    box = region(image, args[1:7])
    # The app can also give the amount as text. Then the picture of the region only has to show the same amount.
    if len(args) == 8:
        digits = lambda text: re.sub(r"[^\d,]", "", text)
        seen = [text for text, _, _ in text_lines(image.crop(box)) if re.fullmatch(r"\d[\d.\s]*,\d{2}\s*€?", text)]
        if len(seen) == 1 and digits(seen[0]) == digits(args[7]):
            return {"amount": args[7]}
    # The whole screen keeps the context; only text inside the balance region counts.
    # The recognized box can reach a few pixels beyond the app's own bounds.
    amounts = [text for text, confidence, line in text_lines(image) if confidence >= 0.9
               and re.fullmatch(r"\d[\d.\s]*,\d{2}\s*€", text) and overlap(line, box) >= area(line) * 0.95]
    if len(amounts) != 1:
        raise Unclear("balance")
    return {"amount": amounts[0]}


def pixels(image):
    return np.asarray(image.convert("RGBA").resize((128, 128), Image.Resampling.LANCZOS), dtype=float) / 255


def matches_artwork(image, name):
    # shortcut: text recognition cannot read these stylized units reliably; check the references again if the artwork changes.
    actual = pixels(image)
    expected = pixels(Image.open(Path(__file__).parent / "discount-images" / f"{name}.png"))
    opaque = expected[:, :, 3] > 250 / 255
    difference = np.abs(actual[:, :, :3] - expected[:, :, :3])
    unit = np.zeros(opaque.shape, dtype=bool)
    unit[51:71, 83:108] = True
    unit &= opaque
    return opaque.any() and unit.any() and difference[opaque].mean() < 0.04 and difference[unit].mean() < 0.04


def discount(args):
    """A missing unit comes from the coupon's discount image, not its surrounding conditions."""
    if len(args) != 7:
        raise Unclear("arguments")
    image = Image.open(args[0])
    box = region(image, args[1:7])
    cropped = image.crop(box)
    if matches_artwork(cropped, "wells-30") or matches_artwork(cropped, "wells-30-wide"):
        return {"discount": "30 €"}
    if matches_artwork(cropped, "wells-15"):
        return {"discount": "15%"}
    # As for the balance, the whole screen gives the recognizer context; only text inside the image counts.
    amounts = [text for text, confidence, line in text_lines(image) if confidence >= 0.9
               and re.fullmatch(r"\d+(?:[.,]\d+)?\s*[%€]", text) and overlap(line, box) >= area(line) * 0.95]
    if len(amounts) != 1:
        raise Unclear("discount")
    return {"discount": amounts[0]}


def card(args):
    """The app hides the authorization and its timer from Android accessibility."""
    if len(args) != 8:
        raise Unclear("arguments")
    image = Image.open(args[0])
    box = region(image, args[2:8])
    codes = []
    for code in zxingcpp.read_barcodes(image.convert("RGB")):
        points = [code.position.top_left, code.position.top_right, code.position.bottom_left, code.position.bottom_right]
        bounds = [min(p.x for p in points), min(p.y for p in points), max(p.x for p in points), max(p.y for p in points)]
        if code.valid and code.text and box[0] <= bounds[0] and box[1] <= bounds[1] and bounds[2] <= box[2] and bounds[3] <= box[3]:
            codes.append(code.text)
    timers = [int(text[:2]) * 60 + int(text[3:]) for text, confidence, line in text_lines(image)
              if confidence >= 0.9 and line[1] > box[3] and re.fullmatch(r"[0-9]{2}:[0-5][0-9]", text)]
    if len(codes) != 1 or len(timers) != 1 or not 1 <= timers[0] <= 600:
        raise Unclear("card")
    image.crop(box).save(args[1], "PNG")
    return {"remainingSeconds": timers[0]}


def promotion_close(args):
    """The square X beside the Christmas campaign title at the top left, or null."""
    if len(args) != 1:
        raise Unclear("arguments")
    image = Image.open(args[0])
    middle = lambda line: (line[1] + line[3]) / 2
    lines = [(text, line) for text, confidence, line in text_lines(image) if confidence >= 0.9]
    titles = [line for text, line in lines
              if text == "Natal Cartão Continente" and 0.03 * image.height < middle(line) < 0.15 * image.height]
    crosses = [line for text, line in lines if text == "X" and 0 < line[0] < 0.08 * image.width]
    if len(titles) != 1 or len(crosses) != 1 or crosses[0][2] > titles[0][0] or not crosses[0][1] < middle(titles[0]) < crosses[0][3]:
        return None
    return [round((crosses[0][0] + crosses[0][2]) / 2), round(middle(crosses[0]))]


commands = {"balance": balance, "discount": discount, "card": card, "promotion-close": promotion_close}

if __name__ == "__main__":
    try:
        if len(sys.argv) < 2 or sys.argv[1] not in commands:
            raise Unclear("command")
        print(json.dumps(commands[sys.argv[1]](sys.argv[2:]), ensure_ascii=False))
    except Exception as error:
        print(f"The picture could not be read ({error.__class__.__name__}).", file=sys.stderr)
        sys.exit(1)
