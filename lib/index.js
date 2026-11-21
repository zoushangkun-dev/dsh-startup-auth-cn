// Host half of dsh-boot-handmade: an app-lock backend for the cold-start gate.
//
// The browser half draws the animation; this half owns the actual check:
//   - a PIN stored as a salted scrypt hash in $DSH_HOME/boot-auth.json
//   - Windows Hello (fingerprint / face / PIN) through UserConsentVerifier
//   - a short-lived session cookie once the gate has been passed
//
// ═══════════════════════════════════════════════════════════════════════════
//  改动前必读：维护须知.md
//   1. /boot-auth/pin/change 必须先查 step-up 令牌；/boot-auth/pin（登录）不能加。
//      两个处理器相邻，检查插错位置已经发生过一次。
//   2. 第一次使用的用户：/boot-auth/stepup 的 GET 必须返回 configured，
//      否则没有 PIN 的人会被自己的设置页挡在门外。
//   3. 不要引入自签 HTTPS（127.0.0.1 已是安全上下文，只会训练用户无视警告）。
//   4. 邮件救援已整体移除；恢复它需要自建发信服务，不是加个 SMTP 授权码的事。
// ═══════════════════════════════════════════════════════════════════════════
// Scope, stated plainly: this locks the *animation's* gate, not the whole web
// app. Anything served by the host stays reachable to a client that ignores the
// overlay. Real enforcement would have to sit in front of the app shell, which
// a profile plugin cannot reach.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import {
  readTotp, writeTotp, newSecret, otpauthUri, newBackupCodes, hashBackupCode,
  matchBackupCode, verifyCodeStep as verifyTotpStep, BACKUP_COUNT,
} from './totp.js'

export const name = 'bootHandmade'

export const inject = []

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')

// 桌面启动器是选装件：装与不装都在用户手里，旧入口永远保留。
const HERE = path.dirname(fileURLToPath(import.meta.url))
const LAUNCHER_DIR = path.join(HERE, '..', 'launcher')
const LAUNCHER_PS1 = path.join(LAUNCHER_DIR, 'install-launcher.ps1')
const SHORTCUT_NAME = 'DeepSeek Harness (Launcher).lnk'

function desktopDirs() {
  const home = os.homedir()
  return [
    path.join(home, 'Desktop'),
    path.join(home, 'OneDrive', 'Desktop'),
    path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'),
  ]
}

function launcherStatus() {
  const found = desktopDirs()
    .map((dir) => path.join(dir, SHORTCUT_NAME))
    .filter((file) => { try { return fs.existsSync(file) } catch { return false } })
  return {
    installed: found.length > 0,
    shortcut: found[0] || null,
    available: fs.existsSync(LAUNCHER_PS1),
  }
}
// Escape hatch: 这个文件存在时门报告"已解锁"。创建它不需要任何 GUI，
// 这正是重点 —— 一把坏掉的锁的代价不应该超过一个文件。
const BYPASS_FILE = path.join(DSH_HOME, 'boot-auth-bypass')
const AUDIT_FILE = path.join(DSH_HOME, 'boot-audit.log')

// 已用过的 TOTP 计数器。窗口是 ±120 秒，一个码在这段时间里不能重复使用；
// 用集合而不是"高水位"，因为手机时钟偏快时高水位会把正常的新码也误判成旧码。
const usedTotpCounters = new Set()
function totpCounterUsed(counter) { return usedTotpCounters.has(counter) }
function markTotpCounter(counter) {
  usedTotpCounters.add(counter)
  // 只留窗口内的，防止无限增长
  const current = Math.floor(Date.now() / 1000 / 30)
  for (const value of usedTotpCounters) {
    if (value < current - 12) usedTotpCounters.delete(value)
  }
}

// 应急路径不该是"用了没人知道"。本机留痕：谁用得着服务器才能知道？
// 这里只记事件与时间，不记任何凭据；写入失败也绝不能影响开门。
function audit(event, detail = '') {
  try {
    fs.mkdirSync(DSH_HOME, { recursive: true })
    const line = `${new Date().toISOString()}  ${event}${detail ? '  ' + detail : ''}\n`
    fs.appendFileSync(AUDIT_FILE, line)
    // 只保留最近 500 行，避免无限增长
    const lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n')
    if (lines.length > 520) {
      fs.writeFileSync(AUDIT_FILE, lines.slice(-500).join('\n'))
    }
  } catch { /* 记录失败不能挡住进门 */ }
}

// 日志轮转：只留最近的 maxBytes，避免日志无限长。
// 这些文件是给人排查用的，不是审计证据，旧的没有保留价值。
function trimLog(file, maxBytes = 128 * 1024) {
  try {
    const info = fs.statSync(file)
    if (info.size <= maxBytes) return
    const text = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, text.slice(-maxBytes))
  } catch { /* 文件不存在或写不了：忽略 */ }
}

function auditTail(count = 10) {
  try {
    const lines = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n')
    return lines.slice(-count)
  } catch { return [] }
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const MAX_FAILURES = 5
const LOCKOUT_MS = 30 * 1000

const sessions = new Map()          // token -> expiresAt
let lastBypassLogged = 0            // 上次记录应急绕过的时机（按文件 mtime 判重）
let hadAuthBefore = false           // 曾经设置过 PIN（用于发现"PIN 文件被删"）
// Most recent "this person just proved who they are" timestamp. Changing the PIN
// uses it as the credential, so a fingerprint or a code that *just* passed counts
// and the old PIN does not have to be typed again. Five minutes.
let provedAt = 0
const PROOF_TTL_MS = 5 * 60 * 1000

const failures = new Map()          // remote address -> { count, until }
const totpFailures = new Map()      // remote address -> { count, until }

// 改锁用的一次性令牌（step-up）。放在模块级，锁屏时要能一并作废 ——
// 一个刚验过指纹的 5 分钟窗口，不该跨过一次锁屏还留着。
const stepUps = new Map()

// 锁屏纪元：每锁一次 +1。客户端只认这个数变大，不认别的信号。
//
// 为什么不用 authed：authed 是会瞬变的（会话刚签发、下一次请求就可能读到别的值），
// 2026-11-15 第一版拿 `authed === false` 当"被锁了"，结果门刚开就触发刷新，
// 刷新→重开门→再刷新，无限重载。**拿瞬变信号当结论就是这个下场**（规则第 11 条）。
// 纪元是单调的：没锁过，它就不动。
let lockEpoch = 0

// 哪条监听路径在工作：'powerMonitor' / 'watcher' / null（都没有）。
// 客户端看到 null 就根本不轮询——没有可信锁事件的机器上，刷新一定是猜。
let lockWatchPath = null

// ---- 锁屏即失效 -------------------------------------------------------------
//
// 2026-11-15 定：按了 Win+L 之后，门必须重新盖回来。
//
// 关键不在"再画一层遮罩"——那只骗眼睛。要作废的是服务端那枚 cookie 背后的记录：
// 只盖界面不动会话，等于锁了以后点一下刷新就能进。
// 所以锁屏事件的第一件事是清空会话，然后由页面发现"我不算数了"再刷新，
// 刷新出来的就是那道门（见 client.js 的 watchRelock）。
//
// 只清内存、不碰文件：锁一次屏不该在磁盘上留下副作用。
export function screenLocked(source = 'unknown') {
  const revoked = sessions.size
  sessions.clear()
  stepUps.clear()
  provedAt = 0            // "刚刚验证过"也不能跨过一次锁屏
  lockEpoch += 1
  audit('screen-lock', `${revoked} session(s) revoked; via ${source}; epoch=${lockEpoch}`)
  return revoked
}

export function screenUnlocked(source = 'unknown') {
  audit('screen-unlock', `via ${source}`)
}

// ---- 凭据按账号分开存（2026-11-20 定） ---------------------------------------
//
// 公用电脑上 A、B 各有一把锁，互不知道、也不互相覆盖，所以每个账号一份文件：
//
//   ~/.dsh/boot-auth.d/u-<账号id哈希前16位>.json   按账号的锁
//   ~/.dsh/boot-auth.d/u-<...>.totp.json           那把锁自己的验证器密钥
//   ~/.dsh/boot-auth.d/local.json                  "只锁这台电脑"的锁
//
// 文件名里不出现账号原文；账号 id 只以哈希形式落盘，日志与界面里再掩码。
// 第二个因素也跟着锁走：A 的验证器密钥绝不能成为进 B 那把锁的凭据。
//
// 老的单文件 boot-auth.json 首次启动时迁移过来（migrateLegacyCred），
// 否则升级之后老用户的门会凭空消失 —— 那是最不能接受的回退。
const LEGACY_AUTH_FILE = path.join(DSH_HOME, 'boot-auth.json')
const LEGACY_TOTP_FILE = path.join(DSH_HOME, 'boot-totp.json')
const CRED_DIR = path.join(DSH_HOME, 'boot-auth.d')

// 当前这一轮该用哪把锁。账号锁优先，本机锁兜底。
let activeCredKey = null
// 最近一次判定的结果，给状态接口与设置页用。
let lastGate = null

// apply() 拿到的根上下文，用来访问可选的 deepseekAccount 服务。
let hostCtx = null

function credKeyForAccount(userId) {
  const digest = crypto.createHash('sha256').update(String(userId)).digest('hex')
  return 'u-' + digest.slice(0, 16)
}
function credPath(key) { return path.join(CRED_DIR, key + '.json') }
function totpPath(key) { return path.join(CRED_DIR, key + '.totp.json') }
function fileExists(file) { try { return fs.statSync(file).isFile() } catch { return false } }

// 老文件迁移：只做一次。做完把旧文件改名留档，不删 —— 出问题还能捡回来。
function migrateLegacyCred(accountUserId) {
  if (!fileExists(LEGACY_AUTH_FILE)) return null

  let legacy = null
  try { legacy = JSON.parse(fs.readFileSync(LEGACY_AUTH_FILE, 'utf8')) } catch { return null }
  if (!legacy || typeof legacy.hash !== 'string' || typeof legacy.salt !== 'string') return null

  const key = accountUserId ? credKeyForAccount(accountUserId) : 'local'
  const target = credPath(key)

  if (fileExists(target)) {
    try { fs.renameSync(LEGACY_AUTH_FILE, LEGACY_AUTH_FILE + '.migrated') } catch { /* 留着也无害 */ }
    return null
  }

  fs.mkdirSync(CRED_DIR, { recursive: true })
  const scope = accountUserId ? 'account' : 'local'
  fs.writeFileSync(target, JSON.stringify({
    ...legacy,
    scope,
    userIdHash: accountUserId ? key : null,
    migratedAt: new Date().toISOString(),
  }, null, 2), { mode: 0o600 })

  if (fileExists(LEGACY_TOTP_FILE) && !fileExists(totpPath(key))) {
    try { fs.renameSync(LEGACY_TOTP_FILE, totpPath(key)) } catch { /* 留着也无害 */ }
  }
  try { fs.renameSync(LEGACY_AUTH_FILE, LEGACY_AUTH_FILE + '.migrated') } catch { /* ignore */ }

  audit('cred-migrated', `legacy boot-auth.json -> ${key} (${scope})`)
  return key
}

// 决定这一轮该用哪把锁，顺便把老文件迁过来。每个请求开头都会走一次。
let legacyChecked = false
async function ensureActiveCred() {
  const account = await currentAccount()

  if (!legacyChecked) {
    legacyChecked = true
    try { migrateLegacyCred(account.userId) } catch (error) {
      console.error('[boot-handmade] credential migration failed:', error)
    }
  }

  const accountKey = account.userId ? credKeyForAccount(account.userId) : null
  let key = null
  let scope = null
  let armed = false

  if (accountKey && fileExists(credPath(accountKey))) {
    key = accountKey
    scope = 'account'
    armed = true
  } else if (fileExists(credPath('local'))) {
    key = 'local'
    scope = 'local'
    armed = true
  } else {
    // 还没有锁：把"设锁该落到哪"定下来（登录着就落到这个账号，否则落到本机）。
    key = accountKey || 'local'
    scope = accountKey ? 'account' : 'local'
  }

  activeCredKey = key
  lastGate = { key, scope, armed, account }
  return lastGate
}

// 这台机器上现在有哪几把锁，给状态接口和设置页用。
function inventory() {
  const list = []
  try {
    for (const name of fs.readdirSync(CRED_DIR)) {
      if (!name.endsWith('.json') || name.endsWith('.totp.json')) continue
      const key = name.slice(0, -5)
      let record = null
      try { record = JSON.parse(fs.readFileSync(path.join(CRED_DIR, name), 'utf8')) } catch { record = null }
      if (!record || typeof record.hash !== 'string') continue
      list.push({
        key,
        scope: record.scope === 'local' ? 'local' : 'account',
        createdAt: record.createdAt ?? null,
        hasTotp: fileExists(totpPath(key)),
      })
    }
  } catch { /* 目录还不存在 */ }
  return list
}

// 账号 ID 不进日志、不进界面原文：够认就行。
export function maskId(id) {
  const text = String(id ?? '')
  if (!text) return ''
  if (text.length <= 8) return text.slice(0, 2) + '***'
  return text.slice(0, 4) + '***' + text.slice(-4)
}

// 账号身份：DSH 的 deepseekAccount 离线读，不发网络请求。
// 拿不到就如实说拿不到 —— 不许猜一个账号出来。
async function currentAccount() {
  try {
    const service = hostCtx?.get?.('deepseekAccount')
    if (!service || typeof service.getDeviceIdentity !== 'function') {
      return { available: false, userId: null, why: 'no-account-service' }
    }
    const identity = await service.getDeviceIdentity()
    return { available: true, userId: identity?.userId ?? null }
  } catch (error) {
    return { available: false, userId: null, why: String(error && (error.code || error.message)).slice(0, 80) }
  }
}

function readAuth() {
  if (!activeCredKey) return null
  try {
    const raw = fs.readFileSync(credPath(activeCredKey), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.hash === 'string' && typeof parsed.salt === 'string') return parsed
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[boot-handmade] cannot read auth file:', error)
  }
  return null
}

function writeAuth(value) {
  if (!activeCredKey) throw new Error('no active credential target')
  fs.mkdirSync(CRED_DIR, { recursive: true })
  const file = credPath(activeCredKey)
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// 第二个因素跟着锁走：换了账号就换了验证器密钥，不共用。
function readTotpScoped() { return readTotp(activeCredKey ? totpPath(activeCredKey) : undefined) }
function writeTotpScoped(record) { return writeTotp(record, activeCredKey ? totpPath(activeCredKey) : undefined) }

function hashPin(pin, salt) {
  return crypto.scryptSync(String(pin), Buffer.from(salt, 'hex'), 32).toString('hex')
}

function sameHash(a, b) {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

function issueSession() {
  const token = crypto.randomBytes(24).toString('hex')
  sessions.set(token, Date.now() + SESSION_TTL_MS)
  return token
}

function sessionOf(req) {
  const raw = req.headers.cookie || ''
  const match = /(?:^|;\s*)boot_auth=([a-f0-9]+)/.exec(raw)
  if (!match) return null
  const expiry = sessions.get(match[1])
  if (!expiry || expiry < Date.now()) {
    sessions.delete(match[1])
    return null
  }
  return match[1]
}

// ── 远程操控检测 ────────────────────────────────────────────────────────────
// 目的：应急解锁不能被"远程连进来的人"用掉。他坐在自己家里，等 60 秒毫无成本，
// 而真正的机主看不到任何异常。所以应急路径只在"人在这台机器前面"时可用。
//
// 两条判据：
//   1. 当前会话是不是远程会话（RDP）—— 问系统，不猜环境变量（本机 SESSIONNAME 为空）
//   2. 有没有常见远控软件在跑（TeamViewer / AnyDesk / ToDesk / 向日葵 / RustDesk / VNC）
//
// 结果缓存 5 秒：status 会被频繁调用，不能每次都去起一个 PowerShell。
let remoteCache = { at: 0, value: null }

const REMOTE_TOOLS = [
  'teamviewer', 'anydesk', 'todesk', 'sunloginclient', '向日葵', 'rustdesk',
  'winvnc', 'vncserver', 'mstsc', 'parsec', 'splashtop', 'airdroid',
]

function detectRemote() {
  const now = Date.now()
  if (remoteCache.value && now - remoteCache.at < 5000) return remoteCache.value

  let value = { remote: false, via: null, tools: [] }
  const sysRoot = process.env.SystemRoot || 'C:\\Windows'
  const ps = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

  // 1) 系统给出的远程会话标志
  try {
    const out = execFileSync(ps, [
      '-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue;' +
      '[System.Windows.Forms.SystemInformation]::TerminalServerSession',
    ], { timeout: 4000, windowsHide: true, encoding: 'utf8' })
    if (/^\s*True\s*$/im.test(out)) {
      value = { remote: true, via: 'rdp', tools: [] }
    }
  } catch { /* 判断不了就当本机；下面还有进程判据 */ }

  // 2) 常见远控软件进程
  if (!value.remote) {
    try {
      const list = execFileSync(path.join(sysRoot, 'System32', 'tasklist.exe'),
        ['/FO', 'CSV', '/NH'], { timeout: 4000, windowsHide: true, encoding: 'utf8' })
      const lower = list.toLowerCase()
      const found = REMOTE_TOOLS.filter((name) => lower.includes(name))
      if (found.length) value = { remote: true, via: 'tool', tools: found }
    } catch { /* 拿不到进程列表就不判定 */ }
  }

  remoteCache = { at: now, value }
  return value
}
function isTrustedRequest(req) {
  // Loopback + same-origin only: a page on another host must not drive the lock.
  const origin = req.headers.origin || req.headers.referer || ''
  if (!origin) return true                      // no cross-site context at all
  try {
    const url = new URL(origin)
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)
  } catch {
    return false
  }
}

function send(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(JSON.stringify(payload))
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text) return resolve({})
      try { resolve(JSON.parse(text)) } catch (error) { reject(error) }
    })
    req.on('error', reject)
  })
}

