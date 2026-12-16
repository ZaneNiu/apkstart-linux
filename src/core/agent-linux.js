'use strict';
/**
 * Linux 窗口代理（Phase 2，路线 A：detached 独立窗口）。
 *
 * 与 WinAgent（agent.js）接口同构，appwin.js / main.js 无需感知平台差异：
 *   - X11 会话：wmctrl 改标题/摆位，xdotool 聚焦/隐藏(unmap)/取几何；
 *     hide 用 unmap 而非 minimize：对齐 WinAgent 的 SW_HIDE 语义，且 DDE/kwin 实测
 *     minimize 不置 _NET_WM_STATE_HIDDEN；unmap 后 wmctrl -l 不再列出该窗口，
 *     查找靠缓存句柄 + xdotool getwindowname（XQueryTree 对 unmap 窗口仍有效）；
 *   - Wayland 会话：没有跨客户端窗口控制协议，available=false，所有操作安全降级
 *     （窗口交给窗口管理器，不做全局钩子 —— 迁移计划 Phase 2 的明确取舍）；
 *   - 嵌入（embed/fit）在 Linux 不存在：返回 ok:false，上层强制 detached 后不会调到。
 *
 * 窗口归属与 WinAgent 的 scope 同语义：只碰「运行时目录里的进程」创建的窗口，
 * 通过 _NET_WM_PID（xdotool getwindowpid）→ /proc/<pid>/exe 前缀校验；
 * 拿不到 pid 时只认我们自己设过的标题。绝不把别的 Qt 应用（微信等）的窗口藏掉。
 *
 * 纯 Node 模块：exec / env / readExe 均可注入，便于无 X 环境单测。
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const EMU_TITLE_RE = /^Android Emulator\b/;
const SUPPRESS_MAX_MS = 90000;   // 开机压制最长 90s，之后自动收手
const SUPPRESS_TICK_MS = 700;

const defaultExec = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 5000 }, (err, out) => {
    resolve({ ok: !err, out: String(out || '').trim() });
  });
});

/** wmctrl -l 一行：0x03e00007  0  hostname  Window Title */
function parseWindows(out) {
  const list = [];
  for (const line of String(out || '').split('\n')) {
    const m = /^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\S+)\s+(.*)$/.exec(line.trim());
    if (m) list.push({ wid: m[1], desk: Number(m[2]), host: m[3], title: m[4] });
  }
  return list;
}

class LinuxAgent extends EventEmitter {
  constructor(opts = {}) {
    super();
    this._exec = opts.exec || defaultExec;
    this._env = opts.env || process.env;
    this._readExe = opts.readExe || ((pid) => {
      try { return fs.readlinkSync(`/proc/${pid}/exe`); } catch (_) { return ''; }
    });
    this._dirs = [];
    this._title = '';
    this._wid = null;      // 最近一次确认的窗口句柄（unmap 后 wmctrl 列不出，靠它找回）
    this._suppressTimer = null;
    this._suppressUntil = 0;
    this.hooked = false;   // main.js:481 会读；Linux 无全局钩子，恒 false
  }

  /** X11 + wmctrl 才可用；Wayland（含只有 XWayland 的混合会话）一律降级 */
  get available() {
    if (!this._env.DISPLAY) return false;
    if (this._env.XDG_SESSION_TYPE === 'wayland') return false;
    const dirs = String(this._env.PATH || '').split(path.delimiter);
    return dirs.some((d) => {
      try { return !!d && fs.existsSync(path.join(d, 'wmctrl')); } catch (_) { return false; }
    });
  }

  ensure() {
    return this.available
      ? Promise.resolve(this)
      : Promise.reject(new Error('窗口代理不可用：需要 X11 会话与 wmctrl'));
  }

  /** 声明「哪些目录里的进程才算我们的」（与 WinAgent.scope 同语义） */
  async scope(dirs, _appPid) {
    this._dirs = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
    return { ok: true, n: this._dirs.length };
  }

  async _windows() {
    const r = await this._exec('wmctrl', ['-l']);
    return r.ok ? parseWindows(r.out) : [];
  }

  /** 窗口归属校验：pid 的 exe 必须在 scope 目录里；拿不到 pid 只认自己设过的标题 */
  async _owned(w) {
    if (!this._dirs.length) return false;
    const id = String(parseInt(w.wid, 16));
    const p = await this._exec('xdotool', ['getwindowpid', id]);
    if (p.ok && /^\d+$/.test(p.out)) {
      const exe = this._readExe(p.out);
      if (exe) return this._dirs.some((d) => exe.startsWith(d));
    }
    return !!(this._title && w.title === this._title);
  }

  /**
   * 找到我们的模拟器窗口。优先匹配自己设过的标题（Qt 偶尔改回默认标题，
   * 所以保留 Android Emulator 前缀兜底）。boot 压制阶段只认默认标题。
   */
  async _findWindow(bootOnly = false) {
    const wins = await this._windows();
    let cand = [];
    if (!bootOnly && this._title) cand = wins.filter((w) => w.title === this._title);
    if (!cand.length) cand = wins.filter((w) => EMU_TITLE_RE.test(w.title));
    for (const w of cand) {
      // eslint-disable-next-line no-await-in-loop
      if (await this._owned(w)) { this._wid = w.wid; return w; }
    }
    // wmctrl 列不出（被 unmap 隐藏）：用缓存句柄走 XQueryTree 路径复核。
    // boot 压制阶段不回退：窗口已隐藏正是目的，无需再碰。
    if (!bootOnly && this._wid) {
      const id = String(parseInt(this._wid, 16));
      const n = await this._exec('xdotool', ['getwindowname', id]);
      if (n.ok && n.out) {
        const titleOk = (this._title && n.out === this._title) || EMU_TITLE_RE.test(n.out);
        const w = { wid: this._wid, desk: 0, host: '', title: n.out };
        if (titleOk && await this._owned(w)) return w;
      }
    }
    return null;
  }

