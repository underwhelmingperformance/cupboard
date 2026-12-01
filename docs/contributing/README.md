# Contributing

This page gets you from a fresh clone to a working checkout. It shows how to run
the CLI and the Workers from source, and which checks your change has to pass
before it can merge.

Before your first change, read [AGENTS.md](../../AGENTS.md). It sets out the
coding conventions, and the checks enforce many of them. Once you're set up,
[Architecture](./architecture.md) explains how the pieces of cupboard fit
together.

## What you need

You need these to install dependencies and run the unit tests:

- Node.js, using the version pinned in [`.node-version`][node-version]. The
  `engines.node` field in [`package.json`][package-manifest] specifies the
  minimum supported version. `.npmrc` sets `engine-strict=true`, so pnpm won't
  install anything on an older Node. There's no build step for the CLI. Node
  runs its TypeScript directly, using `--experimental-transform-types`.
- pnpm, using the version pinned in the `packageManager` field in
  [`package.json`][package-manifest]. If you run `corepack enable`, Corepack
  installs the pinned version on first use.

  Nix builds use the pnpm package selected in [`flake.nix`][flake]. That version
  can differ from the workspace pin. The build only uses pnpm to fetch packages
  and install them from the lockfile.

- pre-commit, to install the Git hooks. The hook that checks commit messages
  downloads a wrapscallion release binary on first use, so it needs network
  access the first time that it runs.

You also need these for some of the slower checks:

- Nix. The conformance suite and the end-to-end suites need it, and so do the
  action unit tests (`pnpm test:actions`, part of `check:test`), some of which
  run `nix store verify`, and the `update:conformance-oracle` and
  `update:flake-deps` scripts. CI installs the version pinned in
  [`actions/install-nix/versions.env`][nix-installer-versions]. The conformance
  suite uses the separate `conformanceNix` output from [`flake.nix`][flake].
- Docker, or another container engine that Testcontainers can drive. The
  remote-store end-to-end suite needs it, and so does the remote-store part of
  the publish pipeline suite, `pnpm e2e:pipeline`, which skips that part when no
  container engine is running.

[node-version]: ../../.node-version
[package-manifest]: ../../package.json
[flake]: ../../flake.nix
[nix-installer-versions]: ../../actions/install-nix/versions.env

## Setting up

Install the dependencies and the Git hooks:

```sh
pnpm install
pre-commit install
```

`pre-commit install` sets up two hooks: one that runs before each commit, and
one that checks the commit message.

The workspace sets `minimumReleaseAge` to 1,440 minutes. This means pnpm won't
install a version of a dependency that was published less than a day ago.

To add a dependency, use `pnpm add`, or `pnpm add -D` for a development
dependency. Scope it to the package that needs it with
`--filter @cupboard/<name>`. For example:

```sh
pnpm add -D --filter @cupboard/cli some-package
```

For a dependency in the default catalogue, use its `catalog:` reference, such as
`pnpm add --filter @cupboard/cli zod@catalog:`. Use `--save-catalog` only when
intentionally adding or updating a catalogue entry.

## Finding your way around

The repository is a pnpm workspace. Most of the code is in `packages/`:

| Path                 | What's in it                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------- |
| `packages/cli`       | The `cupboard` CLI: pushing, managing tenants and keys, deploying, printing Nix config.  |
| `packages/server`    | The control Worker, the tenant Worker, and the tenant Worker's `CupboardServer` object.  |
| `packages/protocol`  | The oRPC contract for the admin API (in `src/contract`) and the schemas that it shares.  |
| `packages/nix-store` | NAR and narinfo parsing, store paths, hashes and branded scalars. Pure; runs in Workers. |
| `packages/nix`       | The live Nix client, which reads the local store or talks to the daemon. Node only.      |
| `packages/shared`    | Attestation verification, the shared Octokit client, retries and typed errors.           |
| `packages/logger`    | Logging configuration on LogTape, with JSON-lines and GitHub Actions sinks.              |
| `packages/reporter`  | Progress output for the terminal and as JSON.                                            |
| `packages/cli-ui`    | Interactive terminal output and prompts, built with Clack on top of the reporter.        |

