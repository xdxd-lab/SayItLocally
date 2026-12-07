"""Exercise the scanner command using an isolated Git repository."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCANNER = Path(__file__).with_name("scan.py").resolve()
CONVERTER = None


class ScanTest(unittest.TestCase):
    def test_accepts_traditional_and_rejects_each_rule(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.git(root, "init", "--quiet")
            config = root / "tools/zh-scan"
            config.mkdir(parents=True)
            allowlist = config / "allowlist.json"
            allowlist.write_text("[]\n", encoding="utf-8")
            images = config / "images.tsv"
            images.touch()
            sample = root / "sample.txt"
            traditional = ("只有里長、鄰里、于先生。通過、拷貝、複製、游標、台灣。"
                           "上游的系統匣。散布、干擾、克制、強制、核准、占用、獨占。\n")
            sample.write_text(traditional, encoding="utf-8")
            self.git(root, "add", ".")
            self.check_scan(root, 0)

            for candidate, rule in (("\u8fd9", "cp950"), ("\u540e天", "s2twp"), ("\u677e鍵", "fixed"),
                                    ("卡\u91cc", "fixed"), ("SINGLE_KEY_TABLE \u91cc", "fixed"),
                                    ("\u6258盤", "fixed")):
                with self.subTest(candidate=candidate, rule=rule):
                    sample.write_text(traditional + candidate + "\n", encoding="utf-8")
                    self.check_scan(root, 1, f"sample.txt:2: {rule}:")

            fixture = "\u677e鍵"
            allowlist.write_text(json.dumps([{
                "path": sample.name, "rule": "fixed", "reason": "Test fixture",
                "line_sha256": hashlib.sha256(fixture.encode()).hexdigest(),
            }]), encoding="utf-8")
            sample.write_text(fixture + "\n", encoding="utf-8")
            self.check_scan(root, 0)
            sample.write_text((fixture + "\n") * 2, encoding="utf-8")
            self.check_scan(root, 1, "sample.txt:2: fixed:")
            sample.write_text(fixture + "\u8fd9\n", encoding="utf-8")
            self.check_scan(root, 1, "sample.txt:1: cp950:")
            sample.write_text(traditional, encoding="utf-8")
            self.check_scan(root, 1, "unused fixed allowlist entry")
            allowlist.write_text("[]\n", encoding="utf-8")

            image = root / "test.svg"
            image.write_text("<svg/>\n", encoding="utf-8")
            self.git(root, "add", image.name)
            self.check_scan(root, 1, "test.svg: add or review the changed image")
            images.write_text(f"{image.name}\t{hashlib.sha256(image.read_bytes()).hexdigest()}\tFixture\n",
                              encoding="utf-8")
            self.check_scan(root, 0)
            svg = "<svg><text>\u677e鍵</text></svg>\n"
            image.write_text(svg, encoding="utf-8")
            self.check_scan(root, 1, "test.svg: add or review the changed image", "test.svg:1: fixed:")
            image.write_text("<svg><text>&#x677e;&#37749;</text></svg>\n", encoding="utf-8")
            images.write_text(f"{image.name}\t{hashlib.sha256(image.read_bytes()).hexdigest()}\tFixture\n",
                              encoding="utf-8")
            self.check_scan(root, 1, "test.svg:1: fixed:")

    def git(self, root, *args):
        subprocess.run(["git", *args], cwd=root, check=True, capture_output=True)

    def check_scan(self, root, exit_code, *diagnostics):
        result = subprocess.run([sys.executable, str(SCANNER), "--converter", str(CONVERTER)],
                                cwd=root, text=True, capture_output=True)
        self.assertEqual(result.returncode, exit_code, result.stderr)
        for diagnostic in diagnostics:
            self.assertIn(diagnostic, result.stderr)


if __name__ == "__main__":
    CONVERTER = Path(sys.argv.pop(1)).resolve()
    unittest.main()
