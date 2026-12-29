// 一次性量尺:秘书按钮与抽屉之间到底隔多远、错开多少 —— 设计「连接装饰」前先拿到地面真相。
import { launchApp, openDrawer, sleep } from '../harness.mjs'
import { defaultSeed } from '../seeds.mjs'

const M = await launchApp({ seed: defaultSeed(), dpr: 2 })
await openDrawer(M.page)
await sleep(1200)

const geo = await M.page.evaluate(() => {
  const r = (el) => {
    if (!el) return null
    const b = el.getBoundingClientRect()
    return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1), right: +b.right.toFixed(1), bottom: +b.bottom.toFixed(1) }
  }
  return {
    dpr: window.devicePixelRatio,
    vw: window.innerWidth,
    vh: window.innerHeight,
    btn: r(document.querySelector('.titlebar__butler-btn')),
    drawer: r(document.querySelector('.butler-drawer')),
    titlebar: r(document.querySelector('.titlebar')),
    head: r(document.querySelector('.butler-drawer__head'))
  }
})
console.log(JSON.stringify(geo, null, 2))
const { btn, drawer } = geo
console.log(`\n按钮中心 x=${(btn.x + btn.w / 2).toFixed(1)}  按钮底 y=${btn.bottom}`)
console.log(`抽屉顶 y=${drawer.y}  抽屉右 x=${drawer.right}  垂直缝隙=${(drawer.y - btn.bottom).toFixed(1)}px`)
console.log(`按钮中心距抽屉右缘=${(drawer.right - (btn.x + btn.w / 2)).toFixed(1)}px`)
await M.app.close()
