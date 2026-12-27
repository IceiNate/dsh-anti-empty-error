# Anti Empty Error

`anti-empty-error` — a DeepSeek Harness plugin that stops a turn from dying
silently when the model answers with nothing usable.

Package: `anti-empty-error` · version 1.0.1 · MIT · DSH 0.2.2-rc.5 and 0.4.0-rc.1

## The problem it solves

Any model can end a reply with only the raw control markers of a tool call it
never made — no prose, no tool call:

```
</｜DSML｜ invoke>
</｜DSML｜ calls>
```

The harness treats "no content blocks" as `EMPTY_RESPONSE`, but this reply *has*
one text block — so it is classified as a normal `stop`. The turn settles, no
tool ran, nothing is retried, and the conversation looks dead.

It is not specific to one provider or subscription tier: it is what a model does
when it decides to act and then fails to emit the call. Any OpenAI- or
Anthropic-shaped endpoint can produce it, and the harness has no notion of these
markers at all — searching its 338 packages for `DSML` finds nothing, because the
markers are just text the model emitted. Observed here with
`deepseek-v4.1-flash`; the same shape shows up as `<invoke>`, `[TOOL_CALLS]`, or
`"tool_calls":` depending on the model family.

The same models also leak whole tool calls into the text channel
(`<parameter name="old_string">…</parameter>` plus the closing markers), which
is the same failure: the model wanted to act, the action never became a tool
call.

## How it works

One hook, on the `llm/stream` waterfall:

1. Watch the chunks of every conversation request and keep the assistant text.
2. At the final `finish`, if the reason is `stop` **and** no tool call was
   streamed **and** the text has no visible content once control markers are
   removed, replace the finish with an `EMPTY_RESPONSE` failure.
3. `dsh-agent-loop` takes its normal error path — on DSH 0.4 it records the
   attempt as a non-surface `assistant/attempt` and emits `agent/request-finish`
   (on 0.2.2 it emitted `agent/request-error`) — and the built-in
   `dsh-llm-retry` retries the step with the configured policy (default: 5
   retries, 500 ms–10 s backoff). The degenerate attempt never becomes history.
4. If every retry is degenerate, the turn fails with a real error instead of
   ending empty.

The request is never modified, history is never rewritten, and no harness file
is touched.

### What counts as empty

| Case | Handled |
| --- | --- |
| Only closing control markers (single or double bars, any name) | yes |
| Whitespace-only or zero-length reply | yes |
| A tool call written into the text channel (ends with the closing markers, contains an unquoted `<parameter name=…>`) | yes |
| Reasoning-only reply (thinking, no text, no tool call) | yes, configurable |
| Reply truncated by `max-tokens` | no — that is a different problem |
| Reply that *quotes* the markers in prose or inside code fences | no |
| Reply that already streamed a tool call | no |

## Install

DSH **0.4.0-rc.1** installs a profile plugin as a *bundle*: the profile's
`package.json` names the package in `dependencies` and in the ordered
`dsh.profile.bundles` list, and the launcher applies the package's own
`dsh.bundle.patch` (`cordis.patch.yml`), which inserts the row
`id: anti-empty-error`. Nothing needs to be added to the profile's
`cordis.patch.yml` by hand, and no manual junction is needed.

From npm, in the DSH 0.4 desktop app: open **Plugins** in the sidebar, add
`anti-empty-error`, and enable it (installation enables it by default). The
agent-facing `plugin_manager` tool performs the same installation through its
`install_bundle` action with target `anti-empty-error`.

From this checkout (local development), either point the same plugin manager at
the directory (`install_bundle`, target `D:\path\to\anti-empty-error`), or run:

```powershell
node install-profile.cjs                      # default: %USERPROFILE%\.dsh\profiles\desktop
node install-profile.cjs D:\path\to\profile   # or name the profile explicitly
```

That writes `"anti-empty-error": "link:<this dir>"` into the profile's
`dependencies`, appends `anti-empty-error` to `dsh.profile.bundles`, and creates
the `node_modules\anti-empty-error` junction when it is missing. Restart DSH if
the plugin page asks for it.

Verify: the profile's `package.json` lists the dependency and the bundle, and
the Plugins page shows the plugin's row running. If an older script version
added an explicit `insert` entry for `anti-empty-error` to the profile's
`cordis.patch.yml`, delete that entry — the bundle patch now inserts the row,
and keeping both would register the plugin twice.

