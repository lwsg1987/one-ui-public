# oneUI 2.0.0-rc.1

oneUI 为 Codex、AGY、OpenCode、Pi 和 Hermes 提供单用户 Web 界面。入口、静态前端、API 和智能体中间件可以独立运行。浏览器通过同源入口访问页面、会话、队列、审批和事件流。

## 许可证

本项目自有代码采用 MIT + NO CLAUDE License（MITNC-1.0），属源码可见许可。完整授权条款见 [LICENSE](LICENSE)。

## 禁止 Claude 条款

- 禁止使用 Claude 或 Claude Code 生成提交给本项目的代码。
- 禁止通过 oneUI 接入或使用 Claude 模型。
- 禁止将本项目源码用于 Claude 的训练、微调或评估。

## 本地启动

需要 Linux、Node.js 22.13 或更新版本、Python 3，以及要使用的智能体 CLI。先创建项目数据目录和本地配置。

```sh
mkdir -p data "$HOME/work"
cp config/one-ui.example.json config/local.json
```

在 `config/local.json` 中填写 `workspaceDir`，也可用 `ONE_UI_WORKSPACE` 指向可读写的工作区。项目使用 `backend/config → ../config` 和 `backend/data → ../data` 两个相对符号链接。克隆或搬迁时，保留链接并使用支持符号链接的文件系统。

在项目根目录中分别运行所需进程，再访问 `http://127.0.0.1:8215`。

| 组件 | 命令 | 默认连接方式 |
| --- | --- | --- |
| 同源入口 | `npm run ingress` | 回环 HTTP 8215 |
| 静态前端 | `npm run frontend` | 回环 HTTP 18217 |
| API | `npm start` | 回环 HTTP 18216 |
| Codex、AGY、OpenCode、Pi | `npm run codex`、`npm run agy`、`npm run opencode`、`npm run pi` | 独立 Unix socket |
| Hermes | 随任务启动 | 独立子进程 |

端口可通过相应组件的环境变量设置。中间件以其进程账户权限调用本机 CLI。HTTP 入口默认限定为回环访问，远程使用时须由反向代理提供身份认证和 HTTPS。通信协议见 [protocols/v2.md](protocols/v2.md)。

## 可选配置

- **价格表**。复制 `config/pricing.example.json` 为 `config/pricing.json`，填写以每百万 Token 为单位的美元价格。没有实际价格表时，仍会显示用量，无法匹配的模型会标为未定价。
- **Codex**。供应商名称和模型目录来自原生配置。在 `config/local.json` 的 `codex.providers` 中按供应商 ID 配置 `disableWebSearch: true`，适用于 exec 与 app-server。若供应商用自定义字段返回推理档位，可用 `modelEffortsField` 指定字段名。常驻中间件读取该配置，亦可用 `ONE_UI_CONFIG` 指定配置文件。
- **OpenCode**。复制 `config/opencode-providers.example.json` 为 `config/opencode-providers.json`，填写从 Pi 目录选用的供应商 ID、端点、API 类型和密钥环境变量名。端点与类型须匹配 Pi 的模型目录。可以用 `ONE_UI_PI_MODELS_FILE` 和 `ONE_UI_OPENCODE_PROVIDERS_FILE` 覆盖输入路径。将密钥注入运行 `catalog.py prepare` 的环境。该命令在私有运行目录生成桥接配置和密钥文件。部署示例见 [deploy/ROLLOUT.md](deploy/ROLLOUT.md)。
- **Pi**。默认使用 Pi CLI 的 RPC，支持 `PI_BIN`。如需 SDK，设置 `ONE_UI_PI_SDK_ENTRY` 为 SDK 的入口文件。
- **网关额度**。设置 `ONE_UI_GATEWAY_QUOTAS_URL` 以及对应的 `ONE_UI_PI_GATEWAY_KEY_FILE` 或 `ONE_UI_OPENCODE_GATEWAY_KEY_FILE`。Pi 的可选网关健康探针使用 `ONE_UI_PI_GATEWAY_BASE_URL` 和同一个密钥文件。
- **标题生成**。配置 `titleApi`，通过 `ONE_UI_TITLE_API_KEY` 提供凭据，或在 `titleApi.envFiles` 指定的环境文件中设置该变量。
- **状态监控**。通过 `ONE_UI_HINDSIGHT_URL` 启用 Hindsight 探针，可设置 `ONE_UI_HINDSIGHT_BANK`、`ONE_UI_HINDSIGHT_MONITOR_UNIT`。通过 `ONE_UI_HERMES_MONITOR_UNIT` 和 `ONE_UI_PROXY_MONITOR_URL` 选配服务探针。选择同步模型到 Hindsight 时，须为 API 设置 `ONE_UI_HINDSIGHT_ENV_FILE`。
- **凭据保护**。本地脱敏及隐私模型安装见 [REDACTION_REVIEW.md](REDACTION_REVIEW.md)。从旧版密码本导入时使用 `ONE_UI_LEGACY_VAULT_DIR` 指定迁移来源。

本地配置、凭据、价格表及 `data/` 应放在 Git 忽略的位置。偏好、草稿和会话状态存储于项目数据目录。旧浏览器偏好通过页面首次访问时的迁移流程导入。

## 测试

安装 Bubblewrap 和 Playwright Chromium 后运行以下命令。测试运行于独立进程和网络命名空间，挂载公开示例价格，不访问本机智能体凭据。

```sh
npm install --no-save --package-lock=false playwright
npx playwright install chromium
npm test
```

如已安装 Playwright，可用 `PLAYWRIGHT_DRIVER_DIR` 和 `PLAYWRIGHT_BROWSERS_PATH` 指向它的 Node.js 包和浏览器缓存目录。可用 `ONE_UI_TEST_NODE` 选择 Node.js 二进制。可用 `ONE_UI_PI_TEST_MODULES_DIR` 指向安装了 `@earendil-works/pi-coding-agent` 的 `node_modules` 目录，在隔离环境中运行真实 SDK 的测试。

## 部署

systemd 部署及迁移流程见 [deploy/ROLLOUT.md](deploy/ROLLOUT.md)。
