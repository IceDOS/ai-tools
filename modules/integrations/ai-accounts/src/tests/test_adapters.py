import sqlite3
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from ai_accounts import adapters
from ai_accounts.config import Account, Config


class AdapterTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.env = mock.patch.dict(os.environ, {
            "AI_ACCOUNTS_STATE": str(root / "state"),
            "XDG_RUNTIME_DIR": str(root / "run"),
            "DBUS_SESSION_BUS_ADDRESS": "unix:path=/real/bus",
        })
        self.env.start()
        self.real = root / "real"
        self.real.mkdir()
        (self.real / "settings.json").write_text("{}")
        self.cfg = Config(real_dirs={a: str(self.real) for a in ("claude", "pi-agent", "antigravity", "opencode")},
                          bins={"claude": "/x/claude", "antigravity": "/x/agy", "pi-agent": "/x/pi", "opencode": "/x/opencode"},
                          bus_talk=["org.kde.*"])

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def test_default_account_changes_nothing(self):
        launch = adapters.prepare(Account("claude", "default"), self.cfg)
        self.assertEqual((launch.env, launch.args), ({}, []))

    def test_claude_shared(self):
        (self.real / "projects").mkdir()
        acct = Account("claude", "work")
        launch = adapters.prepare(acct, self.cfg)
        self.assertEqual(launch.env, {"CLAUDE_CONFIG_DIR": str(acct.dir)})
        self.assertTrue((acct.dir / "projects").is_symlink())

    def test_claude_isolated_has_no_links(self):
        acct = Account("claude", "solo", "isolated")
        adapters.prepare(acct, self.cfg)
        self.assertFalse((acct.dir / "settings.json").exists())

    def test_pi_agent_shared_keeps_auth_private(self):
        (self.real / "auth.json").write_text('{"openrouter": {"type": "api_key", "key": "k"}}')
        (self.real / "sessions").mkdir()
        acct = Account("pi-agent", "work")
        launch = adapters.prepare(acct, self.cfg)
        self.assertEqual((launch.env, launch.args), ({"PI_CODING_AGENT_DIR": str(acct.dir)}, []))
        self.assertTrue((acct.dir / "sessions").is_symlink())
        self.assertFalse((acct.dir / "auth.json").exists())
        self.assertTrue((acct.dir / "settings.json").is_file())
        self.assertFalse((acct.dir / "settings.json").is_symlink())

    def test_pi_agent_logged_in_needs_auth(self):
        acct = Account("pi-agent", "work")
        self.assertFalse(adapters.logged_in(acct))
        acct.dir.mkdir(parents=True)
        (acct.dir / "auth.json").write_text("{}")
        self.assertTrue(adapters.logged_in(acct))

    def test_ollama_key(self):
        acct = Account("ollama", "work")
        acct.dir.mkdir(parents=True)
        (acct.dir / "key").write_text("sk-1\n")
        self.assertEqual(adapters.prepare(acct, self.cfg).env, {"OLLAMA_API_KEY": "sk-1"})

    def test_ollama_without_key_not_logged_in(self):
        acct = Account("ollama", "work")
        self.assertFalse(adapters.logged_in(acct))
        with self.assertRaises(adapters.NotLoggedIn):
            adapters.prepare(acct, self.cfg)

    def test_logged_in_needs_nonempty_creds(self):
        acct = Account("claude", "work")
        acct.dir.mkdir(parents=True)
        (acct.dir / ".credentials.json").write_text("")
        self.assertFalse(adapters.logged_in(acct))
        (acct.dir / ".credentials.json").write_text("{}")
        self.assertTrue(adapters.logged_in(acct))

    def test_antigravity_isolated_uses_home_and_proxy(self):
        acct = Account("antigravity", "work", "isolated")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7) as start:
            launch = adapters.prepare(acct, self.cfg)
        home = acct.dir / "home"
        self.assertEqual(launch.env["HOME"], str(home))
        self.assertTrue(launch.env["DBUS_SESSION_BUS_ADDRESS"].startswith("unix:path="))
        self.assertEqual(launch.keep_fds, (7,))
        self.assertTrue((home / "settings.json").is_symlink())
        self.assertTrue((home / ".gemini").is_dir())
        self.assertFalse((home / ".gemini").is_symlink())
        self.assertEqual(start.call_args.args[0], "unix:path=/real/bus")
        self.assertEqual(start.call_args.args[2], ["org.kde.*"])

    def test_antigravity_seed_skips_quota_cache_control_files(self):
        cli = self.real / ".gemini" / "antigravity-cli"
        cache = cli / "cache"
        cache.mkdir(parents=True)
        (cli / "settings.json").write_text("{}")
        (cache / "quota_cache.json").write_text("REAL-CACHE")
        (cache / "quota_fetch.lock").write_text("REAL-LOCK")
        (cache / "usage.json").write_text("seed")
        acct = Account("antigravity", "work")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct, self.cfg)
        own = acct.dir / "home" / ".gemini" / "antigravity-cli" / "cache"
        self.assertFalse((own / "quota_cache.json").exists())
        self.assertFalse((own / "quota_fetch.lock").exists())
        self.assertEqual((own / "usage.json").read_text(), "seed")

        (own / "quota_cache.json").write_text("MINE")
        (own / "quota_fetch.lock").write_text("MINE-LOCK")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct, self.cfg)
        self.assertEqual((own / "quota_cache.json").read_text(), "MINE")
        self.assertEqual((own / "quota_fetch.lock").read_text(), "MINE-LOCK")

    def test_antigravity_shared_keeps_token_private(self):
        gem = self.real / ".gemini"
        for rel in adapters.AGY_PRIVATE:
            (gem / rel).parent.mkdir(parents=True, exist_ok=True)
            (gem / rel).write_text("REAL")
        (gem / "settings.json").write_text("{}")
        acct = Account("antigravity", "work")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct, self.cfg)
        home_gem = acct.dir / "home" / ".gemini"
        for rel in adapters.AGY_PRIVATE:
            self.assertFalse((home_gem / rel).exists())
        self.assertTrue((home_gem / "settings.json").is_symlink())

    def test_antigravity_data_dir_outside_home(self):
        data = self.real.parent / "share-gemini"
        (data / "antigravity-cli").mkdir(parents=True)
        (data / "antigravity-cli" / "settings.json").write_text('{"from": "data"}')
        self.cfg.data_dirs = {"antigravity": str(data)}
        acct = Account("antigravity", "work")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct, self.cfg)
        own = acct.dir / "home" / ".gemini" / "antigravity-cli" / "settings.json"
        self.assertEqual(json.loads(own.read_text()), {"from": "data"})

    def test_login_plans(self):
        argv, env, hint = adapters.login_plan(Account("antigravity", "work"), self.cfg)
        self.assertEqual((argv, env), (["/x/agy"], {}))
        self.assertIn("agy", hint)
        argv, env, hint = adapters.login_plan(Account("claude", "work"), self.cfg)
        self.assertEqual(argv, ["/x/claude"])
        self.assertIn("/login", hint)
        argv, _, _ = adapters.login_plan(Account("ollama", "work"), self.cfg)
        self.assertIsNone(argv)

    def test_claude_settings_seeded_and_merged(self):
        (self.real / "settings.json").write_text('{"theme": "dark", "model": "sonnet"}')
        self.cfg.managed = {"claude": {"statusLine": {"command": "alimit"}}}
        acct = Account("claude", "work", settings={"model": "opus"})
        adapters.prepare(acct, self.cfg)
        f = acct.dir / "settings.json"
        self.assertFalse(f.is_symlink())
        self.assertEqual(json.loads(f.read_text()),
                         {"theme": "dark", "model": "opus", "statusLine": {"command": "alimit"}})
        self.assertEqual(json.loads((self.real / "settings.json").read_text())["model"], "sonnet")

    def test_antigravity_settings_and_owned_entries(self):
        cli = self.real / ".gemini" / "antigravity-cli"
        (cli / "log").mkdir(parents=True)
        (cli / "settings.json").write_text("{}")
        (cli / "cli.log").symlink_to("log/cli-1.log")
        self.cfg.managed = {"antigravity": {"statusLine": {"type": "command", "command": "bar"}}}
        acct = Account("antigravity", "work")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct, self.cfg)
        own = acct.dir / "home" / ".gemini" / "antigravity-cli"
        self.assertEqual(json.loads((own / "settings.json").read_text())["statusLine"]["command"], "bar")
        self.assertFalse(os.path.lexists(own / "cli.log"))
        self.assertFalse(os.path.lexists(own / "log"))

    def test_antigravity_builtin_survives_agy_reextract(self):
        cli = self.real / ".gemini" / "antigravity-cli"
        (cli / "builtin" / "skills").mkdir(parents=True)
        (cli / "builtin" / ".checksum").write_text("builtin:real")
        acct = Account("antigravity", "work")
        own = acct.dir / "home" / ".gemini" / "antigravity-cli" / "builtin"
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct, self.cfg)
            self.assertFalse(own.is_symlink())
            self.assertEqual((own / ".checksum").read_text(), "builtin:real")
            # agy deletes builtin and extracts a new one when its checksum differs.
            shutil.rmtree(own)
            own.mkdir()
            (own / ".checksum").write_text("builtin:account")
            adapters.prepare(acct, self.cfg)
        self.assertEqual((own / ".checksum").read_text(), "builtin:account")
        self.assertEqual((cli / "builtin" / ".checksum").read_text(), "builtin:real")

    def test_antigravity_builtin_link_becomes_copy(self):
        cli = self.real / ".gemini" / "antigravity-cli"
        (cli / "builtin").mkdir(parents=True)
        (cli / "builtin" / ".checksum").write_text("builtin:real")
        acct = Account("antigravity", "work")
        own = acct.dir / "home" / ".gemini" / "antigravity-cli" / "builtin"
        own.parent.mkdir(parents=True)
        own.symlink_to(cli / "builtin")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct, self.cfg)
        self.assertFalse(own.is_symlink())
        self.assertEqual((own / ".checksum").read_text(), "builtin:real")

    def test_agent_settings_file_written(self):
        acct = Account("pi-agent", "work", settings={"model": "x/y"})
        adapters.prepare(acct, self.cfg)
        self.assertEqual(json.loads((acct.dir / "settings.json").read_text()), {"model": "x/y"})

    def test_no_settings_writes_nothing(self):
        acct = Account("claude", "work")
        adapters.prepare(acct, self.cfg)
        self.assertFalse((acct.dir / adapters.LEDGER).exists())
        self.assertEqual((acct.dir / "settings.json").read_text(), "{}")

    def test_antigravity_settings_shared_newest_wins(self):
        cli = self.real / ".gemini" / "antigravity-cli"
        cli.mkdir(parents=True)
        real_s = cli / "settings.json"
        real_s.write_text('{"from": "real"}')
        os.utime(real_s, (1000, 1000))

        acct_a = Account("antigravity", "a")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct_a, self.cfg)
        a_s = acct_a.dir / "home" / ".gemini" / "antigravity-cli" / "settings.json"
        a_s.write_text('{"from": "a"}')
        os.utime(a_s, (3000, 3000))
        os.utime(real_s, (1000, 1000))

        acct_b = Account("antigravity", "b")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct_b, self.cfg)
        b_s = acct_b.dir / "home" / ".gemini" / "antigravity-cli" / "settings.json"
        self.assertEqual(json.loads(b_s.read_text()), {"from": "a"})
        self.assertEqual(json.loads(real_s.read_text()), {"from": "a"})

    def test_antigravity_default_pulls_newest_account(self):
        cli = self.real / ".gemini" / "antigravity-cli"
        cli.mkdir(parents=True)
        real_s = cli / "settings.json"
        real_s.write_text('{"from": "real"}')
        os.utime(real_s, (1000, 1000))

        acct_a = Account("antigravity", "a")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct_a, self.cfg)
        a_s = acct_a.dir / "home" / ".gemini" / "antigravity-cli" / "settings.json"
        a_s.write_text('{"from": "a"}')
        os.utime(a_s, (3000, 3000))

        adapters.prepare(Account("antigravity", "default"), self.cfg)
        self.assertEqual(json.loads(real_s.read_text()), {"from": "a"})

    def test_antigravity_managed_keys_applied_after_copy(self):
        cli = self.real / ".gemini" / "antigravity-cli"
        cli.mkdir(parents=True)
        real_s = cli / "settings.json"
        real_s.write_text('{"from": "real", "model": "old"}')
        os.utime(real_s, (1000, 1000))

        acct_a = Account("antigravity", "a")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct_a, self.cfg)
        a_s = acct_a.dir / "home" / ".gemini" / "antigravity-cli" / "settings.json"
        a_s.write_text('{"from": "a", "model": "a_model"}')
        os.utime(a_s, (3000, 3000))

        self.cfg.managed = {"antigravity": {"model": "managed_model"}}
        acct_b = Account("antigravity", "b")
        with mock.patch.object(adapters.dbusproxy, "start", return_value=7):
            adapters.prepare(acct_b, self.cfg)
        b_s = acct_b.dir / "home" / ".gemini" / "antigravity-cli" / "settings.json"
        self.assertEqual(json.loads(b_s.read_text()), {"from": "a", "model": "managed_model"})

    def test_opencode_shared(self):
        (self.real / "opencode.json").write_text("{}")
        (self.real / "cli.json").write_text("{}")
        (self.real / "plugins").mkdir()
        acct = Account("opencode", "work")
        launch = adapters.prepare(acct, self.cfg)
        self.assertEqual(launch.env, {
            "OPENCODE_CONFIG_DIR": str(acct.dir),
            "OPENCODE_DB": str(acct.dir / "opencode.db"),
        })
        self.assertTrue((acct.dir / "plugins").is_symlink())
        self.assertFalse((acct.dir / "cli.json").is_symlink())
        self.assertTrue((acct.dir / "opencode.json").is_file())
        self.assertFalse((acct.dir / "opencode.json").is_symlink())

    def test_opencode_account_keeps_its_own_cli_settings(self):
        (self.real / "cli.json").write_text("{}")
        acct = Account("opencode", "work")
        acct.dir.mkdir(parents=True)
        (acct.dir / "cli.json").symlink_to(self.real / "cli.json")
        adapters.prepare(acct, self.cfg)
        own = acct.dir / "cli.json"
        self.assertFalse(own.is_symlink())
        own.write_text('{"theme": {"name": "nord"}}')
        adapters.prepare(acct, self.cfg)
        self.assertIn("nord", own.read_text())
        self.assertEqual((self.real / "cli.json").read_text(), "{}")

    def test_opencode_never_uses_the_shared_service(self):
        (self.real / "service.json").write_text('{"password": "real"}')
        for acct in (Account("opencode", "work"), Account("opencode", "solo", "isolated")):
            acct.dir.mkdir(parents=True)
            if acct.name == "work":  # link left by an older ai-account
                (acct.dir / "service.json").symlink_to(self.real / "service.json")
            adapters.prepare(acct, self.cfg)
            self.assertEqual((acct.dir / "service.json").read_text(), '{"disabled": true}\n')
        self.assertEqual((self.real / "service.json").read_text(), '{"password": "real"}')

    def test_opencode_isolated_has_no_links(self):
        acct = Account("opencode", "solo", "isolated")
        adapters.prepare(acct, self.cfg)
        self.assertFalse((acct.dir / "opencode.json").exists())

    def test_opencode_logged_in_needs_active_credential(self):
        acct = Account("opencode", "work")
        self.assertFalse(adapters.logged_in(acct))
        acct.dir.mkdir(parents=True, exist_ok=True)
        db_path = acct.dir / "opencode.db"
        db_path.touch()
        self.assertFalse(adapters.logged_in(acct))

        con = sqlite3.connect(db_path)
        con.execute("CREATE TABLE credential (id TEXT, integration_id TEXT, active INT, value TEXT)")
        con.commit()
        con.close()
        self.assertFalse(adapters.logged_in(acct))

        con = sqlite3.connect(db_path)
        con.execute("INSERT INTO credential VALUES ('c1', 'opencode-go', 0, '{}')")
        con.commit()
        con.close()
        self.assertFalse(adapters.logged_in(acct))

        con = sqlite3.connect(db_path)
        con.execute("INSERT INTO credential VALUES ('c2', 'opencode-go', 1, '{}')")
        con.commit()
        con.close()
        self.assertTrue(adapters.logged_in(acct))

    def test_opencode_login_plan(self):
        acct = Account("opencode", "work")
        cmd, env, hint = adapters.login_plan(acct, self.cfg)
        self.assertEqual(cmd, ["/x/opencode", "auth", "login"])
