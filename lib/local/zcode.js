#!/usr/bin/env node
/**
 * 本机 ZCode 客户端登录态读取
 * ZCode 把登录态写在 ~/.zcode/v2/credentials.json,zcodejwttoken 字段可能是:
 *   明文、enc:v1:<iv>.<tag>.<data>(3.17 及更早,密钥由本机用户信息派生)
 *   enc:v2:<os|env>:<hash>:<iv>.<tag>.<data>(3.18+,os 表示密钥在系统钥匙串)
 * 只读取会话 token,不读也不使用 GLM Coding Plan 的 api key
 */
'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

// 系统钥匙串里条目名固定为这个名字,ZCode 自己的 VS Code 扩展也这样读
const KEYRING_SERVICE = 'ZCode Credential Encryption'
// 钥匙串密码是 32 字节的 base64url(43 字符)
const KEYRING_PASSWORD = /^[A-Za-z0-9_-]{43}$/
// enc:v2:<os|env>:<sha256(key) 前 24 位>:<iv>.<tag>.<data>
const V2_FORMAT = /^enc:v2:(os|env):([a-f0-9]{24}):([A-Za-z0-9_.-]+)$/
const JWT_FIELD = 'zcodejwttoken'

/**
 * 构造带 HTTP 状态码的错误,便于路由层统一返回 400
 * @param {string} message
 * @returns {Error}
 */
function badRequest(message) {
  const e = new Error(message)
  e.status = 400
  return e
}

/**
 * 读 JSON 文件,不存在或损坏都返回 null
 * @param {string} file
 * @returns {object|null}
 */
function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** ZCode 的固定配置目录(设定迁移路径的 setting.json 一直在这里) */
function settingDir() {
  return path.join(os.homedir(), '.zcode', 'v2')
}

/**
 * 实际数据目录:ZCode 允许把数据迁到别的盘,迁移后 setting.json 里记 dataBaseDir
 * @returns {string}
 */
function dataDir() {
  const setting = readJsonFile(path.join(settingDir(), 'setting.json'))
  const moved = typeof setting?.dataBaseDir === 'string' ? setting.dataBaseDir.trim() : ''
  return path.isAbsolute(moved) ? path.join(moved, '.zcode', 'v2') : settingDir()
}

/** 本机用户名(ZCode 派生 v1 密钥时会去掉 DOMAIN\ 前缀) */
function userName() {
  try {
    const name = os.userInfo().username
    return name.slice(name.lastIndexOf('\\') + 1)
  } catch {
    return ''
  }
}

/**
 * enc:v1 的密钥:由平台、家目录、用户名派生
 * @returns {Buffer} 32 字节 AES 密钥
 */
function deriveV1Key() {
  const seed = `zcode-credential-fallback:${process.platform}:${os.homedir()}:${userName()}`
  return crypto.createHash('sha256').update(seed).digest()
}

/**
 * enc:v2:env 的密钥:来自环境变量或密钥文件,统一 sha256
 * @returns {Buffer|null}
 */
function envKey() {
  const forced = String(process.env.ZCODE_CREDENTIAL_SECRET || '').trim()
  const file = String(process.env.ZCODE_CREDENTIAL_SECRET_FILE || '').trim()
    || path.join(settingDir(), 'credential-secret')
  let secret = forced
  if (!secret) {
    try {
      secret = fs.readFileSync(file, 'utf8').trim()
    } catch {
      secret = ''
    }
  }
  return secret ? crypto.createHash('sha256').update(secret).digest() : null
}

// 读 Windows 凭据管理器条目的 PowerShell:通过 CredReadW 取 blob 并以 base64 输出,
// 系统托管的读取不会弹授权框;-EncodedCommand 避免 P/Invoke 源码被 shell 引号干扰
const WIN_CRED_PS = `
$ErrorActionPreference = 'Stop'
$t = '__TARGET__'
$src = @'
using System;
using System.Runtime.InteropServices;
public class ZCodeCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredReadW(string target, int type, int flags, out IntPtr credPtr);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
  public static string Read(string target) {
    IntPtr ptr;
    if (!CredReadW(target, 1, 0, out ptr)) return "ERR:" + Marshal.GetLastWin32Error();
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (c.CredentialBlobSize <= 0) return "EMPTY";
      var bytes = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, bytes, 0, bytes.Length);
      return Convert.ToBase64String(bytes);
    } finally { CredFree(ptr); }
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[ZCodeCred]::Read($t)
`

