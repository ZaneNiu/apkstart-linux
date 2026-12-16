#!/usr/bin/env node
'use strict';
/**
 * ApkStart Linux — UOS/deepin 应用商店规范 deb 打包（linux-port）
 *
 * 规范依据：《UOS 应用商店打包规范》（统信官方账号转载，doc.chinauos.com 原文为 JS 页）：
 *  - appid 倒置域名命名；应用全部安装文件必须在 /opt/apps/<appid>/ 下；
 *  - entries/applications/<appid>.desktop + entries/icons/hicolor/…，安装后系统自动
 *    链接到 /usr/share/applications 与图标主题——禁止 postinst 等钩子修改系统
 *    （含钩子的包无法上架），因此本包不带任何 maintainer scripts；
 *  - info 为 JSON：appid/name/version/arch/permissions，version 四段纯数字
 *    （{MAJOR}.{MINOR}.{PATCH}.{BUILD}）；
 *  - 应用只以普通用户权限运行（Electron 沙箱 helper 无法在無钩子包里 setuid，
 *    Exec 与 AppImage 一致带 --no-sandbox）。
 *
 * 用法：node build/pack-deb.js [--appid com.apkstart.linux]
 * 前置：dist/release/linux-unpacked（npm run pack:linux 的中间产物）
 * 输出：dist/release/ApkStart-<四段版本>-amd64.deb
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function fail(m) { console.error('[pack-deb] ' + m); process.exit(1); }
function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...(opts || {}) });
  if (r.status !== 0) fail(`${cmd} ${args.join(' ')} 失败：${(r.stderr || r.stdout || '').trim()}`);
  return r.stdout || '';
}

const ai = process.argv.indexOf('--appid');
const APPID = ai > 0 ? process.argv[ai + 1] : 'com.apkstart.linux';
if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/.test(APPID)) fail(`appid 必须为倒置域名小写格式：${APPID}`);
// UOS info.version 要求四段纯数字；deb control 用同一版本保持一致
const VERSION = /^\d+(\.\d+){3}$/.test(pkg.version) ? pkg.version : pkg.version + '.0';

const UNPACKED = path.join(ROOT, 'dist', 'release', 'linux-unpacked');
const EXE_NAME = pkg.name;                       // electron-builder 可执行名 = package.json name
const STAGE = path.join(ROOT, 'dist', 'deb-stage');
const APPDIR = path.join(STAGE, 'opt', 'apps', APPID);
const OUT = path.join(ROOT, 'dist', 'release', `ApkStart-${VERSION}-amd64.deb`);

// ---------- 前置检查 ----------
if (!fs.existsSync(path.join(UNPACKED, EXE_NAME))) {
  fail(`缺 dist/release/linux-unpacked/${EXE_NAME}，先跑 npm run pack:linux`);
}
for (const t of ['dpkg-deb', 'convert', 'md5sum', 'du']) {
  const r = spawnSync('which', [t], { encoding: 'utf8' });
  if (r.status !== 0) fail(`缺工具 ${t}（apt install dpkg-dev imagemagick coreutils）`);
}

// ---------- 布局 ----------
fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(path.join(APPDIR, 'entries', 'applications'), { recursive: true });
fs.mkdirSync(path.join(STAGE, 'DEBIAN'), { recursive: true });
run('cp', ['-a', UNPACKED, path.join(APPDIR, 'files')]);

// files/doc：copyright + changelog.gz（规范示例结构）
const DOC = path.join(APPDIR, 'files', 'doc');
fs.mkdirSync(DOC, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(DOC, 'copyright'));
const changelog = [
  `ApkStart Linux port ${VERSION} (2026-12-16)`,
  '',
  '  * Linux x86_64 移植：KVM 加速模拟器、独立应用窗口（detached）、',
  '    xdg-mime 文件关联（可还原）、XDG 自启、AppIndicator 托盘（缺库降级）。',
  '  * 运行时（adb/emulator/Android 14 x86_64 镜像）首次启动在线获取。',
  '  * Phase 3：UI 文案平台中性化、用户手册 Linux 章节、双平台 CI。',
  '',
].join('\n');
fs.writeFileSync(path.join(DOC, 'changelog.gz'), zlib.gzipSync(changelog));

// ---------- 图标（hicolor 全尺寸，源 512px logo） ----------
const LOGO = path.join(ROOT, 'src', 'ui', 'assets', 'logo.png');
if (!fs.existsSync(LOGO)) fail('缺图标源 src/ui/assets/logo.png');
for (const s of [16, 24, 32, 48, 64, 128, 256, 512]) {
  const dir = path.join(APPDIR, 'entries', 'icons', 'hicolor', `${s}x${s}`, 'apps');
  fs.mkdirSync(dir, { recursive: true });
  run('convert', [LOGO, '-resize', `${s}x${s}`, path.join(dir, `${APPID}.png`)]);
}

// ---------- desktop（文件名 = appid；Exec 绝对路径；Icon 走主题名） ----------
const desktopPath = path.join(APPDIR, 'entries', 'applications', `${APPID}.desktop`);
const desktop = `[Desktop Entry]
Type=Application
Name=ApkStart
Name[zh_CN]=ApkStart
GenericName=Android App Manager
GenericName[zh_CN]=安卓应用管理器
Comment=Install and manage Android apps on Linux
Comment[zh_CN]=在 Linux 上安装和管理安卓应用
Exec=/opt/apps/${APPID}/files/${EXE_NAME} --no-sandbox %U
TryExec=/opt/apps/${APPID}/files/${EXE_NAME}
Icon=${APPID}
Terminal=false
Categories=Utility;
StartupWMClass=ApkStart
MimeType=application/vnd.android.package-archive;
X-Deepin-Vendor=community
`;
fs.writeFileSync(desktopPath, desktop);

// ---------- info（权限按实际功能声明：通知/托盘/自启/录音（麦克风直通）为真） ----------
const info = {
  appid: APPID,
  name: pkg.productName || 'ApkStart',
  version: VERSION,
  arch: ['amd64'],
  permissions: {
    autostart: true,        // 设置页可选自启（XDG autostart）
    notification: true,     // main.js/notify.js 使用 Electron Notification
    trayicon: true,         // AppIndicator 托盘
    clipboard: false,       // 未使用剪贴板
    account: false,
    bluetooth: false,
    camera: false,
    audio_record: true,     // 安卓麦克风直通（手册 6.9）
    installed_apps: false,
  },
};
fs.writeFileSync(path.join(APPDIR, 'info'), JSON.stringify(info, null, 2) + '\n');

// ---------- control ----------
// Electron 33 运行库 + 窗口代理工具；t64 备选名兼容 Debian 13 系（deepin 25）
const DEPENDS = [
  'libgtk-3-0 | libgtk-3-0t64', 'libnss3', 'libasound2 | libasound2t64',
  'libnotify4', 'libxss1', 'libxtst6', 'xdg-utils',
  'libatspi2.0-0 | libatspi2.0-0t64', 'libuuid1', 'libsecret-1-0',
  'libgbm1', 'libxkbcommon0', 'libdrm2', 'libdbus-1-3', 'libcups2 | libcups2t64',
  'wmctrl', 'xdotool',
].join(', ');
const sizeKb = parseInt(run('du', ['-sk', APPDIR]).trim().split(/\s+/)[0], 10);
const control = `Package: ${APPID}
Version: ${VERSION}
Architecture: amd64
Maintainer: zane <n_dq@163.com>
Section: utils
Priority: optional
Depends: ${DEPENDS}
Recommends: libayatana-appindicator3-1 | libappindicator3-1
Homepage: https://github.com/ZaneNiu/apkstart-linux
Installed-Size: ${sizeKb}
Description: Android app installer and manager for Linux (ApkStart port)
 ApkStart Linux port: install APKs into a KVM-accelerated Android 14
 emulator, launch apps in standalone windows with desktop shortcuts,
 and sync files two-way with ~/ApkStartShared. The runtime (adb,
 emulator, system image) is downloaded on first launch. X11 session
 with wmctrl/xdotool gives full window focusing and placement.
`;
fs.writeFileSync(path.join(STAGE, 'DEBIAN', 'control'), control);

// ---------- md5sums ----------
const md5 = run('bash', ['-c', `cd "${STAGE}" && find opt -type f -print0 | sort -z | xargs -0 md5sum`]);
fs.writeFileSync(path.join(STAGE, 'DEBIAN', 'md5sums'), md5);

// ---------- 构建 ----------
run('dpkg-deb', ['--build', '--root-owner-group', '-Zxz', STAGE, OUT]);

// ---------- 自检 ----------
const infoOut = run('dpkg-deb', ['-I', OUT]);
console.log(infoOut);
run('desktop-file-validate', [desktopPath]);
JSON.parse(fs.readFileSync(path.join(APPDIR, 'info'), 'utf8'));
const st = fs.statSync(OUT);
console.log(`[pack-deb] OK ${OUT} (${st.size} bytes, ${(st.size / 1048576).toFixed(1)} MB)`);
console.log(`[pack-deb] appid=${APPID} version=${VERSION} installed-size=${sizeKb}KB`);
