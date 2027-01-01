# systemd 部署与迁移

`deploy/systemd/` 下的 `.example` 文件给出独立进程和覆盖配置示例。按环境填写安装目录、服务账号、工具路径和端口，再移除文件名中的 `.example`。覆盖配置需要对应的基础单元提供运行身份和权限设置。

## 配置部署

1. 按 README 建立配置和数据目录，保留 `backend/config` 与 `backend/data` 的相对符号链接。
2. OpenCode 桥接所用单元应设置私有的 `RuntimeDirectory` 和 `StateDirectory`，并通过 `OC_BIN` 选择 OpenCode 可执行文件。用 `OC_WORKDIR` 指定可写工作区，`OC_CONFIG_HOME` 指定预装插件配置目录。按需配置 `OC_HOME`。通过服务的环境文件提供 OpenCode 供应商凭据，再运行 `catalog.py prepare`。
3. 审查单元示例的账户、读写权限和 `ExecStart`，按部署方式放置到 systemd 配置目录。先启动所用智能体中间件，再启动 API、前端和入口。
4. 在回环地址检查首页、模型目录、会话、消息队列和事件流。已有反向代理的部署也可将 `/api/` 交给 API，其余路径交给静态前端。

OpenCode v2 可为 Responses 供应商开启动态模型发现。在 `config/opencode-providers.json` 的相应条目设定 `"discovery": true`，为桥接服务设置 `OC_API_VERSION=2`，再运行 `catalog.py prepare`。

如需定时检查 CLI 版本，可安装 `one-ui-cli-updates.service.example` 和对应的 timer。按需在环境文件中配置 `AGY_BIN`、`CODEX_BIN` 和 `OC_BIN`。如有受信任的 AGY 更新源，可用 `ONE_UI_AGY_UPDATE_MANIFEST_BASE_URL` 启用 AGY 远端版本检测。

## 迁移与回滚

迁移前先等待任务完成，记录原单元与工作区的配置。停止旧服务写入后，备份项目配置和完整数据目录，包括数据库附属文件。保留各原生 CLI 的本地配置和运行数据。迁移后对每个启用的智能体做一次验证请求，确认页面和队列可用。旧版通过 `bin/secretctl` 提示的路径可在部署时指向 `backend/bin/secretctl`。

回滚前停止接收新任务，待在途任务结束后停掉新入口和相关服务。先保留迁移期间生成的数据，再按备份还原旧源码、单元与配置。启动后复核健康检查、会话和队列。
