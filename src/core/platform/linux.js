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

module.exports = {
  name: 'linux',
  exeExt: '',
  proc,
  probe,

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
    /** Phase 1.1 实现 xdg-mime + .desktop 关联；此前返回 skipped，调用方不得据此阻断 */
    async register() { return { ok: false, skipped: true, reason: 'phase-1' }; },
    async unregister() { return { ok: false, skipped: true, reason: 'phase-1' }; },
  },
};