import { spawn } from 'node:child_process';
import { startDashboardServer } from './dashboard.mjs';

export async function openBrowser(url, { platform = process.platform, env = process.env, spawnImpl = spawn } = {}) {
  const target = new URL(url);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.username || target.password) {
    throw new Error('客户端只能打开本机回环地址。');
  }
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return { opened: false, reason: '当前环境没有图形桌面，请在浏览器中打开上方地址。' };
  }
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
  const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', target.href] : [target.href];
  return new Promise((resolve) => {
    let timer;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    try {
      const child = spawnImpl(command, args, { shell: false, detached: true, stdio: 'ignore', windowsHide: true, env });
      child.once('error', () => finish({ opened: false, reason: '无法自动打开浏览器，请手动打开上方地址。' }));
      child.once('exit', (code) => finish(code === 0
        ? { opened: true }
        : { opened: false, reason: '浏览器未能自动打开，请手动打开上方地址。' }));
      child.unref();
      timer = setTimeout(() => finish({ opened: true }), 1500);
    } catch {
      finish({ opened: false, reason: '无法自动打开浏览器，请手动打开上方地址。' });
    }
  });
}

export async function startClientApp({ config, registry, store, port = config.dashboardPort ?? 4789, env = process.env, startServerImpl = startDashboardServer }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('端口必须是 0–65535 的整数，0 表示自动选择空闲端口。');
  }
  const options = { config, registry, store, host: '127.0.0.1', port, env };
  try {
    return await startServerImpl(options);
  } catch (err) {
    if (err.code !== 'EADDRINUSE' || port === 0) throw err;
    return startServerImpl({ ...options, port: 0 });
  }
}
