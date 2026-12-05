# Codex Quota Awareness

[中文](README.md) · [Changelog](CHANGELOG.md)

**Current source v0.8.0-rc.2 release candidate.** The package on GitHub Releases is the **v0.7.0 preview**. [Download the preview](https://github.com/Brickorbits9/codex-quota-awareness/releases/tag/v0.7.0)

Quota Awareness checks Codex usage during explicitly long-running tasks. It can save a progress checkpoint when either window hits a configured threshold or the service confirms a limit. Ordinary conversations and short tasks skip automatic quota checks.

## Install the candidate from source

Use **macOS or Linux, Git, and Node.js 24+**. Install the pinned Codex CLI first. The installer uses it to generate protocol types, build the package, and register the plugin. Quota features require a Codex session signed in with ChatGPT.

```sh
git clone https://github.com/Brickorbits9/codex-quota-awareness.git
cd codex-quota-awareness
npm install --prefix "$PWD/.local-codex" --no-save --no-audit --no-fund @openai/codex@0.172.0-alpha.2
export QUOTA_CODEX_BIN="$PWD/.local-codex/node_modules/.bin/codex"
"$QUOTA_CODEX_BIN" --version
"$QUOTA_CODEX_BIN" login status
node scripts/install.mjs
~/.local/bin/quota-awareness settings
```

If you need to sign in, run `"$QUOTA_CODEX_BIN" login`. To reproduce the verified candidate, check out `f80978a` before installing. The default prefix is `~/.local`. Add its `bin` directory to `PATH` to run the commands by name. Review and approve the plugin's Hooks in Codex before using them. [Verified commit](https://github.com/Brickorbits9/codex-quota-awareness/tree/f80978a3f5672e1aea27c8c559e0ce8e4974c373) · [Codex Hooks](https://learn.chatgpt.com/docs/hooks)

For an existing candidate bundle, use the matching source installer with `--tarball <path>` and `--sha256 <trusted digest>`. For an existing registration, add `--preserve-disabled` during upgrade to retain the plugin and MCP toggles. [Installation and removal](README.md#安装到-codex)

## Settings and decisions

Run `quota-awareness settings` to open the browser panel. It saves settings automatically and supports diagnostics, dark mode, and restoring defaults. The five-hour and seven-day thresholds each default to 8% remaining and can be adjusted independently. The automatic resumption toggle applies to registered local tasks waiting on quota. A manual `quota-awareness resume <task-id>` requests one checked resumption.

| `check_work_budget` status | Action |
| --- | --- |
| `continue` | Keep working |
| `short` | Use a smaller next step and keep working |
| `checkpoint` | Save progress and pause after a confirmed threshold hit |
| `rate_limited` | Save progress and pause after an explicit service limit |
| `unavailable` | Keep working when usage cannot be confirmed |
| `disabled` | Keep working with quota supervision off or bypassed |

Automatic checks for long tasks follow `recheckAt`. Concurrent checks in the same scope share a request. A healthy observation can be cached for up to 45 seconds when the file-backed account scope is verified. Failed reads cool down for three minutes, and pause decisions use fresh evidence. An explicit quota query is available while supervision is off.

## Resume work

Work checkpoints record completed work, verification, artifact references, and the next step. In the original Work conversation, ask to continue and supply the checkpoint ID if needed. When a checkpoint includes artifact hashes, run `quota-awareness checkpoint verify <checkpoint-id> --cwd <project>` on the connected device to check the local files. Work access requires a workspace that supports custom MCP plugins and a connected relay using the matching ChatGPT account and workspace. [Work setup](README.md#接入-chatgpt-work) · [Work MCP documentation](https://learn.chatgpt.com/docs/extend/mcp)

The local scheduler uses the pinned Codex CLI and runs registered tasks in dedicated Git worktrees. Before dispatch it verifies the account, workspace, worktree, permissions, and permitted hours. It checks quota when supervision is enabled. Start with a repository that already has a commit and a plan whose acceptance commands you trust. [Example plan](examples/two-step.json) · [Scheduler setup](README.md#使用本地调度器)

## Verification and compatibility

- The hosted matrix passed on macOS and Ubuntu with Node.js 24 and 26, including tests, the dependency audit, builds, and package checks. [CI results](https://github.com/Brickorbits9/codex-quota-awareness/actions/runs/47383627645)
- Live macOS checks covered isolated installation and removal, read-only quota queries, browser settings, and plugin discovery and settings read/write through Desktop App Server `0.173.0-alpha.4.1`. Desktop sidebar and native settings visuals still need verification.
- A real two-step local task passed both acceptance checks in the same Codex thread across separate scheduler ticks on `0.172.0-alpha.2`. Natural quota resets, system restart recovery, and Work resumption still need end-to-end verification. [Release criteria](docs/RELEASE_CRITERIA.md)

## Research and privacy

The product uses fixed thresholds. The separate simulator compares adaptive and baseline policies on paired synthetic workloads and includes reproducible sensitivity experiments. Optional local research logging starts only on request and supports export and deletion. Event records contain timings and decision states. The plugin stores task and checkpoint records in its local state directory. Use a private directory outside any scheduled Git repository. [Research and reproduction](research/README.md) · [Data and privacy](PRIVACY.md)
