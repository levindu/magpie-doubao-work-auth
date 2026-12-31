import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { profileRootFor, envForProfile, ensureProfile, cliLoginDirFor } from '../lib/acp-profile.mjs'
import { importCliAccount } from '../lib/cli-vault.mjs'

/** 隔离根里 CLI 认为的数据根：跟 lib/acp-profile.mjs、lib/acp.mjs、lib/cli-vault.mjs 同一套。 */
function dataDirOf(root) {
  if (process.platform === 'win32') return join(root, 'AppData', 'Local')
  if (process.platform === 'darwin') return join(root, 'Library', 'Application Support')
  return join(root, '.local', 'share')
}

/** 改一组环境变量，返回还原函数。 */
function setEnv(patch) {
  const saved = {}
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

/**
 * 把插件数据根、CLI 凭据库、CLI 登录目录全部指到临时目录，返回 { base, cache, vault, cliLogin, done }。
 * 真实 LOCALAPPDATA / ~/.config 下的目录一概不碰。
 */
async function withTempCache() {
  const base = await mkdtemp(join(tmpdir(), 'acp-profile-'))
  const cache = join(base, 'cache')
  const vault = join(base, 'vault')
  const cliLogin = join(base, 'sys-login')
  await mkdir(cliLogin, { recursive: true })
  const restoreEnv = setEnv({
    DOUBAO_WORK_CACHE: cache,
    DOUBAO_CLI_VAULT_DIR: vault,
    DOUBAO_CLI_LOGIN_DIR: cliLogin,
    DOUBAO_WORK_VAULT: join(base, 'web-vault'),
  })
  return {
    base,
    cache,
    vault,
    cliLogin,
    async done() {
      restoreEnv()
      await rm(base, { recursive: true, force: true })
    },
  }
}

test('profileRootFor：默认落在 <LOCALAPPDATA>\\magpie-doubao-work-auth\\cli-envs\\<cliUid>', async () => {
  // 只算路径，不建目录。先验证不设覆盖时的默认位置。
  const restore = setEnv({ DOUBAO_WORK_CACHE: undefined })
  try {
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA
      assert.ok(local, 'Windows 测试环境应有 LOCALAPPDATA')
      assert.equal(
        profileRootFor('3499125756670539'),
        join(local, 'magpie-doubao-work-auth', 'cli-envs', '3499125756670539'),
      )
    } else {
      const base = process.env.XDG_CACHE_HOME || join(process.env.HOME || '', '.cache')
      assert.equal(
        profileRootFor('3499125756670539'),
        join(base, 'magpie-doubao-work-auth', 'cli-envs', '3499125756670539'),
      )
    }
  } finally {
    restore()
  }

  const tmp = await withTempCache()
  try {
    assert.equal(profileRootFor('123'), join(tmp.cache, 'cli-envs', '123'))
    assert.equal(existsSync(join(tmp.cache, 'cli-envs')), false, '纯路径计算不该创建任何目录')
  } finally {
    await tmp.done()
  }
})

test('envForProfile：只给该平台那套变量，全部指向隔离根内部', async () => {
  const tmp = await withTempCache()
  try {
    const root = profileRootFor('uid-a')
    const env = envForProfile('uid-a')
    if (process.platform === 'win32') {
      // Windows 实测映射：USERPROFILE 指向根，其余三个指进根的 AppData
      assert.deepEqual(Object.keys(env).sort(), ['APPDATA', 'HOME', 'LOCALAPPDATA', 'USERPROFILE'])
      assert.deepEqual(env, {
        USERPROFILE: root,
        HOME: root,
        LOCALAPPDATA: join(root, 'AppData', 'Local'),
        APPDATA: join(root, 'AppData', 'Roaming'),
      })
    } else {
      // macOS / Linux：CLI 按 HOME 推数据根，XDG_DATA_HOME 是 Linux 的同一套
      assert.deepEqual(Object.keys(env).sort(), ['HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'])
      assert.equal(env.HOME, root)
      assert.equal(env.XDG_DATA_HOME, dataDirOf(root))
    }
    for (const value of Object.values(env)) {
      assert.ok(value === root || value.startsWith(root + '/') || value.startsWith(root + '\\'),
        `${value} 必须在隔离根内部，不能指到真实用户目录`)
    }
    assert.equal(existsSync(root), false, '只算 env 不该创建目录')
  } finally {
    await tmp.done()
  }
})

