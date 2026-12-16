'use strict';
/**
 * 本机体检 + 自动配置。
 *
 * 为什么需要它：ApkStart 装完之后能不能跑，取决于四件和软件无关的事 ——
 *   1. CPU 虚拟化（VT-x / AMD-V）在 BIOS 里有没有开；
 *   2. Windows 的「虚拟机监控程序平台 / Hyper-V」有没有开（WHPX 靠它）；
 *   3. 显卡能撑到什么程度（厂商、显存、驱动版本，能不能走硬件渲染）；
 *   4. 内存 / 磁盘够不够开一台 2~8GB 的安卓虚拟机。
 *
 * 这些以前都是「启动失败 → 用户看日志 → 自己猜」。现在先查一遍，能自动改的直接改
 * （内存、核心、画质、渲染后端），必须提权的给出一个按钮（开功能 / 装驱动），
 * 只能在 BIOS 里做的说清楚按哪个键、改成什么。
 *
 * 分层：
 *   - collect()   —— 只做探测（Windows 上用一次 PowerShell 取全部信息），有降级路径；
 *   - evaluate()  —— 纯函数：把探测结果翻译成「体检项 + 建议配置」，可单测；
 *   - 应用动作在 main.js（保存设置 / 调已有的提权接口），本模块不碰权限。
 *
 * 注意：**不假装能替用户开 BIOS 虚拟化**。那一步只能人去改，我们只负责判断和指路。
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const { t } = require('./i18n');

// ---------------- 探测 ----------------

/**
 * 让 PowerShell 的输出固定成 UTF-8。
 *
 * Windows PowerShell 5.1 把 stdout 重定向到管道时用的是「控制台输出编码」，
 * 默认是系统 OEM 代码页：中文系统 936、日文 932、俄文 866、英文 437。
 * Node 端一律按 utf8 解码 —— 在中文机器上只是个别字段变问号，但在日文/俄文
 * 机器上会把整段 JSON 解成乱码或非法序列，JSON.parse 直接失败，表现为
 * 「体检页面一片空白 / 什么硬件都读不到」。
 *
 * 只设置 [Console]::OutputEncoding，不动 $OutputEncoding（后者只影响管道输入）。
 * 加 try 是因为极少数宿主没有控制台，设置会抛错，不能因此让整段脚本失败。
 */
const PS_UTF8 = 'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }; ';

/** 去掉可能出现在开头的 BOM（某些 PowerShell 宿主会写） */
function stripBom(s) {
  return String(s || '').replace(/^\uFEFF/, '');
}

/**
 * 跑一段快捷脚本（Windows 的 powershell.exe），取 JSON；失败/超时返回 null。
 *
 * 用异步 execFile 而不是 execFileSync：脚本启动 + 两条 CIM 查询要 1~2 秒，
 * 同步跑会把主进程（也就是整个界面）卡住，用户会以为点「体检」把程序点死了。
 */
function psJson(script, timeout = 15000) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const { execFile } = require('child_process');
      execFile('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_UTF8 + script,
      ], { encoding: 'utf8', windowsHide: true, timeout }, (err, stdout) => {
        if (err) { resolve(null); return; }
        const t = stripBom(stdout).trim();
        if (!t) { resolve(null); return; }
        try { resolve(JSON.parse(t)); } catch (_) { resolve(null); }
      });
    } catch (_) {
      resolve(null);
    }
  });
}

