# Anti Empty Error

`dsh-anti-empty-error` — a DeepSeek Harness plugin that stops a turn from dying
when the model answers with nothing usable.

Package: `dsh-anti-empty-error` · version 1.0.0 · MIT · DSH ≥ 0.2.2

## The problem it solves

`deepseek-v4.1-flash` sometimes ends a reply with only the raw control markers
of a tool call it never made:

```
</｜DSML｜ invoke>
</｜DSML｜ calls>
```

The adapters treat "no content blocks" as `EMPTY_RESPONSE`, but this reply *has*
one text block — so it is classified as a normal `stop`. The turn settles, no
tool ran, nothing is retried, and the conversation looks dead.

The same model also leaks whole tool calls into the text channel
(`<parameter name="old_string">…</parameter>` plus the closing markers), which
is the same failure: the model wanted to act, the action never became a tool
call.

## How it works

One hook, on the `llm/stream` waterfall:

1. Watch the chunks of every conversation request and keep the assistant text.
2. At the final `finish`, if the reason is `stop` **and** no tool call was
   streamed **and** the text has no visible content once control markers are
   removed, replace the finish with an `EMPTY_RESPONSE` failure.
3. `dsh-agent-loop` takes its normal error path (`agent/request-error`), and the
   built-in `dsh-llm-retry` retries the step with the configured policy
   (default: 5 retries, 500 ms–10 s backoff). The degenerate attempt is settled
   as a non-surface `assistant/attempt`, so it never becomes history.
4. If every retry is degenerate, the turn fails with a real error instead of
   ending empty.

The request is never modified, history is never rewritten, and no harness file
is touched.

### What counts as empty

| Case | Handled |
| --- | --- |
| Only `</｜DSML｜ invoke>` / `</｜DSML｜ calls>` markers (single or double bars) | yes |
| Whitespace-only or zero-length reply | yes |
| A tool call written into the text channel (ends with the closing markers, contains an unquoted `<parameter name=…>`) | yes |
| Reasoning-only reply (thinking, no text, no tool call) | yes, configurable |
| Reply truncated by `max-tokens` | no — that is a different problem |
| Reply that *quotes* the markers in prose or inside code fences | no |
| Reply that already streamed a tool call | no |

## Install

```powershell
dsh plugin --profile desktop add dsh-anti-empty-error
```

Any profile name works — `desktop`, `web`, whatever you run:

```powershell
dsh plugin --profile web add dsh-anti-empty-error
```

From a checkout, source-install instead:

```powershell
dsh plugin --profile desktop add link:D:\path\to\dsh-anti-empty-error
```

Then fully quit and relaunch DeepSeek Harness — the profile's plugin layer is
read at startup.

Verify registration in `%USERPROFILE%\.dsh\profiles\desktop\package.json`:
`dependencies` gains `"dsh-anti-empty-error"` and `dsh.profile.bundles` gains
`"dsh-anti-empty-error"`.

### Without the CLI

`install-profile.cjs` does both halves of what the CLI does, in case the `dsh`
executable is not on `PATH`:

```powershell
node install-profile.cjs                      # default: %USERPROFILE%\.dsh\profiles\desktop
node install-profile.cjs D:\path\to\profile   # or name the profile explicitly
```

It backs up the profile's `package.json` to `package.json.bak-dsh-anti-empty-error`,
writes the dependency and bundle entry, and creates the junction
`node_modules\dsh-anti-empty-error` → this directory. A `link:` dependency
across drives works, so the junction is equivalent to what pnpm would produce.

## Configure

Defaults are in `lib/index.js`; override them in the entry this plugin inserts
into the profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: 'dsh-anti-empty-error'
      name: 'dsh-anti-empty-error'
      config:
        dryRun: true                    # log only, do not rewrite (first run)
        catchLeakedToolCalls: false     # stop retrying leaked tool calls
        treatReasoningOnlyAsDegenerate: false
        extraStripPatterns: []          # extra regex sources to strip
