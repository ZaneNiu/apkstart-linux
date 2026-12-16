'use strict';
/**
 * 平台抽象 · Windows 实现。
 *
 * 原则：保持现有行为不变 ——
 *   proc  保留原 taskkill / tasklist / netstat / priority.ps1 语义；
 *   probe 委托现有 doctor / preflight（不重复造探测）；
 *   assoc 委托现有 assoc.js；
 *   elevation / autostart 从 main.js 收敛而来（Phase 0.5 main.js 改调这里后去重）。
 */
const { spawn } = require('child_process');
const proc = require('./proc').win;
const doctor = require('../doctor');
const preflight = require('../preflight');
const assoc = require('../assoc');

module.exports = {
  name: 'win32',
  exeExt: '.exe',
  proc,

  window: {
    embedCapable: true,
    createAgent() { return new (require('../agent').WinAgent)(); },
  },

  probe: {
    hostInfo: doctor.hostInfo,
    freeDiskMB: doctor.freeDiskMB,
    detectGpuVendor: doctor.detectGpuVendor,
    collect: preflight.collect,
    evaluate: preflight.evaluate,
  },

  elevation: {
    /**
     * 提权启用一个 Windows 可选功能（与 main.js enableWindowsFeature 同语义）。
     * cancelled 用 1223（ERROR_CANCELLED）区分「用户在 UAC 里点了否」和「真的失败」。
     * error 返回结构化码，文案由调用方映射 i18n（main.js 原为 t('m0381')）。
     */
    enableFeature(feature) {
      return new Promise((resolve) => {
        const inner = `Enable-WindowsOptionalFeature -Online -FeatureName '${feature}' -NoRestart -All`;
        const ps = `try { $p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru `
          + `-ArgumentList @('-NoProfile','-NonInteractive','-Command',${JSON.stringify(inner)}); exit $p.ExitCode } `
          + 'catch { exit 1223 }';
        const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        p.on('exit', (code) => resolve({
          ok: code === 0, cancelled: code === 1223, restart: true, code, feature,
        }));
        p.on('error', () => resolve({ ok: false, feature, error: 'spawn-failed' }));
      });
    },

    /** WHPX：两个功能都开一次，覆盖不同机器差异（顺序上先开真正需要的那个） */
    async enableVirtualization() {
      const steps = [];
      for (const f of ['HypervisorPlatform', 'VirtualMachinePlatform']) {
        // eslint-disable-next-line no-await-in-loop
        steps.push(await this.enableFeature(f));
      }
      return { ok: steps.some((s) => s.ok), cancelled: steps.every((s) => s.cancelled), steps };
    },
  },

  autostart: {
    /**
     * 依赖 Electron app，仅主进程调用；懒 require 保证本模块纯 Node 可加载。
     * 必须显式给 name，否则注册表启动项会叫 "electron.app.Electron"；
     * 同时清掉旧版本没传 name 留下的那条，避免重复启动。
     */
    apply({ enabled, execPath, args = ['--autostart'] }) {
      try {
        const { app } = require('electron');
        app.setLoginItemSettings({
          openAtLogin: !!enabled, name: 'ApkStart', path: execPath, args,
        });
        app.setLoginItemSettings({ openAtLogin: false, name: 'electron.app.Electron' });
        return { ok: true };
      } catch (_) {
        return { ok: false }; // 组策略禁止时忽略
      }
    },
  },

  tray: {
    async status() { return { supported: true, backend: 'win32' }; },
  },

  assoc: {
    register: assoc.registerAssociation,
    unregister: assoc.unregisterAssociation,
    status() {
      const { execFileSync } = require('child_process');
      try {
        const out = execFileSync('reg', ['query', 'HKCU\\Software\\Classes\\.apk', '/ve'], { windowsHide: true, encoding: 'utf8' });
        return { registered: out.includes(assoc.PROGID) };
      } catch (_) {
        return { registered: false };
      }
    },
    PROGID: assoc.PROGID,
  },
};