// 「这个文件该怎么看」。这里钉三件事:
//  ① **认不出的后缀落 `text`**,不是落一个"看不了"的档 —— 兜底错了方向的话,一个
//     `Makefile` / `.env` / 没有后缀的脚本在手机上就直接变成一句"这个格式看不了";
//  ② **要不要票那张表就是闸门本身**(`preview.grant` 拿它放行),所以逐个格式钉住:
//     多放一个后缀 = 多开一条**凭 URL 就能读**的路;
//  ③ 页签的两个判据不能同时为假 —— 那种格式点开会是**一屏什么都没有的空壳**。

import { describe, it, expect } from 'vitest'
import { fileKind, hasPreview, hasSource, needsPreviewTicket, type FileKind } from './file-kind'

describe('fileKind', () => {
  it('按后缀分档,大小写都认', () => {
    expect(fileKind('/w/a.png')).toBe('image')
    expect(fileKind('/w/a.JPEG')).toBe('image')
    expect(fileKind('/w/a.jpg')).toBe('image')
    expect(fileKind('/w/logo.svg')).toBe('svg')
    expect(fileKind('/w/spec.PDF')).toBe('pdf')
    expect(fileKind('/w/README.md')).toBe('markdown')
    expect(fileKind('/w/a.markdown')).toBe('markdown')
    expect(fileKind('/w/i.html')).toBe('html')
    expect(fileKind('/w/i.htm')).toBe('html')
    expect(fileKind('/w/i.xhtml')).toBe('html')
    expect(fileKind('/w/clip.mp4')).toBe('video')
    expect(fileKind('/w/clip.WEBM')).toBe('video')
    expect(fileKind('/w/talk.m4a')).toBe('audio')
    expect(fileKind('/w/talk.mp3')).toBe('audio')
  })

  // 这四个后缀**刻意不在表里**(理由见 file-kind.ts 的 VIDEO_RE/AUDIO_RE 注释):没实测过的
  // (.mov)和 Chromium 压根解不开的(.ogv/.mkv/.avi),落 text 好过长出一个按不动的播放器。
  it('没实测/解不开的音视频容器不进表', () => {
    for (const p of ['/w/a.mov', '/w/a.ogv', '/w/a.mkv', '/w/a.avi']) {
      expect(fileKind(p), p).toBe('text')
    }
  })

  // ★① 兜底是 `text`。这条错了的表现是"手机上一堆日常文件突然打不开了"。
  it('认不出的一律当文本', () => {
    for (const p of ['/w/a.ts', '/w/Makefile', '/w/.env', '/w/a.zip', '/w/x.woff2', '/w/noext']) {
      expect(fileKind(p), p).toBe('text')
    }
  })

  // 路径里别处出现的后缀不算数 —— 判的是**文件名的结尾**。
  it('只看结尾,不看路径中间', () => {
    expect(fileKind('/w/png/a.ts')).toBe('text')
    expect(fileKind('/w/a.md.bak')).toBe('text')
  })

  // 电脑端那三条正则刻意不含模板方言(丢进 iframe 只会显示成一堆没展开的模板语法)。
  it('模板方言不是 html', () => {
    expect(fileKind('/w/App.vue')).toBe('text')
    expect(fileKind('/w/mail.hbs')).toBe('text')
  })
})

describe('三张表', () => {
  const ALL: FileKind[] = ['text', 'markdown', 'html', 'svg', 'image', 'pdf', 'video', 'audio']

  // ★② 闸门本身。加一档之前请想清楚:票是**凭 URL 就能读**的能力,没有身份可验。
  it('要票的恰好是这六种', () => {
    expect(ALL.filter(needsPreviewTicket)).toEqual(['html', 'svg', 'image', 'pdf', 'video', 'audio'])
  })

  it('markdown 不要票 —— 它的正文就是文本,files.open 拿得到', () => {
    expect(needsPreviewTicket('markdown')).toBe(false)
    expect(needsPreviewTicket('text')).toBe(false)
  })

  // ★③ 两个都为假 = 点开一屏空壳。
  it('每一档至少有一种看法', () => {
    for (const k of ALL) expect(hasPreview(k) || hasSource(k), k).toBe(true)
  })

  it('两种看法都有的才配页签', () => {
    expect(ALL.filter((k) => hasPreview(k) && hasSource(k))).toEqual(['markdown', 'html', 'svg'])
  })
})
