/**
 * 配置向导 - Kimi WebBridge 兼容驱动（legacy）
 *
 * 职责：把原有的 HTTP /command 调用原样封装成 BrowserDriver
 * 边界：只做协议适配；不安装、不启动守护进程（那是用户自己的事）
 * 依赖方：browser/index.cjs
 *
 * 保留原因：老用户机器上守护进程已在跑、真实浏览器里已有登录态，
 * 切走会强制重新扫码。见 02-系统设计 §6。
 */

const http = require('http');
const net = require('net');

const REQUEST_TIMEOUT_MS = 30000;
const PROBE_TIMEOUT_MS = 1500;

function tcpProbe(port, host, timeout = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect(port, host);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeout, () => finish(false));
    socket.on('connect', () => finish(true));
    socket.on('error', () => finish(false));
  });
}

function create(options) {
  const { daemonHost, daemonPort, session, log } = options;

  /**
   * 向守护进程发一条指令。
   * @throws {Error} 网络失败、超时、或守护进程返回 ok:false
   */
  function request(action, args = {}) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify({ action, args, session });
      const req = http.request(
        {
          hostname: daemonHost,
          port: daemonPort,
          path: '/command',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => {
            let parsed;
            try {
              parsed = JSON.parse(data);
            } catch {
              reject(new Error('守护进程返回非 JSON: ' + data.substring(0, 200)));
              return;
            }
            if (parsed.ok) {
              resolve(parsed.data !== undefined ? parsed.data : parsed);
            } else {
              reject(new Error('守护进程错误: ' + JSON.stringify(parsed).substring(0, 300)));
            }
          });
        }
      );
      req.on('error', reject);
      req.setTimeout(REQUEST_TIMEOUT_MS, () => {
        req.destroy();
        reject(new Error('守护进程请求超时'));
      });
      req.write(payload);
      req.end();
    });
  }

  return {
    name: 'webbridge',

    async probe() {
      if (!(await tcpProbe(daemonPort, daemonHost))) {
        return { ok: false, state: 'daemon_down', detail: `${daemonHost}:${daemonPort} 未监听` };
      }
      try {
        await request('list_tabs', {});
        return { ok: true, state: 'ready' };
      } catch (e) {
        // 端口在监听但扩展没连上，属于"半个可用"，不能当 ready
        return { ok: false, state: 'daemon_down', detail: '扩展未连接: ' + e.message };
      }
    },

    async execute(action, args) {
      return request(action, args);
    },

    async close() {
      // 守护进程与浏览器都是用户自己的，向导不负责关闭
      log('[webbridge] 保留守护进程运行');
    },
  };
}

module.exports = { create, tcpProbe };
