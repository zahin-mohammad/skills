# Quota: cooldowns, weights and outcomes

## Cooldowns — scope them to what ran out

A cooldown broader than the limit hides healthy models: one model's weekly cap, recorded as a cooldown on the whole `claudeAgent` bucket, also hides a healthy Opus. Read the error, then pick the narrowest key. When in doubt, cool down the one model that failed: if its neighbours are out too, they fail fast and get their own cooldowns.

| The error says… | Key | Example |
| :--- | :--- | :--- |
| One model's cap (weekly model limit, "Fable limit"), or a quota message that names one model | `<provider>:<model>` | `cooldown claudeAgent:claude-fable-5-2 --until <reset ISO>` |
| A quota group on a shared harness without a usage probe ("third-party quota") | quoted glob | `cooldown 'someprovider:claude-*' 2h --broad` |
| The whole account or plan, with nothing narrower named ("usage limit reached" from Codex) | bucket | `cooldown codex --until <reset ISO> --broad` |
| Transient 429 / overloaded with no reset time | bucket, short | `cooldown codex 15m --broad` |

- **Any key that blocks more than one configured model is refused without `--broad`.** The refusal lists `affects`. Narrow the key before you add the flag.
- **Antigravity has separate quota groups, never one account-wide limit** (the usage probes below handle this when `agy` is signed in): Gemini models in one group and Claude/GPT models in another, each with its own 5-hour and weekly limits. Its "Individual quota reached (<model>)" error is about that model's group. Record it with `report --outcome quota` only: that re-reads usage and cools the whole group until the real reset, so don't add a manual glob on top. Never cool down the whole `antigravity` provider or bucket: on 2026-11-25 one Gemini error recorded that way blocked every Antigravity model for 5½ days while both groups had quota.

- **A key over two quota groups cools only the exhausted one.** With a probe, `cooldown antigravity --broad` while only Gemini is out writes one `provider:model` cooldown per Gemini model and saves nothing for the Claude group (`saved: false`, `split.cooled` / `split.spared`). Without a probe, a key spanning both Antigravity groups is refused (`spans_quota_groups`). `--force` keeps the key as asked: only when the owner wants every model held.
- **Cooldowns are for quota errors, with a `--reason`.** A `--broad` cooldown without one is saved as `manual cooldown (no --reason)` with a warning. To keep work off a provider that has quota (the owner says "Claude only"), use `--exclude <key>` on picks or lower its weight through `t3-swarm-setup`; a fake 24-hour cooldown outlives the instruction and reads like a quota error later.
- **Model not advertised:** a dispatch T3 refuses because the provider doesn't offer the model is `report --outcome unavailable` (a `blocked` report whose `--reason` says so counts too). That model is skipped for 24 h and `doctor` lists it until it leaves the config. `doctor --capabilities <file|->` checks every configured model against `orchestrator_capabilities` output (an unsearched call; wrap a searched one as `{ "search": "<term>", ...result }`).

- When the error gives a reset time ("resets in 1h42m", "until Nov 24"), pass it as a duration (`1h42m`, `7d`) or `--until <ISO time>`; don't leave the 60-minute default on a limit that lasts a day.
- Always quote globs (zsh fails on an unquoted `*`).
- Read the `cooldown` output: `affects` lists every configured model you just blocked, and `warnings` says when no Lead is left. If that's wider than intended, `clear-cooldown <key>` and use a narrower one.

## Usage probes — read the real quota instead of guessing

The swarm reads each provider's real remaining quota from its own CLI. No probe runs a model turn or uses tokens, so the probe decides, not the error text:

| Provider | Probe | What it reports |
| :--- | :--- | :--- |
| `antigravity` | `agy -p /usage --output-format json` | Quota groups (Gemini; Claude and GPT), each with a weekly and a 5-hour window |
| `codex` | `codex app-server`, JSON-RPC `account/rateLimits/read` | The account's limits (e.g. weekly and 5-hour), plus any limit tied to one model |
| `claudeAgent` | `claude -p /usage --output-format json` | The session, the all-models week, and per-model weeks (e.g. Fable), as % used with a reset time |
| others (e.g. Cline) | none (no usage command) | Error-driven cooldowns only |