> DSH **0.2.2-rc.5** (the original target) predates bundle discovery: there the
> package is wired in through an explicit `insert` entry in the profile's
> `cordis.patch.yml` (`id` and `name` both `anti-empty-error`), with the package
> reachable from the profile's `node_modules`. The plugin code is unchanged for
> that version; see the `v1.0.0` tag for its install instructions.
>
> `name` must stay a **package name**, not a file path: Node's ESM loader rejects
> a bare Windows path (`ERR_UNSUPPORTED_ESM_URL_SCHEME`: `D:` is read as a URL
> scheme), so a `name:` pointing at `lib/index.js` will not load.

## Configure

Defaults are in `lib/index.js`. On DSH 0.4 override them with a top-level entry
in the profile's `cordis.patch.yml` — the profile patch is layered over the
bundle patch, so the same row id is updated:

```yaml
- id: anti-empty-error
  config:
    dryRun: true                    # log only, do not rewrite (first run)
    catchLeakedToolCalls: false     # stop retrying leaked tool calls
    treatReasoningOnlyAsDegenerate: false
    extraStripPatterns: []          # extra regex sources to strip
```

On DSH 0.2.2-rc.5 the same options go in the `config` of the explicit `insert`
entry.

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

The plugin also logs `[anti-empty-error] retry: control-residue -> EMPTY_RESPONSE`.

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

- DeepSeek Harness **0.4.0-rc.1** (tested 2026-12-27) and **0.2.2-rc.5**
  (original build), declared as
  `"engines": { "dsh": "^0.2.2-rc.5 || ^0.4.0-rc.1" }`. On 0.4.0-rc.1 the
  plugin still hooks the public `llm/stream` waterfall; the rewritten `finish`
  error is picked up by the built-in `dsh-llm-retry`, which now listens on
  `agent/request-finish`. No other DSH API is used, and the request is never
  mutated.
- Node **≥ 24.9.0** (the version DSH itself requires; desktop 0.4.0-rc.1 ships
  Node 24.22.3).
- No platform-specific code; developed and tested on Windows.
- No network access, no telemetry, no files written outside the session log that
  DSH already writes.

It is independent of, and composes with, loop guards such as
[`@goodandready/dsh-agent-loop-guard`](https://www.npmjs.com/package/@goodandready/dsh-agent-loop-guard):
those catch *repetition*, this one catches a *single* reply that produced
nothing.

## Uninstall

On DSH 0.4.0-rc.1, remove the bundle from the **Plugins** page (or drop
`anti-empty-error` from the profile's `dependencies` and `dsh.profile.bundles`
and reinstall the profile's packages). On 0.2.2-rc.5, delete the explicit
`insert` entry, the dependency, and the junction. Restart.

Or set `config.enabled: false` and restart — the plugin registers nothing and the
profile stays untouched.

## 中文说明

模型偶尔会用一条**只有工具调用控制标记、没有正文**的回复结束回合
（`</｜DSML｜ invoke>` 之类）。这不是某一家服务商的特性：模型决定要动手、却没能真正发出
工具调用时，就会留下这截残渣。而 DSH 的适配器只把「零个内容块」判为空响应，这条回复带了
一个文本块，于是被当成正常 `stop`——回合结束、工具没执行、不会重试，对话看起来就死了。

本插件挂在 `llm/stream` 上，在最终 `finish` 时判定：**reason 是 `stop`、没有流出任何
工具调用、且剥掉控制标记后正文为空**，就把 finish 改成 `EMPTY_RESPONSE` 失败。这样
DSH 内置的 `dsh-llm-retry` 会按既有策略重试该步（默认 5 次，500 ms–10 s 退避），
残次尝试只落为非展示的 `assistant/attempt`，不会进入对话历史。全部重试都失败时，
回合会给出真实错误，而不是静默结束。

不改请求、不改历史、不动 DSH 任何文件。**建议首次使用先设 `dryRun: true`**，观察一段
时间确认没有误判再放开。

从 0.4.0-rc.1 起，插件按 profile bundle 安装：在侧栏「插件」页添加
`anti-empty-error` 即可，启动器会自动读取包内的 `cordis.patch.yml` 并插入该行，
不再需要手写 `insert` 或手工建 junction。仅 0.2.2-rc.5 需要旧的显式 `insert` 方式。

## License

MIT

## Listing statement / 收录声明

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
