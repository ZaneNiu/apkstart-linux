'use strict';
/**
 * 平台抽象层（src/core/platform）回归测试。
 *
 * Linux 下实测 /proc + ss 进程原语、KVM/CPU/内存/磁盘探测、renice 优先级、
 * XDG 自启 .desktop 写入与清除；Windows 下实测 tasklist/netstat 原语与进程树强杀。
 * 托盘/关联等 Phase 1/2 才完整集成的接口只验证降级返回的形状。
 *
 * 运行：node test/platform-test.js
 */
const assert = require('assert/strict');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const platform = require('../src/core/platform');

const IS_WIN = process.platform === 'win32';
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log('\n[平台抽象 · 分派与接口]');

  await test('index 按平台分派，六类接口齐全', () => {
    assert.equal(platform.name, IS_WIN ? 'win32' : 'linux');
    for (const k of ['proc', 'probe', 'elevation', 'autostart', 'tray', 'assoc']) {
      assert.ok(platform[k], `缺少 ${k}`);
    }
    for (const k of ['killTree', 'listProcesses', 'listeningTcp', 'pidOnPort', 'findPidsByName', 'setPriority']) {
      assert.equal(typeof platform.proc[k], 'function', `proc.${k} 应为函数`);
    }
  });

  console.log('\n[进程管理 · 原语]');

  await test('listProcesses 能找到自身进程', async () => {
    const self = (await platform.proc.listProcesses()).find((p) => p.pid === process.pid);
    assert.ok(self, '当前 node 进程应在列表里');
    assert.ok(/node|electron/i.test(self.name));
  });

  await test('listeningTcp / pidOnPort 能定位临时服务器', async () => {
    const srv = net.createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      assert.equal(await platform.proc.pidOnPort(port), process.pid);
    } finally {
      srv.close();
    }
  });

  await test('findPidsByName 按名字匹配', async () => {
    const pids = await platform.proc.findPidsByName(/node|electron/i);
    assert.ok(pids.includes(process.pid));
  });

  await test('killTree 能杀掉子进程', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    await sleep(300);
    await platform.proc.killTree(child.pid);
    await sleep(500);
    let alive = true;
    try { process.kill(child.pid, 0); } catch (_) { alive = false; }
    assert.equal(alive, false, '子进程应已被杀');
  });

  if (!IS_WIN) {
    console.log('\n[Linux · 硬件探测]');

    await test('cpuVirt 给出 vmx/svm 判定', () => {
      const v = platform.probe.cpuVirt();
      assert.equal(typeof v.vt, 'boolean');
      if (v.vt) assert.ok(['vmx', 'svm'].includes(v.flag));
    });

    await test('kvm 探测与设备实际权限一致', () => {
      const k = platform.probe.kvm();
      if (!fs.existsSync('/dev/kvm')) { assert.equal(k.present, false); return; }
      let acc = true;
      try { fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK); } catch (_) { acc = false; }
      assert.equal(k.accessible, acc);
    });

    await test('memTotalGB / diskFreeGB 为正数', () => {
      assert.ok(platform.probe.memTotalGB() > 0);
      assert.ok(platform.probe.diskFreeGB(os.homedir()) > 0);
    });

    await test('gpuVendors 返回厂商数组', async () => {
      assert.ok(Array.isArray(await platform.probe.gpuVendors()));
    });

    await test('hypervisor 给出 kvm/none 结论', () => {
      const h = platform.probe.hypervisor();
      assert.ok(['kvm', 'none'].includes(h.kind));
      assert.equal(h.kind === 'kvm', platform.probe.kvm().accessible);
    });

    console.log('\n[Linux · 优先级与自启]');

    await test('setPriority 无匹配进程时返回 0', async () => {
      assert.equal(await platform.proc.setPriority({ avdName: 'no-such-avd-xyz', level: 'idle' }), 0);
    });

    await test('setPriority 能抬高目标进程 nice（idle=19）', async () => {
      // 用符号链接把 node 伪装成 emulator 进程名（comm 取 execve 路径末段），
      // cmdline 里带唯一 AVD 标记，验证「按名字 + AVD 匹配」的真实路径。
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apkstart-plat-'));
      const fake = path.join(tmp, 'emulator-apkstart-test');
      fs.symlinkSync(process.execPath, fake);
      const marker = `avd-test-${process.pid}`;
      const child = spawn(fake, ['-e', 'setTimeout(() => {}, 30000)', marker], { stdio: 'ignore' });
      try {
        await sleep(300);
        const changed = await platform.proc.setPriority({ avdName: marker, level: 'idle' });
        assert.equal(changed, 1, '应恰好改动 1 个进程');
        const raw = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8');
        const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
        assert.ok(Number(fields[16]) >= 19, `nice 应 >= 19，实际 ${fields[16]}`);
      } finally {
        await platform.proc.killTree(child.pid);
        try { fs.unlinkSync(fake); fs.rmdirSync(tmp); } catch (_) { /* ignore */ }
      }
    });

    await test('autostart 写入与清除 .desktop', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apkstart-autostart-'));
      try {
        const on = platform.autostart.apply({ enabled: true, execPath: '/opt/ApkStart/apkstart', dir });
        assert.equal(on.ok, true);
        const body = fs.readFileSync(on.file, 'utf8');
        assert.ok(body.includes('[Desktop Entry]'));
        assert.ok(body.includes('"/opt/ApkStart/apkstart" "--autostart"'));
        const off = platform.autostart.apply({ enabled: false, dir });
        assert.equal(off.ok, true);
        assert.equal(fs.existsSync(off.file), false);
      } finally {
        try { fs.rmdirSync(dir); } catch (_) { /* ignore */ }
      }
    });

    console.log('\n[Linux · 降级接口形状]');

    await test('elevation 返回 skipped 并反映 KVM 可用性', async () => {
      const r = await platform.elevation.enableVirtualization();
      assert.equal(r.skipped, true);
      assert.equal(r.ok, platform.probe.kvm().accessible);
      const hint = platform.elevation.kvmHint();
      if (platform.probe.kvm().accessible) assert.equal(hint, null);
      else assert.ok(Array.isArray(hint.actions) && hint.actions.length);
    });

    await test('tray.status 给出能力结论', async () => {
      const s = await platform.tray.status();
      assert.equal(typeof s.supported, 'boolean');
      assert.ok(['appindicator', 'none'].includes(s.backend));
    });

    await test('assoc 注册/还原 .apk 关联（隔离 XDG 临时目录，不碰真实桌面）', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apkstart-assoc-'));
      // 注入临时 XDG 目录并清空 DE 标识，让 xdg-mime 走通用模式、只读写临时目录
      const opts = { env: {
        XDG_CONFIG_HOME: path.join(tmp, 'config'),
        XDG_DATA_HOME: path.join(tmp, 'data'),
        XDG_CURRENT_DESKTOP: '',
      } };
      try {
        const r = await platform.assoc.register('/opt/ApkStart/apkstart', '', '', opts);
        assert.equal(r.ok, true, r.error || 'register 失败');
        const desktop = path.join(tmp, 'data', 'applications', 'apkstart-apk.desktop');
        assert.ok(fs.existsSync(desktop), '.desktop 处理器应落盘');
        const body = fs.readFileSync(desktop, 'utf8');
        assert.ok(body.includes('MimeType=application/vnd.android.package-archive;'));
        assert.ok(body.includes('%f'), 'Exec 要带 %f 文件字段码');
        const st = await platform.assoc.status(opts);
        assert.equal(st.registered, true, '注册后 status 应为 true');
        const u = await platform.assoc.unregister(opts);
        assert.equal(u.ok, true);
        assert.equal(fs.existsSync(desktop), false, '取消关联后 .desktop 应删除');
        const st2 = await platform.assoc.status(opts);
        assert.equal(st2.registered, false, '取消后 status 应为 false');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exitCode = failed ? 1 : 0;
})();