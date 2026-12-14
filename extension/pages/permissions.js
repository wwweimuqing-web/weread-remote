import { DEFAULT_SETTINGS, MSG_TYPES, STORAGE_KEYS } from '../shared/protocol.js';

const grantBtn = document.getElementById('grantBtn');
const statusBox = document.getElementById('statusBox');

grantBtn.addEventListener('click', async () => {
  statusBox.className = 'status';
  statusBox.textContent = '正在请求摄像头权限...';

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 320, height: 240 },
      audio: false
    });
    stream.getTracks().forEach((track) => track.stop());

    const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    const nextSettings = {
      ...DEFAULT_SETTINGS,
      ...(stored[STORAGE_KEYS.SETTINGS] || {}),
      cameraPermissionGranted: true,
      cameraEnabled: true
    };
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: nextSettings });
    await chrome.runtime.sendMessage({ type: MSG_TYPES.SYNC_CAMERA_WIDGET, enabled: true }).catch(() => {});

    statusBox.className = 'status ok';
    statusBox.textContent = '授权成功！已自动为你开启微信读书右下角微浮窗，现在可以关闭此页面。';
  } catch (err) {
    statusBox.className = 'status err';
    statusBox.textContent = `授权失败：${err.message || err.name}。请检查系统隐私设置中 Chrome 的摄像头权限。`;
  }
});
