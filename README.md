# dsh-workspace-tidy

一个轻量级的 DeepSeek Harness (DSH) 插件，防止接入的 AI 模型在工作区到处乱丢临时脚本、探针、调试日志，并实现**随建随清理**。

## 核心特性

1. **零误删安全边界**：仅追踪**当前会话内新建**的文件；工作区原本已存在的文件、受保护路径（如 `src/`、`docs/`、`package.json`）永远不会被自动清理。
2. **极低 Token & 性能开销**：
   - 静态 System Prompt 规范（不破坏 KV 前缀缓存）。
   - 仅拦截写操作，本地 `lstat` 检查耗时 < 1 ms；清理在回合结束后异步执行，不阻塞流式输出。
3. **随建随清理**：
   - `agent/turn-stopping`：回合结束自动清理本会话新建且未标记保留的临时文件（如 `tmp_*`、`probe_*`、`debug_*`、`*.tmp`）。
   - `session/disposed` / `agent/disposed`：会话销毁时彻底清理会话暂存目录 `.dsh-scratch/<session>/`。
4. **单工具自管理（`workspace_tidy`）**：模型可随时调用 `status` / `keep` / `clean` 查看新建文件、声明正式交付物或主动打扫。

## 版本兼容（DSH API 适配）

当前版本 **0.2.0**，要求 **DSH >= 0.3.0-rc.1**（`package.json` 的 `engines.dsh` 已声明 `>=0.3.0-rc.1 <0.4.0-0`，DSH 安装时据此做版本门禁）。

从旧版（0.1.0，适配 0.2.x）升级时改的三处宿主 API：

| 位置 | 旧写法（0.2.x） | 新写法（>= 0.3.0-rc.1） |
|---|---|---|
| System Prompt 段落 | `ctx.systemPrompt.section(name, provider, { order })` | `ctx.systemPrompt.section({ name, order, text })`（单对象；`text` 可为字符串或 `(assembleCtx) => string`） |
| `tools/pre-execute` | 同步监听器直接 `return { kind: 'allow' }` | waterfall：`async (exec) => ...` 必须把放行交给下游，即 `return next()`；只有拦截才返回 `{ kind: 'deny', reason }` |
| `tools/post-execute` | `(exec, result) => ({ additionalContexts: ['字符串'] })` | `async (exec, result, next) => { const d = await next(); return { ...d, additionalContexts: [userMessage, ...] } }`；`additionalContexts` 现在是 **`UserMessage[]`**（`{ id, role: 'user', content: [{ type: 'text', text }], source: { kind: '<plugin>', form: 'notice', summary } }`），不是字符串数组 |

另外工具定义里的 JSON Schema 对象必须显式写 `additionalProperties`（DSH 强制的 JSON Schema 子集不接受缺省值），否则注册时报 `UNSUPPORTED_SCHEMA`。

**升级后自检**：DSH 设置 → 插件里看该插件的 fiber 状态；或用 `plugin_manager` 的 `list_plugins` 查 `fiberPhase` 是否 `active`、`diagnostic` 是否为空。加载失败时 `diagnostic` 会给出具体报错（例如 `prompt section "undefined" order must be a finite number`）。

## 配置项（`cordis.patch.yml`）

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `guardMode` | `"hint"` | `"hint"`（允许写入并提醒）或 `"strict"`（拦截根目录临时文件并引导至 `.dsh-scratch/`） |
| `scratchDir` | `".dsh-scratch"` | 工作区内的会话隔离暂存目录名 |
| `autoCleanOnTurnStop` | `true` | 回合结束时自动清理命中临时规则的新建文件 |
| `cleanScratchOnTurnStop` | `false` | 回合结束时是否同时清空 `.dsh-scratch/<session>/` |
| `autoCleanOnDispose` | `true` | 会话销毁时是否彻底清理暂存目录与剩余临时文件 |
| `injectPrompt` | `true` | 是否注入静态工作区整洁规范 |
| `exposeTool` | `true` | 是否向模型暴露 `workspace_tidy` 工具 |
| `extraTempPatterns` | `[]` | 额外临时文件正则字符串数组 |
| `extraProtectedPaths` | `[]` | 额外受保护路径正则字符串数组 |

## 安装方式（供他人使用）

> 包名是 **`@yichen-x32/dsh-workspace-tidy`**（带 scope）。npm 上的 `dsh-workspace-tidy` 属于另一位作者的插件，与本项目无关，请不要混装。

### 方式零：从 npm 安装（推荐）
```text
plugin_manager action: install_bundle target: @yichen-x32/dsh-workspace-tidy
```
或命令行：`dsh plugin add @yichen-x32/dsh-workspace-tidy`

### 方式一：通过 DSH 插件市场「自定义目录源」安装（离线／私发）
将 `dist/plugins.json` 与 `dist/yichen-x32-dsh-workspace-tidy-0.2.0.tgz` 放在同一目录下发给对方（或托管到同一远程目录）。
对方在 DSH 打开 **设置 → 插件 → 插件市场设置 → 插件目录（Plugin catalogs）**，添加 `plugins.json` 的本地路径或 URL，即可在插件市场搜索并一键安装。

### 方式二：本地安装包（`.tgz`）
```bash
# 在目标 DSH profile 目录下（例如 ~/.dsh/profiles/desktop）：
npm install ./yichen-x32-dsh-workspace-tidy-0.2.0.tgz
```
然后在 `package.json` 的 `dsh.profile.bundles` 数组中添加 `"@yichen-x32/dsh-workspace-tidy"`，重启 DSH 即可生效。

### 方式三：本地目录或 Git 仓库链接（开发用）
```json
// ~/.dsh/profiles/desktop/package.json
{
  "dependencies": {
    "@yichen-x32/dsh-workspace-tidy": "link:/path/to/dsh-workspace-tidy"
  },
  "dsh": {
    "profile": {
      "bundles": ["...", "@yichen-x32/dsh-workspace-tidy"]
    }
  }
}
```

## 测试

```bash
node test/smoke.mjs
```
