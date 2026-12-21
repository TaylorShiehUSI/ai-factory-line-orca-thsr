#!/usr/bin/env node
/**
 * THSR Assistant - Step 3-1 Local Minimal Verification
 * Read-only official THSR timetable lookup (NO CAPTCHA bypass, NO booking/payment).
 * Formats a mobile-friendly 3-train recommendation list for LINE + T-EX App handoff.
 */

const STATIONS = [
  { code: 'NanGang', name: '南港', aliases: ['南港'] },
  { code: 'TaiPei', name: '台北', aliases: ['台北', '臺北'] },
  { code: 'BanQiao', name: '板橋', aliases: ['板橋'] },
  { code: 'TaoYuan', name: '桃園', aliases: ['桃園', '青埔'] },
  { code: 'XinZhu', name: '新竹', aliases: ['新竹', '竹北', '六家'] },
  { code: 'MiaoLi', name: '苗栗', aliases: ['苗栗'] },
  { code: 'TaiZhong', name: '台中', aliases: ['台中', '臺中', '烏日'] },
  { code: 'ZhangHua', name: '彰化', aliases: ['彰化', '田中'] },
  { code: 'YunLin', name: '雲林', aliases: ['雲林', '虎尾'] },
  { code: 'JiaYi', name: '嘉義', aliases: ['嘉義', '太保'] },
  { code: 'TaiNan', name: '台南', aliases: ['台南', '臺南', '歸仁'] },
  { code: 'ZuoYing', name: '左營', aliases: ['左營', '高雄'] },
]

function pad2(n) {
  return String(n).padStart(2, '0')
}

function formatDateSlash(d) {
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`
}

function formatDateLabel(d) {
  const days = ['日', '一', '二', '三', '四', '五', '六']
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} (週${days[d.getDay()]})`
}

function parseMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number)
  return h * 60 + m
}

function parsePrice(str) {
  const n = Number(String(str || '').replace(/[^\d]/g, ''))
  return Number.isFinite(n) && n > 0 ? n : null
}

function zhNumToInt(s) {
  const map = { 零: 0, 一: 1, 二: 2, 兩: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  if (!s) return null
  if (/^\d+$/.test(s)) return Number(s)
  if (s === '十') return 10
  if (s.startsWith('十') && s.length === 2 && map[s[1]] != null) return 10 + map[s[1]]
  if (s.endsWith('十') && s.length === 2 && map[s[0]] != null) return map[s[0]] * 10
  if (s.length === 3 && s[1] === '十' && map[s[0]] != null && map[s[2]] != null) return map[s[0]] * 10 + map[s[2]]
  if (s.length === 1 && map[s] != null) return map[s]
  return null
}

export function isTHSRQuery(text) {
  const raw = String(text || '').trim()
  if (!raw) return false
  if (/台鐵|臺鐵|台铁|火車|火车|自強|區間|莒光|普悠瑪|太魯閣|客運|公車|捷運|飛機|航班/.test(raw) && !/高鐵|高铁/.test(raw)) return false
  // Explicit general-question prefix forces Route B (Muse) unless it explicitly says 查高鐵/高鐵時刻
  if (/^(?:muse|問|问)\s+/i.test(raw) && !/高鐵|高铁/.test(raw)) return false
  if (/^(?:查高鐵|查高铁|高鐵|高铁)/.test(raw)) return true

  const matchedCodes = new Set()
  for (const st of STATIONS) {
    if (st.aliases.some((alias) => raw.includes(alias))) {
      matchedCodes.add(st.code)
    }
  }
  return matchedCodes.size >= 2
}

/**
 * Parse natural Chinese query like:
 *   "明天早上9點 台北到左營"
 *   "12/28 早上九点。台中到台北"
 *   "12/28 14:30 台北→左營"
 *   "2026-12-27 下午2點 板橋到台中"
 */
export function parseQueryText(text, now = new Date()) {
  // Normalize full-width digits and common letter 'O'/'o'/'〇' typos in numbers/times (e.g. "2O27", "1O点")
  const raw = String(text || '')
    .trim()
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/(?<=\d)[Oo〇](?=\d|[點点時时分年])/g, '0')
    .replace(/[Oo〇](?=\d)/g, '0')

  // 1. Detect stations in order of appearance
  const hits = []
  for (const st of STATIONS) {
    for (const alias of st.aliases) {
      let idx = raw.indexOf(alias)
      while (idx !== -1) {
        hits.push({ idx, st })
        idx = raw.indexOf(alias, idx + alias.length)
      }
    }
  }
  hits.sort((a, b) => a.idx - b.idx)
  const uniqueHits = []
  for (const h of hits) {
    if (!uniqueHits.length || uniqueHits[uniqueHits.length - 1].code !== h.st.code) {
      uniqueHits.push(h.st)
    }
  }
  if (uniqueHits.length < 2) {
    throw new Error('請提供起訖站（例如：「明天早上9點 台北到左營」或「12/28 14:00 台北→台中」）')
  }
  const [fromStation, toStation] = uniqueHits

  // 2. Detect date
  const targetDate = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const fullDateMatch = raw.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/)
  const mdMatch = raw.match(/(?<!\d)(\d{1,2})[\/月](\d{1,2})日?/)

  if (fullDateMatch) {
    targetDate.setFullYear(Number(fullDateMatch[1]), Number(fullDateMatch[2]) - 1, Number(fullDateMatch[3]))
  } else if (mdMatch) {
    const m = Number(mdMatch[1])
    const d = Number(mdMatch[2])
    targetDate.setMonth(m - 1, d)
    // If the parsed month/day is more than 1 day in the past, assume next year
    const diffDays = (targetDate - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000
    if (diffDays < -1) targetDate.setFullYear(targetDate.getFullYear() + 1)
  } else if (raw.includes('大後天')) {
    targetDate.setDate(targetDate.getDate() + 3)
  } else if (raw.includes('後天')) {
    targetDate.setDate(targetDate.getDate() + 2)
  } else if (raw.includes('明天') || raw.includes('明日')) {
    targetDate.setDate(targetDate.getDate() + 1)
  }

  // 3. Detect time
  let hour = null
  let minute = 0
  const isAfternoon = /下午|晚上|傍晚|晚間/.test(raw)
  const isMorning = /早上|上午|清晨|早班/.test(raw)
  const isNoon = /中午/.test(raw)

  const hhmmMatch = raw.match(/(?<!\d)(\d{1,2}):(\d{2})(?!\d)/)
  const zhTimeMatch = raw.match(/(?<!\d)(\d{1,2}|十[一二]?|[一二兩两三四五六七八九])\s*[點点時时](?:\s*(半|(\d{1,2})分?))?/)

  if (hhmmMatch) {
    hour = Number(hhmmMatch[1])
    minute = Number(hhmmMatch[2])
  } else if (zhTimeMatch) {
    hour = zhNumToInt(zhTimeMatch[1])
    if (zhTimeMatch[2] === '半') minute = 30
    else if (zhTimeMatch[3]) minute = Number(zhTimeMatch[3])
  } else if (isMorning) {
    hour = 8
  } else if (isNoon) {
    hour = 12
  } else if (/下午/.test(raw)) {
    hour = 14
  } else if (/晚上|傍晚|晚間/.test(raw)) {
    hour = 18
  } else {
    hour = Math.min(22, Math.max(6, now.getHours() + 1))
  }

  if (isAfternoon && hour >= 1 && hour <= 11) hour += 12
  if (hour === 24) hour = 0
  hour = Math.max(5, Math.min(23, hour))
  minute = Math.max(0, Math.min(59, minute))

  return {
    raw,
    from: fromStation,
    to: toStation,
    date: targetDate,
    dateSlash: formatDateSlash(targetDate),
    dateLabel: formatDateLabel(targetDate),
    time: `${pad2(hour)}:${pad2(minute)}`,
    preferDirect: /直達|直达|最快/.test(raw),
  }
}

