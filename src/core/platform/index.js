'use strict';
/**
 * 平台抽象层入口（Phase 0.1，linux-port 分支）。
 *
 * 六类平台操作在此收敛：
 *   proc      进程管理（killTree / listProcesses / listeningTcp / pidOnPort / findPidsByName / setPriority）
 *   probe     硬件探测（Linux：KVM/CPU/内存/GPU/磁盘；Windows：委托 doctor/preflight）
 *   elevation 提权（Windows：UAC 开 WHPX 功能；Linux：KVM 可用性 + 权限引导）
 *   autostart 自启（Windows：setLoginItemSettings；Linux：XDG autostart .desktop）
 *   tray      托盘能力（Linux 检测 appindicator，缺失时降级无托盘）
 *   assoc     文件关联（Windows：委托 assoc.js；Linux：Phase 1.1 实现 xdg-mime）
 *
 * 约定：新代码不要再散落 process.platform 判断，统一 require 本模块取当前平台实现；
 * 既有调用点在 Phase 0.2~0.7 逐项迁移。本模块纯 Node 可加载（不依赖 electron），
 * 便于回归测试。非 win32 一律按 linux 实现处理（macOS 未支持，探测会容错返回空）。
 */
module.exports = process.platform === 'win32' ? require('./win') : require('./linux');