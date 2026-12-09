'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const VALID_THEMES = new Set(['light', 'dark']);
const VALID_ACTIONS = new Set(['open-voice', 'toggle-privacy', 'open-home', 'open-settings']);

contextBridge.exposeInMainWorld('qqAgentDesktop', {
  isElectron: true,
  platform: process.platform,
  setThemeOverlay(theme) {
    if (!VALID_THEMES.has(theme)) return;
    ipcRenderer.send('desktop:theme-overlay', theme);
  },
  onTrayAction(handler) {
    if (typeof handler !== 'function') return () => {};
    const listener = (_event, action) => {
      if (VALID_ACTIONS.has(action)) handler(action);
    };
    ipcRenderer.on('desktop:tray-action', listener);
    return () => ipcRenderer.removeListener('desktop:tray-action', listener);
  },
});
