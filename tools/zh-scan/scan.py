#!/usr/bin/env python3
"""Check tracked UTF-8 text and the manual image inventory."""

import argparse
from collections import Counter
import difflib
import hashlib
import html
import json
from pathlib import Path
import re
import subprocess
import sys


CONFIG = Path("tools/zh-scan")
HAN = re.compile(r"[\u3007\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323af]")
FIXED = re.compile(
    r"(?:文本|目錄|樣本|下拉|卡|版本|彈窗|這一格|後三分之一|SINGLE_KEY_TABLE[ \t]+)\u91cc|"
    r"\u677e(?:鍵|修飾鍵)|"
    r"復\u5236|重\u590d|\u590d用|自\u5236 HID|\u4e0e文件名"
)
NUMERIC_REFERENCE = re.compile(r"&#(?:[xX][0-9a-fA-F]+|[0-9]+);?")
IMAGE_SUFFIXES = {".avif", ".bmp", ".gif", ".heic", ".heif", ".icns", ".ico",
                  ".jpeg", ".jpg", ".png", ".svg", ".svgz", ".tif", ".tiff", ".webp"}
OTHER_BINARY_SUFFIXES = {".wav", ".zip"}
RULES = {"cp950", "s2twp", "fixed"}
# Exact substitutions accepted solely within the listed Traditional Chinese contexts.
TRADITIONAL_CONTEXTS = {
    ("台", "臺"): (r"台", "專案偏好使用台字。"),
    ("\u6e38", "遊"): (r"上游|游標", "程式與文件用語。"),
    ("\u6258", "託"): (r"托盤", "沿用現有介面用語。"),
    ("布", "佈"): (r"散布", "授權與文件沿用散布。"),
    ("\u5e72", "幹"): (r"干擾", "干擾的標準寫法。"),
    ("克", "剋"): (r"克制", "克制的標準寫法。"),
    ("制", "製"): (r"強制", "強制的標準寫法。"),
    ("才", "纔"): (r"才", "現代正體常用才作副詞。"),
    ("了", "瞭"): (r"寫明了|說明了|明確了|好了|一目了然", "語助詞或成語沿用原字。"),
    ("出", "齣"): (r"出處|出口|出現|出錯|出事|出面板", "現有字詞中的出並非量詞。"),
    ("合", "閤"): (r"組合", "組合的標準寫法。"),
    ("\u5360", "佔"): (r"占用|獨占", "兩種字形皆見於正體，沿用程式術語。"),
    ("核", "覈"): (r"稽核|核對|核准", "常見正體公文與技術用語。"),
    ("\u51c6", "準"): (r"核准", "常見正體公文用語。"),
    ("\u91cc", "裏"): (r"里長|鄰里|公里|阿里", "行政區、距離單位與專名。"),
    ("\u4e8e", "於"): (r"于先生", "姓氏寫法。"),
    ("面", "\u9eaa"): (r"裡面", "方位詞。"),
}


def allowed_context(line, start, end, before, after):
    entry = TRADITIONAL_CONTEXTS.get((before, after))
    return entry is not None and any(match.start() <= start and end <= match.end()
                                     for match in re.finditer(entry[0], line))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def decode_han_reference(match):
    decoded = html.unescape(match[0])
    return decoded if HAN.fullmatch(decoded) else match[0]


def read_inventory(root):
    inventory = {}
    for row in (root / CONFIG / "images.tsv").read_text(encoding="utf-8").splitlines():
        if not row or row.startswith("#"):
            continue
        path, checksum, note = row.split("\t")
        if path in inventory or not re.fullmatch(r"[0-9a-f]{64}", checksum) or not note.strip():
            raise ValueError(f"Invalid image inventory entry: {path}")
        inventory[path] = checksum
    return inventory


def read_allowlist(root):
    entries = Counter()
    for item in json.loads((root / CONFIG / "allowlist.json").read_text(encoding="utf-8")):
        key = item["path"], item["rule"], item["line_sha256"]
        count = item.get("count", 1)
        if (key in entries or key[1] not in RULES or not re.fullmatch(r"[0-9a-f]{64}", key[2])
                or type(count) is not int or count < 1 or not item["reason"].strip()):
            raise ValueError(f"Invalid allowlist entry: {key}")
        entries[key] = count
    return entries


