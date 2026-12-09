# 参与 AgentHub

感谢你愿意动手！这份文档说明本地怎么跑起来、改完怎么自检、提交怎么写。

## 本地跑起来

```bash
# 1. 装依赖（应用本体在 subproject/electron_app）
npm run setup

# 2. 起
npm start
```

Windows 也可以直接双击根目录的 `run.bat`（首次会自动装依赖，
Electron 运行时拉不下来时会手动从镜像站下载）。

> 需要 Node 18+；Electron 45 的安装脚本要 Node 22+，否则会退回手动下载流程。

## 代码在哪

| 目录 | 内容 |
|---|---|
| `subproject/electron_app/main.js` | 主进程：窗口、IPC、事件转发 |
| `subproject/electron_app/preload.js` | 受限 API（contextBridge） |
| `subproject/electron_app/src/` | 会话管理、命令拼装、对话历史、持久化（CommonJS） |
| `subproject/electron_app/renderer/` | 界面（原生 ES Module + 手写 CSS） |
| `subproject/electron_app/input/` | 配置与素材（默认值、快捷键说明） |
| `subproject/electron_app/output/` | 构建脚本、图标生成、测试脚本、截图 |
| `docs/design.md` | 设计说明：架构、每个坑是怎么填的 |
| `docs/mobile.md` | iPhone 联动方案 |

主进程是 CommonJS，渲染进程是 ES Module —— 别混着写。

## 改完自检

```bash
# 语法检查（CommonJS 和 ES Module 都能查）
node subproject/electron_app/output/check-syntax.mjs subproject/electron_app
```

涉及界面的改动，请手动跑一遍；`output/` 下有基于 CDP 的测试脚本
（`output/test-*.mjs`），改会话生命周期时优先跑它们。

## 提交信息

用中文或英文都行，格式参考 Conventional Commits：

```
feat: 会话支持原地恢复
fix: 粘贴大段文本时不再卡顿
docs: 补上手机联动的配置说明
```

## 几条约定

- **不要提交任何密钥**：API token、Bark 设备码、用户配置（`%APPDATA%\AgentHub\agenthub.json`）
  一律不进仓库，`.gitignore` 已经挡了一部分，提交前再自己扫一眼。
- 改动会话相关逻辑时，注意 `sessions.json` 的存档格式（向后兼容）。
- 界面文案保持中文；图标统一用控制系统符号那一套（见 `docs/design.md`）。

## 报告问题

用 issue 模板：bug 走「问题反馈」，想法走「功能建议」。
贴日志时请把 token 之类的打码掉。
