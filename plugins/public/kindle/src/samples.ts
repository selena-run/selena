// 写死的看板模型:版面样图(tools/render-sample.ts)和排版单测共用。

import type { DashModel } from './model'

export const SAMPLE_FULL: DashModel = {
  date: '2026-12-21',
  updated: '09:05',
  weather: { city: '北京', temp: -2, condition: '晴间多云', icon: 'partly_cloudy', high: 4, low: -8, details: ['湿度 28%', '空气 良', '西风 1级'] },
  todos: [
    { text: '提交 Q4 OKR 自评', due: '12-19', overdue: true },
    { text: 'Review 支付网关限流 PR #482', due: '12:00' },
    { text: '给 grafana 报警规则补 runbook 链接', due: '15:00' },
    { text: '回复 NAS 硬盘 RMA 邮件' },
    { text: '订周五回家的高铁票', due: '18:00' },
    { text: '整理年终述职 PPT 大纲,顺便把去年的那份也翻出来对一下口径' },
    { text: '晨跑 5 公里', done: true },
    { text: '交物业费', done: true },
    { text: '预约年度体检', done: true }
  ],
  events: [
    { start: '08:30', end: '09:00', title: '团队站会', location: '飞书', phase: 'ended' },
    { start: '09:00', end: '10:30', title: '产品周会', location: '3F 大会议室', phase: 'current' },
    { start: '11:00', end: '11:30', title: '支付网关限流方案评审', location: '线上', phase: 'upcoming' },
    { start: '14:00', end: '15:00', title: '1:1 与 Leader', location: '6F 小会议室', phase: 'upcoming' },
    { start: '16:30', end: '17:30', title: '年终复盘', location: '2F 培训室', phase: 'upcoming' },
    { start: '18:00', end: '18:30', title: '周报', phase: 'upcoming' }
  ],
  quotas: [
    { name: 'Claude 5 小时', pct: 37, detail: '已用 37% · 重置 12:40' },
    { name: 'Claude 本周', pct: 62, detail: '已用 62% · 重置 12-24' }
  ],
  note: '周五前定下 NAS 备份方案;出门记得带工牌'
}

/** 日程排满、有重叠、有全天、有不写结束时刻的,数据旧了的额度:比稿和时间轴单测用。 */
export const SAMPLE_BUSY: DashModel = {
  date: '2026-12-22',
  updated: '14:20',
  weather: { city: '上海', temp: 7, condition: '小雨', icon: 'rain', high: 9, low: 5, details: ['湿度 91%', '空气 优', '东北风 3级'] },
  todos: [
    { text: '给 grafana 报警规则补 runbook 链接', due: '12-20', overdue: true },
    { text: '回复 Kindle 看板横屏的真机验证结果', due: '15:00' },
    { text: 'Review 支付网关限流 PR #482', due: '今天' },
    { text: '把 Q1 OKR 草稿发给 Leader' },
    { text: '晨跑 5 公里', done: true }
  ],
  events: [
    { start: '', title: '年终述职周', allDay: true, phase: 'current' },
    { start: '09:30', end: '10:00', title: '团队站会', location: '飞书', phase: 'ended' },
    { start: '10:00', end: '11:30', title: '架构评审:多引擎接入方案', location: '3F 大会议室', phase: 'ended' },
    { start: '11:00', end: '11:30', title: '面试 · 后端', location: '6F 小会议室', phase: 'ended' },
    { start: '14:00', end: '15:00', title: '1:1 与 Leader', location: '6F 小会议室', phase: 'current' },
    { start: '14:30', end: '15:30', title: '支付网关限流方案评审(冲突)', location: '线上', phase: 'current' },
    { start: '16:00', title: '发版窗口', phase: 'upcoming' },
    { start: '17:00', end: '18:30', title: 'Selena 周会:插件市场和皮肤插件化的收尾', location: '2F 培训室', phase: 'upcoming' },
    { start: '19:30', end: '20:00', title: '和家里视频', phase: 'upcoming' }
  ],
  quotas: [
    { name: 'Claude 5 小时', pct: 88, detail: '已用 88% · 重置 15:40 · 数据旧了' },
    { name: 'Claude 本周', pct: 41, detail: '已用 41% · 重置 12-24 · 数据旧了' }
  ],
  note: '周五前定下 NAS 备份方案'
}

export const SAMPLE_EMPTY: DashModel = {
  date: '2026-12-21',
  updated: '07:30',
  weather: null,
  weatherNote: '天气没开:设置 → 通用里钉一个城市',
  todos: [],
  events: [],
  quotas: []
}

/** 锁屏页。 */
export const SAMPLE_LOCK: DashModel = {
  date: '2026-12-21',
  updated: '19:42',
  weather: SAMPLE_FULL.weather,
  todos: [],
  events: [],
  quotas: [],
  locked: true
}
