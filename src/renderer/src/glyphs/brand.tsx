// 品牌图形:Selena 的标志(SelenaMark)、顶栏藤蔓(BrandVine)、字标旁的金币槽位(BrandCoin)。
// 从 ../glyphs.tsx 拆出来的(A6,2026-10-31)。外面一律仍从 `./glyphs` 引 —— 那个文件只做
// re-export,画法规约也留在它的文件头。
//
// 三颗都带 `data-slot`(名字表见 shared/glyph-slots.ts):插件皮在自己的 CSS 里按它换图,
// 核心这边只画 Selena 那一份,不认识任何一套别的皮。

/** Brand mark — a compact crescent-moon "app icon" tile (matches resources/icon.svg),
 *  authored on the Apple icon grid: rounded-square gradient + lunar crescent + sparkle. */
function SelenaMark({ size = 32, className = 'brand__mark' }: { size?: number; className?: string }) {
  return (
    <svg className={`${className} brand__mark--selena`} data-slot="brand-mark" width={size} height={size} viewBox="0 0 1024 1024" aria-hidden="true">
      <defs>
        <linearGradient id="sel-bg" x1="120" y1="60" x2="920" y2="980" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--mark-plate-a)" />
          <stop offset="0.5" stopColor="var(--mark-plate-b)" />
          <stop offset="1" stopColor="var(--mark-plate-c)" />
        </linearGradient>
        <linearGradient id="sel-moon" x1="300" y1="240" x2="700" y2="720" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--mark-moon-a)" />
          <stop offset="1" stopColor="var(--mark-moon-b)" />
        </linearGradient>
        {/* 这两个圆是遮罩的透明度标记(几何,不是画出来的颜色)——不吃 --mark-* token,
            理由同 styles.css 那条 0.7 注释。 */}
        <mask id="sel-cres">
          <circle cx="520" cy="512" r="258" fill="#fff" />
          <circle cx="648" cy="418" r="246" fill="#000" />
        </mask>
      </defs>
      <rect width="1024" height="1024" rx="232" fill="url(#sel-bg)" />
      <g mask="url(#sel-cres)">
        <circle cx="520" cy="512" r="258" fill="url(#sel-moon)" />
      </g>
      <path fill="var(--mark-spark)" transform="translate(690 300)" d="M0,-64 Q10,-10 64,0 Q10,10 0,64 Q-10,10 -64,0 Q-10,-10 0,-64 Z" />
    </svg>
  )
}

/** Brand vine — the gold flourish backbone of the composed emblem (v2 定稿 2026-07-19).
 *  Right half authored once, rotated 180° (translate+scale −1) for symmetry; the
 *  center crescent is a single filled path — a mask version rasterized blurry at
 *  this ~11px render size. The sparkle (same 4-point star path as the icon tile) is
 *  anchored HERE at the crescent's upper-right — fixed vine coordinates, so it never
 *  drifts with wordmark width/font. Tinted via currentColor (→ --brand-gold).
 */
function BrandVine() {
  // 线宽 1 而不是 1.1:`non-scaling-stroke` 让它就是 1 CSS px,配上 .brand__vine 取整后的 top,
  // 主干那条水平线正好落满整数个物理像素(1.1 会在下沿留一道 10% 的浅边)。
  const half = (
    <g fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round">
      <path vectorEffect="non-scaling-stroke" d="M114,18 H178" />
      <path vectorEffect="non-scaling-stroke" d="M178,18 c8,0 12.5,-4.5 9,-9.5 c-2.6,-3.6 -8.2,-1.4 -6.2,2.8" />
      <path vectorEffect="non-scaling-stroke" d="M120,18 C132,18 132,9 143,9 C151,9 153,14 159,15" />
      <circle cx="159" cy="15" r="1.5" fill="currentColor" stroke="none" />
    </g>
  )
  return (
    <svg className="brand__vine brand__vine--selena" data-slot="brand-vine" viewBox="0 0 200 34" aria-hidden="true">
      {half}
      <g transform="translate(200,36) scale(-1,-1)">{half}</g>
      <svg x="92.5" y="10.5" width="15" height="15" viewBox="0 0 100 100">
        <path fill="currentColor" d="M44.2,6.2 A44,44 0 1 0 84.1,75.2 A40,40 0 0 1 44.2,6.2 Z" />
      </svg>
      <path
        fill="currentColor"
        transform="translate(108.5,2) scale(0.084)"
        d="M0,-64 Q10,-10 64,0 Q10,10 0,64 Q-10,10 -64,0 Q-10,-10 0,-64 Z"
      />
    </svg>
  )
}

/** 字标旁边的金币槽位(`data-slot="brand-coin"`)。核心不画任何东西、默认 `display: none`
 *  (styles.css `.brand__coin`),要它的皮自己在 CSS 里亮出来并画上图。尺寸 1em 跟着字标字号走。 */
function BrandCoin() {
  return <svg className="brand__coin" data-slot="brand-coin" viewBox="0 0 16 16" aria-hidden="true" style={{ width: '1em', height: '1em' }} />
}

export { SelenaMark, BrandVine, BrandCoin }
