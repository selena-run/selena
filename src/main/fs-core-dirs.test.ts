// `@` 的文件夹源(fs-core.ts 的 indexDirs / findDirsIn)。
//
// 这一份钉的是三件"错了也不报错、只是列表悄悄变得不对"的事:
//  · 目录表是从**文件索引派生**的 —— 忽略规则必须跟着文件那份走,不能出现"文件搜不到、
//    目录却搜得到 node_modules"这种不对称(那条断言现在两边一起量,理由写在它头上);
//  · 每一段前缀都要在(`a/b/c.ts` 给出 `a` 和 `a/b`),只给最后一层等于把中间层藏了;
//  · 空目录**不在**表里 —— 这是派生法的已知代价,写成断言免得以后有人当 bug 去"修"。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { _setIndexCapForTest, fileIndexStatus, findDirsIn, indexDirs, indexFiles, invalidateFileIndex } from './fs-core'

let root = ''

function file(rel: string): void {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, 'x')
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'selena-dirs-'))
  invalidateFileIndex()
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  invalidateFileIndex()
})

describe('indexDirs', () => {
  it('每一段前缀都在表里,不带结尾斜杠', () => {
    file('src/renderer/app.tsx')
    file('README.md')
    expect(indexDirs(root)).toEqual(['src', 'src/renderer'])
  })

  // ⚠️ 判据是 **`IGNORED` 那个集合**,不是"点开头一律不要"。后者 2026-09-27 (c9d8f54) 被
  //    明确拿掉了 —— 用户要文件树看得见隐藏文件,`listDirIn`/`indexFiles` 一起改的。那次漏了
  //    这条断言,于是全量里一直挂着一条红(断言写的是旧行为,而代码是对的)。
  //
  // 这条真正要钉的是**不对称**:目录表是从文件索引派生的,所以"文件搜不到、目录却搜得到"
  // 这种事不许发生。所以下面两组一起断言 —— 光看目录那一半的话,哪天有人只给 indexDirs
  // 加一道过滤,这条照样绿。
  it('★ 忽略规则跟文件那份走:IGNORED 的不进来,隐藏目录进来', () => {
    file('src/a.ts')
    file('node_modules/pkg/index.js')
    file('.git/hooks/pre-push')
    file('.hidden/x.ts')
    expect(indexDirs(root)).toEqual(['.hidden', 'src'])
    // 同一棵树在文件那一半是什么样 —— 两边必须说同一套话。
    expect(indexFiles(root).sort()).toEqual(['.hidden/x.ts', 'src/a.ts'])
  })

  // 2026-12-11:`.selena-out/` 2.4 万个 scratch 文件把 8000 条封顶吃满,索引里 `src/` 0 条。
  // 点开头的目录挪到最后才走 —— 下面两条一条钉顺序,一条钉"封顶时砍的是谁"。
  it('★ 点开头的目录排在非隐藏的整棵树之后(嵌套的点目录也一样)', () => {
    file('.aaa/x.ts')
    file('src/.inner/y.ts')
    file('src/a.ts')
    file('.gitignore')
    // readdir 的顺序依赖文件系统(ext4 是哈希序),所以只钉"分两段",不钉段内顺序。
    const got = indexFiles(root)
    expect(got.slice(0, 2).sort()).toEqual(['.gitignore', 'src/a.ts'])
    expect(got.slice(2).sort()).toEqual(['.aaa/x.ts', 'src/.inner/y.ts'])
  })

  it('★ 隐藏目录塞满封顶时,源码仍在索引里', () => {
    // 封顶 2026-12-11 从 8000 提到 5 万,造那么多文件太慢 —— 临时调小,钉的仍是"砍谁"。
    _setIndexCapForTest(50)
    try {
      for (let i = 0; i <= 50; i++) file(`.scratch/f${i}.ts`)
      file('src/main/app.ts')
      expect(indexFiles(root)).toContain('src/main/app.ts')
      expect(fileIndexStatus(root)).toMatchObject({ source: 'walk', capped: true, cap: 50 })
    } finally {
      _setIndexCapForTest()
    }
  })

  it('★ 空目录不在表里 —— 派生法的已知代价,不是 bug', () => {
    file('src/a.ts')
    mkdirSync(join(root, 'empty'))
    invalidateFileIndex()
    expect(indexDirs(root)).not.toContain('empty')
  })

  it('同一份文件索引只算一次(第二次拿到的是同一个数组对象)', () => {
    file('src/a.ts')
    expect(indexDirs(root)).toBe(indexDirs(root))
  })
})

describe('findDirsIn', () => {
  beforeEach(() => {
    file('src/main/butler-tools/index.ts')
    file('src/renderer/src/app.tsx')
    invalidateFileIndex()
  })

  it('按 rankMatches 的同一套规则筛排:名字命中的在前', () => {
    // `src/main/butler-tools` 也命中(整条路径里有 `main`),但那是档 1,排在后面。
    expect(findDirsIn(root, 'main')).toEqual(['src/main', 'src/main/butler-tools'])
  })

  it('空 query 给前 N 条(和 findFilesIn 同一个语义)', () => {
    expect(findDirsIn(root, '')).toEqual(indexDirs(root))
  })

  it('limit 生效', () => {
    expect(findDirsIn(root, 'src', 2)).toHaveLength(2)
  })
})