// The consent prompt is hosted by CredentialUIBroker.exe and comes up neither
// topmost nor foreground, so an Electron window covering the screen hides it
// completely. Force it to the front while it is alive.
// Windows hosts the Hello prompt in CredentialUIBroker.exe and *reuses* that
// process. If the window is dismissed while a capture session is still active,
// the broker keeps the dead session and the next request never samples: the
// dialog comes up, says "请扫描指纹", and nothing happens.
//
// Killing the broker forces Windows to start a clean one on the next call.
function resetHelloBroker() {
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
  return new Promise((resolve) => {
    try {
      const child = spawn(exe, ['/F', '/IM', 'CredentialUIBroker.exe'], { windowsHide: true })
      let out = ''
      child.stdout?.on('data', (b) => { out += b.toString() })
      child.stderr?.on('data', (b) => { out += b.toString() })
      child.once('error', () => resolve({ ok: false, detail: 'taskkill missing' }))
      child.once('close', (code) => resolve({ ok: code === 0, code, detail: out.trim().slice(0, 200) }))
    } catch (error) {
      resolve({ ok: false, detail: String(error && error.message) })
    }
  })
}

// A cancelled/timed-out prompt leaves the broker in that stuck state, so the next
// attempt starts by clearing it instead of asking the person to reboot.
let helloNeedsReset = false

function raisePrompt() {
  try {
    const script = path.join(PACKAGE_ROOT, 'raise.ps1')
    if (!fs.existsSync(script)) return
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows',
      'System32/WindowsPowerShell/v1.0/powershell.exe')
    let out = 'ignore'
    try {
      // Keep evidence of whether the prompt really got raised: this is the
      // difference between "the dialog was hidden" and "the dialog never came".
      fs.mkdirSync(DSH_HOME, { recursive: true })
      const logFile = path.join(DSH_HOME, 'boot-raise.log')
      // 规则第 6 条：日志不无限增长。守护期间每 2 秒一条，长验证能写上百行。
      trimLog(logFile, 128 * 1024)
      out = fs.openSync(logFile, 'a')
    } catch { out = 'ignore' }
    // 90 秒：和 runHello 的看门狗同寿。框活着就一直维持在别人上面，
    // 框一关它自己就退出（raise.ps1 的 GONE）。
    const child = spawn(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', script, '-Seconds', '90'], { windowsHide: true, stdio: ['ignore', out, out] })
    child.once('error', () => {})
    if (typeof child.unref === 'function') child.unref()
    // 子进程已经复制了句柄；这里不关就每次验证漏一个 fd。
    if (out !== 'ignore') { try { fs.closeSync(out) } catch { /* ignore */ } }
  } catch { /* best effort: the prompt still works, just may be hidden */ }
}

// Windows Hello 的对话框由系统 broker 统一管理，同时弹两个会互相抢，
// 结果两个都失败，这条解锁路径就废了。所以这里加一把单飞锁：
// 有一个在验证时，后来的请求立刻返回 busy，不去开第二个框。
let helloInFlight = false
let helloInFlightSince = 0

function runHelloGuarded(extraArgs = []) {
  const now = Date.now()
  // 90 秒还没回来（runHello 自己会 kill），视为卡死，放行新请求
  if (helloInFlight && now - helloInFlightSince < 100000) {
    return Promise.resolve({ ok: false, reason: 'busy', busy: true })
  }
  if (!helloInFlight) helloInFlightSince = now
  helloInFlight = true
  return runHello(extraArgs).finally(() => { helloInFlight = false })
}

// ═══ 通用执行体系 · 第 1 条 ═══════════════════════════════════════════════
// "凡是调用验证框，就必须把它放到最前面。"
//
// 这条规则以前靠人记：门那条路记得调 raisePrompt()，设置页和屏风页忘了，
// 于是对话框躲在浏览器后面，所有人都以为指纹坏了。
//
// 现在只有一个入口 requestUserPresence()。它一次做三件事，顺序固定：
//   1. raisePrompt()      —— 先把窗口拉起来（没有这一步框就看不见）
//   2. 单飞锁             —— 已有一个在验证时立刻返回 busy，不开第二个框
//   3. runHello()         —— 真正去问系统
// 任何地方要用验证框，只能调它；test_general_rules.mjs 会在有人绕过它时失败。
// ═══════════════════════════════════════════════════════════════════════════
// 第 8 条：验证必须留痕。
// 出了问题时，"到底弹过框没有"是第一个要回答的问题；只靠人回忆必然扯皮。
// 所以每次验证都记两条：发起、结果（含是否真的把窗口拉到前面了）。
// 判断"框到底有没有被拉到前面"。日志行行长这样：
//
//   RAISED=1A2B at=1763212345678            首次拉起
//   RAISED=1A2B at=1763212345678 kept=7     守护期间每 2 秒一条，仍在最前
//   GONE at=... / HELD at=... / RAISED=none
//
// 只认 at=<毫秒>。旧实现把 RAISED=<hwnd> 的前 24 个字符递给 Date.parse，
// 而 "RAISED=1509E6" 会被当成一个年份解析成合法时间戳 —— 于是 raised=
// 只有在 hwnd 恰好长得像日期时才报 yes，其余全报 no。这个字段存在的意义
// 就是判断"框有没有露出来"，结果它在随机答（规则第 11 条同一类病）。
// 整数时间戳不会看错。
export function promptRaisedRecently(withinMs = 4000) {
  try {
    const log = fs.readFileSync(path.join(DSH_HOME, 'boot-raise.log'), 'utf8')
    const lines = log.trim().split('\n').slice(-200)
    const now = Date.now()
    for (let i = lines.length - 1; i >= 0; i--) {
      const hit = /RAISED=[0-9A-Fa-f]+\s+at=(\d+)/.exec(lines[i])
      if (!hit) continue
      const at = Number(hit[1])
      const age = now - at
      if (Number.isFinite(age) && age >= 0 && age < withinMs) return true
    }
    return false
  } catch { return false }
}

async function requestUserPresence() {
  raisePrompt()
  audit('presence-request')
  const startedAt = Date.now()
  const result = await runHelloGuarded()
  const elapsed = Date.now() - startedAt
  const raised = promptRaisedRecently()
  const verdict = result.ok
    ? 'verified'
    : result.busy
      ? 'busy:another-prompt-open'
      : ('failed:' + (result.reason || 'unknown'))
  // 一条记录里说清四件事：结果、耗时、窗口有没有被拉到前面、当时卡是什么状态
  audit('presence-result', `${verdict} ${elapsed}ms raised=${raised ? 'yes' : 'no'}`)
  return result
}

