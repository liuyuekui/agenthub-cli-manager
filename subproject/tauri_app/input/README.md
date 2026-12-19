# input —— 素材与输入

应用图标在 `src-tauri/icons/`（源文件由 `output/make-icon.py` 生成）。
运行时真正使用的配置目录：

```
%APPDATA%\AgentHub\agenthub.json     ← 设置、供应商、备注、常用目录、用量账本
%APPDATA%\AgentHub\sessions.json     ← 会话元数据 + 最近 16KB 终端输出
```

从 cmd manager 导入的素材（`Desktop\cmd\llm_supplier.xlsx` 等）与原 Electron 版完全一致。
