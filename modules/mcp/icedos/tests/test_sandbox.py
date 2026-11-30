"""Tests for sandboxes: copy, diff, delete, per-call root routing and --dir builds.

    PYTHONPATH=src python -m unittest tests.test_sandbox -v
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from icedos_mcp import cli, core_override, sandbox, server
from icedos_mcp.config import find_config_root, get_value, set_value

# A config flake with core as its input, plus the commented pin a user leaves behind.
CORE_FLAKE = """{
  inputs.icedos.url = "github:icedos/core";
  # inputs.icedos.url = "path:/home/ice/Projects/icedos/core";

  outputs =
    { icedos, self, ... }:
    icedos.lib.mkIceDOS {
      configRoot = self;
    };
}
"""

CORE_LOCK = """{
  "nodes": {
    "cache-server": {
      "locked": {
        "rev": "1bc26907baef9a7fa40751d8bb2ccfe8e618c7cb",
        "type": "github"
      }
    },
    "icedos": {
      "inputs": {
        "cache-server": "cache-server"
      },
      "locked": {
        "owner": "icedos",
        "repo": "core",
        "rev": "3a4d523ea68bb2e012832dca17a96b4abc5f6fe4",
        "type": "github"
      },
      "original": {
        "owner": "icedos",
        "repo": "core",
        "type": "github"
      }
    },
    "root": {
      "inputs": {
        "icedos": "icedos"
      }
    }
  },
  "root": "root",
  "version": 7
}
"""


class SandboxTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        tmp = Path(self._tmp.name)
        self.live = tmp / "config"
        (self.live / "configs").mkdir(parents=True)
        (self.live / ".git").mkdir()
        (self.live / ".state" / ".cache" / "2026-01-01T00:00:00+00:00").mkdir(parents=True)
        (self.live / "flake.nix").write_text(CORE_FLAKE)
        (self.live / "flake.lock").write_text(CORE_LOCK)
        (self.live / "config.toml").write_text('[icedos.system]\narch = "x86_64-linux"\n')
        (self.live / "configs" / "extra.toml").write_text("[icedos.extra]\nx = 1\n")
        (self.live / ".state" / "flake.lock").write_text("{}\n")
        (self.live / ".state" / "build.sh").write_text(f'cd "{self.live}"\n')
        (self.live / ".state" / ".cache" / "options-doc.json").write_text("[]\n")
        bin_dir = tmp / "bin"
        bin_dir.mkdir()
        exe = bin_dir / "icedos"
        # Fake icedos that echoes its argv, so the test sees how rebuild was called.
        exe.write_text(f'#!{shutil.which("bash")}\necho "argv: $*"\n')
        exe.chmod(0o755)
        self._old_env = {
            k: os.environ.get(k) for k in ("ICEDOS_CONFIG_DIR", "ICEDOS_SANDBOX_DIR", "XDG_STATE_HOME", "PATH")
        }
        os.environ["ICEDOS_CONFIG_DIR"] = str(self.live)
        os.environ["ICEDOS_SANDBOX_DIR"] = str(tmp / "sandboxes")
        # never touch the real ~/.local/state when a test sets a live override
        os.environ["XDG_STATE_HOME"] = str(tmp / "state")
        os.environ["PATH"] = f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"
        self._old_mode = (server._live, server._default_name)
        server._live, server._default_name = False, None

    def tearDown(self) -> None:
        for key, value in self._old_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        server._live, server._default_name = self._old_mode
        self._tmp.cleanup()

    def test_create_copies_config_but_not_git_or_live_state(self) -> None:
        meta = sandbox.create("a")
        root = Path(meta["path"])
        self.assertTrue((root / "configs" / "extra.toml").is_file())
        self.assertFalse((root / ".git").exists())
        self.assertTrue((root / ".state" / "flake.lock").is_file())
        self.assertTrue((root / ".state" / ".cache" / "options-doc.json").is_file())
        self.assertFalse((root / ".state" / ".cache" / "2026-01-01T00:00:00+00:00").exists())
        self.assertIn(f'cd "{root}"', (root / ".state" / "build.sh").read_text())

    def test_name_validation_and_duplicates(self) -> None:
        with self.assertRaises(ValueError):
            sandbox.create("../escape")
        sandbox.create("dup")
        with self.assertRaises(FileExistsError):
            sandbox.create("dup")

    def test_writes_in_sandbox_leave_live_untouched(self) -> None:
        root = sandbox.resolve(sandbox.create("w")["name"])
        live_before = (self.live / "config.toml").read_text()
        from icedos_mcp.config import use_config_root

        with use_config_root(root):
            self.assertEqual(find_config_root(), root)
            set_value("icedos.system.arch", "aarch64-linux")
            self.assertEqual(get_value("icedos.system.arch"), "aarch64-linux")
        self.assertEqual(find_config_root(), self.live)
        self.assertEqual((self.live / "config.toml").read_text(), live_before)
        patch = sandbox.diff("w")
        self.assertIn('-arch = "x86_64-linux"', patch)
        self.assertIn('+arch = "aarch64-linux"', patch)
        self.assertNotIn(".state", patch)

    def test_diff_reports_added_files(self) -> None:
        root = sandbox.resolve(sandbox.create("n")["name"])
        (root / "configs" / "new.toml").write_text("a = 1")
        patch = sandbox.diff("n")
        self.assertIn("+++ b/configs/new.toml", patch)
        self.assertIn("\\ No newline at end of file", patch)

    def test_list_and_delete(self) -> None:
        sandbox.create("l")
        self.assertEqual([s["name"] for s in sandbox.list_all()], ["l"])
        sandbox.delete("l")
        self.assertEqual(sandbox.list_all(), [])
        with self.assertRaises(FileNotFoundError):
            sandbox.resolve("l")

    def test_delete_cleans_meta_when_the_directory_is_already_gone(self) -> None:
        name = sandbox.create("gone")["name"]
        shutil.rmtree(sandbox.resolve(name))
        self.assertEqual(asyncio.run(server.sandbox_delete(name)), f"Deleted sandbox '{name}'.")
        self.assertFalse(sandbox._meta_path(name).exists())
        self.assertFalse(sandbox._base_path(name).exists())
        self.assertEqual(sandbox.list_all(), [])
        with self.assertRaises(ValueError):
            sandbox.delete("../escape")

    def test_tool_routes_to_sandbox_per_call(self) -> None:
        server._live = True
        sandbox.create("t")

        async def run() -> tuple[str, str]:
            return await asyncio.gather(
                server.get_config_value("icedos.system.arch"),
                server.set_config_value("icedos.system.arch", '"riscv64-linux"', validate=False, sandbox="t"),
            )

        live_read, _ = asyncio.run(run())
        self.assertEqual(json.loads(live_read)["value"], "x86_64-linux")
        sb_read = asyncio.run(server.get_config_value("icedos.system.arch", sandbox="t"))
        self.assertEqual(json.loads(sb_read)["value"], "riscv64-linux")

    def test_sandbox_mode_writes_default_sandbox_not_live(self) -> None:
        live_before = (self.live / "config.toml").read_text()
        out = asyncio.run(server.set_config_value("icedos.system.arch", '"aarch64-linux"', validate=False))
        self.assertIn("Set icedos.system.arch", out)
        self.assertEqual((self.live / "config.toml").read_text(), live_before)
        name = server._default_name
        assert name is not None
        read = json.loads(asyncio.run(server.get_config_value("icedos.system.arch")))
        self.assertEqual(read["value"], "aarch64-linux")
        self.assertIn('+arch = "aarch64-linux"', asyncio.run(server.get_diff()))
        listing = json.loads(asyncio.run(server.sandbox_list()))
        self.assertEqual((listing["mode"], listing["default"]), ("sandbox", name))

    def test_deleted_default_sandbox_is_recreated(self) -> None:
        asyncio.run(server.get_config())
        first = server._default_name
        assert first is not None
        asyncio.run(server.sandbox_delete(first))
        asyncio.run(server.get_config())
        self.assertNotEqual(server._default_name, first)
        self.assertTrue(sandbox.resolve(server._default_name or "").is_dir())

    def test_live_mode_skips_sandbox(self) -> None:
        server._live = True
        asyncio.run(server.set_config_value("icedos.system.arch", '"aarch64-linux"', validate=False))
        self.assertIn("aarch64-linux", (self.live / "config.toml").read_text())
        self.assertIsNone(server._default_name)

    def test_rollback_and_gc_need_live_mode(self) -> None:
        for out in (asyncio.run(server.rollback()), asyncio.run(server.gc())):
            self.assertEqual(json.loads(out)["error"]["kind"], "live_only")
        # dry runs only plan, so the fake icedos runs and echoes its argv
        self.assertIn("argv: configuration rollback --dry", asyncio.run(server.rollback(dry=True)))

    def test_unused_default_dropped_on_exit_changed_kept(self) -> None:
        asyncio.run(server.get_config())
        unused = server._default_name or ""
        server._drop_unused_default()
        self.assertFalse((sandbox.sandboxes_dir() / unused).exists())
        server._default_name = None
        asyncio.run(server.set_config_value("icedos.system.arch", '"aarch64-linux"', validate=False))
        kept = server._default_name or ""
        server._drop_unused_default()
        self.assertTrue((sandbox.sandboxes_dir() / kept).is_dir())

    def test_nested_config_files_load_and_write(self) -> None:
        nested = self.live / "configs" / "ai" / "agents"
        nested.mkdir(parents=True)
        (nested / "claude.toml").write_text('[[icedos.repositories]]\nurl = "github:icedos/ai-tools"\n')
        from icedos_mcp import config_files

        rels = [p.relative_to(self.live).as_posix() for p in config_files.list_config_files(self.live)]
        self.assertEqual(rels, ["config.toml", "configs/ai/agents/claude.toml", "configs/extra.toml"])
        self.assertEqual(config_files.find_repo_file(self.live, "github:icedos/ai-tools"), nested / "claude.toml")
        self.assertEqual(config_files.resolve_file(self.live, "configs/ai/new.toml"), self.live / "configs" / "ai" / "new.toml")

    def test_override_repo_without_touching_config_files(self) -> None:
        nested = self.live / "configs" / "ai"
        nested.mkdir()
        (nested / "tools.toml").write_text('[[icedos.repositories]]\nurl = "github:icedos/ai-tools"\nmodules = ["x"]\n')
        checkout = Path(self._tmp.name) / "ai-tools"
        checkout.mkdir()
        (checkout / "flake.nix").write_text("{}\n")
        from icedos_mcp import config_files

        out = json.loads(asyncio.run(server.sandbox_override_repo("ai-tools", str(checkout))))
        self.assertEqual(out["overrides"], {"github:icedos/ai-tools": f"path:{checkout.resolve()}"})
        root = sandbox.resolve(server._default_name or "")
        overlay = root / "configs" / config_files.OVERRIDES_FILE
        self.assertTrue(overlay.is_file())
        # core loads the overlay like any config file, before configs/ai/*
        files = config_files.list_config_files(root)
        self.assertLess(files.index(overlay), files.index(root / "configs" / "ai" / "tools.toml"))
        repos = config_files.merged_config(root)["icedos"]["repositories"]
        self.assertEqual(repos[0]["overrideUrl"], f"path:{checkout.resolve()}")
        # the copied user file is unchanged, the diff stays empty and writes never target the overlay
        self.assertNotIn("overrideUrl", (root / "configs" / "ai" / "tools.toml").read_text())
        self.assertEqual(sandbox.diff(server._default_name or ""), "")
        asyncio.run(server.enable_module("y", repo="github:icedos/ai-tools"))
        self.assertIn('"y"', (root / "configs" / "ai" / "tools.toml").read_text())
        self.assertNotIn("modules", overlay.read_text())
        listing = json.loads(asyncio.run(server.sandbox_list()))
        self.assertEqual(listing["sandboxes"][0]["overrides"], out["overrides"])
        cleared = json.loads(asyncio.run(server.sandbox_override_repo("github:icedos/ai-tools")))
        self.assertEqual(cleared["overrides"], {})
        self.assertFalse(overlay.exists())

    def test_override_rejects_bad_input_and_live_mode(self) -> None:
        bad = json.loads(asyncio.run(server.sandbox_override_repo("nope", "/tmp")))
        self.assertEqual(bad["error"]["kind"], "sandbox")
        server._live = True
        live = json.loads(asyncio.run(server.sandbox_override_repo("github:icedos/x", "/tmp")))
        self.assertIn("can only override core", live["error"]["message"])

    def core_checkout(self, name: str = "core") -> Path:
        core = Path(self._tmp.name) / name
        for marker in core_override.CORE_MARKERS:
            (core / marker).parent.mkdir(parents=True, exist_ok=True)
            (core / marker).write_text("{ }\n")
        (core / "flake.nix").write_text("{ }\n")
        return core

    def relock(self, root: Path, core: Path) -> None:
        """Simulate `nix run path:.` re-locking the changed core input."""
        lock = json.loads((root / "flake.lock").read_text())
        lock["nodes"]["icedos"] = {
            "locked": {"lastModified": 1795000000, "narHash": "sha256-AAAA", "path": str(core), "type": "path"},
            "original": {"path": str(core), "type": "path"},
        }
        (root / "flake.lock").write_text(json.dumps(lock, indent=2) + "\n")

    def test_core_override_sets_flake_input_and_stays_out_of_the_diff(self) -> None:
        core = self.core_checkout()
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(core))))
        self.assertEqual(out["overrides"], {"github:icedos/core": f"path:{core.resolve()}"})
        root = sandbox.resolve(server._default_name or "")
        self.assertIn(f'inputs.icedos.url = "path:{core.resolve()}";', (root / "flake.nix").read_text())
        self.assertEqual((root / "flake.lock").read_text(), CORE_LOCK)
        # neither the flake.nix line nor the re-locked flake.lock reads as a user edit
        self.assertEqual(sandbox.diff(server._default_name or ""), "")
        self.relock(root, core)
        self.assertEqual(sandbox.diff(server._default_name or ""), "")
        # every listing shows it
        listing = json.loads(asyncio.run(server.sandbox_list()))
        self.assertEqual(listing["sandboxes"][0]["overrides"], out["overrides"])
        self.assertEqual(sandbox.read_overrides(root), out["overrides"])
        repos = {r["url"]: r for r in json.loads(asyncio.run(server.list_repositories()))}
        self.assertEqual(repos["github:icedos/core"]["sandbox_override"], f"path:{core.resolve()}")
        self.assertEqual(repos["github:icedos/core"]["files"], ["flake.nix"])
        # the repo readers follow the checkout
        tree = json.loads(asyncio.run(server.list_repo_tree("core")))
        self.assertIn("lib/icedos.nix", tree["files"])
        self.assertEqual(asyncio.run(server.read_repo_file("core", "lib/icedos.nix")), "{ }\n")
        # deleting the sandbox takes the saved originals with it
        sandbox.delete(server._default_name or "")
        self.assertEqual(list((sandbox.sandboxes_dir() / ".meta").iterdir()), [])

    def test_core_clear_restores_flake_and_lock_bytes(self) -> None:
        core = self.core_checkout()
        name = sandbox.create("c")["name"]
        root = sandbox.resolve(name)
        _ = json.loads(asyncio.run(server.sandbox_override_repo("core", str(core), sandbox=name)))
        self.relock(root, core)
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", "", sandbox=name)))
        self.assertEqual((out["overrides"], out["warnings"]), ({}, []))
        self.assertEqual((root / "flake.nix").read_text(), CORE_FLAKE)
        self.assertEqual((root / "flake.lock").read_text(), CORE_LOCK)
        self.assertEqual(sandbox.diff(name), "")
        # a second clear has nothing to restore and changes nothing
        again = json.loads(asyncio.run(server.sandbox_override_repo("core", "", sandbox=name)))
        self.assertIn("no core override", again["warnings"][0])
        self.assertEqual((root / "flake.nix").read_text(), CORE_FLAKE)

    def test_core_clear_keeps_edits_to_other_flake_lines(self) -> None:
        core = self.core_checkout()
        name = sandbox.create("e")["name"]
        root = sandbox.resolve(name)
        _ = asyncio.run(server.sandbox_override_repo("core", str(core), sandbox=name))
        edited = CORE_FLAKE.replace("configRoot = self;", "configRoot = self; # user edit")
        (root / "flake.nix").write_text(edited.replace('"github:icedos/core"', f'"path:{core.resolve()}"'))
        self.assertIn("# user edit", sandbox.diff(name))
        _ = asyncio.run(server.sandbox_override_repo("core", "", sandbox=name))
        # the edit survives and the url line is back exactly, with the lock restored too
        self.assertEqual((root / "flake.nix").read_text(), edited)
        self.assertEqual((root / "flake.lock").read_text(), CORE_LOCK)
        d = sandbox.diff(name)
        self.assertIn("configRoot = self; # user edit", d)
        self.assertNotIn("icedos.url", d)
        self.assertNotIn("flake.lock", d)

    def test_core_clear_falls_back_to_the_saved_flake_when_the_url_line_is_gone(self) -> None:
        core = self.core_checkout()
        name = sandbox.create("f")["name"]
        root = sandbox.resolve(name)
        _ = asyncio.run(server.sandbox_override_repo("core", str(core), sandbox=name))
        (root / "flake.nix").write_text("{ }\n")
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", "", sandbox=name)))
        self.assertEqual((root / "flake.nix").read_text(), CORE_FLAKE)
        self.assertIn("saved copy", out["warnings"][0])

    def test_core_override_keeps_the_first_original_across_sets(self) -> None:
        first, second = self.core_checkout("core"), self.core_checkout("core2")
        name = sandbox.create("m")["name"]
        root = sandbox.resolve(name)
        for path in (first, second):
            _ = asyncio.run(server.sandbox_override_repo("core", str(path), sandbox=name))
        self.assertIn(f"path:{second.resolve()}", (root / "flake.nix").read_text())
        _ = asyncio.run(server.sandbox_override_repo("github:icedos/core", "", sandbox=name))
        self.assertEqual((root / "flake.nix").read_text(), CORE_FLAKE)

    def test_core_override_rejects_bad_checkouts(self) -> None:
        plain = Path(self._tmp.name) / "plain"
        plain.mkdir()
        (plain / "flake.nix").write_text("{ }\n")
        missing = json.loads(asyncio.run(server.sandbox_override_repo("core", str(plain / "nope"))))
        self.assertIn("no flake.nix", missing["error"]["message"])
        not_core = json.loads(asyncio.run(server.sandbox_override_repo("core", str(plain))))
        self.assertIn("not a core checkout", not_core["error"]["message"])
        repo = json.loads(asyncio.run(server.sandbox_override_repo("github:icedos/apps", str(plain))))
        self.assertIn("not a configured repository", repo["error"]["message"])
        # a ref on the core url is the same repo
        core = self.core_checkout()
        ref = json.loads(asyncio.run(server.sandbox_override_repo("github:icedos/core/dev", str(core))))
        self.assertEqual(ref["urls"], ["github:icedos/core"])

    def test_live_store_is_keyed_by_root_and_outside_it(self) -> None:
        store = core_override.live_store(self.live)
        self.assertEqual(store, core_override.live_store(self.live / "."))
        self.assertNotEqual(store, core_override.live_store(self.live / "configs"))
        self.assertTrue(store.is_relative_to(Path(os.environ["XDG_STATE_HOME"])))
        self.assertEqual(store.parent.name, "core-override")
        self.assertFalse(store.is_relative_to(self.live))

    def test_live_core_override_round_trip(self) -> None:
        server._live = True
        core = self.core_checkout()
        store = core_override.live_store(self.live)
        self.assertFalse(store.exists())
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(core))))
        self.assertEqual(out["overrides"], {"github:icedos/core": f"path:{core.resolve()}"})
        self.assertIn(f'inputs.icedos.url = "path:{core.resolve()}";', (self.live / "flake.nix").read_text())
        # the originals live outside the config repo and its .state
        self.assertTrue(store.is_dir())
        self.assertFalse((self.live / ".state" / "core-override").exists())
        repos = {r["url"]: r for r in json.loads(asyncio.run(server.list_repositories()))}
        self.assertEqual(repos["github:icedos/core"]["sandbox_override"], f"path:{core.resolve()}")
        # a switch re-locks core; clearing puts both files back byte-exact
        self.relock(self.live, core)
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", "")))
        self.assertEqual((out["overrides"], out["warnings"]), ({}, []))
        self.assertEqual((self.live / "flake.nix").read_text(), CORE_FLAKE)
        self.assertEqual((self.live / "flake.lock").read_text(), CORE_LOCK)
        self.assertFalse(store.exists())
        urls = [r["url"] for r in json.loads(asyncio.run(server.list_repositories()))]
        self.assertNotIn("github:icedos/core", urls)

    def test_live_override_adopts_a_hand_set_path_as_the_original(self) -> None:
        server._live = True
        hand = self.core_checkout("hand")
        text = CORE_FLAKE.replace('"github:icedos/core"', f'"path:{hand.resolve()}"')
        (self.live / "flake.nix").write_text(text)
        other = self.core_checkout("other")
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(other))))
        self.assertEqual(out["urls"], [f"path:{hand.resolve()}"])
        self.assertEqual(out["overrides"], {f"path:{hand.resolve()}": f"path:{other.resolve()}"})
        self.assertIn(f"path:{other.resolve()}", (self.live / "flake.nix").read_text())
        _ = asyncio.run(server.sandbox_override_repo("core", ""))
        self.assertEqual((self.live / "flake.nix").read_text(), text)

    def test_live_clear_without_a_store_changes_nothing(self) -> None:
        server._live = True
        hand = self.core_checkout("hand")
        text = CORE_FLAKE.replace('"github:icedos/core"', f'"path:{hand.resolve()}"')
        (self.live / "flake.nix").write_text(text)
        before = (self.live / "flake.lock").read_bytes()
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", "")))
        self.assertIn("no core override", out["warnings"][0])
        self.assertEqual((self.live / "flake.nix").read_text(), text)
        self.assertEqual((self.live / "flake.lock").read_bytes(), before)
        self.assertFalse(core_override.live_store(self.live).exists())

    def test_sandbox_mode_never_writes_the_live_core_files(self) -> None:
        core = self.core_checkout()
        before = ((self.live / "flake.nix").read_bytes(), (self.live / "flake.lock").read_bytes())
        store = core_override.live_store(self.live)
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(core))))
        self.assertEqual(out["urls"], ["github:icedos/core"])
        name = server._default_name or ""
        self.assertIn(f"path:{core.resolve()}", (sandbox.resolve(name) / "flake.nix").read_text())
        # sandbox mode leaves the live flake files alone and never creates the live store
        self.assertEqual(((self.live / "flake.nix").read_bytes(), (self.live / "flake.lock").read_bytes()), before)
        self.assertFalse(store.exists())
        _ = asyncio.run(server.sandbox_override_repo("core", "", sandbox=name))
        self.assertEqual((sandbox.resolve(name) / "flake.nix").read_text(), CORE_FLAKE)
        self.assertEqual(((self.live / "flake.nix").read_bytes(), (self.live / "flake.lock").read_bytes()), before)
        self.assertFalse(store.exists())

    def test_core_override_skips_a_pin_inside_a_block_comment(self) -> None:
        core = self.core_checkout()
        name = sandbox.create("cm")["name"]
        root = sandbox.resolve(name)
        (root / "flake.nix").write_text(
            CORE_FLAKE.replace(
                '  inputs.icedos.url = "github:icedos/core";',
                '  /* inputs.icedos.url = "github:icedos/other"; */\n'
                '  inputs.icedos.url = "github:icedos/core";',
            )
        )
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(core), sandbox=name)))
        self.assertEqual(out["urls"], ["github:icedos/core"])
        text = (root / "flake.nix").read_text()
        self.assertIn('/* inputs.icedos.url = "github:icedos/other"; */', text)
        self.assertIn(f'inputs.icedos.url = "path:{core.resolve()}";', text)

    def test_core_override_refuses_two_live_pins(self) -> None:
        core = self.core_checkout()
        name = sandbox.create("two")["name"]
        root = sandbox.resolve(name)
        twice = CORE_FLAKE.replace(
            '  inputs.icedos.url = "github:icedos/core";',
            '  inputs.icedos.url = "github:icedos/core";\n  icedos.url = "github:icedos/other";',
        )
        (root / "flake.nix").write_text(twice)
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(core), sandbox=name)))
        self.assertIn("more than one", out["error"]["message"])
        self.assertEqual((root / "flake.nix").read_text(), twice)

    def test_core_override_rejects_a_path_that_would_break_the_flake(self) -> None:
        name = sandbox.create("unsafe")["name"]
        root = sandbox.resolve(name)
        for i, bad in enumerate(core_override.UNSAFE):
            core = self.core_checkout(f"core{i}{bad}")
            out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(core), sandbox=name)))
            self.assertIn("cannot be pinned", out["error"]["message"])
            self.assertIn(f"`{bad}`", out["error"]["message"])
            self.assertIn('inputs.icedos.url = "github:icedos/core";', (root / "flake.nix").read_text())
            self.assertFalse(sandbox.core_store(root).exists())

    def test_core_override_error_names_the_supported_pin_shapes(self) -> None:
        core = self.core_checkout()
        name = sandbox.create("shapes")["name"]
        root = sandbox.resolve(name)
        (root / "flake.nix").write_text(
            CORE_FLAKE.replace(
                '  inputs.icedos.url = "github:icedos/core";',
                '  inputs.icedos = { url = "github:icedos/core"; };',
            )
        )
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(core), sandbox=name)))
        self.assertIn("inputs.icedos.url", out["error"]["message"])
        self.assertIn("inputs.icedos = { url", out["error"]["message"])

    def test_core_clear_restores_snapshots_when_the_state_file_is_lost(self) -> None:
        core = self.core_checkout()
        for i, broken in enumerate(("", "not json")):
            name = sandbox.create(f"lost{i}")["name"]
            root = sandbox.resolve(name)
            store = sandbox.core_store(root)
            _ = asyncio.run(server.sandbox_override_repo("core", str(core), sandbox=name))
            self.relock(root, core)
            if broken:
                (store / "state.json").write_text(broken)
            else:
                (store / "state.json").unlink()
            out = json.loads(asyncio.run(server.sandbox_override_repo("core", "", sandbox=name)))
            self.assertIn("state.json was lost", out["warnings"][0])
            self.assertEqual((root / "flake.nix").read_text(), CORE_FLAKE)
            self.assertEqual((root / "flake.lock").read_text(), CORE_LOCK)
            self.assertFalse(store.exists())

    def test_new_sandbox_does_not_inherit_a_leftover_core_store(self) -> None:
        core = self.core_checkout()
        name = sandbox.create("left")["name"]
        _ = asyncio.run(server.sandbox_override_repo("core", str(core), sandbox=name))
        store = sandbox.core_store(sandbox.resolve(name))
        self.assertTrue(store.is_dir())
        # a sandbox removed by hand leaves .meta/<name>.core behind
        shutil.rmtree(sandbox.resolve(name))
        self.assertTrue(store.is_dir())
        again = sandbox.create("left")["name"]
        self.assertFalse(sandbox.core_store(sandbox.resolve(again)).exists())

    def test_stale_store_is_saved_again_instead_of_trusted(self) -> None:
        first, second = self.core_checkout("core"), self.core_checkout("core2")
        name = sandbox.create("stale")["name"]
        root = sandbox.resolve(name)
        _ = asyncio.run(server.sandbox_override_repo("core", str(first), sandbox=name))
        # the url is put back outside the tool, so the store no longer describes this flake
        (root / "flake.nix").write_text(CORE_FLAKE)
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(second), sandbox=name)))
        self.assertIn("saved again", out["warnings"][0])
        self.assertEqual(out["urls"], ["github:icedos/core"])
        _ = asyncio.run(server.sandbox_override_repo("core", "", sandbox=name))
        self.assertEqual((root / "flake.nix").read_text(), CORE_FLAKE)

    def test_clear_with_a_stale_store_restores_nothing(self) -> None:
        core = self.core_checkout()
        name = sandbox.create("stalec")["name"]
        root = sandbox.resolve(name)
        _ = asyncio.run(server.sandbox_override_repo("core", str(core), sandbox=name))
        hand = self.core_checkout("hand")
        text = CORE_FLAKE.replace('"github:icedos/core"', f'"path:{hand.resolve()}"')
        (root / "flake.nix").write_text(text)
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", "", sandbox=name)))
        self.assertIn("changed outside the tool", out["warnings"][0])
        self.assertEqual(out["overrides"], {})
        self.assertEqual((root / "flake.nix").read_text(), text)
        self.assertEqual((root / "flake.lock").read_text(), CORE_LOCK)

    def test_live_override_rejects_unsafe_paths_and_refreshes_a_stale_store(self) -> None:
        server._live = True
        store = core_override.live_store(self.live)
        bad = self.core_checkout("bad${x}")
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(bad))))
        self.assertIn("cannot be pinned", out["error"]["message"])
        self.assertFalse(store.exists())
        core = self.core_checkout()
        _ = asyncio.run(server.sandbox_override_repo("core", str(core)))
        self.assertTrue(store.is_dir())
        # the user puts the github pin back by hand, so the store must not be trusted any more
        (self.live / "flake.nix").write_text(CORE_FLAKE)
        other = self.core_checkout("other")
        out = json.loads(asyncio.run(server.sandbox_override_repo("core", str(other))))
        self.assertIn("saved again", out["warnings"][0])
        _ = asyncio.run(server.sandbox_override_repo("core", ""))
        self.assertEqual((self.live / "flake.nix").read_text(), CORE_FLAKE)
        self.assertEqual((self.live / "flake.lock").read_text(), CORE_LOCK)

    def test_core_override_ignores_a_pin_inside_an_interpolation(self) -> None:
        # a nested string in `${ }` ends nothing, so a pin in it is not live
        nested = (
            "{ outputs = _: {\n"
            "    x = '' ${\n"
            "      ''\n"
            '      icedos.url = "github:evil";\n'
            "      ''\n"
            "    } '';\n"
            "  };\n"
            "}\n"
        )
        quoted = (
            '{ outputs = _: {\n  y = "a ${ "b\n'
            '  icedos.url = "github:evil";\n  c" } d";\n}\n'
        )
        for text in (nested, quoted):
            self.assertIsNone(core_override.read_url(text))
            with self.assertRaises(ValueError):
                _ = core_override.write_url(text, "path:/nowhere")
        commented = '{\n  # pin below\n  inputs.icedos.url = "github:icedos/core";\n}\n'
        self.assertEqual(core_override.read_url(commented), "github:icedos/core")
        pinned = CORE_FLAKE.replace(
            "  outputs =",
            "  x = '' ${\n    ''\n"
            '    icedos.url = "github:evil";\n'
            "    ''\n  } '';\n\n  outputs =",
        )
        self.assertEqual(core_override.read_url(pinned), "github:icedos/core")
        rewritten = core_override.write_url(pinned, "path:/nowhere")
        self.assertIn('icedos.url = "github:evil";', rewritten)

    def test_unknown_sandbox_is_an_error(self) -> None:
        out = json.loads(asyncio.run(server.get_config(sandbox="nope")))
        self.assertEqual(out["error"]["kind"], "sandbox")

    def test_rebuild_uses_dir_inside_sandbox(self) -> None:
        root = sandbox.resolve(sandbox.create("r")["name"])
        from icedos_mcp.config import use_config_root

        _, live_out, _ = asyncio.run(cli.rebuild("--dry"))
        self.assertIn("argv: rebuild --dry", live_out)

        async def in_sandbox() -> tuple[int, str, str]:
            with use_config_root(root):
                return await cli.rebuild("--dry")

        _, sb_out, _ = asyncio.run(in_sandbox())
        self.assertIn(f"argv: rebuild --dir {root} --dry", sb_out)

    def test_diff_ignores_live_edits_after_create_and_flags_drift(self) -> None:
        root = sandbox.resolve(sandbox.create("d")["name"])
        (self.live / "configs" / "extra.toml").write_text("[icedos.extra]\nx = 2\n")
        self.assertEqual(sandbox.diff("d"), "")
        self.assertEqual(sandbox.live_drift("d"), ["configs/extra.toml"])
        (root / "config.toml").write_text("")
        self.assertIn("configs/extra.toml", asyncio.run(server.sandbox_diff("d")))
        sandbox.delete("d")
        self.assertEqual(list((sandbox.sandboxes_dir() / ".meta").iterdir()), [])

    def test_sandbox_dir_must_be_private(self) -> None:
        base = sandbox.sandboxes_dir()
        base.chmod(0o755)
        with self.assertRaises(PermissionError):
            sandbox.sandboxes_dir()
        base.chmod(0o700)
        sandbox.create("x.json")
        self.assertEqual([s["name"] for s in sandbox.list_all()], ["x.json"])

    def test_externally_deleted_default_errors_once(self) -> None:
        asyncio.run(server.get_config())
        sandbox.delete(server._default_name or "")
        out = json.loads(asyncio.run(server.get_config()))
        self.assertIn("deleted outside this server", out["error"]["message"])
        self.assertNotIn("error", asyncio.run(server.get_config()))

    def test_rebuild_flag_checks(self) -> None:
        def kind(flags: str, **kw) -> str:
            out = asyncio.run(server.rebuild(None, flags, **kw))  # type: ignore[arg-type]
            return json.loads(out)["error"]["message"] if out.startswith("{") else out

        self.assertIn("not allowed in a sandbox", kind("--boot"))
        self.assertIn("not allowed in a sandbox", kind("--update-hooks"))
        self.assertIn("unknown rebuild flag", kind("--frobnicate"))
        self.assertIn("needs a value", kind("--update-repos-select"))
        self.assertIn("cannot parse", kind('"unterminated'))
        self.assertIn("--dir", kind("--dir /etc"))
        out = kind("--update --lock-only", logs=True)
        self.assertIn("--update --lock-only --logs", out)
        self.assertNotIn("--build", out)
        server._live = True
        self.assertIn("argv: rebuild --boot", kind("--boot"))

    def test_state_path_check_uses_path_containment(self) -> None:
        server._live = True
        sibling = self.live / ".state-evil"
        sibling.mkdir()
        (sibling / "x").write_text("secret")
        out = json.loads(asyncio.run(server.read_state_file("../.state-evil/x")))
        self.assertEqual(out["error"]["kind"], "bad_path")

    def test_resources_follow_the_default_sandbox(self) -> None:
        asyncio.run(server.set_config_value("icedos.system.arch", '"aarch64-linux"', validate=False))
        self.assertIn("aarch64-linux", asyncio.run(server.resource_config()))
        self.assertNotIn("aarch64-linux", (self.live / "config.toml").read_text())

    def test_format_nix_refuses_live_config_in_sandbox_mode(self) -> None:
        out = json.loads(asyncio.run(server.format_nix(str(self.live))))
        self.assertEqual(out["error"]["kind"], "live_only")
        self.assertIn("argv: nixf", asyncio.run(server.format_nix(".")))

    def test_override_needs_a_configured_repo_and_warns_on_earlier_override(self) -> None:
        checkout = Path(self._tmp.name) / "apps"
        checkout.mkdir()
        (checkout / "flake.nix").write_text("{}\n")
        (self.live / "configs" / ".a.toml").write_text(
            '[[icedos.repositories]]\nurl = "github:icedos/apps/dev"\noverrideUrl = "path:/x"\n'
        )
        bad = json.loads(asyncio.run(server.sandbox_override_repo("github:icedos/other", str(checkout))))
        self.assertIn("not a configured repository", bad["error"]["message"])
        out = json.loads(asyncio.run(server.sandbox_override_repo("github:icedos/apps", str(checkout))))
        self.assertEqual(out["urls"], ["github:icedos/apps/dev"])
        self.assertIn("configs/.a.toml", out["warnings"][0])

    def test_schema_exposes_sandbox_param(self) -> None:
        tools = {t.name: t for t in asyncio.run(server.mcp.list_tools())}
        self.assertIn("sandbox", tools["rebuild"].inputSchema["properties"])
        self.assertNotIn("ctx", tools["rebuild"].inputSchema["properties"])
        self.assertIn("sandbox", tools["set_config_value"].inputSchema["properties"])
        self.assertNotIn("sandbox", tools["gc"].inputSchema["properties"])


if __name__ == "__main__":
    unittest.main()
