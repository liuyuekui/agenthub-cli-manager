/* AgentHub Tauri bridge —— 暴露 window.api 接口（与原 Electron 版 preload.js 完全一致）。
 * 渲染层代码（renderer/app/*.js）无需改动，只把 ipcRenderer.invoke 换成 Tauri invoke。 */
(function () {
  'use strict';
  const T = window.__TAURI__ || {};
  const core = T.core || {};
  const invoke = (cmd, req) => core.invoke(cmd, { req: req === undefined ? null : req });

  const listen = (event, cb) => {
    let unlisten = null;
    let cancelled = false;
    if (!T.event || typeof T.event.listen !== 'function') return () => {};
    T.event
      .listen(event, (e) => {
        try { cb(e.payload); } catch (err) { console.error('[tauri-api] listener error', err); }
      })
      .then((fn) => {
        if (cancelled) { try { fn(); } catch (_) { /* ignore */ } }
        else unlisten = fn;
      })
      .catch((err) => console.error('[tauri-api] listen failed:', event, err));
    return () => {
      cancelled = true;
      if (unlisten) { try { unlisten(); } catch (_) { /* ignore */ } unlisten = null; }
    };
  };

  // 崩溃 / 手机服务不可用：把后端的诊断信息透到界面上
  // （GUI 程序没有 stderr，用户只会看到「闪退」，必须让他看到原因）
  if (T.event && typeof T.event.listen === 'function') {
    T.event.listen('panic', (e) => {
      const p = e.payload || {};
      console.error('[agenthub] panic:', p.message, p.log);
      if (window.__agenthub_notify) window.__agenthub_notify('panic', p);
    }).catch(() => {});
    T.event.listen('remote:disabled', (e) => {
      const p = e.payload || {};
      console.warn('[agenthub] 手机联动服务未启动:', p.reason);
      if (window.__agenthub_notify) window.__agenthub_notify('remote:disabled', p);
    }).catch(() => {});
    // 拖文件/目录进窗口（Tauri 原生拖放事件，payload.paths 是完整路径）
    T.event.listen('tauri://drag-drop', (e) => {
      if (window.__agenthub_drop) {
        try { window.__agenthub_drop(e.payload || {}); } catch (err) { console.error('[tauri-api] drop error', err); }
      }
    }).catch(() => {});
  }

  window.api = {
    info: () => invoke('app_info', null),
    /** 用户主目录（前端把路径换成 "~" 开头用） */
    userHome: '',

    sessions: {
      list: () => invoke('sessions_list', null),
      snapshot: (id) => invoke('sessions_snapshot', id),
      resume: (id, opts) => invoke('sessions_resume', Object.assign({ id }, opts || {})),
      start: (payload) => invoke('sessions_start', payload),
      stop: (id) => invoke('sessions_stop', id),
      remove: (id) => invoke('sessions_remove', id),
      write: (id, data) => invoke('sessions_write', { id, data }),
      resize: (id, cols, rows) => invoke('sessions_resize', { id, cols, rows }),
      note: (id, note, cwd) => invoke('sessions_note', { id, note, cwd }),
      rename: (id, name) => invoke('sessions_rename', { id, name }),
      setModel: (id, payload) => invoke('sessions_set_model', Object.assign({ id }, payload || {})),
      history: (payload) => invoke('sessions_history', payload || {}),
      export: (payload) => invoke('sessions_export', payload || {}),
      openExternal: (session) => invoke('sessions_open_external', session),
      openConsole: (url) => invoke('sessions_open_console', url),
      subagents: (id) => invoke('sessions_subagents', { id }),
      subagentChat: (payload) => invoke('sessions_subagent_chat', payload || {}),
      fork: (id) => invoke('sessions_fork', { id }),
      onEvent: (cb) => listen('session:event', cb),
    },

    workspaces: {
      get: () => invoke('workspaces_get', null),
      set: (payload) => invoke('workspace_set', payload || {}),
    },

    mcp: {
      list: () => invoke('mcp_list', null),
    },

    schedules: {
      list: () => invoke('schedules_list', null),
      save: (payload) => invoke('schedules_save', payload || {}),
      remove: (id) => invoke('schedules_delete', { id }),
    },

    mobile: {
      firewallStatus: () => invoke('mobile_firewall_status', null),
      firewallAllow: () => invoke('mobile_firewall_allow', null),
      consoleUrl: () => invoke('mobile_console_url', null),
    },

    dialog: {
      pickDir: () => invoke('dialog_pick_dir', null),
    },

    shell: {
      openPath: (p) => invoke('shell_open_path', p),
      showItem: (p) => invoke('shell_show_item', p),
    },

    settings: {
      get: () => invoke('settings_get', null),
      save: (patch) => invoke('settings_save', patch),
    },

    providers: {
      list: () => invoke('providers_list', null),
      active: () => invoke('providers_active', null),
      setActive: (id) => invoke('providers_set_active', id),
    },

    suppliers: {
      list: () => invoke('suppliers_list', null),
      active: () => invoke('suppliers_active', null),
      setActive: (id) => invoke('suppliers_set_active', id),
      upsert: (s) => invoke('suppliers_upsert', s),
      remove: (id) => invoke('suppliers_remove', id),
      test: (payload) => invoke('supplier_test', payload || {}),
    },

    app: {
      onCloseRequested: (cb) => listen('close:requested', cb),
      exit: () => invoke('app_exit', null),
      // 请求任务栏提醒（1 = 持续闪烁直到窗口被激活，2 = 闪一下）
      attention: (kind) => {
        try {
          const winNs = (window.__TAURI__ && window.__TAURI__.window) || {};
          const win = typeof winNs.getCurrentWindow === 'function' ? winNs.getCurrentWindow() : null;
          if (win && typeof win.requestUserAttention === 'function') {
            return Promise.resolve(win.requestUserAttention(kind || 1)).catch(() => null);
          }
        } catch (_) { /* ignore */ }
        return Promise.resolve(null);
      },
    },

    // 后端的 Claude Code hook 事件（Stop / PermissionRequest / Notification）→ 桌面提醒
    hooks: {
      onEvent: (cb) => listen('hook:event', cb),
    },

    clipboard: {
      read: () => invoke('clipboard_read', null),
      write: (text) => invoke('clipboard_write', text),
    },

    notify: {
      test: (payload) => invoke('notify_test', payload || {}),
    },

    push: {
      set: (sessionId, on) => invoke('push_set', { sessionId, on }),
      list: () => invoke('push_list', null),
      onResult: (cb) => listen('push:result', cb),
    },

    quota: {
      fetch: (supplierId) => invoke('quota_fetch', supplierId || ''),
    },

    usage: {
      scan: (days) => invoke('usage_scan', days || 30),
      get: () => invoke('usage_get', null),
      reset: () => invoke('usage_reset', null),
    },

    templates: {
      list: () => invoke('templates_list', null),
    },

    pins: {
      list: () => invoke('pins_list', null),
      add: (spec) => invoke('pins_add', spec),
      remove: (id) => invoke('pins_remove', id),
    },

    migrate: {
      scan: (root) => invoke('migrate_scan', root || null),
      suppliers: (file) => invoke('migrate_suppliers', file || null),
      apply: (payload) => invoke('migrate_apply', payload),
    },

    projects: {
      list: () => invoke('projects_list', null),
      add: (dir) => invoke('projects_add', dir),
      remove: (dir) => invoke('projects_remove', dir),
    },
  };

  // window.open('http://...') → 用系统浏览器打开（设置里「打开手机控制台」会用到）
  const origOpen = typeof window.open === 'function' ? window.open.bind(window) : null;
  window.open = function (url) {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      invoke('sessions_open_console', url);
      return null;
    }
    return origOpen ? origOpen.apply(window, arguments) : null;
  };

  // 页面里的外链（对话记录 / 概览里的链接）也走系统浏览器
  document.addEventListener('click', (e) => {
    const target = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!target) return;
    const href = target.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) {
      e.preventDefault();
      invoke('sessions_open_console', href);
    }
  });

  // 用户主目录：后端 info 里带过来（前端把长路径换成 "~" 开头）
  invoke('app_info', null).then((info) => {
    if (info && info.userHome) window.api.userHome = info.userHome;
  }).catch(() => {});

  // ---- 自定义标题栏：无边框窗口的拖动 / 双击最大化 / 最小化 / 最大化 / 关闭 ----
  (function setupWindowControls() {
    const winNs = T.window || {};
    const win = typeof winNs.getCurrentWindow === 'function' ? winNs.getCurrentWindow() : null;
    if (!win) return;
    const bar = document.querySelector('.titlebar');
    if (bar && typeof win.startDragging === 'function') {
      bar.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target && e.target.closest && e.target.closest('button, input, select, textarea, a, .actions, .win-controls')) return;
        if (e.detail >= 2) {
          Promise.resolve(win.toggleMaximize()).catch(() => {});
          return;
        }
        Promise.resolve(win.startDragging()).catch(() => {});
      });
    }
    const minBtn = document.getElementById('win-min');
    const maxBtn = document.getElementById('win-max');
    const closeBtn = document.getElementById('win-close');
    if (minBtn) minBtn.addEventListener('click', () => Promise.resolve(win.minimize()).catch(() => {}));
    if (maxBtn) maxBtn.addEventListener('click', () => Promise.resolve(win.toggleMaximize()).catch(() => {}));
    if (closeBtn) closeBtn.addEventListener('click', () => Promise.resolve(win.close()).catch(() => {}));
    const syncMax = () => {
      try {
        Promise.resolve(win.isMaximized()).then((max) => {
          if (!maxBtn) return;
          maxBtn.classList.toggle('maximized', !!max);
          maxBtn.title = max ? '还原' : '最大化';
          maxBtn.setAttribute('aria-label', max ? '还原' : '最大化');
        }).catch(() => {});
      } catch (_) { /* ignore */ }
    };
    window.addEventListener('resize', syncMax);
    syncMax();
  })();
})();
