'use strict';

// Draw a small ring in memory so the tray does not depend on a development-only icon path.
function trayIcon(nativeImage) {
  const size = 32, pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const radius = Math.hypot(x - 15.5, y - 15.5);
    if (radius < 15) pixels.writeUInt32LE(radius < 4 || radius > 11 ? 0xffa8b9ff : 0xff171c2a, 4 * (size * y + x));
  }
  return nativeImage.createFromBitmap(pixels, {width: size, height: size});
}

function createDesktopTray({platform = process.platform, Tray, Menu, nativeImage, action, quit, onError}) {
  const supported = platform === 'win32' && Boolean(Tray && Menu && nativeImage && quit);
  let tray, enabled = false;
  function dispose() {
    try {tray?.destroy();} catch {onError('STILL_TRAY_DESTROY');}
    tray = null;
  }
  const invoke = name => () => action(name).catch(error => onError('STILL_TRAY_ACTION', error));
  return {
    configure(value) {enabled = supported && value === true; if (!enabled) dispose();},
    status: () => ({supported, enabled, active: !!tray && !tray.isDestroyed()}),
    ensure() {
      if (!enabled) return false;
      try {
        if (tray && !tray.isDestroyed()) return true;
        tray = new Tray(trayIcon(nativeImage));
        tray.setToolTip('STILL · 静室');
        tray.setContextMenu(Menu.buildFromTemplate([
          {label: '显示静室', click: invoke('showWindow')},
          {label: '播放/暂停', click: invoke('toggle')},
          {label: '上一曲', click: invoke('previous')},
          {label: '下一曲', click: invoke('next')},
          {label: '退出', click: quit}
        ]));
        tray.on('click', invoke('showWindow'));
        return !tray.isDestroyed();
      } catch {dispose(); onError('STILL_TRAY_CREATE'); return false;}
    },
    dispose
  };
}

module.exports = {createDesktopTray};
