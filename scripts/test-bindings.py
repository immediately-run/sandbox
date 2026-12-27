"""Run the actual check in a disposable repository. No deployment or credentials."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest

CHECK = Path(__file__).with_name("check-bindings.py")
CONFIG = """name = "host"
workers_dev = false
preview_urls = false
[[env.staging.services]]
binding = "AUTH"
service = "identity-staging"
"""


class BindingTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.bin = root / "bin"
        self.bin.mkdir()
        stub = self.bin / "npx"
        stub.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > arguments\nexit 42\n')
        stub.chmod(0o700)
        self.arguments = root / "arguments"
        self.checker = root / "scripts" / CHECK.name
        self.checker.parent.mkdir()
        shutil.copyfile(CHECK, self.checker)
        self.worker = root / "worker" / "wrangler.toml"
        self.worker.parent.mkdir()
        self.worker.write_text(CONFIG)
        self.policy = root / "bindings.allow.json"
        self.approve(CONFIG)

    def approve(self, config):
        self.policy.write_text(json.dumps({"configs": {"worker/wrangler.toml": tomllib.loads(config)}}))

    def result(self, *args):
        return subprocess.run([sys.executable, "-I", self.checker, *args],
                              capture_output=True, check=False, env={**os.environ, "PATH": str(self.bin)}).returncode

    def test_environment_and_resource_are_checked(self):
        self.assertEqual(self.result(), 0)
        for config in [CONFIG.replace("identity-staging", "identity"),
                       CONFIG.replace("false", "true"),
                       CONFIG + '\n[[kv_namespaces]]\nbinding="DATA"\nid="new"',
                       CONFIG + '\n[env.other]\nr2_buckets=[{binding="B", bucket_name="other"}]',
                       CONFIG + '\n[[unsafe.bindings]]\nname="NEW"\ntype="secret_text"',
                       CONFIG + '\n[[d1_databases]]\nbinding="DB"\ndatabase_id="other"',
                       CONFIG + '\n[malformed']:
            with self.subTest(config=config):
                self.worker.write_text(config)
                self.assertNotEqual(self.result(), 0)

    def test_destructive_migration_requires_the_exact_reviewed_classes(self):
        for change in ['deleted_classes=["Old"]', 'renamed_classes=[{from="Old",to="New"}]']:
            config = CONFIG + '\n[[migrations]]\ntag="v2"\n' + change
            self.worker.write_text(config)
            self.assertNotEqual(self.result(), 0)
            self.approve(config)
            self.assertEqual(self.result(), 0)
            self.worker.write_text(config.replace("Old", "Other"))
            self.assertNotEqual(self.result(), 0)

    def test_workstation_checks_before_invocation_and_propagates_failure(self):
        args = ["--deploy", "worker/wrangler.toml", "--env", "staging"]
        self.assertEqual(self.result(*args), 42)
        self.assertEqual(self.arguments.read_text().splitlines(),
                         ["--no-install", "wrangler", "deploy", "--config", *args[1:]])
        self.arguments.unlink()
        self.worker.write_text(CONFIG.replace("identity-staging", "other"))
        self.assertNotEqual(self.result(*args), 0)
        self.assertFalse(self.arguments.exists())

    def test_missing_extra_and_alternate_configs_fail(self):
        self.assertNotEqual(self.result("--deploy", "../wrangler.toml"), 0)
        self.assertNotEqual(self.result("--deploy", "worker/wrangler.toml", "--env", "other"), 0)
        extra = self.worker.with_suffix(".jsonc")
        extra.write_text("{}")
        self.assertNotEqual(self.result(), 0)
        extra.unlink()
        self.worker.unlink()
        self.assertNotEqual(self.result(), 0)
        self.policy.write_text('{"configs":{}}')
        self.assertEqual(self.result(), 0)
        self.worker.write_text(CONFIG)
        self.assertNotEqual(self.result(), 0)

    def test_generated_config_redirects_fail_at_root_and_in_worker_directory(self):
        for directory in (self.policy.parent, self.worker.parent):
            with self.subTest(directory=directory.name):
                redirect = directory / ".wrangler" / "deploy" / "config.json"
                redirect.parent.mkdir(parents=True)
                self.assertEqual(self.result(), 0)
                # Even a redirect naming an approved config is not permitted.
                redirect.write_text(json.dumps({"configPath": os.path.relpath(self.worker, redirect.parent)}))
                self.assertEqual(self.result(), 1)
                redirect.unlink()
                redirect.symlink_to("missing.json")
                self.assertEqual(self.result(), 1)
                redirect.unlink()


if __name__ == "__main__":
    unittest.main()
