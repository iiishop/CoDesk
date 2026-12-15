import hashlib
import unittest

import build


class BrandTest(unittest.TestCase):
    def test_native_exports(self):
        for path, digest in {
            "brand/codesk.png": "3354cb8c58bc536192702c0c0e7e9fd4500a86b649c9816269eaa20a98bb9ee1",
            "internal/desktop/tray.png": "29d37d39f532185253def10b0912eaf5c449e2ee0d4dc7bd8560f6e59a48e3b6",
            "brand/codesk.ico": "6658d2a109306d20210e5aacf462a075db43d33e0c2ec83a5c1747fe1a0cbc73",
            "brand/codesk.icns": "ff068599b7910e8438c29388a04e73addd7b4e7b40b5d3ede12971f72a12d20c",
        }.items():
            with self.subTest(path=path):
                self.assertTrue((build.ROOT / path).is_file())
                self.assertEqual(hashlib.sha256((build.ROOT / path).read_bytes()).hexdigest(), digest)