- **Picks:** a model is skipped while any quota group covering it has a window at or below `defaults.usageMinRemaining` (default 0.02, i.e. 2%), until that window refreshes. The pick lists it under `usageBlocked` with the reason (`usage:Week (Fable) weekly 0% until <reset>`). Models in other groups stay available: a Fable cap leaves Opus alone.
- **`report --outcome quota`** re-probes that provider. If a group is exhausted, the cooldown uses the provider's own reset time (replacing any guessed `--reset`; the output shows `usage.replacedReset`), and every configured model in that group gets its own `provider:model` cooldown (`usage.alsoCooled`). If nothing is exhausted, the error was transient: the cooldown lasts at most `defaults.transientQuotaMinutes` (15). A probe only sees the limits its CLI lists, so a second quota error on the same model within `defaults.quotaSkipHours` while the probe still shows headroom keeps the reported `--reset`: that's a limit the probe doesn't list.
- **Manual `cooldown`** on one probed provider's models re-probes too: an exhausted group is cooled until its real reset, and a group with quota left is never held past its next refresh (the output shows `usage` and a warning).
- Snapshots are cached in `~/.t3/swarm/usage.json` for `defaults.usageTtlMinutes` (5); probes run in parallel before the health lock (a few seconds when the cache is stale). `doctor` shows the latest snapshot per provider under `usage`, with a warning for any configured model no group covers (that model isn't checked).
- **Fails open:** if a CLI is missing, signed out, slow or prints something unexpected, nothing is blocked; picks carry a `hookWarnings` line and `doctor` says why. Sign in to the CLI on the machine that runs `swarm.mjs`.
- The probes only read; the Claude probe saves no session and loads no MCP servers or hooks. Codex may also offer one-off "rate limit reset" credits; the swarm never uses them.
- Off switch: `"usageProbes": { "<provider>": false }` in `config.json`, or `T3_SWARM_USAGE_PROBES=off` for all. `T3_SWARM_AGY`, `T3_SWARM_CODEX` and `T3_SWARM_CLAUDE` point at other binaries.

## Weights

Routing follows `weights` in `config.json`: each billing bucket gets work in proportion to its weight (e.g. Claude 10, Codex 5, Gemini 1), and `--avoid <bucket>` scales that bucket down (×0.5 by default) instead of excluding it. Don't hand-pick a different model to spare a quota; if the shares are wrong, change the weights through `t3-swarm-setup`. A weight of `0` means "only when nothing else is available".

- **`singleBucket: true`** on `pick-lead` / `pick-worker(s)` means every eligible candidate bills to one quota bucket (the others are cooled down, excluded or tiny): `--avoid` is a no-op and a swarm drains that one quota in parallel. Tell the user in one line (`singleBucketWarning`) and prefer Mode 1 or solo over Mode 2 until another bucket is back.
- **Outcomes steer weights:** `report --model <provider:model> --outcome done|blocked|quota` after each delegate returns. A model blocked twice in a row (or on 30%+ of 3+ tasks) gets its weight decayed until a `done`; `doctor` lists `outcomeDecay`, and `clear-outcomes` resets it. `report --outcome quota` also cools that model down (`--reset <time>`).
- **Recent quota errors** (from `report --outcome quota`) keep Lead picks off that bucket for `defaults.quotaSkipHours` (4 h) while another bucket is healthy.

## Recording outcomes

`report --model <provider:model> --outcome done|blocked|quota [--run <runId>] [--stream <name>] [--slot <waveSlot>] [--reset <duration|ISO>] [--reason "..."]` after each delegate (worker or Lead) returns:

- Counts go to `health.outcomes[<provider:model>]` (`done`, `blocked`, `quota`, `streakBlocked`, `lastOutcome`, `lastAt`) and one line to `~/.t3/swarm/history.jsonl`.
- **Weight decay:** 2+ `blocked` in a row scales that model's weight by 0.5 per step (×0.25, then ×0.125); 3+ `blocked` at a 30%+ block rate gives ×0.25; never below ×0.1. A `done` resets the streak. `pick-worker(s)` and `doctor` show it as `outcomeDecay`; `clear-outcomes [<provider:model>]` resets it.
- **`--outcome quota`** cools that model down until `--reset` (else `defaults.cooldownMinutes`) and records a recent quota error on its bucket, which keeps Lead picks off that bucket for `defaults.quotaSkipHours` (default 4) while another bucket is healthy. If the model is the run's Lead (`--run`) and it was dispatched under 5 minutes ago, it also picks the next Lead (`leadFailover`), returning the failed Lead's turn credit.
- `--slot` (or `--run` + `--model`) frees that pick's place in the wave cap.

## Quota hook

`~/.t3/swarm/hooks.mjs` may export `async function checkQuota(provider, model, bucket)` returning `{ available, reason? }`. Its failures fail open (picks go on) but are never silent: a load failure shows as `hookError` and a warning in `doctor`, and a throw during a pick shows in that pick's `hookWarnings`.