const HW_SCRIPT = (diskLetter = 'C') => [
  '$ErrorActionPreference = "SilentlyContinue";',
  '$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 Name,NumberOfCores,NumberOfLogicalProcessors,VirtualizationFirmwareEnabled,VMMonitorModeExtensions,SecondLevelAddressTranslationExtensions;',
  '$cs = Get-CimInstance Win32_ComputerSystem | Select-Object -First 1 HypervisorPresent,TotalPhysicalMemory;',
  '$gpu = @(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,DriverDate,AdapterRAM,VideoProcessor,Status);',
  // AdapterRAM 在 >4GB 时会被截成 4294967295；真实值在注册表 qwMemorySize（每个适配器一个 000N 子键）
  '$vram = 0;',
  'Get-ChildItem "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}" -ErrorAction SilentlyContinue | ForEach-Object {',
  '  $v = (Get-ItemProperty $_.PSPath -Name "HardwareInformation.qwMemorySize" -ErrorAction SilentlyContinue)."HardwareInformation.qwMemorySize";',
  '  if ($v -and $v -gt $vram) { $vram = $v }',
  '};',
  // 数据目录所在卷：换机器时最容易踩的两个坑都在这里
  //   - exFAT / FAT32：不支持 4GB 以上单文件与稀疏文件，ext4 镜像和快照会写坏；
  //   - 网络盘 / U 盘（DriveType 4 / 2）：AVD 的锁与快照要求本地磁盘语义。
  // UNC 路径（域账户的漫游配置/文件夹重定向）没有盘符，直接当网络盘处理。
  diskLetter
    ? `$vol = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${diskLetter}:'" | Select-Object -First 1 FileSystem,DriveType;`
    : '$vol = $null;',
  // 内存完整性（HVCI）：开着的时候 AEHD 驱动会被内核拒绝加载，表现为
  // 「驱动装了但模拟器还是提示没有加速」。读不到就是 unknown，不当成开启。
  '$hvci = $null;',
  'try { $hvci = (Get-ItemProperty "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\DeviceGuard\\Scenarios\\HypervisorEnforcedCodeIntegrity" -Name Enabled -ErrorAction Stop).Enabled } catch { };',
  '[pscustomobject]@{ cpu = $cpu; cs = $cs; gpu = $gpu; vram = $vram; vol = $vol; hvci = $hvci } | ConvertTo-Json -Depth 6 -Compress',
].join(' ');

const FEATURE_SCRIPT = [
  '$ErrorActionPreference = "SilentlyContinue";',
  '$o = [ordered]@{};',
  'foreach ($n in @("HypervisorPlatform","VirtualMachinePlatform","Microsoft-Hyper-V-All")) {',
  '  try { $o[$n] = (Get-WindowsOptionalFeature -Online -FeatureName $n -ErrorAction Stop).State } catch { $o[$n] = "unknown" }',
  '}',
  '$o | ConvertTo-Json -Compress',
].join(' ');

/** 判断文件存在（探测 WHPX 的 API 库 / AEHD 驱动 / 虚拟机平台服务） */
function fileExists(rel) {
  try {
    return fs.existsSync(path.join(process.env.SystemRoot || 'C:\\Windows', rel));
  } catch (_) {
    return false;
  }
}

function dateToISO(v) {
  if (!v) return '';
  // PowerShell 的 DateTime → `/Date(1700000000000)/` 或 ISO 字符串
  const m = /\/Date\((\d+)\)\//.exec(String(v));
  if (m) {
    try { return new Date(Number(m[1])).toISOString().slice(0, 10); } catch (_) { return ''; }
  }
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '';
}

/**
 * 从目录路径里取盘符字母（默认 C）。只保留一个字母，避免把任意路径拼进脚本。
 *
 * UNC（`\\server\share\...`）返回空字符串：企业域账户的 `%APPDATA%` 经常被
 * 文件夹重定向到网络共享，这时根本不存在盘符。以前这里会从 "server" 里
 * 抓到一个 `S:`，查出来是别的本地盘，把「数据目录在网络盘上」这个最关键的
 * 结论直接漏掉。
 */
function diskLetterOf(dir) {
  const p = String(dir || '');
  if (/^\\\\[^\\]/.test(p)) return '';
  const root = (() => {
    // 显式 win32 语义：本函数契约是 Windows 盘符/UNC，不随宿主 OS 变化
    // （Linux 上 path.parse 把 D:\ 当相对路径，root 为空会误判成 C；Phase 3.1）。
    try { return path.win32.parse(p).root; } catch (_) { return ''; }
  })();
  const m = /^([A-Za-z]):/.exec(root);
  return m ? m[1].toUpperCase() : 'C';
}

/**
 * 数据目录的可移植性探测（纯 Node，不拉起进程）。
 *
 * Windows 版 emulator / QEMU 对非 ASCII 路径很敏感，我们已经有 shortPath()
 * 把中文路径转成 8.3 短名。但短名可以被 `fsutil 8dot3name set 1` 全局关掉，
 * 而很多「系统优化教程」就是这么教的 —— 在那台机器上 shortPath 原样返回中文
 * 路径，模拟器就会起不来。只有在短名也不可用时才值得报警，否则是误报。
 */
