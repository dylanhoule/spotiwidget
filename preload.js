const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('spoti', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: patch => ipcRenderer.send('config:set', patch),
  control: (action, value) => ipcRenderer.send('control', action, value),
  connect: () => ipcRenderer.send('connect'),
  disconnect: () => ipcRenderer.send('disconnect'),
  openSettings: () => ipcRenderer.send('open-settings'),
  hideWidget: () => ipcRenderer.send('widget:hide'),
  resizeStart: () => ipcRenderer.send('resize:start'),
  resizeEnd: () => ipcRenderer.send('resize:end'),
  onState: cb => ipcRenderer.on('state', (e, s) => cb(s)),
  onConfig: cb => ipcRenderer.on('config', (e, c) => cb(c)),
  onSlide: cb => ipcRenderer.on('slide', (e, v) => cb(v)),
})