function runHello(extraArgs = []) {
  return new Promise((resolve) => {
    const script = path.join(PACKAGE_ROOT, 'hello.ps1')
    if (!fs.existsSync(script)) return resolve({ ok: false, reason: 'helper-missing' })
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows',
      'System32/WindowsPowerShell/v1.0/powershell.exe')
    const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, ...extraArgs], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => { try { child.kill() } catch {} }, 90000)
    child.stdout.on('data', (b) => { out += b.toString() })
    child.stderr.on('data', (b) => { err = (err + b.toString()).slice(-2000) })
    child.once('error', (error) => { clearTimeout(timer); resolve({ ok: false, reason: error.message }) })
    child.once('close', () => {
      clearTimeout(timer)
      const verified = /RESULT=Verified/.test(out)
      const availability = /AVAILABILITY=(\w+)/.exec(out)?.[1] ?? 'unknown'
      resolve({
        ok: verified,
        availability,
        reason: verified ? undefined : (/RESULT=(\w+)/.exec(out)?.[1] ?? 'no-result'),
        stderr: err.trim() || undefined,
      })
    })
  })
}

function registerRoutes(ctx) {
  // 应用每次启动端口都可能变。把当前端口记到文件，桌面快捷方式直接读它，
  // 就不需要启动 PowerShell 去探测了（少一次安全提示，也快得多）。
  function rememberPort(req) {
    try {
      const host = String(req.headers?.host || '')
      const port = Number((host.split(':')[1] || '').trim())
      if (!Number.isInteger(port) || port < 1 || port > 65535) return
      const file = path.join(DSH_HOME, 'boot-gate-port.txt')
      fs.mkdirSync(DSH_HOME, { recursive: true })
      let old = ''
      try { old = fs.readFileSync(file, 'utf8').trim() } catch { /* 还没有 */ }
      if (old !== String(port)) fs.writeFileSync(file, String(port))
    } catch { /* 记不住端口不影响开门 */ }
  }

  const statusHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    rememberPort(req)
    const auth = readAuth()
    const bypass = fs.existsSync(BYPASS_FILE)

    // 一旦检测到应急标记，本机留痕一次（按文件修改时间判重，不会每刷新一次就记一条）
    if (bypass) {
      try {
        const stamp = fs.statSync(BYPASS_FILE).mtimeMs
        if (lastBypassLogged !== stamp) {
          lastBypassLogged = stamp
          audit('emergency-bypass-used', 'gate opened without credentials')
        }
      } catch { /* ignore */ }
    }

    // PIN 文件不见了但曾经设置过：说明有人删了它来破锁，同样记一笔
    if (!auth && hadAuthBefore) {
      hadAuthBefore = false
      audit('pin-file-removed', 'next start will ask for a new PIN')
    }
    if (auth) hadAuthBefore = true

    // 这一轮该装哪把锁（withCredential 已经算好）。
    const gate = lastGate || { key: null, scope: null, armed: false, account: { available: false, userId: null } }
    const locks = inventory()

    send(res, 200, {
      configured: Boolean(auth),
      authed: bypass || Boolean(sessionOf(req)),
      bypass,
      hello: auth?.hello ?? 'unknown',
      createdAt: auth?.createdAt ?? null,
      // 客户端据此判断"要不要为了锁屏而刷新"：只看纪元有没有变大。
      lockEpoch,
      lockWatch: lockWatchPath,
      // armed 缺席（旧宿主）时客户端按老行为装门，避免一次升级把门弄没。
      armed: gate.armed,
      // 未装门时前端显示引导页：告诉用户这台机器上还没有锁、该给谁设一个。
      guide: gate.armed ? null : (gate.account?.userId ? 'never-enabled' : 'no-account'),
      account: {
        available: Boolean(gate.account?.available),
        signedIn: Boolean(gate.account?.userId),
        id: maskId(gate.account?.userId),
      },
      lock: { scope: gate.scope, key: gate.key, count: locks.length },
      locks,
      lastBypass: auditTail(20).filter((line) => line.includes('emergency-bypass-used')).slice(-1)[0] ?? null,
    })
  }

  const enrollHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    let body
    try { body = await readBody(req) } catch { return send(res, 400, { error: 'bad body' }) }
    const pin = String(body.pin ?? '')
    if (!/^\d{4,32}$/.test(pin)) return send(res, 400, { error: 'PIN 需要 4-32 位数字' })

    // 给谁的锁：不指定就看当前状态——登录着就落给这个账号，没登录就落给本机。
    const signedIn = Boolean(lastGate?.account?.userId)
    const requested = body.scope === 'local'
      ? 'local'
      : body.scope === 'account'
        ? 'account'
        : (signedIn ? 'account' : 'local')
    const account = lastGate?.account
    if (requested === 'account' && !account?.userId) {
      return send(res, 409, { error: 'signed-out', detail: '要按账号上锁，请先登录 DSH 账号；或者选择「只锁这台电脑」。' })
    }
    const targetKey = requested === 'local' ? 'local' : credKeyForAccount(account.userId)
    if (fileExists(credPath(targetKey))) return send(res, 409, { error: 'already-exists', detail: '这把锁已经存在了。' })

    activeCredKey = targetKey
    const salt = crypto.randomBytes(16).toString('hex')
    writeAuth({
      salt,
      hash: hashPin(pin, salt),
      hello: body.hello === 'available' ? 'available' : 'unknown',
      createdAt: new Date().toISOString(),
      scope: requested,
      userIdHash: requested === 'local' ? null : targetKey,
    })
    const token = issueSession()
    audit('pin-created', `${requested} lock (${targetKey})`)
    send(res, 200, { ok: true, scope: requested }, {
      'set-cookie': `boot_auth=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`,
    })
  }

  const pinHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    const auth = readAuth()
    if (!auth) return send(res, 409, { error: '还没有设置 PIN' })
    const key = req.socket?.remoteAddress ?? 'local'
    const state = failures.get(key) ?? { count: 0, until: 0 }

    // 失败达到阈值后：不再惩罚性锁 30 秒（那只会折磨正在输错的人），
    // 而是提高门槛——即使这次 PIN 是对的，也必须再过一道验证器。
    // 没配置验证器的用户不受影响，否则等于把他们永久锁在门外。
    const totpRecord = readTotpScoped()
    const escalated = state.count >= MAX_FAILURES && Boolean(totpRecord)

    let body
    try { body = await readBody(req) } catch { return send(res, 400, { error: 'bad body' }) }
    const pin = String(body.pin ?? '');
    const ok = sameHash(hashPin(pin, auth.salt), auth.hash)

    if (escalated) {
      // 这里刻意不区分 PIN 对错：既然已经要求第二因素，就不该顺带告诉外人猜中没猜中。
      return send(res, 401, {
        error: '失败次数过多，请输入验证器动态码',
        need: 'totp',
        failures: state.count,
      })
    }

    if (!ok) {
      state.count += 1
      failures.set(key, state)
      if (state.count >= MAX_FAILURES && readTotpScoped()) {
        audit('pin-escalated', `failures=${state.count}`)
        return send(res, 401, {
          error: '失败次数过多，请输入验证器动态码',
          need: 'totp',
          failures: state.count,
        })
      }
      return send(res, 401, { error: 'PIN 不对', remaining: Math.max(0, MAX_FAILURES - state.count) })
    }

    failures.delete(key)
    provedAt = Date.now()
    audit('gate-unlocked', 'via pin')
    const token = issueSession()
    send(res, 200, { ok: true }, {
      'set-cookie': `boot_auth=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`,
    })
  }

  // Optional desktop launcher: status / install / uninstall. Never automatic --
  // the original shortcut keeps working, and this only adds a second entry that
  // gives feedback the instant it is clicked.
  // Explicit reset, for the gate's "重试" button: clears a broker that is holding
  // a dead capture session so the next attempt actually samples.
  // Startup timeline: the client reports the few moments that matter, this appends
  // them to one file so "why did it feel slow" has an answer without devtools.
  // Announcement state lives in one file: which version the person has already been
  // told about. A new version resets the prompt, which is why it is keyed by version
  // instead of a boolean.
  const ANNOUNCE_FILE = () => path.join(DSH_HOME, 'boot-announce.json')

  function readAnnounce() {
    try { return JSON.parse(fs.readFileSync(ANNOUNCE_FILE(), 'utf8')) } catch { return {} }
  }

  function writeAnnounce(next) {
    try {
      fs.mkdirSync(DSH_HOME, { recursive: true })
      fs.writeFileSync(ANNOUNCE_FILE(), JSON.stringify(next, null, 2))
    } catch { /* a broken notice file must not block the app */ }
  }

  function currentVersion() {
    try {
      return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version || '0'
    } catch { return '0' }
  }

  function runInstaller(action) {
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', LAUNCHER_PS1]
    if (action === 'uninstall') args.push('-Uninstall')
    return new Promise((resolve) => {
      try {
        const child = spawn('powershell.exe', args, { windowsHide: true })
        let out = ''
        child.stdout?.on('data', (b) => { out += b.toString() })
        child.stderr?.on('data', (b) => { out += b.toString() })
        child.once('error', (e) => resolve({ code: -1, out: String(e && e.message) }))
        child.once('close', (code) => resolve({ code, out }))
      } catch (e) { resolve({ code: -1, out: String(e && e.message) }) }
    })
  }

  // status / dismiss / ensure
  // 启动器小窗开关：关掉它只影响“点下去有没有反馈”，不影响程序启动。
  const SETTINGS_FILE = () => path.join(DSH_HOME, 'boot-settings.json')

  function readSettings() {
    const fallback = { splashEnabled: true, theme: 'auto', accent: 'orange' }
    try { return { ...fallback, ...JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8')) } } catch { return fallback }
  }

  function writeSettings(next) {
    try {
      fs.mkdirSync(DSH_HOME, { recursive: true })
      fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(next, null, 2))
    } catch { /* 写不进去也不该挡住应用 */ }
  }

  const settingsHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    let body = {}
    if (req.method === 'POST') {
      try { body = await readBody(req) } catch { return send(res, 400, { error: 'bad body' }) }
    }
    if (typeof body.splashEnabled === 'boolean' || typeof body.theme === 'string'
        || typeof body.accent === 'string') {
      const next = { ...readSettings() }
      if (typeof body.splashEnabled === 'boolean') next.splashEnabled = body.splashEnabled
      if (['auto', 'light', 'dark'].includes(body.theme)) next.theme = body.theme
      // 强调色只有这三档；其它值一律忽略，避免写进奇怪的颜色
      if (['orange', 'deepseek', 'graphite'].includes(body.accent)) next.accent = body.accent
      writeSettings(next)
      audit('settings-changed', JSON.stringify(next))
      return send(res, 200, next)
    }
    send(res, 200, readSettings())
  }

  // 诊断快照：给"报告问题"用。**只含状态与计数，绝不含任何秘密**——
  // 不含 PIN 哈希、盐、会话令牌、TOTP 密钥、备份码。
  // 它的存在理由：与其追求把每种环境都测到，不如让人遇到问题时能一键给出信息。
  const diagnosticsHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    // 诊断里有"配了什么"的完整画像，和设置页同样要屏风保护
    if (!stepUpCookie(req)) return send(res, 401, { error: '需要先验证身份', need: 'stepup' })
    // 诊断会被贴到公开 issue 上，所以路径必须脱敏：
    // 家目录与用户名换占位符，避免暴露是谁的机器。
    const REDACTED = '%USERPROFILE%'
    const redact = (text) => {
      if (typeof text !== 'string') return text
      let out = text
      try { out = out.split(os.homedir()).join(REDACTED) } catch { /* ignore */ }
      out = out.replace(/[A-Za-z]:\\Users\\[^\\/\s]+/g, REDACTED)
      out = out.replace(/\/home\/[^\/\s]+/g, REDACTED)
      return out
    }
    const safeTail = (file, lines = 8) => {
      try {
        const text = fs.readFileSync(file, 'utf8').trim().split('\n')
        return text.slice(-lines).map(redact)
      } catch { return null }
    }
    const auth = readAuth()
    const totp = readTotpScoped()
    const settings = readSettings()
    let pluginVersion = 'unknown'
    try {
      pluginVersion = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version || 'unknown'
    } catch { /* 读不到就写 unknown */ }

    send(res, 200, {
      generatedAt: new Date().toISOString(),
      plugin: {
        version: pluginVersion,
        dshHome: redact(DSH_HOME),
      },
      system: {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        osRelease: os.release(),
      },
      state: {
        pinConfigured: Boolean(auth),
        pinChangedAt: auth?.pinChangedAt ?? null,
        pinCreatedAt: auth?.createdAt ?? null,
        totpConfigured: Boolean(totp),
        backupCodesLeft: totp?.backup?.filter((item) => !item.usedAt).length ?? 0,
        helloFlag: auth?.hello ?? 'unknown',
        theme: settings.theme ?? 'auto',
        splashEnabled: settings.splashEnabled !== false,
        bypassFlag: fs.existsSync(BYPASS_FILE),
        recentAudit: auditTail(10),
      },
      recent: {
        bootTiming: safeTail(path.join(DSH_HOME, 'boot-timing.log')),
        launcher: safeTail(path.join(PACKAGE_ROOT, 'launcher', 'launcher.log')),
      },
    })
  }


  // 独立设置页：由插件自己托管，不依赖 DSH 的任何 UI 接口。
  // 浏览器直接打开 /boot-auth/ui：首次设置 PIN / 改 PIN / 开关小窗 / 导出诊断。
  const SETTINGS_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>开机门 · 设置</title>