function probeDataPath(dir) {
  const p = String(dir || '');
  const ascii = /^[\x20-\x7e]*$/.test(p);
  if (!p || ascii) return { nonAscii: false, shortOk: true };
  let short = '';
  try { short = require('./doctor').shortPath(p); } catch (_) { /* 探测失败按不可用处理 */ }
  const shortOk = !!short && short !== p && /^[\x20-\x7e]*$/.test(short);
  return { nonAscii: true, shortOk, short: shortOk ? short : '' };
}

/**
 * 探测本机硬件与虚拟化状态。
 *
 * 任何一项查不到都返回 null/0，**绝不让探测失败拖垮调用方**：
 * 查不到就是「未知」，体检项里会写「读不到」，而不是编一个结论。
 *
 * @param {object} o { accel, dataDir } accel 由 provisioner.emulatorAccel() 传入；dataDir 用来查数据目录所在卷
 * @returns {object} hw
 */
/**
 * Linux 体检探测：用 platform.probe（/proc/cpuinfo、/dev/kvm）+ os + lspci + /proc/mounts
 * 填出与 Windows 同构的 hw 对象，evaluate() 据此复用同一套评分/建议逻辑。
 * 任何一项读不到都返回 unknown/0，绝不抛错拖垮调用方。
 */
async function collectLinux({ accel = null, dataDir = '' } = {}) {
  const probe = require('./platform').probe;
  const virt = probe.cpuVirt();
  const kvm = probe.kvm();
  const accelOk = !!(accel && accel.ok);
  // GPU：lspci 显示控制器名，厂商识别复用 doctor.gpuVendorOf
  let gpuName = '';
  try {
    const { execFile } = require('child_process');
    const out = await new Promise((res) => execFile('lspci', ['-nn'], { timeout: 5000 }, (e, o) => res(e ? '' : String(o || ''))));
    const lines = out.split('\n').filter((l) => /VGA|3D|Display/i.test(l) && !/virtual|basic/i.test(l));
    const m = /:\s+(.+?)\s+\[[0-9a-f]{4}:[0-9a-f]{4}\]/i.exec(lines[0] || '');
    gpuName = m ? m[1].trim() : (lines[0] || '').replace(/^.*?:\s+/, '').trim();
  } catch (_) { /* 读不到就是 unknown */ }
  const vendor = require('./doctor').gpuVendorOf(gpuName);
  const cpus = os.cpus() || [];
  // 数据目录所在文件系统：/proc/mounts 最长匹配挂载点；网络文件系统按网络盘处理
  let fsType = '';
  let netFs = false;
  try {
    const target = path.resolve(dataDir || os.homedir());
    let best = '';
    for (const line of fs.readFileSync('/proc/mounts', 'utf8').split('\n')) {
      const parts = line.split(/\s+/);
      const mp = parts[1];
      const type = parts[2];
      if (!mp || !type) continue;
      const mnt = mp.replace(/\\040/g, ' ');
      if (target === mnt || target.startsWith(mnt.endsWith('/') ? mnt : mnt + '/')) {
        if (mnt.length > best.length) { best = mnt; fsType = type; }
      }
    }
    netFs = /^(nfs|cifs|smb|fuse\.sshfs|9p)/i.test(fsType);
  } catch (_) { /* ignore */ }
  return {
    platform: process.platform,
    arch: process.arch,
    osBuild: 0,
    cpu: {
      name: ((cpus[0] && cpus[0].model) || '').trim(),
      cores: cpus.length,
      threads: cpus.length,
      // vmx/svm 标志在 = 虚拟化可用；不在则无法区分 BIOS 关闭与不支持，记 unknown
      vtSupported: virt.vt ? true : 'unknown',
      vtFirmware: virt.vt ? true : null,
      slat: virt.vt ? true : 'unknown',
    },
    memory: {
      totalMB: Math.round(os.totalmem() / 1048576),
      freeMB: Math.round(os.freemem() / 1048576),
    },
    gpu: { name: gpuName, vendor, vramMB: 0, driverVersion: '', driverDate: '', status: '' },
    virtualization: {
      hypervisorPresent: kvm.accessible,
      hypervisorPlatform: 'unknown',
      vmPlatform: 'unknown',
      hyperV: 'unknown',
      winHvApi: false,
      vmCompute: false,
      aehdInstalled: false,
      accelOk,
      accelKind: accel && accel.ok ? String(accel.kind || 'kvm') : 'none',
    },
    disk: { letter: '', unc: false, fileSystem: fsType.toUpperCase(), driveType: netFs ? 4 : 3 },
    security: { hvci: null },
    dataPath: probeDataPath(dataDir || os.homedir()),
  };
}

