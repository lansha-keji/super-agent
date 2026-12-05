const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('agent', {
  request: (method, params) => ipcRenderer.invoke('agent:request', method, params),
  files: {
    pick: projectId => ipcRenderer.invoke('file:pick', projectId),
    action: (id, path, action) => ipcRenderer.invoke('file:action', id, path, action),
  },
  preview: {
    close: id => ipcRenderer.invoke('preview:close', id),
    pick: projectId => ipcRenderer.invoke('preview:pick', projectId),
    navigate: (id, projectId, address) => ipcRenderer.invoke('preview:navigate', id, projectId, address),
    back: id => ipcRenderer.invoke('preview:back', id),
    forward: id => ipcRenderer.invoke('preview:forward', id),
    reload: id => ipcRenderer.invoke('preview:reload', id),
    bounds: value => ipcRenderer.send('preview:bounds', value),
  },
  subscribe: callback => {
    const relay = (_event, message) => callback(message);
    ipcRenderer.on('agent:event', relay);
    return () => ipcRenderer.removeListener('agent:event', relay);
  },
});