test('ensureProfile：预建平台对应的数据根（Windows 连带 AppData\\Roaming），可重复调用', async () => {
  const tmp = await withTempCache()
  try {
    const uid = 'uid-b'
    const root = profileRootFor(uid)
    const first = await ensureProfile(uid, { fromVault: false })
    assert.equal(first.root, root)
    assert.deepEqual(first.env, envForProfile(uid))
    assert.equal(first.restored, false, 'fromVault:false 不该去动凭据库')
    const dirs = [dataDirOf(root)]
    if (process.platform === 'win32') dirs.push(join(root, 'AppData', 'Roaming'))
    for (const sub of dirs) {
      const info = await stat(sub)
      assert.ok(info.isDirectory(), `${sub} 必须预先建好：CLI 不会替你建中间层，缺了直接退出`)
    }

    // 再调一次不能清掉已有内容（比如运行中 CLI 写进去的文件）
    const marker = join(dataDirOf(root), 'marker.txt')
    await writeFile(marker, 'keep', 'utf8')
    const second = await ensureProfile(uid, { fromVault: false })
    assert.equal(second.restored, false)
    assert.equal(existsSync(marker), true, '重复 ensure 不该清目录')
  } finally {
    await tmp.done()
  }
})

test('ensureProfile：新登录但库里没有该账号时不报错，目录照建（restored:false）', async () => {
  const tmp = await withTempCache()
  try {
    const uid = 'uid-c'
    // 库里没有这个 uid（或 cli-vault 尚未就位）时，默认 fromVault:true 也要能准备目录。
    const result = await ensureProfile(uid)
    assert.equal(result.root, profileRootFor(uid))
    assert.equal(result.restored, false)
    assert.ok((await stat(dataDirOf(result.root))).isDirectory())
  } finally {
    await tmp.done()
  }
})

test('ensureProfile：库里有时恢复 <uid>\\ 与 account 指针到隔离根；本地已有数据则不覆盖', async () => {
  const tmp = await withTempCache()
  try {
    const uid = 'uid-e'
    // 在临时「系统 CLI 登录目录」里造一个假账号，导入库；不碰真实 CLI 数据目录。
    const sourceDir = join(tmp.cliLogin, uid)
    await mkdir(join(sourceDir, 'local-tools'), { recursive: true })
    await writeFile(join(sourceDir, 'session'), 'fake-session-bytes', 'utf8')
    await writeFile(join(sourceDir, 'db_storage.json'), '{"k":1}', 'utf8')
    await writeFile(join(sourceDir, 'device'), 'do-not-copy', 'utf8')
    await importCliAccount(uid)

    const result = await ensureProfile(uid)
    assert.equal(result.restored, true, '库里有的账号应被恢复')
    const loginDir = cliLoginDirFor(uid)
    assert.equal(loginDir, join(dataDirOf(result.root), 'doubao_cli', 'doubao-cli-pc-login'))
    assert.equal(await readFile(join(loginDir, uid, 'session'), 'utf8'), 'fake-session-bytes')
    assert.equal(await readFile(join(loginDir, uid, 'db_storage.json'), 'utf8'), '{"k":1}')
    assert.equal(existsSync(join(loginDir, uid, 'local-tools')), true, '空目录也要恢复')
    assert.equal(existsSync(join(loginDir, uid, 'device')), false, 'device 不入库也不该被恢复')
    const pointer = JSON.parse(await readFile(join(loginDir, 'account'), 'utf8'))
    assert.deepEqual(pointer, { format: 1, user_id: uid }, 'CLI 靠 account 指针认到恢复的账号')

    // 运行中的 CLI 刷新了 session：再次 ensure 不能拿库里的旧备份覆盖本地
    await writeFile(join(loginDir, uid, 'session'), 'refreshed-by-cli', 'utf8')
    const again = await ensureProfile(uid)
    assert.equal(again.restored, false, '本地已有登录数据时不该再恢复')
    assert.equal(await readFile(join(loginDir, uid, 'session'), 'utf8'), 'refreshed-by-cli')
  } finally {
    await tmp.done()
  }
})

