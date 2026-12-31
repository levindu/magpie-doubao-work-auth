import { test } from 'node:test'
import assert from 'node:assert/strict'
import { _internal } from '../index.mjs'

/**
 * 登录入口按平台显示哪些。
 *
 * 「从豆包工作客户端读取」只在 Windows 上有：lib/desktop.mjs 的 masterKey() 无条件读
 * Local State 的 os_crypt.encrypted_key，再交给 lib/dpapi.mjs 用 CryptUnprotectData 解
 * ——那是 Windows 的 Chromium 布局。macOS 的 Chromium 把 Safe Storage 密钥放钥匙串，
 * 解密换成 PBKDF2-SHA1 + AES-128-CBC，完全是另一套（issue #31）。
 *
 * 「用浏览器登录」同理只有 Windows / macOS：lib/cdp.mjs 按 Chrome / Edge / WebView2
 * 的安装路径找浏览器，Linux 上那些路径不存在。
 *
 * 「从本机豆包 CLI 账号添加」三平台都有：读的是 CLI 自己的登录目录，隔离根的推导
 * 见 lib/acp-profile.mjs。这条以前被「!keyless」一起吞掉，Linux 菜单里只剩粘贴
 * Cookie（issue #55）。
 *
 * 判断用的是 index.mjs 里那个真函数（_internal.visibleOn），不再在测试里复刻一份
 * ——以前复刻的那份和实现各改各的，两边容易跑偏。
 */

// 与 index.mjs 里 auth.methods 的声明同形（只列判断会用到的字段）
const METHODS = [
  { label: 'paste' },                                  // 粘贴 Cookie
  { label: 'browser', keyless: true, browser: true },  // 用浏览器登录（自动抓取）
  { label: 'desktop', keyless: true, desktop: true },  // 从豆包工作客户端读取
  { label: 'cli', keyless: true },                     // 从本机豆包 CLI 账号添加
]

const shown = (platform) => METHODS.filter(_internal.visibleOn(platform)).map((m) => m.label)

test('Windows 上四条入口都在', () => {
  assert.deepEqual(shown('win32'), ['paste', 'browser', 'desktop', 'cli'])
})

test('macOS 上隐藏「从客户端读取」，浏览器登录仍可用', () => {
  const labels = shown('darwin')
  assert.deepEqual(labels, ['paste', 'browser', 'cli'])
  assert.ok(!labels.includes('desktop'), 'macOS 上 DPAPI 路径不存在，这个入口不该出现')
})

test('Linux 上隐藏浏览器与客户端两条，粘贴 Cookie 和 CLI 账号都留', () => {
  const labels = shown('linux')
  assert.deepEqual(labels, ['paste', 'cli'])
  assert.ok(labels.includes('cli'), 'CLI 账号入口不依赖 CDP / DPAPI，Linux 上必须能选')
  assert.ok(!labels.includes('browser'), 'Linux 上找不到 Chrome / Edge 的安装路径')
  assert.ok(!labels.includes('desktop'), 'Linux 上没有 DPAPI')
})

test('当前平台上至少留下一条入口', () => {
  assert.ok(shown(process.platform).length > 0)
})