```

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | master switch |
| `dryRun` | `false` | detect and log without rewriting |
| `retryOnResidueOnly` | `true` | retry replies with no visible content |
| `catchLeakedToolCalls` | `true` | retry tool calls that leaked into text |
| `treatReasoningOnlyAsDegenerate` | `true` | retry thinking-only replies |
| `onlySessionRequests` | `true` | only act on conversation requests (they carry a `sessionId`; title generation and summaries do not) |
| `maxTextBytes` | `262144` | inspection buffer bound |
| `extraStripPatterns` | `[]` | extra marker regexes |
| `debug` | `true` | log each rewrite |

Start with `dryRun: true` if you want to see what it would catch before letting
it rewrite anything.

## Verify it fired

A rewrite appends an `llm/retry` session event. In a session log:

```powershell
Select-String -Path "$env:USERPROFILE\.dsh\sessions\*\session.v4.jsonl.zstd" -Pattern 'llm/retry'
```

The plugin also logs
`[dsh-anti-empty-error] retry: control-residue -> EMPTY_RESPONSE`.

## Tests

```powershell
node test\detect.test.mjs      # marker detection, 9 cases
node test\middleware.test.mjs  # stream interception, 17 cases
node test\replay.mjs           # replays your own session corpus
node test\which.cjs            # per-session rewrite census, incl. false positives
node test\demo.cjs             # before/after on one recorded reply
```

`detect` and `middleware` need nothing but Node. `replay` and `which` read
`%USERPROFILE%\.dsh\sessions` (override with `SESSION_ROOT` / `DSH_SESSIONS_DIR`).

`replay.mjs` result on the machine this was built for: **20,032 assistant
messages across 147 sessions replayed, 152 rewritten (127 control residue + 25
leaked tool calls), 0 normal replies altered.**

The hardest false-positive case is already in that corpus: the session that
discussed this bug quotes `</｜DSML｜ invoke>` dozens of times, in prose, inline
code and code fences — it is rewritten **0** times. Quoting a marker is not
producing one.

## Compatibility

- DeepSeek Harness **0.2.2-rc.5** (tested); needs the `llm/stream` waterfall,
  which is part of the public plugin API.
- Node **≥ 24.9.0** (the version DSH itself requires).
- No platform-specific code; developed and tested on Windows.
- No network access, no telemetry, no files written outside the session log that
  DSH already writes.

It is independent of, and composes with, loop guards such as
[`@goodandready/dsh-agent-loop-guard`](https://www.npmjs.com/package/@goodandready/dsh-agent-loop-guard):
those catch *repetition*, this one catches a *single* reply that produced
nothing.

## Uninstall

```powershell
dsh plugin --profile desktop remove dsh-anti-empty-error
```

Without the CLI, undo the three edits: drop `"dsh-anti-empty-error"` from
`dependencies` and from `dsh.profile.bundles` in the profile's `package.json`
(or restore `package.json.bak-dsh-anti-empty-error`), then delete the junction
`node_modules\dsh-anti-empty-error`.

Or set `config.enabled: false` in the profile patch and restart — the plugin
registers nothing and the profile stays untouched.

## 中文说明

这个插件的用途：模型偶尔会用一条**只有工具调用控制标记、没有正文**的回复结束回合
（`</｜DSML｜ invoke>` 之类）。DSH 的适配器只把「零个内容块」判为空响应，而这条回复
带了一个文本块，于是被当成正常 `stop`——回合结束、工具没执行、不会重试，对话看起来
就死了。

本插件挂在 `llm/stream` 上，在最终 `finish` 时判定：**reason 是 `stop`、没有流出任何
工具调用、且剥掉控制标记后正文为空**，就把 finish 改成 `EMPTY_RESPONSE` 失败。这样
DSH 内置的 `dsh-llm-retry` 会按既有策略重试该步（默认 5 次，500 ms–10 s 退避），
残次尝试只落为非展示的 `assistant/attempt`，不会进入对话历史。全部重试都失败时，
回合会给出真实错误，而不是静默结束。

不改请求、不改历史、不动 DSH 任何文件。**建议首次使用先设 `dryRun: true`**，观察一段
时间确认没有误判再放开。

## 收录声明 / Listing permission

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## License

MIT
