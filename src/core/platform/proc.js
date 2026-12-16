'use strict';
/**
 * 平台抽象 · 进程管理。
 *
 * engine.js / emulator.js 里 taskkill / tasklist / netstat 三件套的收敛点：
 * 上层不再关心「哪个系统用哪个命令」，只调统一接口。
 * win 实现逐字保留原命令语义（含 windowsHide 与「失败返回空」的容错姿态）；
 * linux 实现用 /proc + ss，零额外依赖。
 *
 * 接口（两平台同构）：
 *   killTree(pid)                 强杀进程树
 *   listProcesses()               [{ pid, name, cmdline }]（win 的 cmdline 恒为 ''，tasklist 拿不到）
 *   listeningTcp()                [{ port, pid }]，pid 拿不到时为 0
 *   pidOnPort(port)               监听该端口的 pid，找不到返回 0
 *   findPidsByName(re)            按进程名正则匹配 pid 列表
 *   setPriority({ avdName, level })  调整本 AVD 相关进程优先级，返回改动数量
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, out) => {
    resolve(err ? '' : String(out || ''));
  });
});

// ---------------- Windows ----------------

const win = {
  async killTree(pid) {
    if (!pid) return false;
    await run('taskkill', ['/PID', String(pid), '/T', '/F']);
    return true;
  },

  async listProcesses() {
    const tl = await run('tasklist', ['/FO', 'CSV', '/NH']);
    const out = [];
    for (const line of tl.split('\n')) {
      const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
      if (m) out.push({ pid: Number(m[2]), name: m[1], cmdline: '' });
    }
    return out;
  },

  async listeningTcp() {
    const ns = await run('netstat', ['-ano', '-p', 'TCP']);
    const out = [];
    for (const line of ns.split('\n')) {
      const m = /:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
      if (m) out.push({ port: Number(m[1]), pid: Number(m[2]) });
    }
    return out;
  },

  async setPriority({ avdName, level = 'below' }) {
    const script = path.join(__dirname, '..', 'win', 'priority.ps1');
    if (!fs.existsSync(script)) return 0;
    const out = await run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, '-Avd', avdName, '-Level', level,
    ], { timeout: 15000 });
    const m = /CHANGED=(\d+)/.exec(out);
    return m ? Number(m[1]) : 0;
  },
};

// ---------------- Linux ----------------

/**
 * /proc/[pid]/stat 的 comm 字段可能含空格甚至括号，
 * 必须按最后一个 ')' 切分：之后 fields[0]=state、fields[1]=ppid。
 */
function readProcStat(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const lp = raw.indexOf('(');
    const rp = raw.lastIndexOf(')');
    if (lp < 0 || rp < lp) return null;
    const fields = raw.slice(rp + 2).split(' ');
    return { pid: Number(raw.slice(0, lp).trim()), ppid: Number(fields[1]) };
  } catch (_) {
    return null; // 进程刚好退出
  }
}

const linux = {
  async killTree(pid) {
    pid = Number(pid);
    if (!pid) return false;
    // 按 /proc 的 ppid 关系收集整棵树。注意 qemu 可能是 detached 的（父子链已断），
    // 调用方需配合 findPidsByName 按名字兜底 —— 与 Windows 版 killOrphanProcesses 的分工一致。
    const children = new Map(); // ppid -> [pid]
    let entries = [];
    try { entries = fs.readdirSync('/proc'); } catch (_) { return false; }
    for (const e of entries) {
      if (!/^\d+$/.test(e)) continue;
      const st = readProcStat(e);
      if (!st) continue;
      if (!children.has(st.ppid)) children.set(st.ppid, []);
      children.get(st.ppid).push(st.pid);
    }
    const order = [];
    const stack = [pid];
    while (stack.length) {
      const p = stack.pop();
      order.push(p);
      for (const c of children.get(p) || []) stack.push(c);
    }
    // 先杀子再杀父，避免子进程被 init 收养后逃掉
    for (const p of order.reverse()) {
      try { process.kill(p, 'SIGKILL'); } catch (_) { /* ESRCH：已退出 */ }
    }
    return true;
  },

  async listProcesses() {
    const out = [];
    let entries = [];
    try { entries = fs.readdirSync('/proc'); } catch (_) { return out; }
    for (const e of entries) {
      if (!/^\d+$/.test(e)) continue;
      try {
        const name = fs.readFileSync(`/proc/${e}/comm`, 'utf8').trim();
        let cmdline = '';
        try { cmdline = fs.readFileSync(`/proc/${e}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(); } catch (_) { /* 内核线程等 */ }
        out.push({ pid: Number(e), name, cmdline });
      } catch (_) { /* 进程刚好退出 */ }
    }
    return out;
  },

  async listeningTcp() {
    // ss 无特权也能看到自己进程的 pid；别人的进程只显示端口（pid=0）。
    // ss 不可用时返回空 —— 上层（engine.emulatorPorts）本来就有端口探测兜底。
    const out = await run('ss', ['-ltnp']);
    const res = [];
    for (const line of out.split('\n')) {
      if (!/^LISTEN/i.test(line.trim())) continue;
      const cols = line.trim().split(/\s+/);
      const pm = /:(\d+)$/.exec(cols[3] || '');
      if (!pm) continue;
      const port = Number(pm[1]);
      const uids = [...line.matchAll(/pid=(\d+)/g)];
      if (uids.length) for (const u of uids) res.push({ port, pid: Number(u[1]) });
      else res.push({ port, pid: 0 });
    }
    return res;
  },

  async setPriority({ avdName, level = 'below' }) {
    // 与 priority.ps1 同语义：只匹配命令行里带本 AVD 名的 qemu/emulator 进程。
    // 注意 Linux 限制：无特权时 nice 只能升不能降，normal（0）的恢复可能失败
    // （需 CAP_SYS_NICE），因此只统计成功数。Phase 0.4 接线时 UI 需知晓该差异。
    const nice = { idle: 19, below: 10, normal: 0 }[level];
    if (nice === undefined || !avdName) return 0;
    const pids = (await this.listProcesses())
      .filter((p) => /qemu|emulator/i.test(p.name) && p.cmdline.includes(avdName))
      .map((p) => p.pid);
    let changed = 0;
    for (const pid of pids) {
      // eslint-disable-next-line no-await-in-loop
      const ok = await new Promise((resolve) => {
        execFile('renice', ['-n', String(nice), '-p', String(pid)], (err) => resolve(!err));
      });
      if (ok) changed += 1;
    }
    return changed;
  },
};

// ---------------- 派生接口（两平台共用） ----------------

for (const impl of [win, linux]) {
  impl.pidOnPort = async function pidOnPort(port) {
    const hit = (await this.listeningTcp()).find((l) => l.port === Number(port) && l.pid);
    return hit ? hit.pid : 0;
  };
  impl.findPidsByName = async function findPidsByName(re) {
    return (await this.listProcesses()).filter((p) => re.test(p.name)).map((p) => p.pid);
  };
}

module.exports = { win, linux };