<style>
/* 设计令牌：与门（client.js）保持同一套值。
   改这里之前先看 维护须知.md「视觉统一」——两边不一致会显得像两个插件。
   默认深色；[data-theme="light"] 或系统浅色时切到浅色。 */
:root{
  color-scheme:dark;
  --bg:#0b0b0e; --panel:#14141a; --panel2:#101016; --field:#0f0f14;
  --fg:#f3eee4; --dim:#8d887e; --dim2:#b8b2a6;
  --line:#2c2c38; --line2:#3a3a46; --raised:#232330;
  --accent:#ff5a1f; --accent-fg:#14141a; --accent-soft:rgba(255,90,31,.16);
  --danger:#ff2d55; --ok:#41ba41;
  --nav:#101016;
}
[data-theme="light"]{
  color-scheme:light;
  --bg:#f3eee4; --panel:#fffdf8; --panel2:#f7f1e6; --field:#fffdf8;
  --fg:#14141a; --dim:#6c675e; --dim2:#4a453d;
  --line:#ded5c6; --line2:#cfc4b2; --raised:#efe7d9;
  --nav:#f7f1e6;
}
@media (prefers-color-scheme:light){
  :root:not([data-theme="dark"]){
    color-scheme:light;
    --bg:#f3eee4; --panel:#fffdf8; --panel2:#f7f1e6; --field:#fffdf8;
    --fg:#14141a; --dim:#6c675e; --dim2:#4a453d;
    --line:#ded5c6; --line2:#cfc4b2; --raised:#efe7d9;
    --nav:#f7f1e6;
  }
}
/* 强调色：橙色是默认；深蓝取 DeepSeek 标识色；石墨黑取 DSH 标识色。
   注意：黑/蓝都配白字，橙配深字——否则对比度不够。 */
html[data-accent="deepseek"]{--accent:#4d6bfe;--accent-fg:#ffffff;--accent-soft:rgba(77,107,254,.18)}
html[data-accent="graphite"]{--accent:#3a3a46;--accent-fg:#ffffff;--accent-soft:rgba(58,58,70,.22)}
html[data-accent="graphite"][data-theme="light"]{--accent:#14141a;--accent-fg:#ffffff;--accent-soft:rgba(20,20,26,.14)}
[data-theme="light"]{--accent-soft:rgba(255,90,31,.14)}
html[data-accent="deepseek"][data-theme="light"]{--accent-soft:rgba(77,107,254,.14)}
html[data-accent="graphite"][data-theme="light"]{--accent-soft:rgba(42,42,51,.12)}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:var(--bg);color:var(--fg);
font-family:'Microsoft YaHei','PingFang SC',system-ui,sans-serif}
.shell{width:880px;max-width:calc(100vw - 32px);min-height:560px;display:grid;grid-template-columns:200px 1fr;
border:1px solid var(--line);border-radius:14px;overflow:hidden;background:var(--panel);
box-shadow:0 24px 70px rgba(0,0,0,.45)}
nav{background:var(--nav);border-right:1px solid var(--line);padding:20px 14px;display:flex;flex-direction:column;gap:4px}
nav .brand{font-size:13px;letter-spacing:.14em;color:var(--fg);padding:0 10px 16px;font-weight:600}
nav .brand small{display:block;font-size:10px;letter-spacing:.18em;color:var(--dim);font-weight:400;margin-top:6px}
nav button{appearance:none;border:0;background:transparent;color:var(--dim2);text-align:left;cursor:pointer;
padding:10px 12px;border-radius:8px;font-size:12.5px;letter-spacing:.1em;font-family:inherit;
transition:background .15s ease,color .15s ease}
nav button:hover{background:var(--raised);color:var(--fg)}
nav button.on{background:var(--accent);color:var(--accent-fg);font-weight:600}
nav .foot{margin-top:auto;padding:10px 12px;font-size:10px;letter-spacing:.14em;color:var(--dim);line-height:1.7}
main{padding:26px 28px 22px;overflow:auto}
h1{margin:0 0 4px;font-size:17px;letter-spacing:.04em}
.sub{margin:0 0 20px;font-size:12px;color:var(--dim);letter-spacing:.06em;line-height:1.7}
h2{margin:0 0 6px;font-size:12px;font-weight:600;letter-spacing:.14em;color:var(--dim2)}
label{display:block;font-size:11px;color:var(--dim);margin:12px 0 5px;letter-spacing:.1em}
input[type=password],input[type=text],select{width:100%;padding:10px 12px;border:1px solid var(--line2);
border-radius:8px;background:var(--field);color:var(--fg);
font-family:ui-monospace,Consolas,monospace;font-size:14px;outline:none}
input:focus,select:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.row{display:flex;gap:10px;align-items:center;margin-top:16px;flex-wrap:wrap}
button.act{border:0;border-radius:8px;padding:10px 18px;font-size:13px;cursor:pointer;
background:var(--raised);color:var(--fg);font-family:inherit;transition:filter .15s ease}
button.act:hover{filter:brightness(1.15)}
button.act.primary{background:var(--accent);color:var(--accent-fg);font-weight:600}
button.act:disabled{opacity:.45;cursor:default;filter:none}
a{color:var(--accent)}
.msg{min-height:18px;margin-top:12px;font-size:12px;color:var(--dim);line-height:1.6}
.msg.ok{color:var(--ok)}
.msg.err{color:var(--danger)}
.pane{display:none}
.pane.on{display:block}
.card{background:var(--panel2);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin-top:14px;font-size:12px;line-height:1.8;color:var(--dim2)}
.card b{color:var(--fg)}
.switch{display:flex;align-items:center;gap:10px;font-size:12.5px;color:var(--dim2);margin-top:8px}
.switch input{width:18px;height:18px;accent-color:var(--accent)}
pre{white-space:pre-wrap;word-break:break-all;font-size:11px;line-height:1.6;color:var(--dim);
background:var(--field);border:1px solid var(--line2);border-radius:8px;padding:10px;margin-top:10px;
max-height:180px;overflow:auto;display:none}
.overlay{position:fixed;inset:0;background:rgba(8,8,10,.82);display:none;align-items:center;justify-content:center;padding:20px}
.overlay.on{display:flex}
.overlay .box{width:440px;max-width:100%;background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:24px 26px}
.sep{height:1px;background:var(--line);margin:20px 0 4px}
.swatches{display:flex;gap:10px;flex-wrap:wrap}
.swatch{display:flex;align-items:center;gap:8px;border:1px solid var(--line2);background:var(--panel2);
color:var(--dim2);border-radius:8px;padding:9px 14px;font-size:12px;cursor:pointer;font-family:inherit;
transition:border-color .15s ease,color .15s ease}
.swatch i{width:14px;height:14px;border-radius:50%;display:block}
.swatch:hover{border-color:var(--accent);color:var(--fg)}
.swatch.on{border-color:var(--accent);color:var(--fg);font-weight:600}
</style></head>
<body>
<div class="shell">
  <nav>
    <div class="brand">开机门 · 设置<small>DSH BOOT GATE</small></div>
    <button class="on" data-tab="pin">登录 PIN</button>
    <button data-tab="totp">验证器</button>
    <button data-tab="splash">启动小窗</button>
    <button data-tab="theme">外观</button>
    <button data-tab="feedback">反馈</button>
    <button data-tab="account">账号绑定</button>
    <div class="foot" id="nav-state">读取中…</div>
  </nav>
  <main>
    <section class="pane on" id="pane-pin">
      <h1>登录 PIN</h1>
      <p class="sub">四个以上数字。忘记时可用验证器或一次性备份码进入。</p>
      <div class="card" id="pin-state">读取中…</div>
      <h2 style="margin-top:20px">更改 PIN</h2>
      <label for="cur">当前 PIN</label>
      <input id="cur" type="password" inputmode="numeric" maxlength="32" autocomplete="current-password">
      <label for="nxt">新 PIN（4-32 位数字）</label>
      <input id="nxt" type="password" inputmode="numeric" maxlength="32" autocomplete="new-password">
      <label for="cfm">再输一次新 PIN</label>
      <input id="cfm" type="password" inputmode="numeric" maxlength="32" autocomplete="new-password">
      <div class="row">
        <button class="act primary" id="save">保存</button>
        <button class="act" id="ask-step">先验证身份</button>
      </div>
      <div class="msg" id="pinMsg"></div>
    </section>

    <section class="pane" id="pane-totp">
      <h1>验证器</h1>
      <p class="sub">手机上的验证器 App 生成的 6 位码。断网也能用。</p>
      <div class="card" id="totp-state">读取中…</div>
      <div class="row">
        <button class="act primary" id="totp-make">生成密钥</button>
      </div>
      <div id="totp-out" style="display:none">
        <label>密钥（用验证器 App 手动输入）</label>
        <pre id="totp-secret" style="display:block;max-height:80px"></pre>
        <label for="totp-code">输入当前 6 位码以确认</label>
        <input id="totp-code" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code">
        <div class="row"><button class="act primary" id="totp-verify">确认</button></div>
      </div>
      <div class="msg" id="totpMsg"></div>
      <p class="sub" style="margin-top:18px">备份码只能看一次，生成后就抄下来。用完会显示剩余数量。</p>
    </section>

    <section class="pane" id="pane-splash">
      <h1>启动小窗</h1>
      <p class="sub">点启动器时是否显示那个 420×150 的进度小窗。关掉会直接启动，更快。</p>
      <div class="switch"><input type="checkbox" id="splash"> 点启动器时显示进度小窗</div>
      <div class="msg" id="splashMsg"></div>
    </section>

    <section class="pane" id="pane-theme">
      <h1>外观</h1>
      <p class="sub">设置页与门使用同一套配色。默认跟随系统。</p>
      <label for="theme">明暗</label>
      <select id="theme">
        <option value="auto">跟随系统</option>
        <option value="light">浅色</option>
        <option value="dark">深色</option>
      </select>
      <label style="margin-top:18px">强调色</label>
      <div class="swatches" id="swatches">
        <button class="swatch on" data-accent="orange"><i style="background:#ff5a1f"></i>橙</button>
        <button class="swatch" data-accent="deepseek"><i style="background:#4d6bfe"></i>DeepSeek 蓝</button>
        <button class="swatch" data-accent="graphite"><i style="background:#2a2a33"></i>石墨黑</button>
      </div>
      <div class="msg" id="themeMsg"></div>
    </section>

    <section class="pane" id="pane-feedback">
      <h1>反馈</h1>
      <p class="sub">把诊断信息一起贴过去，比只写"用不了"有用得多。里面只有版本、开关状态和最近几行日志，
        <b>不含 PIN、密钥或任何凭据</b>。</p>
      <div class="row">
        <button class="act primary" id="diagcopy">复制诊断信息</button>
      </div>
      <pre id="diagtext"></pre>
      <div class="msg" id="diagmsg"></div>
      <div class="sep"></div>
      <div class="row">
        <a href="https://github.com/zoushangkun-dev/dsh-startup-auth-cn/blob/main/排障.md" target="_blank" rel="noopener">先看排障</a>
        <a href="https://github.com/zoushangkun-dev/dsh-startup-auth-cn/issues/new?template=bug_report.md" target="_blank" rel="noopener">在 GitHub 报告问题</a>
      </div>
    </section>

    <section class="pane" id="pane-account">
      <h1>门锁归属</h1>
      <p class="sub">每把锁跟着一个账号（或跟着这台电脑）走。A 的锁不会挡住 B，B 也解不开 A 的锁。
        没设过锁的账号，下次启动会看到引导页，在那里设一个 PIN 就启用了。</p>
      <div class="card" id="account-state">读取中…</div>
      <div class="row" style="margin-top:14px">
        <button class="act" id="account-off">删除当前这把锁</button>
      </div>
      <div class="msg" id="accountMsg"></div>
      <div class="sep"></div>
      <p class="sub">删除会连同这把锁的验证器密钥一起移除。它只影响当前这一把，不动别的账号。
        删除需要先验证身份 —— 关掉一把锁是降低安全性的操作。</p>
    </section>
  </main>
</div>

<div class="overlay" id="setup">
  <div class="box">
    <h1>第一次使用：先设置一个 PIN</h1>
    <p class="sub">还没有 PIN，所以这里不需要验证身份——设完它就生效。</p>
    <label for="sp1">新 PIN（4-32 位数字）</label>
    <input id="sp1" type="password" inputmode="numeric" maxlength="32" autocomplete="new-password">
    <label for="sp2">再输一次</label>
    <input id="sp2" type="password" inputmode="numeric" maxlength="32" autocomplete="new-password">
    <div class="row"><button class="act primary" id="ssave">保存并生效</button></div>
    <div class="msg" id="smsg"></div>
  </div>
</div>

<div class="overlay" id="gate">
  <div class="box">
    <h1>先验证一次身份</h1>
    <p class="sub">改 PIN 需要第二因素：验证器动态码、备份码，或 Windows Hello。</p>
    <label for="sc">验证器 6 位码 / 备份码</label>
    <input id="sc" type="text" inputmode="numeric" maxlength="10" autocomplete="one-time-code">
    <div class="row">
      <button class="act primary" id="sv">验证</button>
      <button class="act" id="sh">用 Windows Hello</button>
      <button class="act" id="gate-close">稍后再说</button>
    </div>
    <div class="msg" id="sm"></div>
    <p class="sub" style="margin:14px 0 0">看这些设置不需要验证；只有「改 PIN」那一步需要。</p>
  </div>
</div>

<script>
var $ = function (id) { return document.getElementById(id) };
function say(el, text, kind) { el.textContent = text; el.className = 'msg' + (kind ? ' ' + kind : '') }

// ── 分栏切换 ────────────────────────────────────────────────
document.querySelectorAll('nav button[data-tab]').forEach(function (btn) {
  btn.addEventListener('click', function () {
    document.querySelectorAll('nav button[data-tab]').forEach(function (b) { b.classList.remove('on') });
    document.querySelectorAll('.pane').forEach(function (p) { p.classList.remove('on') });
    btn.classList.add('on');
    $('pane-' + btn.dataset.tab).classList.add('on');
    // 切分栏不触发验证，只提示
    if (btn.dataset.tab === 'pin') say($('pinMsg'), verified ? '' : '改 PIN 前需要先验证一次身份（验证器 / 备份码 / Windows Hello）')
  });
});

// ── 主题 ────────────────────────────────────────────────────
function applyTheme(value) {
  if (value === 'light' || value === 'dark') document.documentElement.setAttribute('data-theme', value);
  else document.documentElement.removeAttribute('data-theme');
}
function applyAccent(value) {
  if (value && value !== 'orange') document.documentElement.setAttribute('data-accent', value);
  else document.documentElement.removeAttribute('data-accent');
  document.querySelectorAll('.swatch').forEach(function (b) {
    b.classList.toggle('on', b.dataset.accent === (value || 'orange'));
  });
}

document.querySelectorAll('.swatch').forEach(function (btn) {
  btn.addEventListener('click', function () {
    var value = btn.dataset.accent;
    applyAccent(value);
    fetch('/boot-auth/settings', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accent: value })
    }).then(function () { say(themeMsg, '已保存：' + btn.textContent.trim(), 'ok') })
      .catch(function () { say(themeMsg, '宿主没有响应', 'err') });
  });
});

