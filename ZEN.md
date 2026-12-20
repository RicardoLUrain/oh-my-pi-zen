# oh-my-pi-zen 维护规则

本仓库 `RicardoLUrain/oh-my-pi-zen` 跟进上游 `can1357/oh-my-pi`，工作分支 `zen/main`。
`zen/main` = 某个 upstream release tag + 一组 zen 补丁提交。本文件由 `.omp/config.yml` 的
`contextFiles.extra` 加载，与根目录 `AGENTS.md` 并列生效；upstream 规则仍然适用，冲突时以本文件为准。
补丁最初移植自 `cagedbird043/oh-my-pi-zen`（remote `colleague`），之后独立维护。

## 分支与跟进

- `zen-follow.yml` 每小时选择最早的、六个平台原生包均可安装的较新上游稳定版。缺包或下载地址 404 时可跳到后续完整版本；npm 查询异常时本轮暂缓，不据此跳版。rebase、目录核验、`check:ts` 和 zen 测试通过后才用 `ZEN_DEPLOY_KEY` 强推 `zen/main` 并触发发布。
- 只涉及生成文件（`rules.json`、`models.json`）的冲突由 `scripts/zen/rebase-onto.sh` 自动重建；其它冲突人工处理。跟进后检查 KDL 与规则一致、解码的上游模型全部不变，只允许额外的 `web/anysearch`。如有意增减模型，同步调整 `scripts/zen/check-catalog.ts`。跟进失败后 workflow 自动停用，人工处理后用 `gh workflow enable zen-follow.yml` 重新启用。
- 两个 zen workflow 按上游的 `.bun-version` 安装 Bun（上游 CI 的 setup-bun 读同一个文件），不装最新版：上游只保证测试在这个版本上通过。`zen-follow.yml` 在 rebase 后按新 tag 的 `.bun-version` 再装一次，检查和测试跑在新 tag 要求的版本上。上游若删掉这个文件，setup-bun 会退回 `package.json` 的 `packageManager`（`bun@>=1.4.4`，等于最新版），要改成上游新的固定方式。本地验证和 CI 结果不一致时，先用这个版本复现。
- 手动跟进（自动跟进失败后）：用户没有明确授权强推时，开工前先问一次，拿到授权后整个跟进流程（强推与发布）不再逐步确认。
- `zen/main` 只建立在 upstream release tag 上。记录旧基底 tag 和 `zen/main` 的旧 SHA，从旧 SHA 创建临时候选分支，执行 `git rebase --onto <新tag> <旧tag>`。旧基底 tag 取 `zen/main` 上 `packages/natives/package.json` 的版本（zen 不改这个文件），不要按 tag 的祖先关系推断：upstream 偶尔在发布后把 tag 挪到更晚的提交，挪动后它不再是 `zen/main` 的祖先，按祖先关系会误判成上一个版本。
- 跟进前列出旧 tag 到 `zen/main` 的补丁清单，逐项确认保留、上游已覆盖或需要适配；验收前保留原 `zen/main` 不动。
- 每个补丁的冲突解决与适配归入该主题提交；用 `git range-diff <旧tag>..<旧SHA> <新tag>..<候选分支>` 核验补丁栈。验收通过再以记录的旧 SHA 为显式 lease 推送：`git push --force-with-lease=zen/main:<旧SHA> origin HEAD:refs/heads/zen/main`。
- 生成文件冲突先取上游一侧，再从合并后的源码重建：规则用 `bun run gen:compat`；模型目录只在隔离的空 HOME 中用 `bun packages/catalog/scripts/generate-models.ts --provider <provider>` 重建补丁涉及的 provider（目前仅 `web`）。跟进后用 `git show <新tag>:packages/catalog/src/models.json | bun scripts/zen/check-catalog.ts` 检查，不能只看生成器退出码。
- `viewer.generated.json` 自上游 19.4.1 起不入库，安装时生成；补丁里遇到它直接删除。
- upstream 的文件尽量不改；必须改的地方改动要小且集中。zen 专属内容放在 upstream 没有的路径（本文件、`.omp/config.yml`、`.github/workflows/zen-*.yml`、`scripts/zen/`、`zen/`）。
- upstream 的 workflow（`ci.yml`、`bun-cache-warm.yml`、`nix.yml`、`stale.yml`）在仓库设置里停用，文件不改。
- 本仓库 `gh` 默认仓库设为本 fork：`gh repo set-default RicardoLUrain/oh-my-pi-zen`。

## 提交组织

- 格式化用仓库脚本：`bun run fmt`；单个 TS 文件用 `bunx oxfmt <文件>`。
- 每个 zen 补丁按主题组织，提交信息用中文，带 `(zen)` 前缀。新补丁的测试路径追加到 `scripts/zen/tests.txt`。
- 平时迭代在栈顶新开提交；跟进新 tag 或用户要求整理时，才在 `git rebase -i <upstream tag>` 里按主题 squash/fixup。

## 版本与发布

- 版本号 `X.Y.Z-zen.N`：`X.Y.Z` 是所基于的 upstream tag；同一 tag 上重新发布递增 `N`，跟进新 tag 从 `zen.1` 重计。
- 发布到 npm 的 `@ricardolurain/*`：12 个 workspace 包改名后发布，加上 6 个 native leaf（linux-x64、linux-arm64、darwin-x64、darwin-arm64、win32-x64、win32-arm64）。包之间依赖写死精确版本，显式 `--tag latest`。
- 6 个 native leaf 原样复用上游同版本 `@oh-my-pi/pi-natives-<tag>` 里的 `.node`，不得改写二进制，否则会破坏上游签名。打包和加载时校验原生版本 `X.Y.Z`；npm 包、依赖和缓存目录仍用 `X.Y.Z-zen.N`。本仓库不编译 Rust，也不改 `crates/`。需要改 Rust 的补丁不要加入。
- `zen.N > 1` 必须先在 `zen/CHANGELOG.md` 写好该版本的中英双语条目，否则发布拒绝执行；`zen.1` 没有条目时自动写「跟进上游」。
- 发布：手动运行 `gh workflow run zen-release.yml --ref zen/main`（可选 `-f zen_number=N`），或由 `zen-follow` 自动触发。全部包通过 npm 可信发布（OIDC），不使用 token。等其余 17 包在安装索引中可下载后才发主包；等全部 18 包和 `latest` 就绪、临时安装并启动 CLI 成功后再建 GitHub Release。若仅后续检查失败，按相同 `zen_number` 重跑，避免递增版本。
- 本地演练：`bun scripts/zen/prepare-publish-worktree.ts --version X.Y.Z-zen.N --output /tmp/zen-publish`；`native-portability-smoke.ts` 需要 Linux x64 与 Docker，只在 CI 运行。
- 安装：`bun install -g @ricardolurain/pi-coding-agent`；之后 `omp update` 跟进 npm `latest`。
