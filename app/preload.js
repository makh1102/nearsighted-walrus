const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('ocr', {
  history: invoke('history'),
  create: invoke('create'),
  save: invoke('save'),
  delete: invoke('delete'),
  exists: invoke('exists'),
  pageImage: invoke('page-image'),
  status: invoke('status'),
  load: invoke('load'),
  unload: invoke('unload'),
  cancel: invoke('cancel'),
  pick: invoke('pick'),
  run: invoke('run'),
  copy: invoke('copy'),
  openFolder: invoke('open-folder'),
  exportResults: invoke('export'),
  pathFor: (file) => webUtils.getPathForFile(file),
  onMessage: (listener) => ipcRenderer.on('worker', (_event, message) => listener(message)),
});