The rest of the repository contains the GitHub Actions, the test suites and the
tooling:

| Path                | What's in it                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| `actions/`          | The GitHub Actions, with their TypeScript source in `actions/src`.                                     |
| `tests/e2e`         | End-to-end suites that run against a Worker under Miniflare.                                           |
| `tests/conformance` | Tests that check the TypeScript Nix client against a pinned `nix` binary.                              |
| `tests/perf`        | Benchmarks for pushing and for reuse.                                                                  |
| `tests/fixtures`    | Test data, including the fixture that imitates an earlier release.                                     |
| `tests/support`     | Code that the suites share: the test server, Nix helpers and a stub OIDC issuer.                       |
| `scripts/`          | Repository tooling: the binary build, releases, generated references, dependency and migration checks. |
| `docs/`             | Documentation for users, operators and contributors.                                                   |

The public actions are `setup`, `build-paths`, `push`, `attest` and
`attest-attach`. The actions `plan`, `prepare`, `build-cohort` and
`resolve-cupboard` are internal steps of the reusable workflows. Callers don't
use them directly.

## Running the CLI from source

`pnpm cli` runs the CLI straight from its source, `packages/cli/src/main.ts`.
You don't need to build anything first:

```sh
pnpm cli --help
pnpm cli push https://cupboard.example.workers.dev/t/acme "$PWD/result"
```

pnpm runs the script in `packages/cli`, so the CLI resolves a relative path
against that directory. Give paths as absolute paths, as `"$PWD/result"` does
here.

