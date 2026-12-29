// 锁屏页 / 离线页、还有看板上那个角色的文案。单独一个文件:内嵌的两款字体只裁了这里出现的字(tools/subset-fonts.py 读的就是它),
// 改了这里要重跑一遍那个脚本;漏了的话 scene.test.ts 会指出缺哪个字。

import type { Hero, Mood, Sky } from './scene-art'

/** 每天换一个,按这个顺序轮。 */
export const HERO_ORDER: readonly Hero[] = ['peng', 'cat', 'blob', 'shiba']

/** `any` = 其余天气。一句里最多一个逗号断行:横放时超过 11 个字从逗号那里折成两行。 */
type Says = { any: string } & Partial<Record<Sky, string>>

export const SAY: Record<Hero, Record<Mood, Says>> = {
  peng: {
    sleep: { any: '站着也能睡着', rain: '撑着伞也能睡着', snow: '下雪啦，睡得正香' },
    away: { any: '钓钓看，能不能上网', rain: '下雨天，网还没上钩', snow: '好冷呀，网还没上钩' }
  },
  cat: {
    sleep: { any: '嘘，电脑睡着啦', rain: '雨声沙沙，睡得好香', snow: '头上落雪了，没发现' },
    away: { any: '线线掉了，喵在看家', rain: '下雨啦，喵打伞看家', snow: '围巾围好，喵在看家' }
  },
  blob: {
    sleep: { any: '云朵打烊，明天见', sunny: '太阳也要睡午觉', rain: '边下边睡，滴答滴答', snow: '雪人睡着啦，别开暖气' },
    away: { any: '咦，插头掉下来了', sunny: '今天有太阳，晒晒背', rain: '下雨啦，出门带上伞', snow: '下雪了，围巾围好哦' }
  },
  shiba: {
    sleep: { any: '看家中，呼噜呼噜', rain: '下雨也看家，呼噜呼噜', snow: '下雪也看家，呼噜呼噜' },
    away: { any: '线不是我咬的，真的', rain: '下雨了，线不是我咬的', snow: '雪好大，线不是我咬的' }
  }
}

/**
 * 看板上那个角色在气泡里说什么(buddy.ts 的 momentOf 挑)。逗号处断成两行,一行最多 6 个字(连逗号),再长横版那一栏放不下。
 * 只说固定的句子,不念待办和日程的标题:标题里的字这两款字体不一定有。
 */
export type BuddyMoment =
  /** 额度快用完了。 */
  | 'quota'
  | 'meeting'
  /** 日程走完,待办还剩着。 */
  | 'eventsDone'
  /** 日程走完,待办也没剩。 */
  | 'allDone'
  | 'todosDone'
  /** 今天没有待办也没有日程。 */
  | 'free'
  | 'any'

export const BUDDY: Record<Hero, Record<BuddyMoment, string | Says>> = {
  peng: {
    quota: '额度快没啦，省着点用',
    meeting: '开会加油，我站着陪你',
    eventsDone: '日程走完啦，剩下慢慢来',
    allDone: { any: '全忙完啦，歇一会儿吧', rain: '全忙完啦，下雨带上伞', snow: '全忙完啦，下雪慢慢走' },
    todosDone: '待办清空，拍拍翅膀',
    free: '今天没安排，发会儿呆',
    any: '慢慢来，一件一件做'
  },
  cat: {
    quota: '额度快没啦，省着点喵',
    meeting: '开会加油，喵在旁边陪着',
    eventsDone: '日程走完啦，剩下慢慢来',
    allDone: { any: '全忙完啦，伸个懒腰喵', rain: '全忙完啦，带伞回家喵', snow: '全忙完啦，下雪早点回家' },
    todosDone: '待办清空，喵呜',
    free: '今天没安排，一起打盹',
    any: '先做一件，喵看着你'
  },
  blob: {
    quota: '额度快没啦，省着点用',
    meeting: '开会加油，我在旁边陪着',
    eventsDone: '日程走完啦，剩下慢慢来',
    allDone: { any: '全忙完啦，心里放晴', rain: '全忙完啦，下雨带上伞', snow: '全忙完啦，下雪早点回家' },
    todosDone: '待办清空，真轻松呀',
    free: '今天没安排，看看云吧',
    any: { any: '慢慢来，不着急', sunny: '今天有太阳，出门晒晒', rain: '下雨啦，出门带上伞', snow: '下雪了，围巾围好哦' }
  },
  shiba: {
    quota: '额度快没啦，省着点汪',
    meeting: '开会加油，汪守着门口',
    eventsDone: '日程走完啦，剩下慢慢来',
    allDone: { any: '全忙完啦，出门遛弯汪', rain: '全忙完啦，带伞回家汪', snow: '全忙完啦，下雪早点回家' },
    todosDone: '待办清空，汪！',
    free: '今天没安排，陪我玩吧',
    any: '一件一件来，汪陪着你'
  }
}

/** 太久没连电脑,离线包里没有今天了:日期那个位置写这句。 */
export const NO_DATE = '好久没连电脑啦'

/** 拼不出当天那张时用的死图(scene.ts 的 spare*):锁屏、断开共用,不提天气和日子。 */
export const SPARE = '云朵在看家，呼噜呼噜'

/** 日期和钟点用到的字。 */
export const DATE_CHARS = '0123456789:月日 星期一二三四五六'
