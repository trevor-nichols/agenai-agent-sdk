"""Prints CPython's str.isprintable over every non-ASCII code point, as pythonUnicode.generated.ts encodes it.

Each table is a list of ranges from U+0080: for each range, the gap since the previous range's end and the range's
length less one, both base 36, joined by a full stop; ranges are joined by commas.
"""

import json
import sys
import unicodedata


def digits(number):
    text = ""
    while True:
        number, unit = divmod(number, 36)
        text = "0123456789abcdefghijklmnopqrstuvwxyz"[unit] + text
        if number == 0:
            return text


def table(member):
    ranges, start = [], None
    for point in range(0x80, 0x110001):
        inside = point < 0x110000 and member(point)
        if inside and start is None:
            start = point
        elif not inside and start is not None:
            ranges.append((start, point - 1))
            start = None
    previous, parts = 0x7F, []
    for first, last in ranges:
        parts.append(digits(first - previous - 1) + "." + digits(last - first))
        previous = last
    return ",".join(parts)


printable = table(lambda point: chr(point).isprintable())
nonprintable = table(lambda point: not chr(point).isprintable() and unicodedata.category(chr(point)) != "Cn")
json.dump({"unicode": unicodedata.unidata_version, "printable": printable, "nonprintable": nonprintable}, sys.stdout)
