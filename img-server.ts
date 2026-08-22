import { readFileSync, existsSync, mkdirSync, writeFileSync, accessSync, rmSync, constants } from "node:fs"
import { homedir } from "node:os"
import { join, resolve, isAbsolute, basename, dirname } from "node:path"
import { createServer, type Server } from "node:http"

/**
 * 本机图片预览服务（共享模块）
 *
 * 背景：用户只看到 AI 的回复文本，看不到工具输出；base64 太长 AI 不会复制。
 * 因此工具启动一个本机 HTTP 服务（127.0.0.1），把图片注册为短 URL
 * （http://127.0.0.1:端口/img/<token>，仅几十字节），工具输出指示 AI 原样
 * 复制该 Markdown 图片行到回复；桌面端 Markdown 渲染（DOMPurify 放行 http:）
 * 直接加载本地图片，用户即在对话流中看到图。无需模型支持视觉输入。
 *
 * 本模块被多个工具（generate-image、show-image 等）import 复用：
 * 同进程加载 + Node 模块缓存 ⇒ 服务单例天然共享，token 注册表互通。
 * 注意：本文件必须放在 tools/ 目录之外（如 ~/.config/opencode/lib/），
 * 否则会被 opencode 当作独立工具注册而报错。
 */

/* ================= 本机图片预览服务 ================= */

const imgTokens = new Map<string, string>() // token -> 图片文件绝对路径
let imgServer: Server | null = null
let imgServerPort = 0
let starting: Promise<number> | null = null // ensureImgServer 并发互斥

/** 注册表持久化文件：重启 opencode 后恢复历史 token → 文件映射，历史图片 URL 重新可用 */
const REGISTRY_FILE = join(homedir(), "Pictures", "opencode-gen", ".img-registry.json")

interface RegistryEntry {
  token: string
  file: string
}

/** 把当前 token 注册表写入磁盘（同步写，Node 单线程无竞争） */
function saveRegistry(): void {
  try {
    const entries: RegistryEntry[] = [...imgTokens.entries()].map(([token, file]) => ({ token, file }))
    const dir = dirname(REGISTRY_FILE)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(REGISTRY_FILE, JSON.stringify({ version: 1, entries }, null, 2))
  } catch {
    /* 持久化失败不影响主流程 */
  }
}

/** 从磁盘恢复注册表：仅保留文件仍存在的条目；文件缺失/损坏时静默返回空 */
function loadRegistry(): void {
  try {
    if (!existsSync(REGISTRY_FILE)) return
    const raw = readFileSync(REGISTRY_FILE, "utf-8")
    const data = JSON.parse(raw) as { version?: number; entries?: RegistryEntry[] }
    if (!Array.isArray(data.entries)) return
    for (const entry of data.entries) {
      if (typeof entry?.token === "string" && typeof entry?.file === "string" && existsSync(entry.file)) {
        imgTokens.set(entry.token, entry.file)
      }
    }
  } catch {
    /* 恢复失败静默，等价于空注册表 */
  }
}

/** 图片扩展名 → MIME 类型（服务响应与下载保存共用） */
const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  avif: "image/avif",
  ico: "image/x-icon",
}

/** 从文件路径推断 MIME；无法识别时回退 image/jpeg */
export function mimeForFile(file: string): string {
  const ext = basename(file).split(".").pop()?.toLowerCase() ?? ""
  return MIME_BY_EXT[ext] ?? "image/jpeg"
}

function listen(server: Server, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onOk = () => {
      server.removeListener("error", onErr)
      resolve(true)
    }
    const onErr = () => {
      server.removeListener("listening", onOk)
      resolve(false)
    }
    server.once("listening", onOk)
    server.once("error", onErr)
    server.listen(port, "127.0.0.1")
  })
}

/** 启动/复用本机图片服务，返回端口；失败返回 0（并发调用共享同一启动过程） */
export async function ensureImgServer(): Promise<number> {
  if (imgServer && imgServerPort) return imgServerPort
  if (starting) return starting
  starting = (async () => {
    try {
      imgServer = createServer((req, res) => {
        try {
          const url = new URL(req.url ?? "/", "http://127.0.0.1")
          const m = /^\/img\/([A-Za-z0-9_-]+)$/.exec(url.pathname)
          const token = m?.[1]
          const file = token ? imgTokens.get(token) : undefined
          if (!file || !existsSync(file)) {
            res.writeHead(404, { "Content-Type": "text/plain" })
            res.end("not found")
            return
          }
          const buf = readFileSync(file)
          res.writeHead(200, {
            "Content-Type": mimeForFile(file),
            "Cache-Control": "no-store",
          })
          res.end(buf)
        } catch {
          res.writeHead(500, { "Content-Type": "text/plain" })
          res.end("error")
        }
      })
      for (let port = 18923; port <= 18943; port++) {
        if (await listen(imgServer, port)) {
          imgServerPort = port
          return port
        }
      }
      imgServer.close()
      imgServer = null
      return 0
    } catch {
      imgServer = null
      return 0
    } finally {
      starting = null
    }
  })()
  return starting
}

/** 模块加载时自动恢复：拉起服务 + 恢复历史注册表（opencode 启动即 import 本模块） */
void (async () => {
  try {
    loadRegistry()
    await ensureImgServer()
  } catch {
    /* 静默，不影响主流程 */
  }
})()

