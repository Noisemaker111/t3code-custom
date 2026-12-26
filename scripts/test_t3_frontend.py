import subprocess
import tempfile
import unittest
from pathlib import Path

import t3_frontend


def write(root, files):
    for name, content in files.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(content)


class FrontendTest(unittest.TestCase):
    def test_publish_swaps_the_ui_and_keeps_old_assets_and_release_icons(self):
        with tempfile.TemporaryDirectory() as temp:
            dist, release = Path(temp) / "dist", Path(temp) / "release"
            client = release / "apps/server/dist/client"
            write(client, {"index.html": "old", "assets/old.js": "1", "favicon.ico": "release"})
            write(
                dist,
                {"index.html": "new", "assets/new.js": "2", "assets/new.js.map": "m", "favicon.ico": "web"},
            )
            self.assertEqual(t3_frontend.publish(dist, release), 2)
            self.assertEqual((client / "index.html").read_text(), "new")
            self.assertEqual((release / "index.previous.html").read_text(), "old")
            self.assertEqual((client / "favicon.ico").read_text(), "release")
            self.assertTrue((client / "assets/old.js").is_file())
            self.assertTrue((client / "assets/new.js").is_file())
            self.assertFalse((client / "assets/new.js.map").exists())

    def test_release_comes_from_the_backend_command_line(self):
        with tempfile.TemporaryDirectory() as temp:
            release = Path(temp) / "release"
            write(release, {"revision.txt": "abc"})
            entry = release / "apps/server/dist/bin.mjs"
            runtime = "C:\\runtime\\electron.exe"
            if release.drive:
                for command in (f"{runtime} {entry} --bootstrap-fd 3", f'"{runtime}" "{entry}"'):
                    self.assertEqual(t3_frontend.release_of(command), release)
            with self.assertRaisesRegex(RuntimeError, "installed release"):
                t3_frontend.release_of("node C:\\dev\\apps\\web\\vite.js")

    def test_a_contract_change_needs_the_backend_upgrade(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)

            def git(*args):
                return subprocess.run(
                    ["git", "-C", temp, "-c", "user.name=t", "-c", "user.email=t@t", *args],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip()

            def commit(files):
                write(repo, files)
                git("add", "-A")
                git("commit", "-qm", "change")
                return git("rev-parse", "HEAD")

            git("init", "-q")
            installed = commit({"packages/contracts/src/rpc.ts": "a"})
            web = commit({"apps/web/src/a.ts": "b", "packages/contracts/src/rpc.test.ts": "t"})
            t3_frontend.require_frontend_only(repo, installed, web)
            contracts = commit({"packages/contracts/src/rpc.ts": "c"})
            with self.assertRaisesRegex(RuntimeError, "Upgrade backend"):
                t3_frontend.require_frontend_only(repo, installed, contracts)
            with self.assertRaisesRegex(RuntimeError, "does not contain"):
                t3_frontend.require_frontend_only(repo, contracts, installed)


if __name__ == "__main__":
    unittest.main()