export async function searchTHSR(query) {
  const form = new URLSearchParams({
    SearchType: 'S',
    Lang: 'TW',
    StartStation: query.from.code,
    EndStation: query.to.code,
    OutWardSearchDate: query.dateSlash,
    OutWardSearchTime: query.time,
    OutWardSearchType: 'D',
    DiscountType: '',
  })

  const res = await fetch('https://www.thsrc.com.tw/TimeTable/Search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) THSR-Assistant/1.0',
    },
    body: form.toString(),
  })

  if (!res.ok) {
    throw new Error(`高鐵時刻表查詢失敗 (HTTP ${res.status})`)
  }
  const json = await res.json()
  if (!json?.success || !json?.data?.DepartureTable?.TrainItem) {
    throw new Error(`高鐵時刻表回傳異常：${json?.message || '無資料'}`)
  }

  const trains = [...json.data.DepartureTable.TrainItem].sort(
    (a, b) => parseMinutes(a.DepartureTime) - parseMinutes(b.DepartureTime)
  )
  const priceTable = json.data.PriceTable || {}
  const coachFull = parsePrice(priceTable.Coach?.[0])
  const unreservedFull = parsePrice(priceTable.Unreserved?.[0])
  const businessFull = parsePrice(priceTable.Business?.[0])

  const targetMin = parseMinutes(query.time)

  // Pick trains starting from (targetMin - 15 min) onwards; fallback to last 3 trains of day
  let candidates = trains.filter((t) => parseMinutes(t.DepartureTime) >= targetMin - 15)
  if (candidates.length < 3) {
    candidates = trains.slice(-3)
  }

  // Enrich each candidate
  const enriched = candidates.slice(0, 8).map((t) => {
    const depMin = parseMinutes(t.DepartureTime)
    const durMin = parseMinutes(t.Duration)
    const stops = (t.StationInfo || []).filter((s) => s.Show).length
    const discounts = Array.isArray(t.Discount) ? t.Discount : []
    const earlyBird = discounts.find((d) => String(d.Name || '').includes('早鳥'))
    const otherDiscounts = discounts
      .filter((d) => !String(d.Name || '').includes('早鳥'))
      .map((d) => `${d.Name}${d.Value}`)

    let earlyBirdPrice = null
    if (earlyBird && coachFull) {
      const pctMatch = String(earlyBird.Discount || earlyBird.Value || '').match(/(\d{1,2})/)
      if (pctMatch) {
        let pct = Number(pctMatch[1])
        if (pct < 10) pct *= 10
        earlyBirdPrice = Math.floor((coachFull * pct) / 100 / 5) * 5
      }
    }

    return {
      trainNo: t.TrainNumber,
      dep: t.DepartureTime,
      arr: t.DestinationTime,
      duration: t.Duration,
      durMin,
      depDiff: depMin - targetMin,
      stops,
      isDirect: stops <= 5,
      nonReservedCar: t.NonReservedCar || '',
      earlyBird: earlyBird ? `${earlyBird.Name}${earlyBird.Value}` : null,
      earlyBirdPrice,
      otherDiscounts,
    }
  })

  // Select 3 balanced recommendations:
  // 1. Closest departure >= targetTime (or closest overall)
  // 2. Fastest / direct train in window (if distinct)
  // 3. Best Early Bird discount or next available train
  const picked = []
  const pickOne = (item, tag) => {
    if (!item || picked.some((p) => p.trainNo === item.trainNo)) return false
    picked.push({ ...item, tag })
    return true
  }

  const onOrAfter = enriched.filter((t) => t.depDiff >= 0)
  const pool = onOrAfter.length ? onOrAfter : enriched

  if (query.preferDirect) {
    const bySpeed = [...pool].sort((a, b) => a.stops - b.stops || a.durMin - b.durMin || a.depDiff - b.depDiff)
    for (const t of bySpeed) {
      if (picked.length >= 3) break
      pickOne(t, t.isDirect ? '直達優先' : `少停推薦（停${t.stops}站）`)
    }
  } else {
    const firstOnTime = pool[0]
    pickOne(firstOnTime, '最貼近時段')

    const earlyBirdTrain = pool.find((t) => t.earlyBird && t.trainNo !== firstOnTime?.trainNo)
    if (earlyBirdTrain) pickOne(earlyBirdTrain, `省錢首選 ${earlyBirdTrain.earlyBird}`)

    const fastest = [...pool].sort((a, b) => a.durMin - b.durMin || a.depDiff - b.depDiff)[0]
    if (fastest && !picked.some((p) => p.trainNo === fastest.trainNo)) {
      pickOne(fastest, fastest.isDirect ? '最快直達' : '行車最快')
    }

    for (const t of pool) {
      if (picked.length >= 3) break
      pickOne(t, t.earlyBird ? `早鳥 ${t.earlyBird}` : '彈性備選')
    }
  }

  // Sort final 3 chronologically for easy mobile reading
  picked.sort((a, b) => parseMinutes(a.dep) - parseMinutes(b.dep))

  return {
    query,
    fares: { coachFull, unreservedFull, businessFull },
    recommendations: picked.slice(0, 3),
    totalTrains: trains.length,
  }
}