/**
 * 读 Windows 凭据管理器里的 ZCode 密钥
 * @param {string} target 条目名,格式为 `<sha256(credentials.json 绝对路径)>.ZCode Credential Encryption`
 * @returns {string} 密钥原文,取不到返回空串
 */
function winCredKey(target) {
  if (process.platform !== 'win32') return ''
  try {
    const script = WIN_CRED_PS.replace('__TARGET__', target.replace(/'/g, "''"))
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const blob = Buffer.from(out, 'base64')
    for (const enc of ['utf16le', 'utf8']) {
      const text = blob.toString(enc).replace(/\0+$/, '')
      if (KEYRING_PASSWORD.test(text)) return text
    }
  } catch {
    // 没装 ZCode、条目不存在或系统拒绝读取时返回空,交给调用方提示手动填写
  }
  return ''
}

/**
 * enc:v2:os 的密钥:钥匙串条目的 account 是 credentials.json 绝对路径的 sha256
 * @param {string} hash 密文里记录的 sha256(key) 前 24 位
 * @param {string} credentialsFile
 * @returns {Buffer|null} 校验通过才返回,避免拿错密钥
 */
function osKey(hash, credentialsFile) {
  const account = crypto.createHash('sha256').update(credentialsFile).digest('hex')
  const text = winCredKey(`${account}.${KEYRING_SERVICE}`)
  if (!text) return null
  const key = Buffer.from(text, 'base64url')
  if (key.length !== 32) return null
  if (crypto.createHash('sha256').update(key).digest('hex').slice(0, 24) !== hash) return null
  return key
}

/**
 * AES-256-GCM 解密,失败返回 null
 * @param {string} payload `<iv>.<tag>.<data>`(base64url)
 * @param {Buffer} key
 * @returns {string|null}
 */
function decryptAes(payload, key) {
  const parts = payload.split('.')
  if (parts.length !== 3) return null
  try {
    const [iv, tag, data] = parts.map((p) => Buffer.from(p.replace(/=+$/, ''), 'base64url'))
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

/**
 * 解密 credentials.json 里的一个字段值
 * @param {string} value 明文字段直接返回
 * @param {{credentialsFile: string}} ctx
 * @returns {string|null}
 */
function decryptValue(value, ctx) {
  if (typeof value !== 'string') return null
  if (!value.startsWith('enc:')) return value

  const v2 = V2_FORMAT.exec(value)
  if (v2) {
    const [, source, hash, payload] = v2
    const key = source === 'os' ? osKey(hash, ctx.credentialsFile) : envKey()
    if (!key) return null
    if (crypto.createHash('sha256').update(key).digest('hex').slice(0, 24) !== hash) return null
    return decryptAes(payload, key)
  }
  if (value.startsWith('enc:v1:')) return decryptAes(value.slice(7), deriveV1Key())
  return null
}

/**
 * 读取本机 ZCode 客户端的会话 token
 * @param {{dir?: string}} [options] dir 可指定数据目录(测试用)
 * @returns {{sessionToken: string}}
 */
function readLocalZcodeCredential(options = {}) {
  const file = options.dir
    ? path.join(options.dir, 'credentials.json')
    : path.join(dataDir(), 'credentials.json')

  const store = readJsonFile(file)
  if (!store || typeof store !== 'object') {
    throw badRequest('未找到 ZCode 登录数据,请先在本机 ZCode 客户端登录')
  }

  const raw = decryptValue(store[JWT_FIELD], { credentialsFile: file })
  // 客户端写的是 `Bearer xxx`,适配器自己会拼前缀,这里剥掉
  const token = String(raw || '').trim().replace(/^Bearer\s+/i, '')
  if (!token) {
    throw badRequest('未能解开 ZCode 登录态(新版客户端用系统钥匙串加密),请手动粘贴会话 token')
  }
  return { sessionToken: token }
}

module.exports = {
  readLocalZcodeCredential,
  // 导出纯函数便于单元测试,不参与对外接口
  decryptValue,
  deriveV1Key,
}
