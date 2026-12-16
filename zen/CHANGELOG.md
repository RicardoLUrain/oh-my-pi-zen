# Changelog

## [Unreleased]

## [19.9.0-zen.2] - 2026-12-30

### Fixed

- 批量生图只有部分成功时，保留已生成的文件并报告失败项和已知用量，不会换模型重发整批。仍可能计费的任务会提示如何查询进度。
  Partially successful image batches keep the saved files, report failures and record known usage without replaying the batch on another model. Pending billable jobs include follow-up instructions.
- OpenAI 网搜可以从流式事件恢复正文和来源。仅当服务明确拒绝流式参数时，才改用普通请求。
  OpenAI search recovers text and sources from streamed events. It retries without streaming only when the server explicitly rejects the stream option.
- 批量子任务忽略空白的唤醒选项；兼容中转站返回的空错误字段，不再打断正常回复。
  Batch tasks ignore blank wake options, and empty error fields from gateways no longer interrupt valid replies.

### Changed

- 切换子代理视图时由上游统一重绘，避免重复清屏。流式 Markdown 保留多行段落逐行显示，代码块跟随上游的渲染流程。
  Switching agents uses the upstream redraw to avoid clearing twice. Streaming Markdown keeps incremental paragraph output and uses the upstream code-block renderer.
- 更新提示会等依赖包可下载后再出现。Bash 命令被拦截时不再重复提示并行调用。
  Updates are advertised only after dependencies are downloadable. Blocked Bash commands no longer repeat the parallel-call hint.

### Removed

- 主会话和子代理视图都改用默认快捷键 `Alt+L` 恢复终端历史，不再提供 `/redraw`。
  Use the default `Alt+L` shortcut instead of `/redraw` to restore terminal history in the main or subagent view.
- 不再把 `openai-codex/gpt-6-luna-decisions` 列为内置判定模型。OpenAI API Key 和上游的其他判定模型不受影响。
  Removed the unverified `openai-codex/gpt-6-luna-decisions` entry. OpenAI API-key and other upstream judge models are unchanged.

## [19.9.0-zen.1] - 2026-12-30

### Changed

- 生图和改图改用 eval 的 `media.image.gen` 和 `media.image.edit`。启用 eval 后可用 `help://eval/media.image` 查看用法。旧的 `generate_image.enabled` 和 `speechgen.enabled` 合并为 `media.enabled`，审批规则改用 `media`。
  Generate and edit images in eval with `media.image.gen` and `media.image.edit`. See `help://eval/media.image`. Replace `generate_image.enabled` and `speechgen.enabled` with `media.enabled` and use `media` in approval rules.
- 使用图片角色时，仍可一次生成 1–4 张图、选择透明背景、画幅和质量。结果列出实际尺寸、服务返回的质量和此前失败的模型。导出的会话也会显示生图参数。
  Image-role requests still support batches of 1–4 images, transparent backgrounds, size presets and quality. Results report saved dimensions, provider-reported quality and earlier failures. Session exports show the image controls too.

## [19.7.0-zen.2] - 2026-12-16

### Changed

- 未声明图片上限的服务恢复上游默认的 5 张上限，超过时丢掉最旧的图片。要不限张数，在 `~/.omp/agent/models.yml` 顶层写 `fallbackImageCountBudget: off`。
  Hosts without a declared image limit return to upstream's default cap of five images, dropping the oldest beyond it. To send every image, set `fallbackImageCountBudget: off` at the top level of `~/.omp/agent/models.yml`.

### Removed

- 移除 Eval 的 `archive.grepContext()`：用 `archive.grep()` 找到命中，再用 `archive.transcript()` 查看前后的对话轮次。
  Removed Eval `archive.grepContext()`: find matches with `archive.grep()`, then read the surrounding turns with `archive.transcript()`.

## [19.4.1-zen.1] - 2026-12-02

### Added

- 首个版本：基于上游 19.4.1，以 `@ricardolurain/*` 包名发布到 npm；`omp update` 与启动更新提示改为跟进这些包。原生模块直接复用上游官方构建，支持 Linux x64/arm64、macOS arm64/x64、Windows x64/arm64。
  First release based on upstream 19.4.1, published to npm as `@ricardolurain/*`; `omp update` and the startup update notice follow these packages. Native modules reuse upstream's official builds for Linux x64/arm64, macOS arm64/x64, and Windows x64/arm64.
- AnySearch 并入内置 `web_search`，通过 `/login anysearch` 保存 key。
  AnySearch joins built-in `web_search`; save a key with `/login anysearch`.
- 会话记住所选模型预设；`/modelpreset` 标出当前预设，单独调整后显示 `Current (modified)`。
  Sessions remember their model preset; `/modelpreset` marks the current preset and shows `Current (modified)` after individual changes.
- `/redraw` 从对话记录重建终端滚动历史，子代理视图中也可使用；进入或退出子代理视图时自动重绘。
  `/redraw` rebuilds terminal scrollback from the transcript, including in subagent views; entering or leaving a subagent view redraws automatically.
- Eval 的 `archive.grepContext()` 搜索会话正文并返回命中前后的对话轮次。
  Eval `archive.grepContext()` searches transcript text and returns surrounding turns.
- 重写内置 `generate_image`；新增 `openai-codex/gpt-6-luna-decisions` 判定模型。
  Rewritten built-in `generate_image`; added the `openai-codex/gpt-6-luna-decisions` judge model.
- 更新提示与 `/changelog` 分组展示本 fork 与上游的变化。
  Update notices and `/changelog` group this fork's changes separately from upstream's.

### Changed

- 流式输出按完整显示行逐步定稿，多行段落和代码块边写边进入滚动历史。
  Streaming output settles complete display lines incrementally so paragraphs and code blocks enter scrollback as they are written.
- 自定义服务未声明图片上限时不再限制为 5 张，保留提示缓存前缀。
  Custom providers without a declared image limit are no longer capped at five images, preserving the prompt-cache prefix.
- `tools.commandDocs` 为 `catalog` 时，eval 工具说明只链接 computer 文档，按需读取。
  With `tools.commandDocs` set to `catalog`, the eval tool description links the computer docs for on-demand reading.

### Fixed

- 中转站流内错误按类型重试：区分额度耗尽与瞬时限流，凭据错误不再重试。
  Relay in-band errors retry by type: exhausted quotas are distinguished from throttling, and credential errors are not retried.
- 原生 task 调用忽略可选参数的空占位，不再拒绝整个调用。
  Native task calls ignore empty optional placeholders instead of rejecting the call.
- `/resume` 默认选中当前会话，删除确认默认选「否」。
  `/resume` selects the current session by default and starts delete confirmation on No.
- OpenAI 兼容服务的原生网页搜索改用流式请求，避免连接重置。
  Native web search for OpenAI-compatible providers streams its requests to avoid connection resets.
- npm 版 CLI 内置打过补丁的 Puppeteer，修复 browser relay 接管标签页卡住。
  The npm CLI bundles the patched Puppeteer, fixing browser relay tab takeover hangs.
- 插件的纯类型依赖不再触发启动下载。
  Type-only plugin dependencies no longer trigger downloads at startup.