export function formatLineMessage(result) {
  const { query, fares, recommendations } = result
  const lines = [
    `🚄 高鐵推薦｜${query.from.name} → ${query.to.name}`,
    `📅 ${query.dateLabel} ${query.time} 前後`,
    `💰 標準全票 $${fares.coachFull ?? '?'}｜自由座 $${fares.unreservedFull ?? '?'}｜商務 $${fares.businessFull ?? '?'}`,
    `──────────────`,
  ]

  recommendations.forEach((t, i) => {
    const typeTag = t.isDirect ? '直達' : `停${t.stops}站`
    lines.push(`${i + 1}️⃣ 【${t.trainNo} 次】${t.dep} → ${t.arr}（${t.duration}｜${typeTag}）`)
    const meta = [`🏷️ ${t.tag}`]
    if (t.earlyBird) {
      meta.push(`🐦 ${t.earlyBird}${t.earlyBirdPrice ? ` 約$${t.earlyBirdPrice}` : ''}`)
    } else {
      meta.push('早鳥：依實際餘位')
    }
    if (t.nonReservedCar) meta.push(`自由座 ${t.nonReservedCar} 節`)
    lines.push(`   ${meta.join(' · ')}`)
  })

  lines.push(`──────────────`)
  lines.push(`📱 確認班次後，請直接開啟「T-EX 行動購票 App」輸入車次訂票付款取票（AI 不觸碰驗證碼與信用卡）。`)
  return lines.join('\n')
}

// CLI execution
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())
if (isMain) {
  const input = process.argv.slice(2).join(' ').trim() || '明天早上9點 台北到左營'
  try {
    const q = parseQueryText(input)
    const result = await searchTHSR(q)
    console.log(formatLineMessage(result))
  } catch (err) {
    console.error(`❌ 查詢失敗：${err.message}`)
    process.exit(1)
  }
}