var currentTheme = 'auto';
fetch('/boot-auth/settings', { credentials: 'same-origin' })
  .then(function (r) { return r.json() })
  .then(function (d) {
    currentTheme = d.theme || 'auto';
    applyTheme(currentTheme);
    applyAccent(d.accent || 'orange');
    $('theme').value = currentTheme;
    $('splash').checked = d.splashEnabled !== false;
  })
  .catch(function () {});

$('theme').addEventListener('change', function () {
  var value = this.value;
  applyTheme(value);
  fetch('/boot-auth/settings', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ theme: value })
  }).then(function () { say($('themeMsg'), '已保存', 'ok') })
    .catch(function () { say($('themeMsg'), '宿主没有响应', 'err') });
});

$('splash').addEventListener('change', function () {
  var on = this.checked;
  fetch('/boot-auth/settings', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ splashEnabled: on })
  }).then(function () { say($('splashMsg'), on ? '已开启：点启动器会显示小窗' : '已关闭：点启动器直接启动', 'ok') })
    .catch(function () { say($('splashMsg'), '宿主没有响应', 'err') });
});

// ── 状态摘要 ────────────────────────────────────────────────
fetch('/boot-auth/status', { credentials: 'same-origin' })
  .then(function (r) { return r.json() })
  .then(function (d) {
    $('nav-state').innerHTML = (d.configured ? 'PIN 已设置' : '尚未设置 PIN')
      + '<br>' + (d.createdAt ? '创建于 ' + String(d.createdAt).slice(0, 10) : '');
    $('pin-state').innerHTML = '状态：<b>' + (d.configured ? '已设置' : '未设置') + '</b>'
      + (d.createdAt ? '<br>创建时间：' + d.createdAt : '')
      + (d.lastBypass ? '<br>上次应急绕过：' + d.lastBypass : '');
  })
  .catch(function () {});

fetch('/boot-auth/totp/status', { credentials: 'same-origin' })
  .then(function (r) { return r.json() })
  .then(function (d) {
    $('totp-state').innerHTML = d.configured
      ? '已配置。<br>剩余一次性备份码：<b>' + d.backupRemaining + '</b>'
      : '尚未配置。配置后断网也能用 6 位码进入。';
    $('totp-make').textContent = d.configured ? '重新生成' : '生成密钥';
  })
  .catch(function () {});

// ── 门锁归属 ────────────────────────────────────────────────
function renderAccount(d) {
  var box = $('account-state');
  var signedIn = Boolean(d && d.account && d.account.signedIn);
  var lock = (d && d.lock) ? d.lock : null;
  var lines = [];
  lines.push('当前账号：' + (signedIn ? d.account.id : '未登录'));
  if (!lock || !lock.count) {
    lines.push('这把门锁：<b>还没有</b>');
    lines.push('下次启动 DSH 会先看到引导页，在那里设一个 PIN 就能启用。');
  } else {
    lines.push('这把门锁：<b>' + (lock.scope === 'local' ? '这台电脑的锁' : '这个账号的锁') + '</b>');
    lines.push('本机一共 ' + lock.count + ' 把锁'
      + (lock.count > 1 ? '（每个账号各自一把，互不影响）' : ''));
  }
  box.innerHTML = lines.join('<br>');
  $('account-off').disabled = !(lock && lock.count);
}

function loadAccount() {
  fetch('/boot-auth/status', { credentials: 'same-origin' })
    .then(function (r) { return r.json() })
    .then(renderAccount)
    .catch(function () { $('account-state').textContent = '读取失败：宿主没有响应'; });
}

$('account-off').addEventListener('click', function () {
  fetch('/boot-auth/lock/delete', { method: 'POST', credentials: 'same-origin' })
    .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
    .then(function (res) {
      if (!res.ok) return say($('accountMsg'), (res.d && res.d.detail) || '删除失败', 'err');
      say($('accountMsg'), '已删除这把锁，它的验证器密钥也一起移除了。', 'ok');
      loadAccount();
    })
    .catch(function () { say($('accountMsg'), '宿主没有响应', 'err'); });
});

loadAccount();

// ── 强化验证（overlay）────────────────────────────────────────
var verified = false;
// 只有真要改 PIN 时才弹。打开设置页就弹一个全屏遮罩，把整页挡住，
// 这是设计错误：看设置本来不需要验证。
function ensureStepUp() {
  if (verified) return;
  fetch('/boot-auth/stepup', { credentials: 'same-origin' })
    .then(function (r) { return r.json() })
    .then(function (d) {
      if (d.configured === false) { $('setup').classList.add('on'); return; }
      if (d.verified) { verified = true; return; }
      $('gate').classList.add('on');
    })
    .catch(function () {});
}
function verifiedOk() { verified = true; $('gate').classList.remove('on') }
// 不再在页面加载时强制验证（那会把整页挡住）；改 PIN 时再验。

$('ask-step').addEventListener('click', function () {
  if (verified) { say($('pinMsg'), '本页已经验证过了。', 'ok'); return }
  $('gate').classList.add('on');
});

$('gate-close').addEventListener('click', function () {
  $('gate').classList.remove('on')
})

$('sv').addEventListener('click', function () {
  var code = $('sc').value.trim();
  if (!code) return say($('sm'), '请输入动态码或备份码', 'err');
  say($('sm'), '正在验证…');
  fetch('/boot-auth/stepup', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: code })
  }).then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d } }) })
    .then(function (o) {
      if (o.status === 200) { verifiedOk(); return }
      say($('sm'), o.data.error || '验证失败', 'err');
    })
    .catch(function () { say($('sm'), '宿主没有响应', 'err') });
});

var helloBusySettings = false;
$('sh').addEventListener('click', function () {
  if (helloBusySettings) return
  helloBusySettings = true
  var btn = this
  btn.disabled = true
  say($('sm'), '正在唤起 Windows Hello…')
  fetch('/boot-auth/stepup', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ via: 'hello' })
  }).then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d } }) })
    .then(function (o) {
      helloBusySettings = false
      btn.disabled = false
      if (o.status === 200) { verifiedOk(); return }
      if (o.data && o.data.busy) { say($('sm'), '验证框已经开着了，请在屏幕上完成它'); return }
      say($('sm'), o.data.error || 'Hello 没有通过', 'err')
    })
    .catch(function () { helloBusySettings = false; btn.disabled = false; say($('sm'), '宿主没有响应', 'err') })
})

// ── 首次设置 PIN（overlay）─────────────────────────────────────
$('ssave').addEventListener('click', function () {
  var p1 = $('sp1').value.trim(), p2 = $('sp2').value.trim();
  if (!/^\d{4,32}$/.test(p1)) return say($('smsg'), 'PIN 需要 4-32 位数字', 'err');
  if (p1 !== p2) return say($('smsg'), '两次输入不一致', 'err');
  var btn = this; btn.disabled = true; say($('smsg'), '正在保存…');
  fetch('/boot-auth/enroll', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pin: p1 })
  }).then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d } }) })
    .then(function (o) {
      btn.disabled = false;
      if (o.status === 200) {
        verified = true;
        say($('smsg'), '已设置。可以关掉这个页面，下次开门就用它。', 'ok');
        $('sp1').value = ''; $('sp2').value = '';
        setTimeout(function () { $('setup').classList.remove('on') }, 1200);
        return;
      }
      say($('smsg'), (o.data && o.data.error) || '保存失败', 'err');
    })
    .catch(function () { btn.disabled = false; say($('smsg'), '宿主没有响应', 'err') });
});

// ── 改 PIN ──────────────────────────────────────────────────
$('save').addEventListener('click', function () {
  if (!verified) { $('gate').classList.add('on'); return say($('pinMsg'), '先验证一次身份再改 PIN') }
  var cur = $('cur').value.trim(), nxt = $('nxt').value.trim(), cfm = $('cfm').value.trim();
  if (!/^\d{4,32}$/.test(nxt)) return say($('pinMsg'), '新 PIN 需要 4-32 位数字', 'err');
  if (nxt !== cfm) return say($('pinMsg'), '两次输入不一致', 'err');
  var btn = this; btn.disabled = true; say($('pinMsg'), '正在保存…');
  fetch('/boot-auth/pin/change', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ current: cur, next: nxt, confirm: cfm })
  }).then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d } }) })
    .then(function (o) {
      btn.disabled = false;
      if (o.status === 200) {
        say($('pinMsg'), '已更改。下次开门用新 PIN。', 'ok');
        $('cur').value = ''; $('nxt').value = ''; $('cfm').value = '';
        return;
      }
      if (o.data && o.data.need === 'stepup') { $('gate').classList.add('on'); say($('pinMsg'), o.data.error, 'err'); return }
      say($('pinMsg'), (o.data && o.data.error) || '保存失败', 'err');
    })
    .catch(function () { btn.disabled = false; say($('pinMsg'), '宿主没有响应', 'err') });
});