/** 注册图片文件，返回本机可访问的短 URL；失败返回 undefined */
export async function registerImage(file: string): Promise<string | undefined> {
  const port = await ensureImgServer()
  if (!port) return undefined
  const token = Math.random().toString(36).slice(2, 10)
  imgTokens.set(token, file)
  saveRegistry() // 持久化，重启后历史 URL 可恢复
  return `http://127.0.0.1:${port}/img/${token}`
}

/* ================= 远程图片下载 ================= */

/** 下载远程图片到本地，返回保存路径；失败抛错 */
export async function downloadImage(
  url: string,
  outDir: string,
  signal?: AbortSignal,
): Promise<string> {
  const resp = await fetch(url, { signal })
  if (!resp.ok) throw new Error(`下载图片失败: HTTP ${resp.status}`)
  const buf = new Uint8Array(await resp.arrayBuffer())
  const contentType = (resp.headers.get("content-type") ?? "").toLowerCase()
  const ext = contentType.includes("png")
    ? "png"
    : contentType.includes("webp")
      ? "webp"
      : contentType.includes("gif")
        ? "gif"
        : contentType.includes("svg")
          ? "svg"
          : contentType.includes("bmp")
            ? "bmp"
            : "jpeg"
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
  const file = join(outDir, `dl_${stamp}_${Math.random().toString(36).slice(2, 6)}.${ext}`)
  writeFileSync(file, buf)
  return file
}

/** 解析保存目录：优先用户指定 → 会话目录（须可写）→ 用户主目录（兜底） */
export function resolveOutDir(
  requested: string | undefined,
  sessionDir: string,
): { dir: string; fallback: boolean } {
  const candidates: string[] = []
  if (requested) candidates.push(resolve(requested))
  candidates.push(sessionDir)
  candidates.push(join(homedir(), "Pictures", "opencode-gen"))
  for (const dir of candidates) {
    if (isWritableDir(dir)) return { dir, fallback: dir !== (requested ? resolve(requested) : sessionDir) }
  }
  // 全部不可写时最后尝试创建用户目录
  const last = join(homedir(), "Pictures", "opencode-gen")
  try {
    mkdirSync(last, { recursive: true })
    return { dir: last, fallback: true }
  } catch {
    throw new Error(`所有候选保存目录均不可写: ${candidates.join(", ")}`)
  }
}

/** 目录是否可写：实际写入探测（Windows 上 accessSync 的 W_OK 对根目录不可靠） */
function isWritableDir(dir: string): boolean {
  try {
    if (!existsSync(dir)) {
      // 目录不存在：向上找最近的已存在父目录测写权限
      let parent = dirname(dir)
      while (parent && !existsSync(parent)) parent = dirname(parent)
      accessSync(parent, constants.W_OK)
      return true
    }
    const probe = join(dir, `.write_probe_${process.pid}_${Date.now()}`)
    writeFileSync(probe, "ok")
    try {
      accessSync(probe, constants.W_OK)
    } finally {
      try {
        rmSync(probe, { force: true })
      } catch {
        /* 忽略清理失败 */
      }
    }
    return true
  } catch {
    return false
  }
}

/** 本地图片路径 → base64 data URL（图生图输入等场景） */
export function toDataUrl(imagePath: string): string {
  const abs = isAbsolute(imagePath) ? imagePath : resolve(imagePath)
  if (!existsSync(abs)) throw new Error(`参考图片不存在: ${abs}`)
  const buf = readFileSync(abs)
  const ext = basename(abs).split(".").pop()?.toLowerCase() ?? "png"
  const mime = ext === "jpg" ? "jpeg" : ext
  return `data:image/${mime};base64,${buf.toString("base64")}`
}

/* ================= 统一输出模板 ================= */

export interface ImageOutputItem {
  /** 图片文件绝对路径 */
  path: string
  /** 本机短 URL（可能为空 = 服务启动失败） */
  url?: string
  /** 图片标签，如 "生成图 1"、"示意图"；默认 "图片" */
  label?: string
}

/**
 * 生成统一的工具输出文本：
 * 1) 指示 AI 原样复制 Markdown 图片行到回复（用户才能看到图）
 * 2) 附图片说明信息（无需复制）
 */
export function makeImageOutput(items: ImageOutputItem[], infoLines: string[] = []): string {
  const lines: string[] = []
  lines.push(
    "请在你的回复正文中原样输出以下 Markdown 图片行（整行原样复制，不要省略、不要改写、不要用链接代替），用户才能在对话中看到图片：",
  )
  items.forEach((item) => {
    const label = item.label ?? "图片"
    if (item.url) {
      lines.push(`![${label}](${item.url})`)
    } else {
      lines.push(`- ${label}（本机预览服务启动失败，请打开文件查看）: ${item.path}`)
    }
  })
  lines.push("--- 以下为图片说明信息，无需复制到回复 ---")
  items.forEach((item) => {
    const label = item.label ?? "图片"
    lines.push(`- ${label}原图: ${item.path}`)
  })
  if (infoLines.length) lines.push("", ...infoLines)
  return lines.join("\n")
}