async function collect({ accel = null, dataDir = '' } = {}) {
  if (process.platform !== 'win32') return collectLinux({ accel, dataDir });
  const [raw, feats] = process.platform === 'win32'
    ? await Promise.all([psJson(HW_SCRIPT(diskLetterOf(dataDir))), psJson(FEATURE_SCRIPT)])
    : [null, null];
  const cpu = (raw && raw.cpu) || {};
  const cs = (raw && raw.cs) || {};
  const gpus = Array.isArray(raw && raw.gpu) ? raw.gpu : (raw && raw.gpu ? [raw.gpu] : []);

  // 选「主显卡」：优先非 Microsoft Basic Display / 非虚拟显示适配器
  const usable = gpus.filter((g) => g && g.Name && !/microsoft basic|remote display|virtual display/i.test(g.Name));
  const gpu = (usable[0] || gpus[0]) || {};
  const name = String(gpu.Name || '');
  // 非英文系统里显卡名是本地化的（英特尔 / インテル / 인텔），统一的识别逻辑
  // 放在 doctor.gpuVendorOf，避免这里和 detectGpuVendor 各写一套、各漏一种语言。
  const vendor = require('./doctor').gpuVendorOf(name);

  const ramBytes = Number(gpu.AdapterRAM) || 0;
  const qw = Number((raw && raw.vram) || 0);
  // AdapterRAM 是 32 位无符号，>4GB 会变成 4095MB，这种值不可信
  const vramMB = Math.round((qw > 0 ? qw : (ramBytes > 0 && ramBytes < 4096 * 1024 * 1024 ? ramBytes : 0)) / 1048576);

  const hypervisor = cs.HypervisorPresent === true;
  const accelOk = !!(accel && accel.ok);
  /**
   * 注意 WMI 这两个字段的坑（本机实测）：
   * Hyper-V / VBS 一旦接管 VT，`VMMonitorModeExtensions` 与
   * `SecondLevelAddressTranslationExtensions` 会返回 False —— 但机器明明能跑硬件加速。
   * 所以「False」只有在「没有 Hypervisor、加速也不可用」时才能当成「不支持」，
   * 否则一律当「未知」，别把能用的机器误判成不支持虚拟化。
   */
  const vmExt = cpu.VMMonitorModeExtensions;
  const slatRaw = cpu.SecondLevelAddressTranslationExtensions;
  let vtSupported = true;
  if (vmExt === false && !hypervisor && !accelOk) vtSupported = false;
  else if (vmExt !== true) vtSupported = 'unknown';
  const slat = slatRaw === true ? true : (slatRaw === false && !hypervisor && !accelOk ? false : 'unknown');
  // BIOS 侧：同理，Hypervisor 在跑时 firmware 字段也可能不可信
  let vtFirmware = null;
  if (cpu.VirtualizationFirmwareEnabled === true) vtFirmware = true;
  else if (cpu.VirtualizationFirmwareEnabled === false && !hypervisor && !accelOk) vtFirmware = false;
  const winHv = fileExists('System32\\WinHvPlatform.dll');
  const vmCompute = fileExists('System32\\vmcompute.exe');
  const aehd = fileExists('System32\\drivers\\aehd.sys');

  const state = (k) => {
    const v = feats && feats[k];
    return v ? String(v).toLowerCase() : 'unknown';
  };

  // 数据目录所在卷 / 路径可移植性（换机器时才会变的两项）
  const vol = (raw && raw.vol) || {};
  const disk = {
    letter: diskLetterOf(dataDir),
    // UNC（\\server\share）：域账户的 %APPDATA% 被重定向到网络共享时就是这种
    unc: /^\\\\[^\\]/.test(String(dataDir || '')),
    fileSystem: String(vol.FileSystem || '').toUpperCase(),
    // 2=可移动 3=本地 4=网络；0/未知不参与判断
    driveType: Number(vol.DriveType) || 0,
  };
  const hvciRaw = raw ? raw.hvci : null;
  const security = {
    // 只有明确的 1 / true 才算开启；读不到（null）保持 unknown
    hvci: hvciRaw === 1 || hvciRaw === true ? true : (hvciRaw === 0 || hvciRaw === false ? false : null),
  };
  const dataPath = probeDataPath(dataDir || process.env.APPDATA || os.homedir());

  return {
    platform: process.platform,
    arch: process.arch,
    osBuild: (() => {
      const m = /(\d+)\s*$/.exec(os.release() || '');
      return m ? Number(m[1]) : 0;
    })(),
    cpu: {
      name: String(cpu.Name || '').trim(),
      cores: Number(cpu.NumberOfCores) || 0,
      threads: Number(cpu.NumberOfLogicalProcessors) || 0,
      vtSupported,
      vtFirmware,
      slat,
    },
    memory: {
      totalMB: Math.round((Number(cs.TotalPhysicalMemory) || os.totalmem()) / 1048576),
      freeMB: Math.round(os.freemem() / 1048576),
    },
    gpu: {
      name,
      vendor,
      vramMB,
      driverVersion: String(gpu.DriverVersion || ''),
      driverDate: dateToISO(gpu.DriverDate),
      status: String(gpu.Status || ''),
    },
    virtualization: {
      hypervisorPresent: hypervisor,
      hypervisorPlatform: state('HypervisorPlatform'),
      vmPlatform: state('VirtualMachinePlatform'),
      hyperV: state('Microsoft-Hyper-V-All'),
      winHvApi: winHv,
      vmCompute,
      aehdInstalled: aehd,
      accelOk,
      accelKind: accel && accel.ok ? String(accel.kind || 'whpx') : 'none',
    },
    disk,
    security,
    dataPath,
  };
}

