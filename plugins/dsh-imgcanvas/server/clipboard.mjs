/**
 * clipboard.mjs — 把图片 / 文字写进「系统剪贴板」。
 *
 * 为什么需要它：DSH 右侧栏是 Electron 里的 iframe，浏览器侧
 * navigator.clipboard.write 可能被权限策略拒；就算 execCommand('copy')
 * 选中一个 <img> 也只塞进 HTML 片段，粘贴到微信 / PS / 画图时是空的。
 * Node 进程跟 DSH 在同一台机器上，写系统剪贴板不受浏览器权限限制，
 * 而且写进去的是真正的位图（CF_BITMAP），任何应用都能粘。
 *
 * 只接受「插件 assets 目录内的相对路径」，不接受任意绝对路径 / URL，
 * 避免变成任意文件读取或远程下载器。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const IS_WIN = process.platform === 'win32'

/** 把 dataURL 落成系统临时目录里的 PNG，返回绝对路径（调用方负责删）。 */
function dataUrlToTempFile(dataUrl) {
  const m = /^data:image\/(png|jpe?g|webp|gif|bmp);base64,([A-Za-z0-9+/=]+)$/i.exec(String(dataUrl || '').trim())
  if (!m) return null
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()
  const buf = Buffer.from(m[2], 'base64')
  if (buf.length > 20 * 1024 * 1024) return null
  const abs = path.join(os.tmpdir(), `dsh-imgcanvas-clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`)
  fs.writeFileSync(abs, buf)
  return abs
}

/** 把相对路径限制在 assetsRoot 内，防目录穿越。 */
export function resolveAsset(assetsRoot, relPath) {
  const root = path.resolve(assetsRoot)
  const abs = path.resolve(root, String(relPath || ''))
  if (abs !== root && !abs.startsWith(root + path.sep)) return null
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null
  return abs
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const { input, ...spawnOpts } = opts
    const p = spawn(cmd, args, { windowsHide: true, ...spawnOpts })
    let out = '', err = ''
    p.stdout?.on('data', (d) => { out += String(d) })
    p.stderr?.on('data', (d) => { err += String(d) })
    if (input != null && p.stdin) {
      p.stdin.on('error', () => { /* 子进程提前退出时忽略 EPIPE */ })
      p.stdin.end(input)
    }
    p.on('error', reject)
    p.on('close', (code) => {
      if (code === 0) resolve(out.trim())
      else reject(new Error((err || out || `exit ${code}`).trim().slice(0, 300)))
    })
  })
}

/** PowerShell 单引号转义：把 ' 换成 '' */
function psQuote(s) {
  return String(s).replace(/'/g, "''")
}

/**
 * 写图片：Windows 用 PowerShell STA + System.Windows.Forms.Clipboard.SetImage。
 * 必须用 -STA，否则 Clipboard 会抛「当前线程必须为STA」。
 */
async function setImageWindows(abs) {
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    `$img = [System.Drawing.Image]::FromFile('${psQuote(abs)}')`,
    '[System.Windows.Forms.Clipboard]::SetImage($img)',
    '$img.Dispose()',
    "Write-Output 'OK'",
  ].join('; ')
  const out = await run('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', ps])
  return out === 'OK'
}

async function setImageMac(abs) {
  // osascript 把图片作为 «class PNGf» 塞进剪贴板
  const script = `set the clipboard to (read (POSIX file "${abs.replace(/"/g, '\\"')}") as «class PNGf»)`
  await run('osascript', ['-e', script])
  return true
}

async function setImageLinux(abs) {
  // 优先 xclip（selection=clipboard，target=image/png）
  try {
    await run('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-i', abs])
    return true
  } catch {
    return false
  }
}

/** 写纯文字（浏览器 writeText 失败时兜底） */
async function setTextWindows(text) {
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    `[System.Windows.Forms.Clipboard]::SetText('${psQuote(text)}')`,
    "Write-Output 'OK'",
  ].join('; ')
  const out = await run('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', ps])
  return out === 'OK'
}

async function setTextMac(text) {
  await run('pbcopy', [], { input: text })
  return true
}

async function setTextLinux(text) {
  await run('xclip', ['-selection', 'clipboard'], { input: text })
  return true
}

/**
 * @param {{assetsRoot:string}} options
 * @param {{kind:'image'|'text', path?:string, text?:string}} payload
 */
export function createClipboard({ assetsRoot }) {
  return {
    async set(payload = {}) {
      const kind = payload.kind === 'text' ? 'text' : 'image'
      if (kind === 'image') {
        // 两种来源：assets 目录内相对路径，或页面压缩后传来的 dataURL（画布卡片走这条）
        let abs = null, temp = false
        if (payload.dataUrl) {
          abs = dataUrlToTempFile(payload.dataUrl)
          temp = true
          if (!abs) return { ok: false, error: '图片数据非法或超过 20MB' }
        } else {
          abs = resolveAsset(assetsRoot, payload.path)
          if (!abs) return { ok: false, error: '素材不存在或路径非法' }
        }
        try {
          if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(abs)) {
            return { ok: false, error: '只支持图片文件' }
          }
          const ok = IS_WIN ? await setImageWindows(abs)
            : process.platform === 'darwin' ? await setImageMac(abs)
              : await setImageLinux(abs)
          return ok ? { ok: true, kind: 'image' } : { ok: false, error: '系统不支持写图片剪贴板' }
        } catch (e) {
          return { ok: false, error: String(e?.message || e).slice(0, 200) }
        } finally {
          if (temp) { try { fs.unlinkSync(abs) } catch { /* 忽略 */ } }
        }
      }
      const text = String(payload.text ?? '')
      if (!text) return { ok: false, error: '文字为空' }
      try {
        const ok = IS_WIN ? await setTextWindows(text)
          : process.platform === 'darwin' ? await setTextMac(text)
            : await setTextLinux(text)
        return ok ? { ok: true, kind: 'text' } : { ok: false, error: '系统不支持写文字剪贴板' }
      } catch (e) {
        return { ok: false, error: String(e?.message || e).slice(0, 200) }
      }
    },
  }
}

export default createClipboard
