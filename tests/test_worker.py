"""Backend tests that never import torch or load the model."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

BACKEND = Path(__file__).resolve().parent.parent / "backend"
sys.path.insert(0, str(BACKEND))

import fitz  # noqa: E402
from PIL import Image  # noqa: E402

import worker  # noqa: E402


class PageRanges(unittest.TestCase):
    def test_ranges(self):
        self.assertEqual(worker.parse_pages("", 3), [0, 1, 2])
        self.assertEqual(worker.parse_pages("1-2, 4, 2", 5), [0, 1, 3])
        self.assertEqual(worker.parse_pages("4-", 5), [3, 4])

    def test_invalid(self):
        for spec in ("a", "-", "9"):
            with self.assertRaises(ValueError):
                worker.parse_pages(spec, 3)


class Inputs(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)

    def load(self, name, **options):
        total, pages = worker.load_pages(self.dir / name, options, str(self.dir))
        return total, list(pages)

    def test_transparency_becomes_white(self):
        Image.new("RGBA", (10, 10), (0, 0, 0, 0)).save(self.dir / "a.png")
        _, [(number, image)] = self.load("a.png")
        self.assertEqual((number, image.getpixel((0, 0))), (1, (255, 255, 255)))

    def test_pdf_pages_and_dpi(self):
        document = fitz.open()
        for _ in range(3):
            document.new_page(width=72, height=144)
        document.save(self.dir / "a.pdf")
        total, pages = self.load("a.pdf", pages="2-3", dpi=100)
        self.assertEqual((total, [n for n, _ in pages], pages[0][1].size), (2, [2, 3], (100, 200)))

    def test_plain_text_with_unknown_extension(self):
        (self.dir / "a.conf").write_text("hello = world\n")
        self.assertEqual(self.load("a.conf")[0], 1)

    def test_binary_is_rejected(self):
        (self.dir / "a.xyz").write_bytes(bytes(5000))
        with self.assertRaisesRegex(ValueError, "Unsupported"):
            self.load("a.xyz")


class NoCopies(unittest.TestCase):
    def test_page_folder_holds_no_copy_of_the_source(self):
        engine = object.__new__(worker.Engine)
        engine.tokenizer = None
        seen = []

        def infer(tokenizer, image_file, **_):
            seen.append(Path(image_file))
            engine.result = {"text": "hello", "imageTokens": 1, "outputTokens": 1, "truncated": False}

        engine.model = SimpleNamespace(infer=infer)
        engine.module = SimpleNamespace(re_match=lambda text: ([], [], []))
        with tempfile.TemporaryDirectory() as temp:
            page = Path(temp) / "page_001"
            engine.ocr_page(Image.new("RGB", (8, 8)), page, "<image>", {})
            self.assertEqual(sorted(p.name for p in page.iterdir()), ["images", "raw.txt", "result.md"])
        self.assertFalse(seen[0].exists())


class Protocol(unittest.TestCase):
    def test_model_prints_do_not_reach_the_protocol(self):
        script = f"""
import sys; sys.path.insert(0, {str(BACKEND)!r})
import worker
class Engine:
    def __init__(self):
        print("noise from the model")
        raise RuntimeError("stub engine")
worker.Engine = Engine
worker.main()
"""
        result = subprocess.run([sys.executable, "-c", script], input="", capture_output=True, text=True, timeout=30)
        events = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual([e["event"] for e in events], ["loading", "fatal"])
        self.assertIn("noise from the model", result.stderr)


if __name__ == "__main__":
    unittest.main()
