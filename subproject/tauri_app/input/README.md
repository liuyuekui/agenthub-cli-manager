# input —— 素材与输入

Tauri 版没有自己的额外输入文件：图标直接复用 `subproject/electron_app/build/icon.ico`（副本在
`src-tauri/icons/`），运行时的配置与 Electron 版共用同一个数据目录：

```
%APPDATA%\AgentHub\agenthub.json     ← 设置、供应商、备注、常用目录、用量账本
%APPDATA%\AgentHub\sessions.json     ← 会话元数据 + 最近 16KB 终端输出
```

从 cmd manager 导入的素材（`Desktop\cmd\llm_supplier.xlsx` 等）与 Electron 版完全一致。