def collect(root, inventory):
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--cached"], cwd=root)
    paths = sorted(set(tracked.decode("utf-8").split("\0")) - {""})
    lines, errors, seen_images = [], [], set()
    for path in paths:
        file = root / path
        suffix = file.suffix.lower()
        if file.is_symlink() or not file.is_file():
            errors.append(f"{path}: expected a regular tracked file")
            continue
        data = file.read_bytes()
        if suffix in IMAGE_SUFFIXES:
            seen_images.add(path)
            if inventory.get(path) != digest(data):
                errors.append(f"{path}: add or review the changed image in images.tsv ({digest(data)})")
        if (suffix in IMAGE_SUFFIXES and suffix != ".svg") or suffix in OTHER_BINARY_SUFFIXES:
            continue
        try:
            text = data.decode("utf-8")
            if "\0" in text:
                raise ValueError("NUL character")
        except ValueError as error:
            errors.append(f"{path}: expected UTF-8 text ({error})")
            continue
        for number, raw in enumerate(text.split("\n"), 1):
            raw = raw.removesuffix("\r")
            line = NUMERIC_REFERENCE.sub(decode_han_reference, raw) if suffix in {".htm", ".html", ".svg"} else raw
            if HAN.search(line):
                lines.append((path, number, raw, line))
    errors.extend(f"{path}: image inventory entry has no tracked image" for path in sorted(inventory.keys() - seen_images))
    return lines, errors, len(seen_images)


def reconvert(converter, lines):
    source = "".join(f"{line}\n" for _, _, _, line in lines)
    output = subprocess.check_output([str(converter)], input=source.encode("utf-8")).decode("utf-8")
    converted = output.split("\n")
    if converted.pop() or len(converted) != len(lines) * 2:
        raise ValueError("Converter must return two newline-terminated lines for every input line")
    return zip(converted[::2], converted[1::2])


def findings(line, standard, taiwan):
    unencodable = []
    for character in dict.fromkeys(HAN.findall(line)):
        try:
            character.encode("cp950")
        except UnicodeEncodeError:
            unencodable.append(f"U+{ord(character):04X}")
    if unencodable:
        yield "cp950", ", ".join(unencodable)
    # Use the standard conversion to separate script changes from Taiwan vocabulary substitutions.
    if line != taiwan and line != standard:
        changes = difflib.SequenceMatcher(None, line, standard, autojunk=False).get_opcodes()
        candidates = [f"{line[a:b]!r} → {standard[c:d]!r}" for op, a, b, c, d in changes
                      if op != "equal" and not allowed_context(line, a, b, line[a:b], standard[c:d])]
        if candidates:
            yield "s2twp", ", ".join(candidates)
    matches = list(dict.fromkeys(FIXED.findall(line)))
    if matches:
        yield "fixed", ", ".join(repr(match) for match in matches)


def scan(root, converter):
    allowlist = read_allowlist(root)
    lines, errors, images = collect(root, read_inventory(root))
    for (path, number, raw, line), (standard, taiwan) in zip(lines, reconvert(converter, lines)):
        for rule, detail in findings(line, standard, taiwan):
            checksum = digest(raw.encode("utf-8"))
            key = path, rule, checksum
            if allowlist[key]:
                allowlist[key] -= 1
            else:
                errors.append(f"{path}:{number}: {rule}: {detail} [line sha256 {checksum}]")
    errors.extend(f"{path}: unused {rule} allowlist entry ({checksum}; remaining {count})"
                  for (path, rule, checksum), count in allowlist.items() if count)
    for error in errors:
        print(error, file=sys.stderr)
    if not errors:
        print(f"Traditional Chinese scan passed ({len(lines)} Han text lines, {images} images inventoried).")
    return bool(errors)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--converter", required=True, type=Path, help="path to the zh-scan-convert executable")
    args = parser.parse_args()
    try:
        root = Path(subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).rstrip("\n"))
        return int(scan(root, args.converter.resolve()))
    except (OSError, subprocess.CalledProcessError, ValueError, KeyError, TypeError) as error:
        print(f"Traditional Chinese scan could not run: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