To build the single-file executable that a release ships, run
`pnpm build:binary`. [Releasing](./releases.md#the-binaries) describes what it
produces.

## Running the Workers locally

You can run the whole server on your own machine:

1. Copy the example secrets file:

   ```sh
   cp packages/server/.dev.vars.example packages/server/.dev.vars
   ```

   `.dev.vars` is ignored by Git. The example file explains each setting. Set
   `CUPBOARD_LOCAL_DEV` to `1` or `true`. `wrangler dev` serves plain HTTP, and
   without this setting the Worker refuses every plain HTTP request. It also
   lets a local OIDC issuer work over plain HTTP. To claim the local deployment,
   also set `CUPBOARD_SIGNUP_SECRET`. The claim is refused without it, even with
   `CUPBOARD_LOCAL_DEV` set.

2. Stop any local Workers and initialise the local databases:

   ```sh
   pnpm dev:setup
   ```

   This command prepares both local D1 databases and records the completed
   deployment transitions. Applying only the SQL migrations leaves lifecycle
   writes unavailable. `pnpm dev` does not run setup automatically.

   Setup and `pnpm dev` both use `packages/server/.wrangler/state`. Setup is
   local only. Repeating setup preserves data when all transitions are already
   complete. Setup refuses unfinished transitions or existing application data
   whose transitions are incomplete, including a deployment claimed before any
   tenants were created.

   To start a fresh local deployment after a refusal, stop the local Workers and
   preserve the state directory before running setup again. Choose an unused
   backup path:

   ```sh
   mv packages/server/.wrangler/state packages/server/.wrangler/state.backup
   pnpm dev:setup
   ```

   The backup includes the previous local D1, R2, KV and Durable Object data.
   Setup does not reset existing data or perform the staged deployment
   transitions that a deployed server requires.

3. Start the server:

   ```sh
   pnpm dev
   ```

`pnpm dev` first regenerates the TypeScript types for the Worker bindings. It
then runs `wrangler dev` with both Worker configurations. The control Worker,
the tenant Worker and its Durable Object all run together, using Wrangler's
local stand-ins for D1, R2, KV and the queue.

### What doesn't work locally

You can't push to a local server. When the CLI pushes, it uploads NARs to
Cloudflare's S3-compatible endpoint for R2, using a temporary R2 credential.
Miniflare doesn't provide that endpoint.

The end-to-end tests get round this. Their harness,
`tests/support/cupboard-server.ts`, writes the bytes straight into the local
bucket instead. If you want to try a real push, deploy a development build.

## Deploying a development build

To deploy your working tree to your own Cloudflare account, run this from the
checkout:

```sh
pnpm cli deploy
```

`deploy` is another name for `cupboard init`. It creates any resources that
don't exist yet, finding them by name. It then applies the migrations and
uploads both Workers. The [operator guide](../operator/deploying.md) describes
its options.

When you run `deploy` from source, it always bundles your working tree. A
released `cupboard` binary behaves differently. It deploys the Worker bundles
built into it, even when you run it inside a checkout. Pass `--from-tree` to
make it bundle the working tree instead.

There's also a `deploy` script, which you run with `pnpm run deploy`. On its
own, `pnpm deploy` runs pnpm's built-in `deploy` command, which is unrelated.
The script runs the same guarded `cupboard deploy` command from the working
tree. Use that command for schema preparation, control database transfer and
Worker uploads. Applying both D1 migration directories directly cannot perform
the validated cutover.

## Checking your change

`pnpm check` schedules all checks defined by the `check:*` scripts. It starts
the server and end-to-end suites first and runs at most two checks at a time,
with explicit CPU budgets for test workers. Each check reports its duration;
failures do not prevent the remaining checks from running. The scripts suite
uses one worker because its tests create additional build and database
subprocesses. You need Nix and Docker to run the full gate. Run it on x86-64
Linux, arm64 Linux or macOS on Apple silicon. The flake has no outputs for
x86-64 macOS, so the conformance suite fails there. The binary build script
refuses that host, so the suites that build a release archive fail too.

When adding a `check:*` script, register it in
[`scripts/check-runner.ts`][check-runner] too. The scheduler rejects scripts
that its plan does not recognise.

Interrupting `pnpm check` cancels active checks. On Unix, cleanup terminates
their process groups, including descendants whose parents have already exited.

CI runs the source checks in separate jobs. The required `check` context
succeeds only when all source jobs and every conformance platform succeed. A
failed, cancelled or skipped prerequisite prevents success. The aggregator in
[`ci.yml`][ci-workflow] uses `always()` to evaluate those results after a
failure or cancellation.

[ci-workflow]: ../../.github/workflows/ci.yml
[check-runner]: ../../scripts/check-runner.ts

| Script                            | What it does                                                                                                                                                                                       | What it needs                                                        |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `check:deps`                      | Runs `syncpack lint` over the workspace's `package.json` files.                                                                                                                                    |                                                                      |
| `check:action-bundles`            | Checks that the native build action's generated bundles match its TypeScript source.                                                                                                               |                                                                      |
| `check:format`                    | Runs `prettier --check .`.                                                                                                                                                                         |                                                                      |
| `check:lint`                      | Runs ESLint in three processes, for `packages/server`, the other packages and the rest, so that no process keeps every TypeScript program and each fits in Node's default heap.                    |                                                                      |
| `check:knip`                      | Runs Knip, to find unused and unlisted dependencies.                                                                                                                                               |                                                                      |
| `check:types`                     | Runs each package's `check:types`. The server's script also checks that the Wrangler binding types are current.                                                                                    |                                                                      |
| `check:types:root`                | Runs `tsc` over `actions/`, `scripts/` and the shared test code.                                                                                                                                   |                                                                      |
| `check:types:tests`               | Runs `tsc` for `tests/e2e`.                                                                                                                                                                        |                                                                      |
| `check:types:conformance`         | Runs `tsc` for `tests/conformance`.                                                                                                                                                                |                                                                      |
| `check:types:perf`                | Runs `tsc` for `tests/perf`.                                                                                                                                                                       |                                                                      |
| `check:types:predecessor-fixture` | Runs `tsc` for the fixture that imitates an earlier release.                                                                                                                                       |                                                                      |
| `check:test`                      | Runs workspace unit tests, Workers tests, action tests and script tests with bounded concurrency.                                                                                                  |                                                                      |
| `check:migrations`                | Replays the D1 migrations in SQLite in every order that a deploy can apply them, and checks the drizzle journal's order. See [Checking the migrations](./architecture.md#checking-the-migrations). |                                                                      |
| `check:flake-deps`                | Checks that `pnpm-deps-hash.json` was recorded from the current `pnpm-lock.yaml`.                                                                                                                  |                                                                      |
| `check:conformance-oracle`        | Checks that each recorded oracle Nix version matches its generated settings table.                                                                                                                 |                                                                      |
| `check:conformance`               | Runs the Nix conformance suite.                                                                                                                                                                    | Nix, and network access to build or substitute `.#conformanceNix`.   |
| `check:e2e`                       | Runs the end-to-end suites.                                                                                                                                                                        | Nix. Some cases also need Linux, the daemon socket and a C compiler. |
| `check:e2e-remote-store`          | Runs the remote Nix store suite, against an `ssh-ng` store in a container.                                                                                                                         | Nix and Docker.                                                      |

Locally, end-to-end cases skip when a required daemon, compiler or platform is
unavailable. Linux CI starts a trusted Nix daemon and rejects all
collection-time and runtime skips in the general end-to-end suite. The isolated
GC suite starts its own daemon and does not require a host daemon or compiler.
The conformance suite is different. If it can't build its reference copy of Nix,
it fails rather than skipping.

Two more test tiers aren't part of `pnpm check`. `pnpm e2e:pipeline` runs a
consumer repository's whole publication job, and `pnpm bench:push` runs the
benchmarks. [Testing](./testing.md) describes every tier.

### Running only what you need

While you work, you can run just the checks that your change affects. For
example:

```sh
pnpm --filter @cupboard/cli test
pnpm --filter @cupboard/cli exec vitest run src/commands/push.test.ts
pnpm --filter @cupboard/server test
pnpm test:actions
pnpm test:scripts
pnpm check:lint
pnpm run '/^check:types/'
pnpm check --group server --concurrency 1
```

The pre-commit hooks also catch a lot. When you commit, they run `check:deps`,
`check:flake-deps`, `check:format`, `check:lint`, `check:knip` and every script
whose name starts with `check:types`, because a change in one project can break
the types of another. A script that type-checks a project runs in the hooks only
if its name starts with `check:types`. The hooks run only when files that they
check have changed. If you change the flake lock or the oracle data, the hooks
also run the conformance oracle test, which needs Nix. They run some standard
file-hygiene checks too, and lint the workflows and actions with `actionlint`
and `zizmor`.

Run the full `pnpm check` before you push. CI runs each required source suite
once and also checks:

- the conformance suite on three systems;
- a build of the flake;
- a smoke test of the release binary;
- the publication pipeline tier.

### Fixing problems automatically

`pnpm fix` fixes what it can for you. It runs `syncpack format`,
`prettier --write .` and ESLint with `--fix`, in the same three processes as
`check:lint`.

## Keeping generated files up to date

Some files in the repository are generated from others. When you change the
source of one of these files, run its command to regenerate it. A test or check
fails while the generated file is out of date.

| Command                                     | What it regenerates                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------------- |
| `pnpm update:cli-reference`                 | `docs/reference/cli.md`, from each command's help.                                     |
| `pnpm update:actions-reference`             | `docs/reference/actions.md`, from the YAML of the actions and reusable workflows.      |
| `pnpm update:action-bundles`                | The build action's main, worker and post-job JavaScript bundles, from TypeScript.      |
| `pnpm update:conformance-oracle`            | `tests/conformance/oracle.json` and the Nix settings table for each system. Needs Nix. |
| `pnpm update:flake-deps`                    | `pnpm-deps-hash.json`, after the lockfile changes. Needs Nix.                          |
| `pnpm fixtures:generate`                    | `tests/fixtures/simple`. Needs `nix-store`.                                            |
| `pnpm --filter @cupboard/server cf:typegen` | `worker-configuration*.d.ts`, after a change to the Wrangler configuration.            |

The native `build-paths` action uses GitHub's Node 24 runtime. Author its
entrypoints and cleanup in TypeScript, then regenerate the bundles. Do not edit
the generated JavaScript. The other composite actions continue to derive their
toolchain from the repository's pins.

### Database schemas and migrations

cupboard has two D1 databases. The shared schema is selected by
`packages/server/src/db/shared-d1-schema.ts`, with migrations in
`packages/server/drizzle-d1` and configuration in `drizzle.config.d1.ts`. The
control schema is in `packages/server/src/db/control-d1-schema.ts`, with
migrations in `packages/server/drizzle-control-d1` and configuration in
`drizzle.config.control-d1.ts`. Each tenant's Durable Object also has its own
SQLite database. Its schema is in `packages/server/src/db/schema.ts`, and its
migrations are in `packages/server/drizzle`, configured by `drizzle.config.ts`.
[Architecture](./architecture.md) explains what each database contains.

## Writing commit messages

Commit messages follow [Conventional Commits], and the body must be wrapped at
72 columns. [wrapscallion] checks both. It runs as the `commit-msg` hook on your
machine, and in CI on every pull request and merge-queue run. The repository has
no `.wrapscallion.toml`, so wrapscallion uses its defaults. If the hook rejects
your message, it prints a correctly wrapped version that you can use instead.

The hook, [`scripts/wrapscallion-hook.ts`][wrapscallion-hook], runs a
wrapscallion release binary at the same version as the CI check. It downloads
the binary into `cupboard/wrapscallion` in your user cache directory. That
directory is `$XDG_CACHE_HOME` when the variable specifies an absolute path.
Otherwise it is `~/.cache` on Linux, `~/Library/Caches` on macOS and
`%LOCALAPPDATA%` on Windows. The script contains the SHA-256 digest of each
release binary, and it checks the binary against that digest before every run.
It downloads the binary again when the cached copy has a different digest, and
refuses to run a download with a different digest.

The Linux binaries are dynamically linked against glibc and need its ELF
interpreter at `/lib64/ld-linux-x86-64.so.2` or `/lib/ld-linux-aarch64.so.1`. By
default NixOS links that path to the stub from `environment.stub-ld`, which
cannot start the binary. `programs.nix-ld` links it to nix-ld instead, and
`environment.ldso` can link it to any other loader, such as glibc's own. The
hook treats any loader other than the stub and nix-ld as a working interpreter.

nix-ld starts the binary with the loader in `NIX_LD_x86_64_linux` or
`NIX_LD_aarch64_linux`, or in `NIX_LD` when the system-specific variable is
unset. When the variable that nix-ld reads is unset or empty, nix-ld uses
`/run/current-system/sw/share/nix-ld/lib/ld.so`, which `programs.nix-ld`
installs. The hook therefore works without `NIX_LD`, for example when a Git GUI
starts it without your session variables.

The hook stops before it downloads anything, and tells you what is missing, in
three cases: on NixOS when the interpreter path is missing or links to the stub,
on NixOS when the interpreter is nix-ld and the loader that nix-ld would use
does not exist, and on any other system without the interpreter.

[wrapscallion-hook]: ../../scripts/wrapscallion-hook.ts

The history uses these types: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`,
`ci` and `chore`. Add a scope for the area that you changed, such as `cli`,
`server`, `cache`, `ci`, `e2e` or `deps`. Mark a breaking change with `!`, as in
`feat(cli)!:`.

In the body, explain the problem first and then the change, in prose. For
example:

```text
fix(cli): recover built provenance from hook outputs

When Nix omits build-start activity from its JSON log, publication
cannot attribute a built subject even if the post-build hook reports the
output. Provenance-required publication therefore fails.

For a single attempt, accept a hook output whose deriver matches an
ultimate store path as evidence of a local build. Keep rejecting missing
hook events, non-local outputs, and ambiguous retries. Tests cover the
recovered subject and both rejection cases.
```

## Opening a pull request

Before you open a pull request, run `pnpm check` and regenerate any generated
files that your change affects. CI runs on pull requests and again in the merge
queue. Renovate keeps the dependencies up to date.

[Conventional Commits]: https://www.conventionalcommits.org/
[wrapscallion]: https://github.com/underwhelmingperformance/wrapscallion