// ── 验证器 ──────────────────────────────────────────────────
$('totp-make').addEventListener('click', function () {
  var btn = this; btn.disabled = true; say($('totpMsg'), '正在生成…');
  fetch('/boot-auth/totp/setup', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' })
    .then(function (r) { return r.json() })
    .then(function (d) {
      btn.disabled = false;
      if (!d.secret) { say($('totpMsg'), d.error || '生成失败', 'err'); return }
      $('totp-out').style.display = 'block';
      $('totp-secret').textContent = d.secret;
      say($('totpMsg'), '把密钥输进验证器 App，再把它显示的 6 位码填在下面确认。备份码只显示这一次：\n' + (d.backupCodes || []).join('  '), 'ok');
    })
    .catch(function () { btn.disabled = false; say($('totpMsg'), '宿主没有响应', 'err') });
});

$('totp-verify').addEventListener('click', function () {
  var code = $('totp-code').value.trim();
  var btn = this; btn.disabled = true;
  fetch('/boot-auth/totp/verify', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: code })
  }).then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d } }) })
    .then(function (o) {
      btn.disabled = false;
      if (o.status === 200) { say($('totpMsg'), '验证器已启用。', 'ok'); $('totp-code').value = ''; return }
      say($('totpMsg'), (o.data && o.data.error) || '验证失败', 'err');
    })
    .catch(function () { btn.disabled = false; say($('totpMsg'), '宿主没有响应', 'err') });
});

