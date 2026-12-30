"""Exercise page selection with stand-ins for Poppler and Tesseract."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class ReviewSourceTests(unittest.TestCase):
    def test_partial_text_layer(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            pdf = root / "source.pdf"
            pdf.touch()
            for tool, script in {
                "pdfinfo": "echo 'Pages: 2'",
                "pdftotext": 'if [ "$2" = 1 ]; then echo "Special Tax ' + "word " * 120 +
                             '"; else echo "Final Map Property ' + " " * 300 +
                             'Undeveloped Property, Taxable Owners Association Property, '
                             'Taxable Welfare Exemption Property, and Taxable Public Property '
                             'IA No. 1 of CMFA CFD No. 2021-6 7 April 26, 2021"; fi',
                "pdftoppm": 'for prefix do :; done; touch "$prefix-2.png"',
                "tesseract": "echo 'Base Special Tax $4,800 per Residential Unit " + "word " * 120 + "'",
            }.items():
                path = root / tool
                path.write_text("#!/bin/sh\n" + script)
                path.chmod(0o755)
            subprocess.run(["dotnet", "run", "--project", "src", "--", "prepare-cfd-review", str(pdf),
                            "--text-output", str(root / "body"), "--metadata-output", str(root / "meta")],
                           env={**os.environ, "PATH": folder + ":" + os.environ["PATH"]}, check=True)
            self.assertEqual(json.loads((root / "meta").read_text())["ocr_pages"], [2])
            self.assertIn("$4,800", (root / "body").read_text())