test('非法 cliUid 一律拒绝，不拼出越界路径', async () => {
  const tmp = await withTempCache()
  try {
    const bad = ['', ' ', '.', '..', '../evil', 'a/b', 'a\\b', 'x.', ' x', 'x ', 'a:b', 'a*b', 'a\u0000b', 'a.b']
    for (const uid of bad) {
      assert.throws(() => profileRootFor(uid), /cliUid/, `profileRootFor 应拒绝 ${JSON.stringify(uid)}`)
      assert.throws(() => envForProfile(uid), /cliUid/, `envForProfile 应拒绝 ${JSON.stringify(uid)}`)
      await assert.rejects(() => ensureProfile(uid, { fromVault: false }), /cliUid/, `ensureProfile 应拒绝 ${JSON.stringify(uid)}`)
    }
    assert.equal(existsSync(join(tmp.cache, 'cli-envs')), false, '被拒绝的 uid 不该留下任何目录')
    assert.equal(existsSync(join(tmp.base, 'evil')), false)
  } finally {
    await tmp.done()
  }
})

test('cliLoginDirFor：隔离根下、平台对应的 doubao_cli/doubao-cli-pc-login', async () => {
  const tmp = await withTempCache()
  try {
    const uid = 'uid-d'
    assert.equal(cliLoginDirFor(uid), join(dataDirOf(profileRootFor(uid)), 'doubao_cli', 'doubao-cli-pc-login'))
    if (process.platform === 'linux') {
      assert.equal(cliLoginDirFor(uid), join(profileRootFor(uid), '.local', 'share', 'doubao_cli', 'doubao-cli-pc-login'),
        'Linux 的 CLI 按 XDG 数据根读登录目录，恢复目标必须与之一致')
    }
  } finally {
    await tmp.done()
  }
})

test('ensureProfile：从系统数据根补 aha_net/ttnet（缺了 CLI 拉不到模型菜单），已有则不覆盖', async () => {
  const tmp = await withTempCache()
  try {
    const uid = 'uid-f'
    // 系统 CLI 数据根 = CLI 登录目录的上一级，aha_net 挂在它下面
    const systemTtnet = join(tmp.base, 'aha_net', 'ttnet')
    await mkdir(systemTtnet, { recursive: true })
    await writeFile(join(systemTtnet, 'tt_net_config.config'), 'device_id&#*123@$*tnc_etag&#*abc', 'utf8')
    await writeFile(join(systemTtnet, 'server.json'), '{"data":{}}', 'utf8')
    await writeFile(join(systemTtnet, 'version'), '1', 'utf8')
    await mkdir(join(systemTtnet, 'prefs'), { recursive: true })
    await writeFile(join(systemTtnet, 'prefs', 'local_prefs.json'), '{}', 'utf8')

    const first = await ensureProfile(uid, { fromVault: false })
    assert.equal(first.seededNetwork, true, '系统数据根里有 aha_net/ttnet 时应该补进隔离根')
    const target = join(dataDirOf(first.root), 'doubao_cli', 'aha_net', 'ttnet')
    assert.equal(await readFile(join(target, 'tt_net_config.config'), 'utf8'), 'device_id&#*123@$*tnc_etag&#*abc')
    assert.equal(await readFile(join(target, 'prefs', 'local_prefs.json'), 'utf8'), '{}', '子目录要跟着复制')

    // 隔离根里已经有了就不动：运行中的 CLI 会自己刷新它
    await writeFile(join(target, 'tt_net_config.config'), 'refreshed-by-cli', 'utf8')
    const again = await ensureProfile(uid, { fromVault: false })
    assert.equal(again.seededNetwork, false)
    assert.equal(await readFile(join(target, 'tt_net_config.config'), 'utf8'), 'refreshed-by-cli')
  } finally {
    await tmp.done()
  }
})

test('ensureProfile：系统数据根没有 aha_net 时安静跳过，不影响其它步骤', async () => {
  const tmp = await withTempCache()
  try {
    const result = await ensureProfile('uid-g', { fromVault: false })
    assert.equal(result.seededNetwork, false)
    assert.ok((await stat(dataDirOf(result.root))).isDirectory(), '数据根照建')
  } finally {
    await tmp.done()
  }
})