// ── 诊断 ────────────────────────────────────────────────────
$('diagcopy').addEventListener('click', function () {
  var btn = this; btn.disabled = true;
  fetch('/boot-auth/diagnostics', { credentials: 'same-origin' })
    .then(function (r) { return r.json() })
    .then(function (d) {
      var lines = [
        '## 环境',
        '插件版本: ' + d.plugin.version,
        '系统: ' + d.system.platform + ' ' + d.system.arch + ' / Node ' + d.system.node,
        'DSH_HOME: ' + d.plugin.dshHome,
        '',
        '## 状态',
        '已设 PIN: ' + d.state.pinConfigured,
        '验证器: ' + d.state.totpConfigured + '（剩余备份码 ' + d.state.backupCodesLeft + '）',
        'Hello 标记: ' + d.state.helloFlag,
        '主题: ' + d.state.theme + ' / 小窗: ' + d.state.splashEnabled,
        '急救标记: ' + d.state.bypassFlag,
        '',
        '## 最近审计',
        (d.state.recentAudit || []).join('\n') || '(空)',
        '',
        '## 最近启动时间线',
        (d.recent.bootTiming || []).join('\n') || '(空)',
        '',
        '## 最近启动器日志',
        (d.recent.launcher || []).join('\n') || '(空)'
      ];
      var text = lines.join('\n');
      $('diagtext').style.display = 'block';
      $('diagtext').textContent = text;
      if (navigator.clipboard) {
        navigator.clipboard.writeText(text).then(function () {
          btn.disabled = false; say($('diagmsg'), '已复制，直接粘到 issue 里即可。', 'ok');
        }).catch(function () {
          btn.disabled = false; say($('diagmsg'), '浏览器不允许复制，请手动选中上面的文字。', 'err');
        });
      } else {
        btn.disabled = false; say($('diagmsg'), '浏览器不支持剪贴板，请手动选中上面的文字。', 'err');
      }
    })
    .catch(function () { btn.disabled = false; say($('diagmsg'), '读不到诊断信息', 'err') });
});
</script>
</body></html>`


  // 屏风页：没通过第二因素之前，服务端只发这一张。
  // 注意这不是"用 JS 把内容藏起来"——设置内容压根不出现在响应里，
  // 所以查看源码、禁用脚本、抓包都拿不到绑了哪些东西。
  const CURTAIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>开机门 · 设置</title>
<style>
:root{color-scheme:dark;--bg:#0b0b0e;--panel:#14141a;--field:#0f0f14;--fg:#f3eee4;--dim:#8d887e;
--line:#2c2c38;--line2:#3a3a46;--raised:#232330;--accent:#ff5a1f;--danger:#ff2d55}
[data-theme="light"]{color-scheme:light;--bg:#f3eee4;--panel:#fffdf8;--field:#fffdf8;--fg:#14141a;
--dim:#6c675e;--line:#ded5c6;--line2:#cfc4b2;--raised:#efe7d9}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:var(--bg);color:var(--fg);font-family:'Microsoft YaHei','PingFang SC',system-ui,sans-serif}
.card{width:420px;max-width:calc(100vw - 32px);background:var(--panel);border:1px solid var(--line);
border-radius:14px;padding:28px 30px;box-shadow:0 24px 70px rgba(0,0,0,.45)}
h1{margin:0 0 6px;font-size:16px;letter-spacing:.04em}
.sub{margin:0 0 20px;font-size:12px;color:var(--dim);line-height:1.8}
label{display:block;font-size:11px;color:var(--dim);margin:12px 0 5px;letter-spacing:.1em}
input{width:100%;padding:11px 12px;border:1px solid var(--line2);border-radius:8px;background:var(--field);
color:var(--fg);font-family:ui-monospace,Consolas,monospace;font-size:15px;outline:none}
input:focus{border-color:var(--accent)}
.row{display:flex;gap:10px;margin-top:16px;flex-wrap:wrap}
button{border:0;border-radius:8px;padding:10px 18px;font-size:13px;cursor:pointer;
background:var(--raised);color:var(--fg);font-family:inherit}
button.primary{background:var(--accent);color:#14141a;font-weight:600}
button:disabled{opacity:.45;cursor:default}
.msg{min-height:18px;margin-top:12px;font-size:12px;color:var(--dim);line-height:1.6}
.msg.err{color:var(--danger)}
.foot{margin-top:18px;font-size:11px;color:var(--dim);line-height:1.8}
</style></head>
<body><div class="card">
<h1>先验证身份</h1>
<p class="sub">设置页里有你绑定的东西，验证过才会显示。</p>
<label for="code">验证器 6 位码 / 备份码</label>
<input id="code" type="text" inputmode="numeric" maxlength="10" autocomplete="one-time-code" autofocus>
<div class="row">
  <button class="primary" id="ok">验证</button>
  <button id="hello">用 Windows Hello</button>
</div>
<div class="msg" id="m"></div>
<p class="foot">验证通过后本机记 5 分钟，之后重新打开要再验一次。</p>
</div>
<script>
var $=function(id){return document.getElementById(id)};
function say(t,k){$('m').textContent=t;$('m').className='msg'+(k?' '+k:'')}
function post(body){return fetch('/boot-auth/stepup',{method:'POST',credentials:'same-origin',
  headers:{'content-type':'application/json'},body:JSON.stringify(body)})
  .then(function(r){return r.json().then(function(d){return {s:r.status,d:d}})});}
$('ok').addEventListener('click',function(){
  var code=$('code').value.trim();
  if(!code) return say('请输入动态码或备份码','err');
  $('ok').disabled=true; say('正在验证…');
  post({code:code}).then(function(o){
    $('ok').disabled=false;
    if(o.s===200){ location.reload(); return }
    say(o.d.error||'验证失败','err');
  }).catch(function(){ $('ok').disabled=false; say('宿主没有响应','err') });
});
var helloBusy=false;
$('hello').addEventListener('click',function(){
  // 连点会开出多个系统验证框，它们互相抢，一起失败——所以按钮期间必须锁住
  if(helloBusy) return;
  helloBusy=true; this.disabled=true; say('正在唤起 Windows Hello…');
  post({via:'hello'}).then(function(o){
    helloBusy=false; $('hello').disabled=false;
    if(o.s===200){ location.reload(); return }
    if(o.d && o.d.busy){ say('验证框已经开着了，请在屏幕上完成它',''); return }
    say(o.d.error||'Hello 没有通过','err');
  }).catch(function(){ helloBusy=false; $('hello').disabled=false; say('宿主没有响应','err') });
});
</script>
</body></html>`

  const uiHandler = async (req, res) => {
    if (req.method !== 'GET') return send(res, 405, { error: 'GET only' })
    rememberPort(req)
    try {
      // 三种情况：
      //   1. 还没设 PIN        → 发设置页（里面有首次设置的表单，没有可保护的东西）
      //   2. 设了 PIN + 有第二因素 + 没验证 → 只发屏风页
      //   3. 已验证           → 发设置页
      // 没有任何第二因素的人仍然给设置页：否则他永远进不去，等于把一个
      // 可用的锁变成砖头。
      const hasPin = Boolean(readAuth())
      const record = readTotpScoped()
      const hasSecond = Boolean(record) || readAuth()?.hello === 'available'
      const verified = Boolean(stepUpCookie(req))
      let page = SETTINGS_HTML
      if (hasPin && hasSecond && !verified) page = CURTAIN_HTML
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(page)
    } catch { /* ignore */ }
  }

  const announceHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    let body = {}
    if (req.method === 'POST') {
      try { body = await readBody(req) } catch { return send(res, 400, { error: 'bad body' }) }
    }
    const action = String(body.action ?? 'status')
    const version = currentVersion()

    if (action === 'dismiss') {
      const store = readAnnounce()
      store.dismissedFor = version
      store.dismissedAt = new Date().toISOString()
      writeAnnounce(store)
      return send(res, 200, { ...announceSnapshot(version), dismissed: true })
    }

    // 入口检测：说好了装了却不见了（误删、换机器、清理工具），就补一个回来。
    if (action === 'ensure') {
      const before = launcherStatus()
      if (!before.available) return send(res, 409, { ...announceSnapshot(version), error: 'no-launcher-files' })
      if (!before.installed) {
        const result = await runInstaller('install')
        const after = launcherStatus()
        return send(res, 200, { ...announceSnapshot(version), repaired: after.installed, log: result.out.trim().slice(-200) })
      }
      return send(res, 200, { ...announceSnapshot(version), repaired: false })
    }

    send(res, 200, announceSnapshot(version))
  }

  function announceSnapshot(version) {
    const store = readAnnounce()
    const launcher = launcherStatus()
    return {
      version,
      dismissedFor: store.dismissedFor ?? null,
      shouldShow: (store.dismissedFor ?? null) !== version,
      launcherInstalled: launcher.installed,
      launcherAvailable: launcher.available,
    }
  }

  const timingHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    let body
    try { body = await readBody(req) } catch { return send(res, 400, { error: 'bad body' }) }
    const stage = String(body.stage ?? '').slice(0, 40)
    const ms = Number(body.ms) || 0
    try {
      fs.mkdirSync(DSH_HOME, { recursive: true })
      // 轮转：启动时间线每次启动都写，不裁剪会一直长下去
      trimLog(path.join(DSH_HOME, 'boot-timing.log'), 256 * 1024)
      fs.appendFileSync(path.join(DSH_HOME, 'boot-timing.log'),
        `${new Date().toISOString()}  ${String(ms).padStart(6)}ms  ${stage}\n`)
    } catch { /* logging must never break the gate */ }
    send(res, 200, { ok: true })
  }

  const helloResetHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    const reset = await resetHelloBroker()
    helloNeedsReset = false
    send(res, 200, { ok: true, reset })
  }

  const launcherHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    let body = {}
    if (req.method === 'POST') {
      try { body = await readBody(req) } catch { return send(res, 400, { error: 'bad body' }) }
    }
    const action = String(body.action ?? '')
    if (req.method !== 'POST' || action === 'status') return send(res, 200, launcherStatus())

    if (!launcherStatus().available) {
      return send(res, 409, { error: '这个版本里没有启动器文件', ...launcherStatus() })
    }
    if (action !== 'install' && action !== 'uninstall') {
      return send(res, 400, { error: 'action 只能是 install / uninstall' })
    }

    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', LAUNCHER_PS1]
    if (action === 'uninstall') args.push('-Uninstall')
    const result = await new Promise((resolve) => {
      let out = ''
      try {
        const child = spawn('powershell.exe', args, { windowsHide: true })
        child.stdout?.on('data', (chunk) => { out += chunk.toString() })
        child.stderr?.on('data', (chunk) => { out += chunk.toString() })
        child.on('error', (error) => resolve({ code: -1, out: String(error && error.message) }))
        child.on('close', (code) => resolve({ code, out }))
      } catch (error) {
        resolve({ code: -1, out: String(error && error.message) })
      }
    })

    const status = launcherStatus()
    send(res, result.code === 0 ? 200 : 500, {
      ...status,
      action,
      log: result.out.trim().slice(-400),
    })
  }

  // Change the access PIN from inside the app. The point of this endpoint is the
  // failure mode it removes: the old flow forced you out to the gate, where a
  // half-finished change could leave an account nobody can open.
  // 改 PIN 需要第二因素：验证器动态码 / 备份码 / Windows Hello 之一。
  // 通过后发一个 5 分钟的一次性令牌，改完即作废。
  const STEPUP_COOKIE = 'boot_stepup'
  const STEPUP_TTL_MS = 5 * 60 * 1000
  // stepUps 在模块级（见 screenLocked）：锁屏时要一并作废。

  function issueStepUp() {
    const token = crypto.randomBytes(24).toString('hex')
    stepUps.set(token, Date.now() + STEPUP_TTL_MS)
    for (const [key, exp] of stepUps) if (exp < Date.now()) stepUps.delete(key)
    return token
  }

  function cookieValue(req, name) {
    const raw = String(req.headers?.cookie || '')
    for (const part of raw.split(';')) {
      const [k, ...rest] = part.trim().split('=')
      if (k === name) return rest.join('=')
    }
    return null
  }

  function stepUpCookie(req) {
    const token = cookieValue(req, STEPUP_COOKIE)
    if (!token) return null
    const until = stepUps.get(token)
    if (!until || until < Date.now()) { stepUps.delete(token); return null }
    return token
  }

  const stepUpHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method === 'GET') {
      // configured 让设置页判断“是不是第一次用”：没有 PIN 时不该要求第二因素
      return send(res, 200, { verified: !!stepUpCookie(req), configured: !!readAuth() })
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })

    let body
    try { body = await readBody(req) } catch { return send(res, 400, { error: 'bad body' }) }

    if (body.via === 'hello') {
      const probe = await requestUserPresence()
      // 已有验证框开着：明确告诉前端"等一会儿"，不要让人以为指纹坏了
      if (probe.busy) return send(res, 409, { error: 'Windows Hello 正在验证中，请稍候', busy: true })
      if (!probe.ok) return send(res, 401, { error: 'Windows Hello 没有通过', reason: probe.reason })
      const token = issueStepUp()
      return send(res, 200, { ok: true, via: 'hello' }, {
        'set-cookie': `${STEPUP_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${STEPUP_TTL_MS / 1000}`,
      })
    }

    const code = String(body.code || '').trim()
    if (!code) return send(res, 400, { error: '请输入验证器动态码或备份码' })
    const record = readTotpScoped()
    if (!record) return send(res, 409, { error: '还没有配置验证器' })

    let ok = false
    let via = null
    if (/^\d{6}$/.test(code)) {
      // 窗口 ±120 秒（远程链路慢），所以必须防重放。
      // 用"已用计数器集合"而不是高水位：手机时钟偏快时高水位会把正常码也挡掉。
      const matched = verifyTotpStep(record.secret, code)
      if (matched !== null && !totpCounterUsed(matched)) {
        markTotpCounter(matched)
        ok = true
      }
      via = 'totp'
    } else {
      const index = matchBackupCode(record.backup, code)
      if (index >= 0) {
        record.backup[index].usedAt = new Date().toISOString()
        writeTotpScoped(record)
        ok = true
        via = 'backup'
      }
    }
    if (!ok) return send(res, 401, { error: '动态码不对' })
    const token = issueStepUp()
    send(res, 200, { ok: true, via }, {
      'set-cookie': `${STEPUP_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${STEPUP_TTL_MS / 1000}`,
    })
  }

  const pinChangeHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    const auth = readAuth()
    if (!auth) return send(res, 409, { error: '还没有设置 PIN' })
    if (!stepUpCookie(req)) {
      return send(res, 401, { error: '请先通过验证器或 Windows Hello 验证', need: 'stepup' })
    }

    let body
    try { body = await readBody(req) } catch { return send(res, 400, { error: 'bad body' }) }
    const next = String(body.next ?? '')
    const confirm = String(body.confirm ?? '')
    const current = String(body.current ?? '')

    if (!/^\d{4,32}$/.test(next)) return send(res, 400, { error: '新 PIN 需要 4-32 位数字' })
    if (next !== confirm) return send(res, 400, { error: '两次输入不一致' })

    // A verification that just happened (PIN / fingerprint / code) is enough;
    // otherwise the caller has to supply the current PIN.
    const fresh = provedAt > 0 && Date.now() - provedAt <= PROOF_TTL_MS
    if (!fresh) {
      if (!current) return send(res, 401, { error: '需要先验证身份', need: 'current' })
      if (!sameHash(hashPin(current, auth.salt), auth.hash)) {
        return send(res, 401, { error: '当前 PIN 不对', need: 'current' })
      }
    }

    const salt = crypto.randomBytes(16).toString('hex')
    writeAuth({
      ...auth,
      salt,
      hash: hashPin(next, salt),
      pinChangedAt: new Date().toISOString(),
    })
    provedAt = 0
    const spent = stepUpCookie(req)
    if (spent) stepUps.delete(spent)
    send(res, 200, { ok: true, via: fresh ? 'verified-session' : 'current-pin' })
  }

  const helloHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    // 已经有验证框开着：直接回 busy，绝不再弹第二个（两个框会互相抢，一起失败）
    if (helloInFlight) {
      return send(res, 409, { ok: false, busy: true, error: 'Windows Hello 正在验证中，请稍候' })
    }
    if (helloNeedsReset) {
      helloNeedsReset = false
      const reset = await resetHelloBroker()
      console.error('[boot-handmade] broker reset before retry:', JSON.stringify(reset))
    }
    const result = await requestUserPresence()
    if (result.busy) {
      return send(res, 409, { ok: false, busy: true, error: 'Windows Hello 正在验证中，请稍候' })
    }
    if (!result.ok) {
      // Canceled / RetriesExhausted / no-result all mean the session is suspect.
      helloNeedsReset = true
    }
    if (result.ok) {
      // Remember that this machine can actually do it: the value written at
      // enrolment time goes stale when a driver is fixed afterwards.
      const auth = readAuth()
      if (auth && auth.hello !== 'available') writeAuth({ ...auth, hello: 'available' })
      provedAt = Date.now()
      audit('gate-unlocked', 'via hello')
      const token = issueSession()
      return send(res, 200, result, {
        'set-cookie': `boot_auth=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`,
      })
    }
    send(res, 401, result)
  }

  // -CheckOnly: asks "can this machine verify a person right now?" without
  // putting a prompt on screen. Lets the gate decide whether to offer the
  // fingerprint entry at all instead of trusting a value from enrolment.
  const helloProbeHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    const result = await runHello(['-CheckOnly'])
    send(res, 200, {
      availability: result.availability ?? 'unknown',
      supported: result.availability === 'Available',
    })
  }

  const oauthHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    send(res, 501, {
      error: 'not_configured',
      detail: '微信 / QQ 登录需要在腾讯开放平台注册应用并拿到 AppID / AppSecret，'
        + '这一步只能由账号主人完成；填好后再接 OAuth 回调即可。',
    })
  }

  const lockHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    const token = sessionOf(req)
    if (token) sessions.delete(token)
    send(res, 200, { ok: true }, {
      'set-cookie': 'boot_auth=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
    })
  }

  // 门上「直接进入」的留痕。
  //
  // 这条路必须永远可用（用户 2026-11-20 明确要求保留：万一别的账号锁着、
  // 或者门本身出问题，人得能进来修）。所以这里只记账，不做任何判断。
  const directHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    audit('gate-direct-entry', 'gate opened through the direct-entry hatch')
    send(res, 200, { ok: true })
  }

  // 删掉当前这把锁。
  //
  // 删除是降低安全性的操作：必须已经过门（会话）或者刚验证过（step-up）。
  // 删的是"这一轮用的那把"——账号锁优先、本机锁兜底，和门的判定口径一致。
  const lockDeleteHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    if (!activeCredKey || !fileExists(credPath(activeCredKey))) {
      return send(res, 404, { error: 'no-lock', detail: '当前没有可删除的锁。' })
    }
    const proven = Boolean(sessionOf(req)) || Boolean(stepUpCookie(req))
    if (!proven) {
      return send(res, 401, { error: 'verify-first', detail: '删除一把锁是降低安全性的操作，请先验证身份。' })
    }
    const removing = activeCredKey
    fs.unlinkSync(credPath(removing))
    try { fs.unlinkSync(totpPath(removing)) } catch { /* 没有验证器就算了 */ }
    audit('lock-removed', `removed ${removing}`)
    activeCredKey = null
    lastGate = null
    send(res, 200, { ok: true, removed: removing })
  }

  // --- TOTP (authenticator app) ---------------------------------------------
  // A local shared secret: no mail, no SMS, no provider account. The 6-digit
  // code from the phone's authenticator app is enough to skip a lockout.

  const totpStatusHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    const record = readTotpScoped()
    send(res, 200, {
      configured: Boolean(record),
      backupRemaining: record?.backup?.filter((item) => !item.usedAt).length ?? 0,
    })
  }

  const totpSetupHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    if (readTotpScoped()) return send(res, 409, { error: 'totp-already-configured' })

    const secret = newSecret()
    const codes = newBackupCodes(BACKUP_COUNT)
    writeTotpScoped({
      secret,
      createdAt: new Date().toISOString(),
      backup: codes.map((code) => hashBackupCode(code)),
    })
    // Shown exactly once: the secret goes into the app, the backup codes go on
    // paper. Only scrypt hashes of the backup codes stay on disk.
    send(res, 200, {
      ok: true,
      secret,
      uri: otpauthUri(secret),
      backupCodes: codes,
    })
  }

  const totpVerifyHandler = async (req, res) => {
    if (!isTrustedRequest(req)) return send(res, 403, { error: 'untrusted origin' })
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    const record = readTotpScoped()
    if (!record) return send(res, 409, { error: 'totp-not-configured' })

    const key = req.socket?.remoteAddress ?? 'local'
    const state = totpFailures.get(key) ?? { count: 0, until: 0 }
    if (state.until > Date.now()) {
      return send(res, 429, { error: 'too-many', lockedUntil: state.until })
    }

    let body
    try { body = await readBody(req) } catch { return send(res, 400, { error: 'bad body' }) }
    const input = String(body.code ?? '').trim()

    let ok = false
    let via = null
    if (/^\d{6}$/.test(input)) {
      const matched = verifyTotpStep(record.secret, input)
      if (matched !== null && !totpCounterUsed(matched)) {
        markTotpCounter(matched)
        ok = true
      }
      via = 'totp'
    } else if (input) {
      const index = matchBackupCode(record.backup, input)
      if (index >= 0) {
        record.backup[index].usedAt = new Date().toISOString()
        writeTotpScoped(record)
        ok = true
        via = 'backup'
      }
    }

    if (!ok) {
      state.count += 1
      if (state.count >= MAX_FAILURES) {
        state.count = 0
        state.until = Date.now() + LOCKOUT_MS
      }
      totpFailures.set(key, state)
      return send(res, 401, {
        error: 'bad-code', remaining: Math.max(1, MAX_FAILURES - (state.count || MAX_FAILURES)),
      })
    }

    totpFailures.delete(key)
    // 验证器通过说明人已经证明过自己，PIN 的失败计数一并清零，
    // 否则下次进门还会被要求第二因素，等于把一次失误变成永久升级。
    failures.delete(key)
    provedAt = Date.now()
    audit('gate-unlocked', 'via ' + via)
    const token = issueSession()
    send(res, 200, {
      ok: true, via, backupRemaining: record.backup.filter((item) => !item.usedAt).length,
    }, {
      'set-cookie': `boot_auth=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`,
    })
  }

  const routes = [
    { path: '/boot-auth/status', handler: statusHandler },
    { path: '/boot-auth/enroll', handler: enrollHandler },
    { path: '/boot-auth/pin', handler: pinHandler },
    { path: '/boot-auth/pin/change', handler: pinChangeHandler },
    { path: '/boot-auth/launcher', handler: launcherHandler },
    { path: '/boot-auth/hello/reset', handler: helloResetHandler },
    { path: '/boot-auth/timing', handler: timingHandler },
    { path: '/boot-auth/announce', handler: announceHandler },
    { path: '/boot-auth/settings', handler: settingsHandler },
    { path: '/boot-auth/diagnostics', handler: diagnosticsHandler },
    { path: '/boot-auth/ui', handler: uiHandler },
    { path: '/boot-auth/stepup', handler: stepUpHandler },
    { path: '/boot-auth/hello/probe', handler: helloProbeHandler },
    { path: '/boot-auth/hello', handler: helloHandler },
    { path: '/boot-auth/totp/status', handler: totpStatusHandler },
    { path: '/boot-auth/totp/setup', handler: totpSetupHandler },
    { path: '/boot-auth/totp/verify', handler: totpVerifyHandler },
    { path: '/boot-auth/oauth', handler: oauthHandler },
    { path: '/boot-auth/lock', handler: lockHandler },
    { path: '/boot-auth/lock/delete', handler: lockDeleteHandler },
    { path: '/boot-auth/direct', handler: directHandler },
  ]

  // 每个请求开头先把"这一轮用哪把锁"解析好（账号锁优先、本机锁兜底），
  // 这样下面所有处理器里的 readAuth()/readTotpScoped() 都能保持同步签名。
  const withCredential = (handler) => async (req, res) => {
    try { await ensureActiveCred() } catch (error) {
      console.error('[boot-handmade] credential resolve failed:', error)
    }
    return handler(req, res)
  }

  for (const route of routes) {
    try {
      ctx.webServer.register({ name: `boot-handmade${route.path}`, kind: 'exact', path: route.path, handler: withCredential(route.handler) })
    } catch (error) {
      console.error(`[boot-handmade] route ${route.path} skipped:`, error)
    }
  }
}

