# oneUI 项目纪律（Project Discipline）

在 `one-ui` 仓库内进行任何开发、调试、测试或重构时，必须严格遵守以下红线：

## 1. 严禁修改原生 CLI 文件与代码（绝对红线）

**严禁修改 `agy` CLI、`codex` CLI 和 `hermes` 的任何原生文件、源码、安装目录、配置、原生历史记录或数据库。**

- **Antigravity (`agy`)**：禁止修改 `agy` 可执行文件/源码及 `~/.gemini/antigravity-cli/` 下的任何原生配置、对话记录与数据库（如 `conversation_summaries.db`、`brain/`、`conversations/`）。
- **Codex (`codex`)**：禁止修改 `codex` 可执行文件/源码及 `~/.codex/` 下的任何原生文件（如 `config.toml`、`model-catalogs/`、`sessions/`、`archived_sessions/`、`*.env`、`thread-writer-locks/`）。
- **Hermes (`hermes`)**：禁止修改 `hermes` 可执行文件/源码及 `~/.hermes/` 下的任何原生配置与数据库（如 `config.yaml`、`state.db`）。

### 执行准则

- oneUI 对三套原生引擎的本地目录与 SQLite 数据库**仅允许只读访问**（例如只读打开 SQLite、只读扫描 JSONL/YAML/TOML），交互只能通过其官方公开 CLI 参数与子进程通道完成。
- oneUI 自身的所有持久化状态（会话记录、自动归档、自动标题、界面设置、上传文件、运行日志等）必须严格落在 `one-ui` 项目目录内（`data/`、`config/`）。
- 遇到三套原生 CLI 的限制、格式变化或行为差异时，必须在 `one-ui` 自身适配层（`middleware/<agent>/lib/backends/`、`backend/lib/adapters.mjs` 等）处理或向用户说明，**严禁**通过给原生 CLI 打补丁、改写原生存储或修改原生配置来绕过。