// ---------------- 评估（纯函数） ----------------

/** 硬件推荐档位：内存 / 核心 / 画质。规则保守，宁可少给不可给多。 */
function recommendResources({ totalMB = 0, cores = 0, accelOk = false, vramMB = 0 } = {}) {
  const mem = Number(totalMB) || 0;
  const n = Number(cores) || 1;
  // 虚拟机最多吃宿主的一半，且留 1 核给 Windows；再按绝对区间收一次
  let memoryMB = 2048;
  if (mem >= 32768) memoryMB = 8192;
  else if (mem >= 16384) memoryMB = 6144;
  else if (mem >= 12288) memoryMB = 4096;
  else if (mem >= 8192) memoryMB = 3072;
  else memoryMB = 2048;
  if (mem && memoryMB > Math.floor(mem * 0.5 / 512) * 512) {
    memoryMB = Math.max(2048, Math.floor(mem * 0.5 / 512) * 512);
  }
  const wantCores = n >= 8 ? 4 : n >= 4 ? Math.max(2, n - 2) : 2;
  const c = Math.max(1, Math.min(wantCores, n - 1));
  // 软件模拟 + 小显存：分辨率降到 540p，帧率优先（画面面积只有 56%）
  const renderSize = (!accelOk || (vramMB > 0 && vramMB < 512)) ? '540x960' : 'auto';
  return { memoryMB, cores: c, renderSize };
}

/**
 * 渲染后端建议：0.6.4 起默认建议 host —— 让独显/核显真正参与渲染。
 * 之前 AMD/Intel 一律建议 swangle（软件渲染），独显机器也吃不到硬件加速。
 * 现在 host 崩了有 badGpu 记忆自动降级，swangle 只在「没加速 / 显存极小」时建议。
 */
function recommendGpu({ vendor = 'unknown', accelOk = false, vramMB = 0 } = {}) {
  if (!accelOk) return { gpuMode: 'software', why: t('preflight.why.noAccel') };
  if (vendor === 'unknown') return { gpuMode: 'auto', why: t('preflight.why.unknownGpu') };
  if (vramMB > 0 && vramMB < 512) return { gpuMode: 'swangle', why: t('preflight.why.lowVram') };
  // 有硬件加速、显卡识别得出就走 host（真正调用独显/核显）。显存读不到（0）不再
  // 当成「显卡弱」——核显共享内存本来就报 0，这正是以前误把核显降到软件的原因。
  if (vendor === 'nvidia') return { gpuMode: 'host', why: t('preflight.why.nvidia') };
  if (vendor === 'amd') return { gpuMode: 'host', why: t('preflight.why.amd') };
  if (vendor === 'intel') return { gpuMode: 'host', why: t('preflight.why.intel') };
  return { gpuMode: 'auto', why: t('preflight.why.auto') };
}

/**
 * 把探测结果翻译成体检报告。
 *
 * @param {object} o { hw, settings, edition } edition: 'store' | 'installer'
 * @returns {{ level:string, items:Array, patch:object|null, driver:object|null, summary:string }}
 */
