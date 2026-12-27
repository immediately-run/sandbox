# Worker binding checks

Run these commands from a clean checkout with Python 3.11 or later. They need no credentials.

```sh
python3 -I scripts/check-bindings.py
python3 -I scripts/test-bindings.py
```

The check compares each parsed `wrangler.toml` to its repository-relative entry under
`configs` in `bindings.allow.json`. An empty map permits no Worker configs. The policy
pins the complete configuration, including each environment, target account resource
and migration. Comments and TOML formatting can change freely. A new compatibility
date or entry point also needs a policy change. Keep secrets out of both files.
Use a normal checkout with regular files. The check skips Git internals and installed
Node dependencies and rejects Wrangler JSON and JSONC files and
`.wrangler/deploy/config.json` redirects anywhere in the checked tree.

Require the code owner's review for policy changes. To remove or rename a Durable
Object class, explicitly include the migration tag and every affected class in the
reviewed policy and name them in the PR. The checker cannot attest to a review.
The operator enables required code-owner reviews, protects the workflow and runs the
two commands in CI under IR-25. Root CODEOWNERS must remain effective.

For an authorized workstation deployment use
`python3 -I scripts/check-bindings.py --deploy wrangler.toml --env staging`,
substituting the approved config path and environment. Omit the environment only for
an approved top-level deployment. The wrapper checks every config before invoking
the local Wrangler CLI. Use an isolated checkout with trusted dependencies and no
generated config redirects. Never use a deploy credential for a PR check.

These checks are local to each repository. Keep the copies of the check and its tests
in deploy, space-service, sandbox and immediately-run-site-main in sync when changing
the policy format. Each repository carries its own allowed resources.