  async setTitle(text = 'ApkStart') {
    const w = await this._findWindow();
    if (!w) return { ok: false, error: 'no-window' };
    const t = String(text || 'ApkStart');
    const r = await this._exec('wmctrl', ['-i', '-r', w.wid, '-T', t]);
    if (r.ok) this._title = t;
    return { ok: r.ok };
  }

  /** X11 设 _NET_WM_ICON 需要 PNG→ARGB 转换，Phase 2 先降级（任务栏用默认图标） */
  async setIcon(_file) { return { ok: false, skipped: true }; }

  async show() {
    this._stopSuppress();
    const w = await this._findWindow();
    if (!w) return { ok: false, error: 'no-window' };
    const id = String(parseInt(w.wid, 16));
    await this._exec('xdotool', ['windowmap', id]);
    const r = await this._exec('xdotool', ['windowactivate', '--sync', id]);
    return { ok: r.ok };
  }

  async hide() {
    const w = await this._findWindow();
    if (!w) return { ok: false, error: 'no-window' };
    // unmap = WinAgent SW_HIDE 的 X11 对应物；show() 的 windowmap+activate 负责找回
    const r = await this._exec('xdotool', ['windowunmap', String(parseInt(w.wid, 16))]);
    return { ok: r.ok };
  }

  /** 独立窗口摆位：rect 为物理像素（appwin._physical 已换算），wmctrl -e 直接收 */
  async layout(rect) {
    const w = await this._findWindow();
    if (!w) return { ok: false, error: 'no-window' };
    const g = `0,${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.w)},${Math.round(rect.h)}`;
    const r = await this._exec('wmctrl', ['-i', '-r', w.wid, '-e', g]);
    return { ok: r.ok };
  }

  async probe() {
    const w = await this._findWindow();
    if (!w) return { ok: false, error: 'no-window' };
    const r = await this._exec('xdotool', ['getwindowgeometry', '--shell', String(parseInt(w.wid, 16))]);
    if (!r.ok) return { ok: false };
    const kv = {};
    for (const line of r.out.split('\n')) {
      const m = /^(\w+)=(\d+)$/.exec(line.trim());
      if (m) kv[m[1]] = Number(m[2]);
    }
    return { ok: true, x: kv.X || 0, y: kv.Y || 0, w: kv.WIDTH || 0, h: kv.HEIGHT || 0 };
  }

  /** Linux 从不嵌入，detach 只是停掉开机压制 */
  async detach(_keep) { this._stopSuppress(); return { ok: true, detached: true }; }

  async park(_maxWaitMs) { return this.hide().catch(() => ({ ok: false })); }

  /**
   * 开机压制：X11 没有 Windows 那种控制台黑窗问题，但模拟器主窗会在开机时
   * 先以默认标题露出来。短轮询把它隐藏（unmap），等 attach（show/detach）接管。
   * 不阻塞开机流程，立即返回；最长 SUPPRESS_MAX_MS 自动收手。
   */
  async bootHide(_maxWaitMs) {
    this._stopSuppress();
    this._suppressUntil = Date.now() + SUPPRESS_MAX_MS;
    const tick = async () => {
      if (Date.now() > this._suppressUntil) { this._stopSuppress(); return; }
      try {
        const w = await this._findWindow(true);
        // await 期间 attach 可能已接管（_stopSuppress）：别把用户正看的窗口藏掉
        if (w && this._suppressTimer) await this._exec('xdotool', ['windowunmap', String(parseInt(w.wid, 16))]);
      } catch (_) { /* 压制失败不影响开机 */ }
      if (this._suppressTimer) this._suppressTimer = setTimeout(tick, SUPPRESS_TICK_MS);
    };
    this._suppressTimer = setTimeout(tick, 300);
    return { ok: true };
  }

  async bootShow() { this._stopSuppress(); return { ok: true }; }

  _stopSuppress() {
    if (this._suppressTimer) { clearTimeout(this._suppressTimer); this._suppressTimer = null; }
  }

  // ---- Linux 不存在 / 不做的能力：安全降级，调用方全部有 catch ----
  async embed() { return { ok: false, error: 'embed-unsupported-on-linux' }; }
  async fit() { return { ok: false, error: 'embed-unsupported-on-linux' }; }
  async windowReady() { return { ok: false, alive: 0 }; }
  async rotate() { return { ok: false, error: 'use-runtime-restart' }; }
  async setPerformanceMode(_on) { return { ok: true }; }
  async setHook(_on, _opts) { return { ok: true, hooked: false }; }

  async windows() {
    const list = await this._windows();
    return { ok: true, list };
  }

  dispose() { this._stopSuppress(); }
}

module.exports = { LinuxAgent, parseWindows, EMU_TITLE_RE };