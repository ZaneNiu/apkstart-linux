'use strict';
/**
 * 平台抽象 · 硬件探测（Linux 侧）。
 *
 * 返回同构的纯对象，供 preflight / doctor 的评分逻辑复用（Phase 0.6 接线）。
 * 所有探测都容错：失败返回 null / 空数组 / false，绝不抛错拖垮启动。
 * Windows 侧不在此实现 —— win.js 直接委托现有 doctor / preflight，避免重复造探测。
 */
const fs = require('fs');
const { execFile } = require('child_process');

const linux = {
  /** CPU 虚拟化标志：Intel vmx / AMD svm */
  cpuVirt() {
    try {
      const flags = (/^flags\s*:(.*)$/m.exec(fs.readFileSync('/proc/cpuinfo', 'utf8')) || [])[1] || '';
      if (/\bvmx\b/.test(flags)) return { vt: true, flag: 'vmx' };
      if (/\bsvm\b/.test(flags)) return { vt: true, flag: 'svm' };
      return { vt: false, flag: null };
    } catch (_) {
      return { vt: false, flag: null };
    }
  },

  /** /dev/kvm 存在性与当前用户可读写性（ACL / kvm 组都算数，以实际 access 为准） */
  kvm() {
    const dev = '/dev/kvm';
    if (!fs.existsSync(dev)) return { present: false, accessible: false };
    try {
      fs.accessSync(dev, fs.constants.R_OK | fs.constants.W_OK);
      return { present: true, accessible: true };
    } catch (_) {
      return { present: true, accessible: false };
    }
  },

  memTotalGB() {
    try {
      const m = /^MemTotal:\s+(\d+)\s+kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
      return m ? Number(m[1]) / 1048576 : null;
    } catch (_) {
      return null;
    }
  },

  diskFreeGB(p) {
    try {
      const s = fs.statfsSync(p);
      return (s.bavail * s.bsize) / 1073741824;
    } catch (_) {
      return null;
    }
  },

  /** 显卡厂商列表（intel / amd / nvidia / other），与 doctor.detectGpuVendor 的口径对齐 */
  gpuVendors() {
    return new Promise((resolve) => {
      execFile('lspci', ['-nn'], { timeout: 5000 }, (err, out) => {
        if (err) return resolve([]);
        const vendors = new Set();
        for (const line of String(out).split('\n')) {
          if (!/VGA|3D|Display/i.test(line)) continue;
          if (/Intel/i.test(line)) vendors.add('intel');
          else if (/AMD|ATI|Radeon/i.test(line)) vendors.add('amd');
          else if (/NVIDIA/i.test(line)) vendors.add('nvidia');
          else vendors.add('other');
        }
        resolve([...vendors]);
      });
    });
  },

  /**
   * 供 provision.hypervisor() / engine accel 选择使用：
   * KVM 可读写 = 全速（accel=kvm）；否则 none，上层回退 TCG 并明示慢速。
   */
  hypervisor() {
    const k = this.kvm();
    return { kind: k.accessible ? 'kvm' : 'none', present: k.present, accessible: k.accessible, cpu: this.cpuVirt() };
  },
};

module.exports = { linux };