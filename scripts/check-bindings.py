#!/usr/bin/env python3
"""Check every Worker config against the repository's reviewed policy (IR-24)."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tomllib

ROOT = Path(__file__).resolve().parents[1]


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate policy key")
        result[key] = value
    return result


def files(root):
    def fail(error):
        raise error

    for directory, dirs, names in os.walk(root, onerror=fail):
        directory = Path(directory)
        # Wrangler checks for this redirect before selecting its default config.
        if directory.relative_to(root).parts[-2:] == (".wrangler", "deploy") and (
            "config.json" in names or "config.json" in dirs
        ):
            redirect = (directory / "config.json").relative_to(root)
            raise ValueError(f"{redirect}: Wrangler config redirects are not allowed")
        dirs[:] = [d for d in dirs if d not in (".git", "node_modules")]
        if any((directory / d).is_symlink() for d in dirs):
            raise ValueError("use a checkout without linked directories")
        for name in names:
            if name.lower() in ("wrangler.toml", "wrangler.json", "wrangler.jsonc"):
                path = directory / name
                if path.is_symlink() or name != "wrangler.toml" or not path.is_file():
                    raise ValueError(f"{path.relative_to(root)}: expected a regular wrangler.toml")
                yield path


def check(root):
    policy = root / "bindings.allow.json"
    if policy.is_symlink():
        raise ValueError("the policy must be a regular file")
    configs = json.loads(policy.read_text(encoding="utf-8"), object_pairs_hook=unique)["configs"]
    if not isinstance(configs, dict):
        raise ValueError("configs must be a map")
    seen = set()
    for path in files(root):
        key = path.relative_to(root).as_posix()
        if key not in configs:
            raise ValueError(f"{key}: unapproved Worker configuration")
        seen.add(key)
        with path.open("rb") as source:
            config = tomllib.load(source)
        # Compare the complete parsed configuration. A new Wrangler binding kind, a
        # different target under an old name or a migration must all get owner review.
        # Compare JSON encodings because in Python True == 1.
        if json.dumps(config, sort_keys=True, allow_nan=False) != json.dumps(
            configs[key], sort_keys=True, allow_nan=False
        ):
            raise ValueError(f"{key}: differs from bindings.allow.json")
    if set(configs) != seen:
        raise ValueError("an approved Worker configuration is missing")
    return configs


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--deploy", help="deploy this checked repository-relative config")
    parser.add_argument("--env", help="named environment for --deploy")
    args = parser.parse_args()
    configs = check(ROOT)
    if args.deploy is None:
        if args.env is not None:
            parser.error("--env requires --deploy")
        print(f"Checked {len(configs)} Worker configuration(s)")
        return 0
    if args.deploy.startswith("-") or args.deploy not in configs:
        parser.error("unapproved configuration path")
    command = ["npx", "--no-install", "wrangler", "deploy", "--config", args.deploy]
    if args.env is not None:
        if not args.env or args.env.startswith("-") or args.env not in configs[args.deploy].get("env", {}):
            parser.error("unapproved environment")
        command.extend(["--env", args.env])
    return subprocess.run(command, cwd=ROOT, check=False).returncode


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(f"Worker binding check failed: {error}")
