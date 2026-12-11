#!/usr/bin/env node
/**
 * 把 Obsidian 笔记库转成 Hexo 页面，落到 source/notes/
 *
 * 用法: node scripts/import-notes.cjs [笔记仓库目录]
 * 默认读 notes-src（CI 里 checkout 的位置），输出 source/notes/。
 *
 * 做的事：
 *   - [[双链]]  ->  /Mine/notes/<路径>/ 的站内链接（认不出就退化成纯文字）
 *   - ![[图]]   ->  复制图片到同目录，正文换成 ![](图名)
 *   - frontmatter 补成 Hexo 页面要的 title/date/layout
 */
const fs = require("node:fs")
const { execFileSync } = require("node:child_process")
const path = require("node:path")
const yaml = require("js-yaml")

const SRC = path.resolve(process.argv[2] || "notes-src")
const DEST = path.resolve("source/notes")
const URL_PREFIX = "/Mine/notes/"
const SKIP_DIRS = new Set([".git", ".github", ".obsidian", ".dsh", "quartz", "node_modules", ".trash"])
const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".") {
      if (SKIP_DIRS.has(entry.name)) continue
    }
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

function toPosix(p) {
  return p.split(path.sep).join("/")
}

const files = walk(SRC)
const notes = files.filter((f) => f.endsWith(".md"))
const images = files.filter((f) => IMAGE_RE.test(f))

// 路径表 / 文件名表，供双链解析
const byPath = new Map()
const byName = new Map()
for (const file of notes) {
  const rel = toPosix(path.relative(SRC, file)).replace(/\.md$/, "")
  byPath.set(rel, rel)
  byPath.set(rel.toLowerCase(), rel)
  const name = path.basename(rel)
  if (!byName.has(name)) byName.set(name, [])
  byName.get(name).push(rel)
}

const imageByName = new Map()
for (const file of images) {
  const name = path.basename(file)
  if (!imageByName.has(name)) imageByName.set(name, [])
  imageByName.get(name).push(file)
}

function resolveNote(target) {
  const clean = target.split("#")[0].trim()
  if (!clean) return null
  if (byPath.has(clean)) return byPath.get(clean)
  if (byPath.has(clean.toLowerCase())) return byPath.get(clean.toLowerCase())
  const hit = byName.get(path.basename(clean))
  if (hit && hit.length > 0) return hit[0]
  return null
}

function encodePath(rel) {
  return rel
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/")
}

function noteUrl(rel) {
  return URL_PREFIX + encodePath(rel) + "/"
}

function copyImage(sourceFile, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  const name = path.basename(sourceFile)
  const dest = path.join(destDir, name)
  if (!fs.existsSync(dest)) fs.copyFileSync(sourceFile, dest)
  return name
}

function convert(body, noteDir, outDir) {
  // 1) 图片嵌入 ![[xxx.png]] / ![[xxx.png|300]]
  body = body.replace(/!\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (_m, target, size) => {
    const t = target.trim()
    if (!IMAGE_RE.test(t)) {
      // 嵌的是笔记：退化成链接
      const rel = resolveNote(t)
      return rel ? `[${path.basename(t)}](${noteUrl(rel)})` : path.basename(t)
    }
    const candidates = imageByName.get(path.basename(t)) || []
    const local = path.resolve(noteDir, t)
    const sourceFile = fs.existsSync(local) ? local : candidates[0]
    if (!sourceFile) return `![](${encodeURI(t)})`
    const name = copyImage(sourceFile, outDir)
    return `![](${encodeURI(name)})`
  })

  // 2) 普通双链 [[目标|别名]]
  body = body.replace(/(?<!!)\[\[([^\]|]+?)(?:\|([^\]]*))?\]\]/g, (_m, target, alias) => {
    const t = target.trim()
    if (t.startsWith("#")) return alias || t
    const rel = resolveNote(t)
    const text = (alias && alias.trim()) || path.basename(t.replace(/#.*$/, ""))
    if (!rel) return text
    return `[${text}](${noteUrl(rel)})`
  })

  return body
}

// Hexo 会把 {{ }} 和 {% %} 当模板标签，逐处转义成字面量
function escapeTags(body) {
  return body
    .replace(/\{%/g, "{% raw %}{%{% endraw %}")
    .replace(/\{\{/g, "{% raw %}{{{% endraw %}")
}

function parseFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!m) return { data: {}, body: raw }
  let data = {}
  try {
    data = yaml.load(m[1]) || {}
  } catch {
    data = {}
  }
  return { data, body: raw.slice(m[0].length) }
}

let isGitRepo = null
function gitDate(file) {
  if (isGitRepo === null) {
    try {
      execFileSync("git", ["-C", SRC, "rev-parse"], { stdio: "ignore" })
      isGitRepo = true
    } catch {
      isGitRepo = false
    }
  }
  if (!isGitRepo) return null
  try {
    const rel = path.relative(SRC, file)
    const out = execFileSync("git", ["-C", SRC, "log", "-1", "--format=%cI", "--", rel], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    return out ? new Date(out) : null
  } catch {
    return null
  }
}

function formatDate(value, fallbackFile) {
  const fromGit = !value ? gitDate(fallbackFile) : null
  const d = value ? new Date(String(value).replace(" ", "T")) : fromGit || fs.statSync(fallbackFile).mtime
  if (Number.isNaN(d.getTime())) return new Date(fs.statSync(fallbackFile).mtime).toISOString().slice(0, 19).replace("T", " ")
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

fs.rmSync(DEST, { recursive: true, force: true })

let written = 0
let copied = 0
for (const file of notes) {
  const rel = toPosix(path.relative(SRC, file)).replace(/\.md$/, "")
  // 根目录的 index.md 就是 /notes/ 首页，别放到 notes/index/index.md
  const outDir = rel === "index" ? DEST : path.join(DEST, rel)
  const outFile = rel === "index" ? path.join(DEST, "index.md") : path.join(outDir, "index.md")
  const raw = fs.readFileSync(file, "utf8")
  const { data, body } = parseFrontmatter(raw)
  const title = (data.title && String(data.title).trim()) || path.basename(rel)
  const converted = escapeTags(convert(body, path.dirname(file), outDir))
  const before = new Set(fs.existsSync(outDir) ? fs.readdirSync(outDir) : [])
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(
    outFile,
    [
      "---",
      yaml.dump(
        {
          title,
          date: formatDate(data.date || data.created, file),
          layout: "page",
          toc: true,
          comments: true,
        },
        { lineWidth: -1 },
      ).trimEnd(),
      "---",
      "",
      converted,
    ].join("\n"),
  )
  const after = fs.existsSync(outDir) ? fs.readdirSync(outDir) : []
  copied += after.filter((n) => !before.has(n)).length
  written += 1
}

console.log(`导入 ${written} 篇笔记，复制 ${copied} 个图片`)
