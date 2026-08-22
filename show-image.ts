import { tool } from "@opencode-ai/plugin"
import { existsSync } from "node:fs"
import { resolve, isAbsolute } from "node:path"
import { registerImage, makeImageOutput, downloadImage, resolveOutDir } from "./img-server.ts"

/**
 * 通用图片展示工具
 *
 * 把任意本地图片（或远程 URL 图片）注册到本机预览服务，输出短 URL，
 * 指示 AI 原样复制 Markdown 图片行到回复，用户即可在对话流中看到图片。
 *
 * 与 generate-image 共享同一本机服务（见 ../lib/img-server.ts）。
 * 使用场景：展示项目截图、下载的图片、代码生成的图等任何图片。
 */

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico"])

function isUrl(s: string): boolean {
  return /^https?:\/\//i.test(s)
}

export default tool({
  description:
    "在对话中展示一张图片给用户看（不生成图片，只展示已有图片）。输入本地图片路径或远程图片 URL，工具会注册本机预览短 URL，AI 需把输出的 Markdown 图片行原样复制到回复正文，用户即可在对话流中看到图片。用于展示项目截图、下载的图片、代码生成的图等。",
  args: {
    path: tool.schema
      .string()
      .optional()
      .describe("本地图片路径（绝对路径，或相对当前会话目录的路径）。与 url 至少提供一个"),
    url: tool.schema
      .string()
      .optional()
      .describe("远程图片 URL（http/https），将下载到本地后展示。与 path 至少提供一个"),
    caption: tool.schema
      .string()
      .optional()
      .describe("图片标签/图注，如“示意图”“项目截图”，将作为 Markdown 图片的 alt 文本"),
    output_dir: tool.schema
      .string()
      .optional()
      .describe("URL 图片的下载保存目录，默认当前工作目录（不可写时自动回退）"),
  },
  async execute(args, context) {
    if (!args.path && !args.url) {
      throw new Error("path 和 url 至少提供一个")
    }

    let file: string
    let downloaded = false
    if (args.path) {
      file = isAbsolute(args.path) ? args.path : resolve(context.directory, args.path)
      if (!existsSync(file)) {
        throw new Error(`图片文件不存在: ${file}`)
      }
    } else {
      const { dir } = resolveOutDir(args.output_dir, context.directory)
      file = await downloadImage(args.url!, dir, context.abort)
      downloaded = true
    }

    const ext = file.split(".").pop()?.toLowerCase() ?? ""
    if (!IMAGE_EXT.has(ext)) {
      throw new Error(`不支持的文件类型: .${ext}（支持 png/jpg/jpeg/gif/webp/svg/bmp/avif/ico）`)
    }

    const url = await registerImage(file)
    const label = args.caption ?? "图片"
    const infoLines: string[] = []
    if (downloaded) infoLines.push(`来源: ${args.url}`)

    return {
      title: "图片已就绪",
      output: makeImageOutput([{ path: file, url, label }], infoLines),
      metadata: { file, url },
    }
  },
})
