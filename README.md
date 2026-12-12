# zahin-mohammad/skills

A collection of reusable [Agent Skills](https://agentskills.io) by [Zahin Mohammad](https://github.com/zahin-mohammad), installable individually with [`npx skills`](https://skills.sh).

## Installation

Browse available skills in this repository:

```bash
npx skills@latest add zahin-mohammad/skills --list
```

Install specific skills globally with `--skill`:

```bash
# Install automatic routing and the T3 execution skills
npx skills@latest add zahin-mohammad/skills --skill t3-orchestrator --skill t3-swarm --skill t3-swarm-setup -g -a antigravity --copy
```

When developing locally across multiple harnesses (`~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/skills`, `~/.agents/skills`), symlink each skill to this repo's `skills/<name>` directory instead of copying so updates land everywhere without drift.

See each skill's documentation for harness-specific flags and setup steps.

## Skills

| Skill | Description | Docs |
| :--- | :--- | :--- |
| **[`t3-orchestrator`](skills/t3-orchestrator/SKILL.md)** | Automatically choose solo work, review, direct workers, parallel workers or a dedicated Lead. Track budgets and verified results. | [Guide](docs/t3-swarm/README.md#automatic-routing) |
| **[`t3-swarm`](skills/t3-swarm/SKILL.md)** | Quota-aware worker and Lead execution for [T3 Code](https://t3.codes) with multi-workstream boards, remote boxes, and an optional live view. | [Guide](docs/t3-swarm/README.md) |
| **[`t3-box-router`](skills/t3-box-router/SKILL.md)** | Machine placement for [T3 Code](https://t3.codes): picks this machine or a linked always-on box for each delegated task, books capacity slots, hands back the T3 target and Git handoff, and works standalone or as `t3-swarm`'s box skill. Install on orchestrating machines only. | [Guide](docs/t3-box-router/README.md) |
| **[`t3-swarm-setup`](skills/t3-swarm-setup/SKILL.md)** | Interactive auto-discovery & setup wizard for `t3-swarm`. Inspects enabled T3 Code providers and writes `~/.t3/swarm/config.json`. | [Guide](docs/t3-swarm/README.md#1-auto-configure-from-your-enabled-t3-providers) |

## Repository Layout

```text
.
├── skills/
│   └── <skill-name>/       # Lean, installable skill (SKILL.md, references/, scripts/)
└── docs/
    └── <skill-name>/       # Extended documentation, architecture diagrams, and media
```

Large images and walkthrough docs live under `docs/<skill-name>/` so `npx skills` installs stay small and fast.

## License

[MIT](LICENSE)
