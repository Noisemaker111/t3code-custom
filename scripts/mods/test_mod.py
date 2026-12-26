import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import mod
import mod_recipe


class ModTest(unittest.TestCase):
    def test_catalog_and_gate(self):
        with (
            tempfile.TemporaryDirectory() as temp,
            patch.object(mod, "FORK", Path(temp)),
        ):
            subprocess.run(["git", "init", "-q"], cwd=temp, check=True)
            catalog = mod.FORK / mod.CAT
            catalog.parent.mkdir(parents=True)
            source = 'Schema.Literals([\n  "one",\n]);\nconst catalog = [\n  { id: "one" },\n];\n'
            catalog.write_bytes(source.encode())
            component = mod.FORK / "apps/web/src/Two.tsx"
            component.parent.mkdir(parents=True)
            component.write_text('// useJonLabEnabled("two")')
            with patch.object(
                sys,
                "argv",
                ["mod", "register", "two", 'A "title"', "Visible", "Hidden"],
            ):
                with self.assertRaises(ValueError):
                    mod.main()
                self.assertEqual(catalog.read_bytes(), source.encode())
                component.write_text('const show = useJonLabEnabled("two");')
                with patch("mod_recipe.run") as register:
                    mod.main()
                    register.assert_called_once()
                result = mod.register(
                    source,
                    "two",
                    'A "title"',
                    "Visible",
                    "Hidden",
                    mod.gates(["two"])["two"],
                )
                catalog.write_bytes(result.encode())
                self.assertEqual(mod.catalog(result), ["one", "two"])
                self.assertIn("defaultEnabled: false", result)
                with self.assertRaises(ValueError):
                    mod.register(result, "two", "Title", "Visible", "Hidden", ["found"])
                self.assertEqual(catalog.read_text(), result)

    def test_reject_ambiguous_source(self):
        for text in ["empty", "hook and hook"]:
            with self.assertRaises(ValueError):
                mod_recipe.once(text, "hook", "other")

    def test_rollback_keeps_concurrent_edits(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "web").write_bytes(b"original")
            (root / "server").write_bytes(b"concurrent")
            with self.assertRaises(ValueError):
                mod_recipe.publish(
                    root,
                    {"web": b"original", "server": b"original"},
                    {"web": b"new", "server": b"new"},
                )
            self.assertEqual((root / "web").read_bytes(), b"original")
            self.assertEqual((root / "server").read_bytes(), b"concurrent")
            self.assertEqual(len(list(root.iterdir())), 2)

    def test_multiline_gate(self):
        with (
            tempfile.TemporaryDirectory() as temp,
            patch.object(mod, "FORK", Path(temp)),
        ):
            (Path(temp) / "One.ts").write_text(
                'const flag = isJonLabEnabled(\n  settings.jonLabsEnabled,\n  "one",\n);'
            )
            with patch.object(mod, "git", return_value="One.ts"):
                self.assertEqual(mod.gates(["one"]), {"one": ["One.ts:1"]})


if __name__ == "__main__":
    unittest.main()
