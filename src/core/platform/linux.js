'use strict';
/**
 * 平台抽象 · Linux 实现（路线 A：detached 独立窗口）。
 *
 * proc / probe 已完整实现（/proc + ss + renice；KVM / CPU / 内存 / GPU / 磁盘探测）。
 * elevation 无 UAC 对应物：虚拟化靠 KVM，返回 skipped 并附权限引导数据。
 * autostart 写 ~/.config/autostart/*.desktop（纯 fs，可单测）。
 * tray / assoc 的完整集成分别在 Phase 2 / Phase 1.1，这里先给能力探测与安全降级，
 * 调用方据此降级而不阻断启动。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const proc = require('./proc').linux;
const probe = require('./probe').linux;

const DESKTOP_NAME = 'apkstart.desktop';
const MIME_APK = 'application/vnd.android.package-archive';
const ASSOC_DESKTOP_ID = 'apkstart-apk.desktop';

const runCmd = (cmd, args, env) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 8000, env: env || process.env }, (err, out) => {
    resolve({ ok: !err, out: String(out || '').trim() });
  });
});
// 路径遵循 XDG 规范；opts.env 可注入临时 XDG 目录做隔离测试（不碰真实桌面）
const assocPaths = (opts = {}) => {
  const env = { ...process.env, ...(opts.env || {}) };
  const dataHome = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  const configHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return {
    appsDir: opts.appsDir || path.join(dataHome, 'applications'),
    stateFile: opts.stateFile || path.join(configHome, 'apkstart', 'assoc-prev.json'),
    mimeapps: opts.mimeapps || path.join(configHome, 'mimeapps.list'),
    env,
  };
};
const queryDefault = (env) => runCmd('xdg-mime', ['query', 'default', MIME_APK], env).then((r) => r.out);

module.exports = {
  name: 'linux',
  exeExt: '',
  proc,
  probe,

  window: {
    // 路线 A：Linux 不嵌入（SetParent 不可平移），强制 detached；代理走 X11 wmctrl/xdotool
    embedCapable: false,
    createAgent() { return new (require('../agent-linux').LinuxAgent)(); },
  },

  elevation: {
    /**
     * Linux 没有「提权开系统功能」流程：能不能虚拟化取决于 /dev/kvm。
     * ok 直接反映 KVM 可用性；skipped=true 告诉 UI 不必弹提权对话框，
     * 改为展示 kvmHint() 的权限引导（加入 kvm 组 / 重新登录等）。
     */
    async enableVirtualization() {
      const k = probe.kvm();
      return { ok: k.accessible, skipped: true, steps: [], kvm: k };
    },

    /** /dev/kvm 不可读写时的引导数据（文案由 UI/i18n 层组织，这里只给结构化动作） */
    kvmHint() {
      const k = probe.kvm();
      if (k.accessible) return null;
      return {
        device: '/dev/kvm',
        present: k.present,
        actions: k.present ? ['join-kvm-group', 'relogin'] : ['enable-vt', 'load-kvm-module'],
      };
    },
  },

  autostart: {
    /**
     * XDG 自启：~/.config/autostart/apkstart.desktop。
     * dir 参数仅供测试注入临时目录；生产走默认。
     */
    apply({ enabled, execPath, args = ['--autostart'], dir }) {
      const d = dir || path.join(os.homedir(), '.config', 'autostart');
      const file = path.join(d, DESKTOP_NAME);
      try {
        if (!enabled) {
          try { fs.unlinkSync(file); } catch (_) { /* 本来就没有 */ }
          return { ok: true, file };
        }
        fs.mkdirSync(d, { recursive: true });
        const exec = [execPath, ...args].map((s) => `"${String(s).replace(/"/g, '\\"')}"`).join(' ');
        fs.writeFileSync(file, [
          '[Desktop Entry]',
          'Type=Application',
          'Name=ApkStart',
          `Exec=${exec}`,
          'X-GNOME-Autostart-enabled=true',
          'Terminal=false',
          '',
        ].join('\n'));
        return { ok: true, file };
      } catch (_) {
        return { ok: false, file };
      }
    },
  },

  tray: {
    /**
     * Electron 的 Tray 在 Linux 依赖 libappindicator / libayatana-appindicator；
     * 缺失时主进程应降级为「无托盘后台模式」（Phase 1.3 接线）。
     */
    status() {
      return new Promise((resolve) => {
        execFile('ldconfig', ['-p'], { timeout: 5000 }, (err, out) => {
          const ok = !err && /lib(appindicator3|ayatana-appindicator3)/.test(String(out));
          resolve({ supported: ok, backend: ok ? 'appindicator' : 'none' });
        });
      });
    },
  },

  assoc: {
    /**
     * .apk 关联：写一个 NoDisplay 的 .desktop 处理器 + xdg-mime default。
     * 关联前的默认程序记到 stateFile，取消关联时原样还原（别把用户的关联弄丢）。
     * opts.env 可注入临时 XDG 目录做隔离测试。
     */
    async register(exePath, iconPath, extraArgs, opts = {}) {
      const { appsDir, stateFile, env } = assocPaths(opts);
      try {
        fs.mkdirSync(appsDir, { recursive: true });
        const quote = (s) => `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`;
        const execLine = [quote(exePath), extraArgs || '', '%f'].filter((s) => s !== '').join(' ');
        const icon = iconPath && fs.existsSync(iconPath) ? iconPath : '';
        const body = [
          '[Desktop Entry]',
          'Type=Application',
          'Version=1.0',
          'Name=ApkStart (install APK)',
          `Exec=${execLine}`,
          icon ? `Icon=${icon}` : '',
          'Terminal=false',
          'NoDisplay=true',
          `MimeType=${MIME_APK};`,
          'Categories=Utility;',
          '',
        ].filter((l) => l !== '').join('\n');
        fs.writeFileSync(path.join(appsDir, ASSOC_DESKTOP_ID), body, { mode: 0o755 });
        const prev = await queryDefault(env);
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        if (prev && prev !== ASSOC_DESKTOP_ID) {
          fs.writeFileSync(stateFile, JSON.stringify({ previous: prev }));
        } else {
          try { fs.rmSync(stateFile, { force: true }); } catch (_) { /* 本来就没有 */ }
        }
        await runCmd('xdg-mime', ['default', ASSOC_DESKTOP_ID, MIME_APK], env);
        await runCmd('update-desktop-database', [appsDir], env);
        return { ok: true, desktopId: ASSOC_DESKTOP_ID, previous: prev && prev !== ASSOC_DESKTOP_ID ? prev : '' };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    },

    /** 取消关联：有原默认记录则还原；否则仅当当前仍是我们时摘掉 mimeapps.list 那一行 */
    async unregister(opts = {}) {
      const { appsDir, stateFile, mimeapps, env } = assocPaths(opts);
      let previous = '';
      try { previous = (JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}).previous || ''; } catch (_) { /* 无记录 */ }
      const current = await queryDefault(env);
      let restored = '';
      if (previous) {
        await runCmd('xdg-mime', ['default', previous, MIME_APK], env);
        restored = previous;
      } else if (current === ASSOC_DESKTOP_ID) {
        try {
          const lines = fs.readFileSync(mimeapps, 'utf8').split('\n').filter((l) => !l.startsWith(`${MIME_APK}=`));
          fs.writeFileSync(mimeapps, lines.join('\n'));
        } catch (_) { /* 没有 mimeapps.list 就算了 */ }
      }
      try { fs.rmSync(path.join(appsDir, ASSOC_DESKTOP_ID), { force: true }); } catch (_) { /* ignore */ }
      try { fs.rmSync(stateFile, { force: true }); } catch (_) { /* ignore */ }
      await runCmd('update-desktop-database', [appsDir], env);
      return { ok: true, restored };
    },

    async status(opts = {}) {
      const { env } = assocPaths(opts);
      const current = await queryDefault(env);
      return { registered: current === ASSOC_DESKTOP_ID, current };
    },
  },
};