// 官方设置页入口：注册一个 settings 命名空间，Web 的「设置 → 插件 → 插件配置」
// 会自动为我们生成一个条目和表单（Vision Router、Cappuccin 就是这样出现的）。
//
// 整段都是可选的：任何一步失败都只是"不出现条目"，绝不能影响门本身。
function registerSettingsSection(ctx) {
  // 宿主进程的 console 抓不到，写一行到文件才能事后确认到底有没有注册成功。
  const note = (text) => {
    try {
      fs.mkdirSync(DSH_HOME, { recursive: true })
      fs.appendFileSync(path.join(DSH_HOME, 'boot-settings.log'),
        `${new Date().toISOString()}  ${text}\n`)
    } catch { /* 记不下来也不影响 */ }
  }
  const fail = (why) => {
    console.error('[boot-handmade] settings section skipped:', why)
    note('skipped: ' + why)
  }

  // 插件是 link 安装的，依赖不在自己目录里，裸 import 会 ERR_MODULE_NOT_FOUND。
  // 先在常规位置试，再从各 profile 的 node_modules 里找。
  function loadSchemaLib() {
    return import('@deepseek-ai/schemastery').catch(() => {
      const profiles = path.join(DSH_HOME, 'profiles')
      let dirs = []
      try { dirs = fs.readdirSync(profiles).map((d) => path.join(profiles, d, 'node_modules')) } catch { dirs = [] }
      for (const dir of dirs) {
        try {
          const req = createRequire(path.join(dir, 'index.js'))
          return Promise.resolve(req('@deepseek-ai/schemastery'))
        } catch { /* 换下一个 */ }
      }
      throw new Error('schemastery not found in any profile')
    })
  }

  const pending = loadSchemaLib()

  pending.then((mod) => {
    const z = mod.default ?? mod
    if (!z || typeof z.object !== 'function') return fail('schemastery shape unexpected')

    let Schema
    try {
      Schema = z.object({
        theme: z.union([z.const('auto'), z.const('light'), z.const('dark')]).default('auto'),
        splash: z.boolean().default(true),
        pinCurrent: z.string().description('当前 PIN（更改时必填）').default(''),
        pinNew: z.string().description('新 PIN：4-32 位数字').default(''),
        pinConfirm: z.string().description('再输一次新 PIN').default(''),
      })
    } catch (error) {
      return fail('schema build failed: ' + String(error && error.message))
    }

    try {
      ctx.inject(['settings'], (sctx) => {
        try {
          const scope = sctx.settings.register('boot-auth', Schema, {})
          // 设置页改了值 → 落到 boot-settings.json（启动器和门都读它）
          // readSettings/writeSettings 在 registerRoutes 里，那边拿不到，这里自带一份。
          const settingsFile = () => path.join(DSH_HOME, 'boot-settings.json')
          const readBoot = () => {
            const fallback = { splashEnabled: true, theme: 'auto' }
            try { return { ...fallback, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) } }
            catch { return fallback }
          }
          const writeBoot = (value) => {
            try {
              fs.mkdirSync(DSH_HOME, { recursive: true })
              fs.writeFileSync(settingsFile(), JSON.stringify(value, null, 2))
            } catch { /* 写不进去也不该影响门 */ }
          }

          // 配置表单只能存值，改 PIN 是动作：这里在值变化后执行，
          // 并把结果写回 boot-settings.json（表单本身显示不了结果）。
          const tryChangePin = async (values) => {
            const nextPin = String(values.pinNew || '').trim()
            const again = String(values.pinConfirm || '').trim()
            const current = String(values.pinCurrent || '').trim()
            if (!nextPin && !again && !current) return false
            if (!nextPin || nextPin !== again) return false
            if (!/^\d{4,32}$/.test(nextPin)) return false

            const store = readBoot()
            // 同样的输入不重复执行（表单没法自己清空）
            const stamp = crypto.createHash('sha256').update(current + '|' + nextPin).digest('hex').slice(0, 16)
            if (store.lastPinRequest === stamp) return false

            // 这里不在 HTTP 请求里，确保"当前用哪把锁"已经解析过。
            if (!activeCredKey) { try { await ensureActiveCred() } catch { /* ignore */ } }
            const record = readAuth()
            if (!record) return false

            const same = (pin) => crypto.scryptSync(pin, record.salt, 32).toString('hex') === record.hash
            let via = null
            if (current && same(current)) via = 'current-pin'
            else if (provedAt > 0 && Date.now() - provedAt <= PROOF_TTL_MS) via = 'verified-session'
            if (!via) {
              store.lastPinRequest = stamp
              store.lastPinResult = 'failed: 当前 PIN 不对，或需要先验证一次身份'
              writeBoot(store)
              return true
            }
            const salt = crypto.randomBytes(16).toString('hex')
            const hash = crypto.scryptSync(nextPin, salt, 32).toString('hex')
            const updated = { ...record, salt, hash, pinChangedAt: new Date().toISOString() }
            writeAuth(updated)
            provedAt = 0
            store.lastPinRequest = stamp
            store.lastPinResult = 'ok: ' + via + ' at ' + updated.pinChangedAt
            writeBoot(store)
            console.error('[boot-handmade] PIN changed from settings (' + via + ')')
            return true
          }

          const applyValues = () => {
            let values = {}
            try { values = scope.get() || {} } catch { values = {} }
            const next = readBoot()
            if (values.theme === 'auto' || values.theme === 'light' || values.theme === 'dark') {
              next.theme = values.theme
            }
            if (typeof values.splash === 'boolean') next.splashEnabled = values.splash
            writeBoot(next)
            // tryChangePin 现在是异步的（要先确认"这一轮用哪把锁"）。
            return tryChangePin(values).catch((error) => {
              console.error('[boot-handmade] pin change from settings failed:', error)
            })
          }
          applyValues().catch(() => {})
          if (typeof scope.watch === 'function') scope.watch(() => { applyValues().catch(() => {}) })
          console.error('[boot-handmade] settings section registered')
          note('registered: namespace boot-auth')
        } catch (error) {
          fail('register failed: ' + String(error && error.message))
        }
      })
    } catch (error) {
      fail('inject failed: ' + String(error && error.message))
    }
  }).catch((error) => fail(String(error && (error.code || error.message))))
}

// ---- 谁告诉我们"屏锁了" -----------------------------------------------------
//
// 首选 Electron 的 powerMonitor：它收的就是 Windows 的会话通知，原生事件、零轮询，
// 也不需要常驻任何进程。
//
// 拿不到才考虑退路。退路是一个只读进程名的小探测器（screen-lock-watch.ps1），
// 默认**不启动**：它是个常驻 powershell，对没读过这个仓库的人来说就像有问题，
// 所以必须由 BOOT_HANDMADE_LOCKWATCH=1 明确打开。
// 两条都不通就如实记一笔，门照旧工作 —— 宁可没有自动上锁，也不能把门搞崩。
let lockWatchStarted = false
let lockWatcher = null

// 拿 Electron 的 powerMonitor。两种拿法都要试，而且**失败原因要分开记**。
//
// 为什么两种：这是 ESM 插件，`import('electron')` 在某些打包形态下会解析到 npm 的
// 空壳包（`electron/index.js` 只导出一个 exe 路径字符串），拿到的是字符串而不是
// 内置模块；`createRequire()` 走 CJS 解析，才是 Electron 内置模块的正规拿法。
//
// 为什么分开记：2026-11-15 那版的审计只写 "no powerMonitor"，把
// "import 抛错" 和 "模块拿到了但没有 powerMonitor" 混成一句话 ——
// 事后没人能从日志判断到底是哪一种。这就是规则第 11 条：别把两种失败叠成一个结论。
async function loadPowerMonitor() {
  const tried = []

  try {
    const require_ = createRequire(import.meta.url)
    const mod = require_('electron')
    tried.push('require:ok')
    const power = mod?.powerMonitor
    if (power && typeof power.on === 'function') return { power, via: 'require', tried }
    tried.push('require:no-powerMonitor(' + (mod === null ? 'null' : typeof mod) + ')')
  } catch (error) {
    tried.push('require:' + String(error && (error.code || error.message)).slice(0, 60))
  }

  try {
    const mod = await import('electron')
    tried.push('import:ok')
    const power = mod?.powerMonitor ?? mod?.default?.powerMonitor
    if (power && typeof power.on === 'function') return { power, via: 'import', tried }
    tried.push('import:no-powerMonitor')
  } catch (error) {
    tried.push('import:' + String(error && (error.code || error.message)).slice(0, 60))
  }

  return { power: null, via: null, tried }
}

async function startScreenLockWatch() {
  if (lockWatchStarted) return
  lockWatchStarted = true

  const runtime = `electron=${process.versions?.electron ?? 'none'} type=${process.type ?? 'node'} pid=${process.pid}`

  const found = await loadPowerMonitor()
  if (found.power) {
    found.power.on('lock-screen', () => screenLocked('powerMonitor'))
    found.power.on('unlock-screen', () => screenUnlocked('powerMonitor'))
    lockWatchPath = 'powerMonitor'
    audit('screen-lock-watch', `via powerMonitor (${found.via}; ${runtime})`)
    return
  }

  if (process.env.BOOT_HANDMADE_LOCKWATCH !== '1') {
    lockWatchPath = null
    audit('screen-lock-watch', `unavailable: no powerMonitor [${found.tried.join(' ')}] (${runtime}) (BOOT_HANDMADE_LOCKWATCH=1 enables the fallback)`)
    return
  }

  try {
    const script = path.join(PACKAGE_ROOT, 'screen-lock-watch.ps1')
    lockWatcher = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-ParentPid', String(process.pid),
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })

    let buffer = ''
    lockWatcher.stdout.on('data', (chunk) => {
      buffer += chunk.toString()
      let cut = buffer.indexOf('\n')
      while (cut >= 0) {
        const line = buffer.slice(0, cut).trim()
        buffer = buffer.slice(cut + 1)
        if (line === 'LOCKED') screenLocked('watcher')
        else if (line === 'UNLOCKED') screenUnlocked('watcher')
        cut = buffer.indexOf('\n')
      }
    })
    lockWatcher.on('error', (error) => {
      audit('screen-lock-watch', 'watcher failed: ' + String(error && error.message))
    })
    lockWatcher.on('exit', () => { lockWatcher = null })
    lockWatchPath = 'watcher'
    audit('screen-lock-watch', 'via watcher child')
  } catch (error) {
    lockWatchPath = null
    audit('screen-lock-watch', 'unavailable: ' + String(error && error.message))
    console.error('[boot-handmade] screen-lock watch unavailable:', error)
  }
}

export function apply(ctx) {
  if (typeof ctx?.inject !== 'function') return
  // 账号绑定要用可选的 deepseekAccount 服务：留个根上下文，拿不到就照实说拿不到。
  hostCtx = ctx
  try {
    ctx.inject(['webServer'], (scope) => {
      try {
        registerRoutes(scope)
      } catch (error) {
        console.error('[boot-handmade] routes unavailable:', error)
      }
    })
  } catch (error) {
    console.error('[boot-handmade] webServer injection failed:', error)
  }

  // 用根上下文注册，不能用 webServer 的 scope。
  try {
    registerSettingsSection(ctx)
  } catch (error) {
    console.error('[boot-handmade] settings section unavailable:', error)
  }

  // 锁屏监听。异步失败只记日志：它坏了不该影响开门。
  startScreenLockWatch().catch((error) => {
    audit('screen-lock-watch', 'start failed: ' + String(error && error.message))
  })

  // 启动时先把"这一轮用哪把锁"解析出来：老文件迁移也在这里发生，
  // 不能等到第一个请求才迁 —— 否则升级后第一次开门会用错凭据。
  ensureActiveCred().catch((error) => {
    audit('cred-resolve', 'startup resolve failed: ' + String(error && error.message))
  })
}
