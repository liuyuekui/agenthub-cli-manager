'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 渲染进程只能通过这里访问主进程能力（contextIsolation 开启）。
 */
contextBridge.exposeInMainWorld('api', {
  info: () => ipcRenderer.invoke('app:info'),

  sessions: {
    list: () => ipcRenderer.invoke('sessions:list'),
    snapshot: (id) => ipcRenderer.invoke('sessions:snapshot', id),
    resume: (id, opts) => ipcRenderer.invoke('sessions:resume', { id, ...(opts || {}) }),
    start: (payload) => ipcRenderer.invoke('sessions:start', payload),
    stop: (id) => ipcRenderer.invoke('sessions:stop', id),
    remove: (id) => ipcRenderer.invoke('sessions:remove', id),
    write: (id, data) => ipcRenderer.invoke('sessions:write', { id, data }),
    resize: (id, cols, rows) => ipcRenderer.invoke('sessions:resize', { id, cols, rows }),
    note: (id, note, cwd) => ipcRenderer.invoke('sessions:note', { id, note, cwd }),
    setModel: (id, payload) => ipcRenderer.invoke('sessions:setModel', { id, ...payload }),
    history: (payload) => ipcRenderer.invoke('sessions:history', payload),
    openExternal: (session) => ipcRenderer.invoke('sessions:openExternal', session),
    openConsole: (url) => ipcRenderer.invoke('sessions:openConsole', url),
    onEvent: (cb) => {
      const listener = (_e, payload) => cb(payload);
      ipcRenderer.on('session:event', listener);
      return () => ipcRenderer.removeListener('session:event', listener);
    },
  },

  dialog: {
    pickDir: () => ipcRenderer.invoke('dialog:pickDir'),
  },

  shell: {
    openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
    showItem: (p) => ipcRenderer.invoke('shell:showItem', p),
  },

  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    save: (patch) => ipcRenderer.invoke('settings:save', patch),
  },

  providers: {
    list: () => ipcRenderer.invoke('providers:list'),
    active: () => ipcRenderer.invoke('providers:active'),
    setActive: (id) => ipcRenderer.invoke('providers:setActive', id),
  },

  suppliers: {
    list: () => ipcRenderer.invoke('suppliers:list'),
    active: () => ipcRenderer.invoke('suppliers:active'),
    setActive: (id) => ipcRenderer.invoke('suppliers:setActive', id),
    upsert: (s) => ipcRenderer.invoke('suppliers:upsert', s),
    remove: (id) => ipcRenderer.invoke('suppliers:remove', id),
  },

  clipboard: {
    read: () => ipcRenderer.invoke('clipboard:read'),
    write: (text) => ipcRenderer.invoke('clipboard:write', text),
  },

  notify: {
    test: (payload) => ipcRenderer.invoke('notify:test', payload),
  },

  push: {
    set: (sessionId, on) => ipcRenderer.invoke('push:set', { sessionId, on }),
    list: () => ipcRenderer.invoke('push:list'),
    onResult: (cb) => {
      const l = (_e, d) => cb(d);
      ipcRenderer.on('push:result', l);
      return () => ipcRenderer.removeListener('push:result', l);
    },
  },

  quota: {
    fetch: (supplierId) => ipcRenderer.invoke('quota:fetch', supplierId),
  },

  usage: {
    scan: (days) => ipcRenderer.invoke('usage:scan', days),
    get: () => ipcRenderer.invoke('usage:get'),
    reset: () => ipcRenderer.invoke('usage:reset'),
  },

  templates: {
    list: () => ipcRenderer.invoke('templates:list'),
  },

  pins: {
    list: () => ipcRenderer.invoke('pins:list'),
    add: (spec) => ipcRenderer.invoke('pins:add', spec),
    remove: (id) => ipcRenderer.invoke('pins:remove', id),
  },

  migrate: {
    scan: (root) => ipcRenderer.invoke('migrate:scan', root),
    suppliers: (file) => ipcRenderer.invoke('migrate:suppliers', file),
    apply: (payload) => ipcRenderer.invoke('migrate:apply', payload),
  },

  projects: {
    list: () => ipcRenderer.invoke('projects:list'),
    add: (dir) => ipcRenderer.invoke('projects:add', dir),
    remove: (dir) => ipcRenderer.invoke('projects:remove', dir),
  },
});
