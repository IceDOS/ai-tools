"""agy.sh: which data dir the launcher hands to agy."""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "agy.sh"


class LauncherTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / "home dir"
        self.home.mkdir()
        self.agy = Path(tmp.name) / "agy"
        self.agy.write_text('#!/bin/sh\nprintf "%s\\n" "$HOME" "$ICEDOS_GEMINI_DIR" "$@"\n')
        self.agy.chmod(0o755)

    def launch(self, *args, **env):
        base = {"PATH": os.environ["PATH"], "HOME": str(self.home)}
        out = subprocess.run(["bash", str(SCRIPT), str(self.agy), *args], env={**base, **env},
                             capture_output=True, text=True, check=True).stdout.splitlines()
        self.assertEqual(out[0], str(self.home))
        self.assertEqual(out[2], f"--gemini_dir={out[1]}")
        return Path(out[1]), out[3:]

    def test_data_dir_is_created_and_args_are_kept(self):
        dir_, args = self.launch("-p", "two words")
        self.assertEqual(dir_, self.home / ".local/share/gemini")
        self.assertTrue(dir_.is_dir())
        self.assertEqual(args, ["-p", "two words"])

    def test_xdg_data_home_wins(self):
        self.assertEqual(self.launch(XDG_DATA_HOME=f"{self.home}/xdg")[0], self.home / "xdg/gemini")

    def test_a_stray_gemini_in_the_real_home_is_ignored(self):
        (self.home / ".gemini").mkdir()
        self.assertEqual(self.launch()[0], self.home / ".local/share/gemini")
        self.assertEqual(self.launch(AI_ACCOUNT_ANTIGRAVITY="default")[0], self.home / ".local/share/gemini")

    def test_an_account_home_keeps_its_own(self):
        (self.home / ".gemini").mkdir()
        self.assertEqual(self.launch(AI_ACCOUNT_ANTIGRAVITY="work")[0], self.home / ".gemini")

    def test_a_nested_launch_recomputes_the_dir(self):
        self.assertEqual(self.launch(ICEDOS_GEMINI_DIR="/elsewhere")[0], self.home / ".local/share/gemini")


if __name__ == "__main__":
    unittest.main()
