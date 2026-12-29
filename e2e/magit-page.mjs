// magit 那几支探针共用的一套:起应用 + 造仓库 + 按键 + 读画面。不是探针,别登记进 probes.mjs。
//
// 仓库用的是**和真 magit 对照时同一份夹具**(scripts/magit-oracle/fixture.sh):合并提交、
// 上游领先一条、stash、暂存 / 未暂存 / 未跟踪、改名、删除、二进制、改权限,一样不缺。
// 命令落到 git 上对不对由 src/main/magit/*.test.ts 逐条对过真 magit;探针只管那边够不着的:
// 真键盘事件、真 IPC、焦点、浮层、虚拟滚动。

import { execFileSync } from 'child_process'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { check, launchApp, api, sleep, until, clickPanelToggle, panelOpen } from './harness.mjs'
import { defaultSeed, gitProject } from './seeds.mjs'
import { trackTemp } from './cleanup.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
/** 造好夹具仓库,回一份指着它的项目登记。 */
export function magitRepo() {
  const fx = join(trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-magit-'))), 'fx')
  execFileSync('bash', [join(ROOT, 'scripts/magit-oracle/fixture.sh'), fx], { stdio: 'pipe' })
  const dir = join(fx, 'r')
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trimEnd()
  git('config', 'user.name', 'Tester')
  git('config', 'user.email', 't@example.com')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'protocol.file.allow', 'always')
  const G = gitProject()
  return { dir, git, registry: JSON.parse(JSON.stringify(G.registry).replaceAll(G.dir, dir)) }
}

/** 起应用,停在「项目开着、什么面板都没点」的样子。 */
export async function launch(R, opts = {}) {
  const M = await launchApp({
    ...opts,
    seed: { ...defaultSeed(), 'projects.json': R.registry, 'selena-state.json': { version: 1, tabs: [], activeTabId: null } }
  })
  await api(M.page, () => localStorage.setItem('selena.openProjects', JSON.stringify(['pG'])))
  await M.page.reload()
  await M.page.waitForSelector('.titlebar__butler-btn', { timeout: 15_000 })
  return M
}

/** 走鼠标那条路打开 magit:右侧面板 → 代码 → 代码库管理 → ⌨。 */
export async function openByMouse(page) {
  if (!(await panelOpen(page, 'right'))) await clickPanelToggle(page, '展开预览')
  await page.locator('.tab--code').first().click()
  await page.locator('.editor__treemode-btn[title^="代码库管理"]').click()
  await page.waitForSelector('.gitpanel__magit', { timeout: 20_000 })
  await page.locator('.gitpanel__magit').click()
  await page.waitForSelector('.mg-row', { timeout: 20_000 })
  await sleep(300)
}

const NAMED = { RET: 'Enter', TAB: 'Tab', SPC: 'Space', DEL: 'Backspace', ESC: 'Escape', DOWN: 'ArrowDown', UP: 'ArrowUp', '<': 'Shift+Comma', '>': 'Shift+Period' }

export function driver(page) {
  /** 照 emacs 的写法按键:`c c`、`C-c C-c`、`M-n`、`RET`。 */
  const keys = async (seq) => {
    for (const k of seq.split(' ')) {
      let mod = '', b = k
      while (/^[CMS]-./.test(b)) { mod += { C: 'Control+', M: 'Alt+', S: 'Shift+' }[b[0]]; b = b.slice(2) }
      if (mod || b.length > 1) b = NAMED[b] ?? b
      if (mod && /^[a-z]$/i.test(b)) b = (/[A-Z]/.test(b) ? 'Shift+' : '') + `Key${b.toUpperCase()}`
      await page.keyboard.press(mod + b)
      await sleep(50)
    }
    await sleep(250)
  }

  /** 此刻的画面。`rows` 只有 DOM 里挂着的那一窗。 */
  const snap = () =>
    page.evaluate(() => {
      const pane = (x) => {
        const cur = x.querySelector('.mg-cur')?.closest('.mg-row')
        return {
          title: x.dataset.title,
          on: x.classList.contains('is-on'),
          rows: [...x.querySelectorAll('.mg-row')].map((r) => r.querySelector('.mg-text').textContent.trimEnd()),
          curRow: cur ? Number(cur.dataset.row) : -1,
          cur: cur?.querySelector('.mg-text').textContent.trimEnd() ?? '',
          text: x.querySelector('textarea')?.value ?? null,
          mode: x.querySelector('.mg-modeline')?.textContent ?? '',
          top: x.querySelector('.mg-body')?.scrollTop ?? 0,
          height: x.querySelector('.mg-body')?.scrollHeight ?? 0
        }
      }
      const panes = [...document.querySelectorAll('.mg-pane')].map(pane), t = document.querySelector('.magit__transient')
      return {
        open: !!document.querySelector('.magit'),
        panes,
        on: panes.find((p) => p.on) ?? panes[0] ?? null,
        menu: t?.dataset.menu ?? null,
        menuText: t?.innerText ?? '',
        echo: document.querySelector('.mg-echo')?.textContent.trim() ?? '',
        note: document.querySelector('.echobar__note')?.textContent ?? '',
        ask: document.querySelector('.minibuf__prompt')?.textContent ?? null,
        focus: !!document.activeElement?.closest('.magit')
      }
    })

  /** 等画面满足 `f`,回那一刻的画面;超时把画面打出来 —— 光说「超时」查不动。 */
  const wait = async (f, label, timeout = 10_000) => {
    let s
    try {
      await until(async () => f((s = await snap())), { timeout, interval: 100, label })
    } catch (e) {
      console.log(`   没等到「${label}」,此刻:${JSON.stringify({ ...s, panes: s.panes.map((p) => ({ ...p, rows: p.rows.slice(0, 40) })) }).slice(0, 2500)}`)
      throw e
    }
    return s
  }

  /** 从头一行一行往下,把光标走到文字含 `text` 的那一行。 */
  const goto = async (text) => {
    await keys('M-<')
    for (let i = 0; i < 80; i++) {
      const s = await snap()
      if (s.on.cur.includes(text)) return s
      await page.keyboard.press('Control+KeyN')
      await sleep(25)
    }
    throw new Error(`走了 80 步也没到「${text}」`)
  }
  /** 同 `check`,只是红了之后退干净问话和菜单,不连累后面几条。 */
  const step = (id, name, fn) =>
    check(id, name, async () => {
      try { await fn() } catch (e) { await keys('C-g C-g C-g'); throw e }
    })
  return { keys, snap, wait, goto, step }
}