function evaluate({ hw = {}, settings = {}, edition = 'installer' } = {}) {
  const v = hw.virtualization || {};
  const cpu = hw.cpu || {};
  const gpu = hw.gpu || {};
  const mem = hw.memory || {};
  // 平台口径：未显式给 platform 时按 Windows 处理（兼容旧夹具/纯函数测试）
  const isWin = !hw.platform || hw.platform === 'win32';
  const items = [];

  const add = (item) => items.push(item);

  // ---- 1. CPU 虚拟化（BIOS） ----
  if (cpu.vtSupported === false) {
    add({
      key: 'vt-unsupported',
      level: 'bad',
      title: t('preflight.vt-unsupported.title'),
      detail: t('preflight.vt-unsupported.detail'),
      action: null,
    });
  } else if (cpu.vtFirmware === false) {
    add({
      key: 'vt-bios-off',
      level: 'bad',
      title: t('preflight.vt-bios-off.title'),
      detail: t('preflight.vt-bios-off.detail'),
      action: { kind: 'manual', id: 'bios', label: t('preflight.vt-bios-off.label') },
    });
  } else if (cpu.vtFirmware === true || v.accelOk === true) {
    // 加速实测可用（WHPX/AEHD）本身就是虚拟化可用的直接证据。某些主板/精简系统
    // 上 Win32_Processor 的 VirtualizationFirmwareEnabled 读出来是 $null，
    // 以前会一直报「读不到 CPU 虚拟化状态」—— issue #181 / #173。
    add({
      key: 'vt-ok',
      level: 'ok',
      title: t('preflight.vt-ok.title'),
      detail: cpu.name
        ? t('preflight.vt-ok.detail', [cpu.name, cpu.cores || '?', cpu.threads || '?'])
        : t('preflight.accel-ok.detail'),
      action: null,
    });
  } else {
    add({
      key: 'vt-unknown',
      level: 'warn',
      title: t('preflight.vt-unknown.title'),
      detail: t('preflight.vt-unknown.detail'),
      action: { kind: 'manual', id: 'bios', label: t('preflight.vt-unknown.label') },
    });
  }

  // ---- 2. 加速平台：Windows=WHPX/Hyper-V，Linux=KVM ----
  if (isWin) {
    const hp = String(v.hypervisorPlatform || 'unknown');
    const hpxOn = hp === 'enabled' || (hp === 'unknown' && v.winHvApi && v.hypervisorPresent);
    if (hpxOn) {
      add({
        key: 'whpx-ok',
        level: 'ok',
        title: t('preflight.whpx-ok.title'),
        detail: v.hypervisorPresent
          ? t('preflight.whpx-ok.detailRunning')
          : t('preflight.whpx-ok.detailRestart'),
        action: null,
      });
    } else if (edition === 'store') {
      add({
        key: 'whpx-off',
        level: 'bad',
        title: t('preflight.whpx-off.title'),
        detail: t('preflight.whpx-off.detailStore'),
        action: { kind: 'elevate', id: 'virtualization', label: t('preflight.whpx-off.labelStore') },
      });
    } else {
      add({
        key: 'whpx-off',
        level: 'bad',
        title: t('preflight.whpx-off.title'),
        detail: t('preflight.whpx-off.detailInstaller'),
        action: { kind: 'elevate', id: 'virtualization', label: t('preflight.whpx-off.labelInstaller') },
      });
    }
  } else if (v.hypervisorPresent) {
    // KVM 是宿主能力，独立于 emulator 是否已下载：以 /dev/kvm 可读写为准。
    // KVM 文案暂用直串，Phase 3 统一并入 i18n 词典
    add({ key: 'kvm-ok', level: 'ok', title: 'KVM 硬件加速可用', detail: '/dev/kvm 可读写，emulator 安装后将以 accel=kvm 全速运行', action: null });
  } else {
    add({ key: 'kvm-off', level: 'bad', title: 'KVM 不可用', detail: '未找到 /dev/kvm 或当前用户无读写权限：在 BIOS 开启虚拟化、加载 kvm 模块，并把用户加入 kvm 组后重新登录', action: { kind: 'manual', id: 'kvm', label: '查看 KVM 配置指引' } });
  }

  // ---- 3. 硬件加速当前是否真的能用 ----
  if (v.accelOk) {
    add({
      key: 'accel-ok',
      level: 'ok',
      title: t('preflight.accel-ok.title', [v.accelKind === 'aehd' ? 'AEHD' : (v.accelKind === 'kvm' ? 'KVM' : 'WHPX')]),
      detail: t('preflight.accel-ok.detail'),
      action: null,
    });
  } else {
    add({
      key: 'accel-off',
      level: 'warn',
      title: t('preflight.accel-off.title'),
      detail: isWin && edition === 'installer' && v.vtFirmware !== false
        ? t('preflight.accel-off.detailInstaller')
        : t('preflight.accel-off.detailPlain'),
      action: isWin && edition === 'installer' && v.vtFirmware !== false
        ? { kind: 'elevate', id: 'accel', label: t('preflight.accel-off.label') }
        : null,
    });
  }

  // ---- 4. 显卡 ----
  if (!gpu.name) {
    add({
      key: 'gpu-unknown',
      level: 'warn',
      title: t('preflight.gpu-unknown.title'),
      detail: t('preflight.gpu-unknown.detail'),
      action: null,
    });
  } else {
    const integrated = /radeon\s+(graphics|vega)|uhd|iris|hd\s+graphics|vega|核芯显卡|内蔵グラフィックス/i.test(gpu.name);
    const vram = gpu.vramMB
      ? t('preflight.vram', [(gpu.vramMB / 1024).toFixed(1), integrated ? t('preflight.vramIntegrated') : ''])
      : t('preflight.vramUnknown');
    add({
      key: 'gpu-info',
      level: 'ok',
      title: `${gpu.name}`,
      detail: `${vram}${gpu.driverVersion ? t('preflight.driverVersion', [gpu.driverVersion]) : ''}${gpu.driverDate ? t('preflight.driverDate', [gpu.driverDate]) : ''}`,
      action: null,
    });
    const old = /^(19|20)\d{2}-\d{2}-\d{2}$/.test(gpu.driverDate || '')
      ? (Date.now() - new Date(gpu.driverDate).getTime()) / 31536000000 : 0;
    if (old > 3) {
      add({
        key: 'gpu-driver-old',
        level: 'warn',
        title: t('preflight.gpu-driver-old.title'),
        detail: t('preflight.gpu-driver-old.detail', [gpu.driverDate, Math.floor(old)]),
        action: null,
      });
    }
  }

  // ---- 5. 内存 / 磁盘 / 系统版本 ----
  const total = Number(mem.totalMB) || 0;
  if (!total) {
    add({ key: 'mem-unknown', level: 'warn', title: t('preflight.mem-unknown.title'), detail: '', action: null });
  } else if (total < 6144) {
    add({
      key: 'mem-low',
      level: 'warn',
      title: t('preflight.mem-low.title', [(total / 1024).toFixed(1)]),
      detail: t('preflight.mem-low.detail'),
      action: null,
    });
  } else {
    add({
      key: 'mem-ok',
      level: 'ok',
      title: t('preflight.mem-ok.title', [(total / 1024).toFixed(0)]),
      detail: '',
      action: null,
    });
  }

  const build = Number(hw.osBuild) || 0;
  if (isWin && build && build < 19041) {
    add({
      key: 'os-old',
      level: 'warn',
      title: t('preflight.os-old.title', [build]),
      detail: t('preflight.os-old.detail'),
      action: null,
    });
  }

  // ---- 6. 换一台机器才会暴露的环境问题 ----
  // 这些项在开发机上永远是「正常」，只有装到别人的 PC 上才可能触发；
  // 提前在体检里说清楚，比让用户拿着「启动失败」去猜要好。

  // 6.1 ARM64 Windows（骁龙本 / 部分二合一）
  const arch = String(hw.arch || process.arch).toLowerCase();
  if (/arm64|aarch64/.test(arch)) {
    add({
      key: 'arch-arm',
      level: 'warn',
      title: t('preflight.arch-arm.title'),
      detail: t('preflight.arch-arm.detail'),
      action: null,
    });
  }

  // 6.2 内存完整性（HVCI）会拦下 AEHD 内核驱动
  //     WHPX 不受影响，所以已经跑在 WHPX 上就不用吓用户。
  const hvci = hw.security ? hw.security.hvci : null;
  if (isWin && hvci === true && !(v.accelOk && v.accelKind === 'whpx')) {
    add({
      key: 'hvci-on',
      level: 'warn',
      title: t('preflight.hvci-on.title'),
      detail: t('preflight.hvci-on.detail'),
      action: null,
    });
  }

  // 6.3 数据目录所在卷：ext4 镜像 + 快照要求本地 NTFS
  const disk = hw.disk || {};
  const fsName = String(disk.fileSystem || '').toUpperCase();
  const netOrRemovable = disk.driveType === 4 || disk.driveType === 2 || disk.unc === true;
  const badFs = fsName && !/^(NTFS|REFS)$/.test(fsName);
  if (netOrRemovable || (isWin && badFs)) {
    const what = disk.unc
      ? t('preflight.disk-fs.network')
      : (disk.driveType === 4
        ? t('preflight.disk-fs.network')
        : disk.driveType === 2 ? t('preflight.disk-fs.removable') : fsName);
    const where = disk.unc
      ? t('preflight.disk-fs.unc')
      : t('preflight.disk-fs.drive', [disk.letter || 'C']);
    add({
      key: 'disk-fs',
      level: 'warn',
      title: t('preflight.disk-fs.title'),
      detail: t('preflight.disk-fs.detail', [where, what]),
      action: null,
    });
  }

  // 6.4 中文/非 ASCII 数据目录，且 8.3 短名被系统关掉
  const dp = hw.dataPath || {};
  if (isWin && dp.nonAscii && !dp.shortOk) {
    add({
      key: 'path-nonascii',
      level: 'bad',
      title: t('preflight.path-nonascii.title'),
      detail: t('preflight.path-nonascii.detail'),
      action: null,
    });
  }

  // ---- 建议配置 ----
  const rec = recommendResources({ totalMB: total, cores: cpu.threads || cpu.cores, accelOk: !!v.accelOk, vramMB: gpu.vramMB });
  const gpuRec = recommendGpu({ vendor: gpu.vendor, accelOk: !!v.accelOk, vramMB: gpu.vramMB });
  const patch = {
    engine: {
      autoMemory: false,
      memoryMB: rec.memoryMB,
      cores: rec.cores,
      renderSize: rec.renderSize,
      // 加速不可用 → 直接锁定软件模拟，省掉两轮白等；可用则交回 auto 让降级链工作
      gpuMode: v.accelOk ? 'auto' : 'software',
      forceTcg: !v.accelOk,
    },
  };

  // 给这台机器生成一份驱动：以后每次开机都按它来，不用重复体检
  const vendor = gpu.vendor && gpu.vendor !== 'unknown' ? gpu.vendor : 'unknown';
  const driver = {
    format: 'apkstart-driver/1',
    id: `auto-${vendor}-${build || 'x'}`.toLowerCase().replace(/[^a-z0-9._-]/g, '-'),
    name: t('preflight.driverName', [gpu.name || vendor]),
    version: '1.0.0',
    author: t('preflight.driverAuthor'),
    description: t('preflight.driverDescription', [gpuRec.why, v.accelOk ? t('preflight.driverAccelOk') : t('preflight.driverAccelNone')]),
    priority: 5,
    match: {
      platform: [hw.platform || process.platform],
      arch: [hw.arch || process.arch],
      ...(vendor !== 'unknown' ? { gpuVendor: [vendor] } : {}),
      ...(build ? { osBuild: { min: build - 2000, max: build + 2000 } } : {}),
    },
    effect: {
      gpuMode: gpuRec.gpuMode,
      ...(v.accelOk ? {} : { forceTcg: true }),
      notes: [gpuRec.why],
    },
  };

  const bad = items.filter((i) => i.level === 'bad').length;
  const warn = items.filter((i) => i.level === 'warn').length;
  const level = bad ? 'bad' : warn ? 'warn' : 'good';
  const summary = bad
    ? t('preflight.summary.bad', [bad, items.filter((i) => i.level === 'bad').map((i) => i.title).join(t('list.sepComma'))])
    : warn
      ? t('preflight.summary.warn', [warn, items.filter((i) => i.level === 'warn').map((i) => i.title).join(t('list.sepComma'))])
      : t('preflight.summary.good');

  return {
    level,
    items,
    patch,
    driver,
    recommended: { ...rec, ...gpuRec },
    summary,
  };
}

module.exports = {
  collect,
  evaluate,
  recommendResources,
  recommendGpu,
  psJson,
  diskLetterOf,
  probeDataPath,
};
