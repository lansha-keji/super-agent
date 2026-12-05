const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  for (const action of ['chat', 'hide']) {
    document.getElementById(action).addEventListener('click', () => ipcRenderer.send('companion:action', action));
  }
});
