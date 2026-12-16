'use strict';
/**
 * LinuxAgent 单测（Phase 2）：注入 fake exec / env / readExe，无需真实 X 会话。
 * 覆盖：可用性判定（X11/Wayland/缺 wmctrl）、窗口匹配与 scope 归属校验、
 * 标题/摆位/聚焦/最小化/几何的命令构造、嵌入能力降级、开机压制启停、
 * platform.window 能力位与 createAgent 分派。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LinuxAgent, parseWindows } = require('../src/core/agent-linux');
const platform = require('../src/core/platform');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// 临时 PATH 里放一个假 wmctrl，让 available 判定与真实机器无关（Windows CI 也能跑）
const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'apkstart-agent-test-'));
fs.writeFileSync(path.join(tmpBin, 'wmctrl'), '');
const X11_ENV = { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', PATH: tmpBin };

const EMU_LINE = '0x03e00007  0  myhost  Android Emulator - apkstart:5554';

function fakeExec(responses) {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const key = `${cmd} ${args[0]}`;
    const r = responses[key];
    if (typeof r === 'function') return r(args);
    return r || { ok: true, out: '' };
  };
  return { exec, calls };
}

function agentWith(responses, env) {
  const f = fakeExec(responses);
  const a = new LinuxAgent({
    exec: f.exec,
    env: env || X11_ENV,
    readExe: () => '/rt/emulator/qemu/linux-x86_64/qemu-system-x86_64',
  });
  return { a, calls: f.calls };
}

const BASE = {
  'wmctrl -l': { ok: true, out: EMU_LINE },
  'xdotool getwindowpid': { ok: true, out: '4242' },
};

test('parseWindows 解析 wmctrl -l（含空格标题）', () => {
  const list = parseWindows(EMU_LINE + '\n0x01234567  1  h  Some App Title');
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].wid, '0x03e00007');
  assert.strictEqual(list[0].title, 'Android Emulator - apkstart:5554');
  assert.strictEqual(list[1].title, 'Some App Title');
});

test('available：X11+wmctrl 可用；Wayland / 无 DISPLAY / 缺 wmctrl 降级', () => {
  const { a } = agentWith(BASE);
  assert.strictEqual(a.available, true);
  assert.strictEqual(new LinuxAgent({ env: { ...X11_ENV, XDG_SESSION_TYPE: 'wayland' } }).available, false);
  assert.strictEqual(new LinuxAgent({ env: { ...X11_ENV, DISPLAY: '' } }).available, false);
  assert.strictEqual(new LinuxAgent({ env: { ...X11_ENV, PATH: '/nonexistent-dir' } }).available, false);
});

test('ensure：Wayland 下 reject，X11 下 resolve', async () => {
  const way = new LinuxAgent({ env: { ...X11_ENV, XDG_SESSION_TYPE: 'wayland' } });
  await assert.rejects(() => way.ensure());
  const { a } = agentWith(BASE);
  await a.ensure();
});

test('scope 归属：exe 在运行时目录内才认；目录外拒绝；无 scope 拒绝', async () => {
  const { a } = agentWith(BASE);
  await a.scope(['/rt'], 1);
  const r = await a.setTitle('我的应用');
  assert.strictEqual(r.ok, true);

  const out = agentWith(BASE);
  out.a._readExe = () => '/usr/bin/wechat';   // 别的 Qt 应用
  await out.a.scope(['/rt'], 1);
  assert.strictEqual((await out.a.setTitle('x')).ok, false);

  const noScope = agentWith(BASE);
  assert.strictEqual((await noScope.a.setTitle('x')).ok, false);
});

test('setTitle：wmctrl -i -r <wid> -T；之后按新标题匹配', async () => {
  const { a, calls } = agentWith(BASE);
  await a.scope(['/rt'], 1);
  await a.setTitle('我的应用');
  const t = calls.find((c) => c[0] === 'wmctrl' && c.includes('-T'));
  assert.deepStrictEqual(t, ['wmctrl', '-i', '-r', '0x03e00007', '-T', '我的应用']);
  // 窗口列表仍是默认标题（Qt 改回去了）也能靠 EMU 前缀兜底找到
  assert.strictEqual((await a.show()).ok, true);
});

test('layout：物理像素矩形 → wmctrl -e 0,x,y,w,h', async () => {
  const { a, calls } = agentWith(BASE);
  await a.scope(['/rt'], 1);
  const r = await a.layout({ x: 10.4, y: 20.6, w: 540, h: 960 });
  assert.strictEqual(r.ok, true);
  const e = calls.find((c) => c[0] === 'wmctrl' && c.includes('-e'));
  assert.deepStrictEqual(e, ['wmctrl', '-i', '-r', '0x03e00007', '-e', '0,10,21,540,960']);
});

test('probe：xdotool getwindowgeometry --shell → {x,y,w,h}', async () => {
  const { a } = agentWith({
    ...BASE,
    'xdotool getwindowgeometry': { ok: true, out: 'WINDOW=65011719\nX=10\nY=20\nWIDTH=540\nHEIGHT=960' },
  });
  await a.scope(['/rt'], 1);
  const p = await a.probe();
  assert.deepStrictEqual(p, { ok: true, x: 10, y: 20, w: 540, h: 960 });
});

test('show：windowmap + windowactivate --sync；hide/park：windowunmap', async () => {
  const { a, calls } = agentWith(BASE);
  await a.scope(['/rt'], 1);
  assert.strictEqual((await a.show()).ok, true);
  assert.ok(calls.some((c) => c[0] === 'xdotool' && c[1] === 'windowmap' && c[2] === '65011719'));
  assert.ok(calls.some((c) => c[0] === 'xdotool' && c[1] === 'windowactivate' && c.includes('--sync')));
  assert.strictEqual((await a.hide()).ok, true);
  assert.strictEqual((await a.park()).ok, true);
  assert.ok(calls.some((c) => c[0] === 'xdotool' && c[1] === 'windowunmap'));
});

test('pid 拿不到时只认自己设过的标题', async () => {
  const resp = { ...BASE, 'xdotool getwindowpid': { ok: false, out: '' } };
  const { a } = agentWith(resp);
  await a.scope(['/rt'], 1);
  assert.strictEqual((await a.setTitle('x')).ok, false);   // 没设过标题 → 不认
  // 先让 pid 可用时设上标题，再模拟 pid 失效 + 窗口已改名
  const f = fakeExec({ ...BASE });
  const b = new LinuxAgent({ exec: f.exec, env: X11_ENV, readExe: () => '/rt/qemu' });
  await b.scope(['/rt'], 1);
  await b.setTitle('我的应用');
  b._exec = async (cmd, args) => {
    if (cmd === 'wmctrl') return { ok: true, out: '0x03e00007  0  h  我的应用' };
    if (cmd === 'xdotool' && args[0] === 'getwindowpid') return { ok: false, out: '' };
    return { ok: true, out: '' };
  };
  assert.strictEqual((await b.show()).ok, true);
});

test('unmap 后 wmctrl 不再列出：靠缓存句柄 + getwindowname 找回', async () => {
  const { a } = agentWith(BASE);
  await a.scope(['/rt'], 1);
  await a.setTitle('我的应用');          // 成功查找时缓存 wid
  // 模拟已 unmap：wmctrl 列表为空，XQueryTree 路径（getwindowname/getwindowpid）仍有效
  a._exec = async (cmd, args) => {
    if (cmd === 'wmctrl' && args[0] === '-l') return { ok: true, out: '' };
    if (cmd === 'xdotool' && args[0] === 'getwindowname') return { ok: true, out: '我的应用' };
    if (cmd === 'xdotool' && args[0] === 'getwindowpid') return { ok: true, out: '4242' };
    return { ok: true, out: '' };
  };
  assert.strictEqual((await a.show()).ok, true);
  assert.strictEqual((await a.hide()).ok, true);
});

test('嵌入/钩子能力降级：embed/fit ok:false，setHook hooked:false', async () => {
  const { a } = agentWith(BASE);
  assert.strictEqual((await a.embed()).ok, false);
  assert.strictEqual((await a.fit()).ok, false);
  assert.strictEqual((await a.windowReady()).ok, false);
  const h = await a.setHook(true, { rightBack: true });
  assert.deepStrictEqual(h, { ok: true, hooked: false });
  assert.strictEqual(a.hooked, false);
});

test('bootHide 启动压制、dispose/show 收手', async () => {
  const { a } = agentWith(BASE);
  await a.scope(['/rt'], 1);
  await a.bootHide();
  assert.ok(a._suppressTimer, 'bootHide 应挂上轮询');
  await a.show();
  assert.strictEqual(a._suppressTimer, null, 'show 接管后应停压制');
  await a.bootHide();
  a.dispose();
  assert.strictEqual(a._suppressTimer, null);
});

test('detach 停压制并返回 ok；windows 列表可用', async () => {
  const { a } = agentWith(BASE);
  await a.bootHide();
  const d = await a.detach(true);
  assert.strictEqual(d.ok, true);
  assert.strictEqual(a._suppressTimer, null);
  const w = await a.windows();
  assert.strictEqual(w.ok, true);
  assert.strictEqual(w.list.length, 1);
});

test('platform.window：能力位与 createAgent 按平台分派', () => {
  const isWin = process.platform === 'win32';
  assert.strictEqual(platform.window.embedCapable, isWin);
  const agent = platform.window.createAgent();
  for (const m of ['ensure', 'show', 'hide', 'layout', 'setTitle', 'probe', 'scope', 'bootHide', 'park', 'dispose']) {
    assert.strictEqual(typeof agent[m], 'function', `agent 缺方法 ${m}`);
  }
  if (!isWin) assert.ok(agent instanceof LinuxAgent);
  agent.dispose();
});

(async () => {
  let pass = 0; let fail = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`✓ ${t.name}`); pass += 1; }
    catch (e) { console.error(`✗ ${t.name}: ${e && e.message}`); fail += 1; }
  }
  try { fs.rmSync(tmpBin, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();