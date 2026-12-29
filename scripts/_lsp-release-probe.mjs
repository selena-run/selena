// 一次性侦察:A 档那 10 条的 release 里到底有哪些产物、多大、有没有现成的 sha256。
//
// 为什么要先跑这个再写生成器:生成器的代价取决于**有多少条必须靠下载来算校验和**。
// 带 `.sha256` / `SHA256SUMS` / `index.json` 的那几条是零流量的;剩下的要真把包拖下来
// 流式哈希。不先量就开写,等于闭着眼睛决定要不要拖一两个 GB。
//
// 输出一份 JSON 到 stdout,别的脚本/我自己读。
//
// 用法:node scripts/_lsp-release-probe.mjs

const REPOS = [
  ['clangd', 'clangd/clangd'],
  ['lua', 'LuaLS/lua-language-server'],
  ['zls', 'zigtools/zls'],
  ['clojure', 'clojure-lsp/clojure-lsp'],
  ['texlab', 'latex-lsp/texlab'],
  ['taplo', 'tamasfe/taplo'],
  ['gleam', 'gleam-lang/gleam'],
  ['nim', 'nim-lang/langserver'],
  ['serve-d', 'Pure-D/serve-d']
]

const CHECKSUM_RE = /(sha256|sha256sums|checksums)/i

async function gh(path) {
  const headers = { 'user-agent': 'selena-lsp-probe', accept: 'application/vnd.github+json' }
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  const res = await fetch(`https://api.github.com${path}`, { headers })
  if (!res.ok) return { error: `${res.status} ${res.statusText}` }
  return res.json()
}

const out = {}

for (const [id, repo] of REPOS) {
  const rel = await gh(`/repos/${repo}/releases/latest`)
  if (rel.error) {
    out[id] = { repo, error: rel.error }
    continue
  }
  const assets = (rel.assets ?? []).map((a) => ({
    name: a.name,
    size: a.size,
    url: a.browser_download_url
  }))
  out[id] = {
    repo,
    tag: rel.tag_name,
    published: rel.published_at,
    checksumAssets: assets.filter((a) => CHECKSUM_RE.test(a.name)).map((a) => a.name),
    assets: assets.map((a) => `${a.name}  ${(a.size / 1048576).toFixed(1)}MB`)
  }
}

// terraform-ls 不走 GitHub release,走 HashiCorp 自己的 index.json —— 那份里**自带 sha256**。
try {
  const idx = await fetch('https://releases.hashicorp.com/terraform-ls/index.json').then((r) => r.json())
  const versions = Object.keys(idx.versions).filter((v) => !/-(alpha|beta|rc)/.test(v))
  versions.sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  )
  const latest = versions[versions.length - 1]
  const v = idx.versions[latest]
  out['terraform-ls'] = {
    repo: 'releases.hashicorp.com/terraform-ls',
    tag: latest,
    checksumAssets: ['index.json 自带 shasum 字段'],
    assets: v.builds
      .filter((b) => ['darwin', 'linux'].includes(b.os) && ['amd64', 'arm64'].includes(b.arch))
      .map((b) => `${b.filename}  os=${b.os} arch=${b.arch}`)
  }
} catch (e) {
  out['terraform-ls'] = { error: String(e) }
}

process.stdout.write(JSON.stringify(out, null, 2) + '\n')
