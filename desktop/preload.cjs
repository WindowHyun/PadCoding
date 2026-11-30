// Bridge between the PadCoding window and the main process. The page gets only these
// functions; it has no Node.js access of its own.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pad', {
  state: () => ipcRenderer.invoke('state'),
  setInternet: (on) => ipcRenderer.invoke('set-internet', on),
  setPreventSleep: (on) => ipcRenderer.invoke('set-prevent-sleep', on),
  setAutoStart: (on) => ipcRenderer.invoke('set-auto-start', on),
  copy: (text) => ipcRenderer.invoke('copy', text),
  revokeDevice: (id) => ipcRenderer.invoke('revoke-device', id),
  rotateToken: () => ipcRenderer.invoke('rotate-token'),
  resetTotp: () => ipcRenderer.invoke('reset-totp'),
  saveTunnel: (cfg) => ipcRenderer.invoke('save-tunnel', cfg),
  installCloudflared: () => ipcRenderer.invoke('install-cloudflared'),
  onChange: (cb) => ipcRenderer.on('changed', () => cb()),
});
