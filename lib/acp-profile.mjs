/**
 * 每个 cliUid 一套隔离数据根（H1 · 环境隔离，probe/PROBE.md 第 0 节实测）。
 *
 * Windows：只有 USERPROFILE 决定 CLI 的数据根（<USERPROFILE>\AppData\Local\doubao_cli\）；
 * 单独改 LOCALAPPDATA / HOME 无效。HOME、LOCALAPPDATA、APPDATA 一并指进假 profile，
 * 是把遥测 SDK 也关进隔离区，免得它继续写真实用户目录。
 *
 * macOS / Linux：CLI 按 HOME 推导数据根（Linux 还认 XDG_DATA_HOME），所以这两条要
 * 一起指进隔离根，否则恢复出来的登录态落在 Windows 那套目录里、CLI 根本看不见
 * （0.6.0 起 Linux 也能加 CLI 账号，见 index.mjs 的平台过滤）。
 *
 * 另一个实测硬约束（Windows）：<root>\AppData\Local 必须预先建好，CLI 不会替你建中间层，
 * 缺了直接 exit 1「无法创建应用数据目录」。所以 ensureProfile 先建目录，再谈 spawn。
 */
import { existsSync, lstatSync } from 'node:fs'
import { cp, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { cacheRoot } from './paths.mjs'

/** CLI 在假 profile 里的数据目录名（与真实 %LOCALAPPDATA%\doubao_cli 同构）。 */
const CLI_DATA_DIR = 'doubao_cli'
const CLI_LOGIN_DIR = 'doubao-cli-pc-login'

/**
 * 隔离根里「CLI 认为的数据根」那一层，按平台的推导必须与 findCli()（lib/acp.mjs）
 * 和 cliLoginDir()（lib/cli-vault.mjs）保持一致，三处认同一个目录：
 *   Windows   <root>\AppData\Local
 *   macOS     <root>/Library/Application Support
 *   Linux     <root>/.local/share（XDG_DATA_HOME 的默认值）
 */
function dataDirFor(root) {
  if (process.platform === 'win32') return join(root, 'AppData', 'Local')
  if (process.platform === 'darwin') return join(root, 'Library', 'Application Support')
  return join(root, '.local', 'share')
}

/** cliUid 会直接当目录名拼进路径，来自 auth.key 这种外部输入：非法字符一律拒绝，防目录穿越。 */
function assertCliUid(cliUid) {
  // 规则与 cli-vault 的 assertUid 一致：只允许字母数字下划线连字符，两边认的是同一批 uid，
  // 顺带挡住路径分隔符、..、盘符和 Windows 保留的尾部点。
  if (typeof cliUid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(cliUid)) {
    throw new Error(`cliUid 不合法：${JSON.stringify(String(cliUid).slice(0, 60))}（只能是字母、数字、下划线、连字符组成的单层目录名）`)
  }
  return cliUid
}

/**
 * 隔离数据根：%LOCALAPPDATA%\magpie-doubao-work-auth\cli-envs\<cliUid>\
 *
 * 为什么不另写一份根目录推导：复用 cacheRoot()，跟插件其它缓存同源；
 * 测试用 DOUBAO_WORK_CACHE 指到临时目录，不碰真实用户目录。
 */
export function profileRootFor(cliUid) {
  assertCliUid(cliUid)
  return join(cacheRoot(), 'cli-envs', cliUid)
}

/** 隔离根下 CLI 实际读写的登录目录（<uid>\ 与 account 指针都在这里）。 */
export function cliLoginDirFor(cliUid) {
  return join(dataDirFor(profileRootFor(cliUid)), CLI_DATA_DIR, CLI_LOGIN_DIR)
}

/**
 * 给 AcpClient 的 env 覆盖项，按平台给对应那套变量：
 *   Windows —— USERPROFILE 定数据根，LOCALAPPDATA / APPDATA / HOME 一起进隔离区
 *   macOS / Linux —— HOME 定数据根（Linux 再看 XDG_DATA_HOME / XDG_CONFIG_HOME）
 * 返回值里的路径都在隔离根内部，不含任何真实用户目录。
 */
export function envForProfile(cliUid) {
  const root = profileRootFor(cliUid)
  if (process.platform === 'win32') {
    return {
      USERPROFILE: root,
      HOME: root,
      LOCALAPPDATA: join(root, 'AppData', 'Local'),
      APPDATA: join(root, 'AppData', 'Roaming'),
    }
  }
  return {
    HOME: root,
    // Linux 的 CLI 认 XDG_DATA_HOME；macOS 忽略这个变量，多给无害。
    XDG_DATA_HOME: dataDirFor(root),
    XDG_CONFIG_HOME: join(root, '.config'),
    XDG_CACHE_HOME: join(root, '.cache'),
  }
}

/**
 * 准备隔离 profile：建目录；隔离根里还没有该账号的登录数据时，再从 cli-vault 恢复一份；
 * 网络栈状态（aha_net）从系统数据根补一份。
 *
 * 为什么已经存在就不再恢复：运行中的 CLI 会刷新 session/凭据，vault 里那份可能更旧；
 * 每次 getAcpClient 都覆盖会把刚刷新的登录态打回去，反而把账号弄掉线。
 *
 * @returns {Promise<{ root: string, env: Record<string, string>, restored: boolean, seededNetwork: boolean }>}
 */
export async function ensureProfile(cliUid, { fromVault = true } = {}) {
  const root = profileRootFor(cliUid)
  const env = envForProfile(cliUid)
  // 必须先于 spawn：CLI（Windows 实测）只认已经存在的那层数据根，缺了直接退。
  await mkdir(dataDirFor(root), { recursive: true })
  // Windows 的遥测 SDK 还会写 AppData\Roaming，一起建进隔离根。
  if (process.platform === 'win32') await mkdir(join(root, 'AppData', 'Roaming'), { recursive: true })

  const restored = fromVault ? await restoreFromVault(cliUid) : false
  const seededNetwork = await seedNetworkState(cliUid)
  return { root, env, restored, seededNetwork }
}

/**
 * 把系统 CLI 数据根里的网络栈状态（aha_net/ttnet）补进隔离根。
 *
 * 为什么非得要它（Linux 实测，2026-12-31）：隔离根里只有登录态时，`doubao auth status`
 * 说「登录成功」，但 ACP 的 session/new 返回的 availableModels 是空的——模型菜单
 * 一条都没有。原因是 aha_net/ttnet 里存着网络栈的 TNC/DNS 配置和 device_id
 * （tt_net_config.config），缺了它所有请求都失败（日志里
 * aha_net_http_transport.cc: request failed, sdk_error=-100），菜单自然拉不到。
 *
 * 这是机器级状态，不是账号凭据：同一台机器上的各账号共用一份，所以不从凭据库
 * 恢复，直接从系统那份拷；隔离根里已经有了就不动（运行中的 CLI 会自己刷新）。
 */
async function seedNetworkState(cliUid) {
  const target = join(dataDirFor(profileRootFor(cliUid)), CLI_DATA_DIR, 'aha_net', 'ttnet')
  if (existsSync(target)) return false

  let systemLoginDir
  try {
    const vault = await import('./cli-vault.mjs')
    systemLoginDir = typeof vault.cliLoginDir === 'function' ? vault.cliLoginDir() : undefined
  } catch {
    return false // 单独拷这个文件出来跑时没有 cli-vault，按「没有来源」处理
  }
  if (!systemLoginDir) return false

  // cliLoginDir 的上一级就是 CLI 数据根（…/doubao_cli），aha_net 挂在它下面。
  const source = join(dirname(systemLoginDir), 'aha_net', 'ttnet')
  if (!existsSync(source)) return false

  await mkdir(dirname(target), { recursive: true })
  await cp(source, target, { recursive: true, force: true, filter: onlyFilesAndDirs })
  return true
}

/** cp 的过滤：只要普通文件和目录。socket_pipe（运行期套接字）、锁这类不复制。 */
function onlyFilesAndDirs(src) {
  try {
    const info = lstatSync(src)
    return info.isFile() || info.isDirectory()
  } catch {
    return false
  }
}

/** 从 cli-vault 把 <uid>\ 恢复到隔离根。返回是否真的恢复了（没有库/库里没有/本地已有都算没恢复）。 */
async function restoreFromVault(cliUid) {
  const loginDir = cliLoginDirFor(cliUid)
  // 本地已有登录数据：以本地为准，别用旧备份覆盖。
  if (existsSync(join(loginDir, cliUid))) return false

  let vault
  try {
    vault = await import('./cli-vault.mjs')
  } catch (error) {
    // cli-vault 与 acp-profile 同包发布；只有单独拷这个文件出来跑时才可能缺，
    // 此时没有可恢复的来源，按「库里没有」处理，目录照常可用。
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error?.message).includes('cli-vault.mjs')) return false
    throw error
  }
  if (typeof vault.exportCliAccount !== 'function') return false

  // cli-vault 的 toDir 约定是「CLI 登录根」（<toDir>\<uid>\...），不是 profile 根；
  // 它恢复完后会自己原子写 <toDir>\account 指针，这里不用再补。
  try {
    await vault.exportCliAccount(cliUid, { toDir: loginDir })
  } catch (error) {
    // 库里没有这个 uid（比如账号是在隔离根里新登录的）不算失败，目录照常可用。
    // 其它错误（目录不可写、解密失败）照常往上抛，别把真问题吞掉。
    if (error?.code === 'CLI_VAULT_NOT_FOUND') return false
    throw error
  }
  return true
}
