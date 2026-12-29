// Curated list of major Chinese cities → 中国天气网 (weathercn / sojson) weather codes.
// Shared by the settings city picker (renderer) and the auto-detect name→code fallback
// (main). Every code below was verified against the live sojson API (the returned
// `cityInfo.city` matched the label). Codes are stable identifiers, safe to bundle.
//
// This is deliberately a curated shortlist (municipalities + provincial capitals + a
// handful of well-known cities), not the full ~3000-entry table: it covers virtually
// every user while staying small and auditable. Auto-detection (see suggestions-context)
// can still land on any district-level code the IP service returns.

export interface CnCity {
  /** Display name (no trailing 市). */
  name: string
  /** 中国天气网 weather code, e.g. 101010100 = 北京. */
  code: string
}

export const CN_CITIES: CnCity[] = [
  { name: '北京', code: '101010100' },
  { name: '上海', code: '101020100' },
  { name: '天津', code: '101030100' },
  { name: '重庆', code: '101040100' },
  { name: '哈尔滨', code: '101050101' },
  { name: '长春', code: '101060101' },
  { name: '沈阳', code: '101070101' },
  { name: '大连', code: '101070201' },
  { name: '呼和浩特', code: '101080101' },
  { name: '石家庄', code: '101090101' },
  { name: '太原', code: '101100101' },
  { name: '西安', code: '101110101' },
  { name: '济南', code: '101120101' },
  { name: '青岛', code: '101120201' },
  { name: '乌鲁木齐', code: '101130101' },
  { name: '拉萨', code: '101140101' },
  { name: '西宁', code: '101150101' },
  { name: '兰州', code: '101160101' },
  { name: '银川', code: '101170101' },
  { name: '郑州', code: '101180101' },
  { name: '南京', code: '101190101' },
  { name: '无锡', code: '101190201' },
  { name: '苏州', code: '101190401' },
  { name: '南通', code: '101190501' },
  { name: '扬州', code: '101190601' },
  { name: '武汉', code: '101200101' },
  { name: '杭州', code: '101210101' },
  { name: '嘉兴', code: '101210301' },
  { name: '宁波', code: '101210401' },
  { name: '温州', code: '101210701' },
  { name: '合肥', code: '101220101' },
  { name: '福州', code: '101230101' },
  { name: '厦门', code: '101230201' },
  { name: '南昌', code: '101240101' },
  { name: '长沙', code: '101250101' },
  { name: '贵阳', code: '101260101' },
  { name: '成都', code: '101270101' },
  { name: '广州', code: '101280101' },
  { name: '深圳', code: '101280601' },
  { name: '佛山', code: '101280800' },
  { name: '东莞', code: '101281601' },
  { name: '昆明', code: '101290101' },
  { name: '南宁', code: '101300101' },
  { name: '海口', code: '101310101' }
]

/** Find a city entry whose name is contained in `raw` (e.g. "北京市" → 北京). Null if none. */
export function matchCnCity(raw: string): CnCity | null {
  if (!raw) return null
  return CN_CITIES.find((c) => raw.includes(c.name)) ?? null
}
