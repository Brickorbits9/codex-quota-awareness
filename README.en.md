# Codex Quota Awareness

Quota Awareness monitors confirmed Codex usage windows for explicitly long-running tasks. It keeps ordinary conversations free of automatic quota reads. The five-hour and seven-day pause thresholds can be set independently from the local browser panel. The public package is a preview. [GitHub releases](https://github.com/Brickorbits9/codex-quota-awareness/releases)

The local Git scheduler runs registered steps in a dedicated worktree. After a quota hold, resumption depends on the user's settings, current quota, account, worktree and the task's operating hours. A Work checkpoint records progress for later use in the same conversation. Availability of Desktop and Work entry points depends on the client and workspace.

Requirements are macOS or Linux, Node.js 24+, Git and a signed-in Codex CLI. The local scheduler uses the pinned `codex-cli 0.172.0-alpha.2` protocol. Run `node scripts/install.mjs` from the source tree or supply a verified release bundle with `--tarball` and its release digest with `--sha256`. Start the local settings panel with `quota-awareness settings`.

The research simulator uses synthetic resource units. Optional local event logging is described in the research instructions. [中文使用说明](README.md) · [Research reproduction](research/README.md) · [Data and privacy](PRIVACY.md)
