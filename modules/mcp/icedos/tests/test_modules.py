"""Tests for module metadata: evaluated deps, TOML defaults, text fallback.

    PYTHONPATH=src python -m unittest tests.test_modules -v
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from icedos_mcp import modules


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


class ModulesTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name) / "repo"
        self.foo_nix = _write(self.root / "modules" / "foo" / "icedos.nix", "{ ... }: { meta.name = \"foo\"; }\n")
        _write(
            self.root / "modules" / "foo" / "config.toml",
            '[icedos.applications.foo]\nenable = false\n',
        )
        self.nested_nix = _write(
            self.root / "modules" / "editors" / "zed" / "icedos.nix",
            "{ ... }: { meta.name = \"zed\"; }\n",
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _scan(self) -> dict[str, dict]:
        return {m["name"]: m for m in modules._scan_repo(self.root, "path:repo")}

    def test_evaluated_meta_wins_and_defaults_merge(self) -> None:
        evaluated = {
            str(self.foo_nix): {
                "ok": True,
                "name": "foo",
                "description": "Foo module",
                "dependencies": [{"url": "github:icedos/apps", "modules": ["btop"]}],
                "optionalDependencies": [{"url": None, "modules": ["kitty"]}],
                "conditional": True,
            }
        }
        with mock.patch.object(modules, "_eval_module_meta", return_value=evaluated):
            scanned = self._scan()
        foo = scanned["foo"]
        self.assertEqual(foo["evalMode"], modules.EVAL_MODE)
        self.assertEqual(foo["description"], "Foo module")
        self.assertEqual(foo["dependencies"], [{"url": "github:icedos/apps", "modules": ["btop"]}])
        self.assertEqual(foo["optionalDependencies"], [{"modules": ["kitty"]}])
        self.assertTrue(foo["conditional"])
        self.assertEqual(foo["defaults"], {"enable": False})

    def test_defaults_use_meta_name_under_any_category(self) -> None:
        nix = _write(self.root / "modules" / "mcp" / "icedos" / "icedos.nix", "{ ... }: { }\n")
        _write(
            nix.parent / "config.toml",
            "[icedos.system]\nx = 1\n\n[icedos.gaming.mcp-server]\ntimeout = 5\n",
        )
        evaluated = {str(nix): {"ok": True, "name": "mcp-server"}}
        with mock.patch.object(modules, "_eval_module_meta", return_value=evaluated):
            scanned = self._scan()
        self.assertEqual(scanned["mcp-server"]["defaults"], {"timeout": 5})

    def test_nested_module_dirs_are_scanned(self) -> None:
        with mock.patch.object(modules, "_eval_module_meta", return_value={}):
            scanned = self._scan()
        self.assertIn("zed", scanned)
        self.assertEqual(scanned["zed"]["dir"], "modules/editors/zed")
        self.assertEqual(scanned["zed"]["evalMode"], modules.TEXT_MODE)

    def test_text_fallback_when_nix_cannot_evaluate(self) -> None:
        _write(
            self.foo_nix,
            "{\n  meta.dependencies = [\n    {\n      url = \"github:icedos/apps\";\n"
            "      modules = [ \"btop\" ];\n    }\n  ];\n}\n",
        )
        with mock.patch.object(modules, "_eval_module_meta", side_effect=RuntimeError("no core")):
            scanned = self._scan()
        foo = scanned["foo"]
        self.assertEqual(foo["evalMode"], modules.TEXT_MODE)
        self.assertEqual(foo["dependencies"], [{"url": "github:icedos/apps", "modules": ["btop"]}])
        self.assertFalse(foo["conditional"])

    def test_failed_module_eval_falls_back_per_file(self) -> None:
        evaluated = {str(self.foo_nix): {"ok": False}}
        with mock.patch.object(modules, "_eval_module_meta", return_value=evaluated):
            scanned = self._scan()
        self.assertEqual(scanned["foo"]["evalMode"], modules.TEXT_MODE)

    def test_clean_deps_keeps_only_url_and_modules(self) -> None:
        cleaned = modules._clean_deps(
            [
                {"url": "github:icedos/apps", "modules": ["a", 3], "extra": 1},
                {"modules": ["b"]},
                "junk",
            ]
        )
        self.assertEqual(cleaned, [{"url": "github:icedos/apps", "modules": ["a"]}, {"modules": ["b"]}])

    def test_eval_module_meta_builds_one_nix_eval(self) -> None:
        proc = SimpleNamespace(returncode=0, stdout=json.dumps([{"ok": True}]), stderr="")
        with (
            mock.patch.object(modules, "_find_core_root", return_value=Path("/core")),
            mock.patch.object(modules, "_config_root", return_value=None),
            mock.patch.object(modules.subprocess, "run", return_value=proc) as run,
        ):
            result = modules._eval_module_meta([self.foo_nix], self.root)
        self.assertEqual(result, {str(self.foo_nix): {"ok": True}})
        argv = run.call_args.args[0]
        self.assertEqual(argv[:4], ["nix", "eval", "--impure", "--json"])
        expr = argv[5]
        self.assertIn('"path:" + "/core"', expr)
        self.assertIn(str(self.foo_nix), expr)
        self.assertIn("flakes", run.call_args.kwargs["env"]["NIX_CONFIG"])

    def test_eval_module_meta_without_core_raises(self) -> None:
        with (
            mock.patch.object(modules, "_find_core_root", return_value=None),
            mock.patch.object(modules, "_config_root", return_value=None),
        ):
            with self.assertRaises(RuntimeError):
                modules._eval_module_meta([self.foo_nix], self.root)

    def test_state_flake_is_the_fallback_core_source(self) -> None:
        state = self.root / "config" / ".state"
        _write(state / "flake.nix", "{}\n")
        proc = SimpleNamespace(returncode=0, stdout=json.dumps([{"ok": True}]), stderr="")
        with (
            mock.patch.object(modules, "_find_core_root", return_value=None),
            mock.patch.object(modules, "_config_root", return_value=self.root / "config"),
            mock.patch.object(modules.subprocess, "run", return_value=proc) as run,
        ):
            modules._eval_module_meta([self.foo_nix], self.root)
        expr = run.call_args.args[0][5]
        self.assertIn(str(state), expr)
        self.assertIn('"path:" +', expr)


if __name__ == "__main__":
    unittest.main()
