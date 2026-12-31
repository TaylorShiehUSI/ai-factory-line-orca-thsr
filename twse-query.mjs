#!/usr/bin/env node
/**
 * Route C: Taiwan Stock Exchange (TWSE) Official Public Data + Exact Moving Averages
 * - Real-time TAIEX & stock quotes from TWSE MIS official endpoint (mis.twse.com.tw)
 * - Exact 5/20/60/120/240/1200/2400-day moving averages computed from 12y daily closes (^TWII)
 * - Zero AI tokens, zero hallucination, < 1s response, read-only public data.
 */

const STOCK_ALIASES = {
  台積電: '2330',
  鴻海: '2317',
  聯發科: '2454',
  台達電: '2308',
  廣達: '2382',
  元大台灣50: '0050',
  高股息: '0056',
}

function fmtNum(n, digits = 2) {
  if (!Number.isFinite(n)) return '—'
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

function fmtSigned(n, digits = 2) {
  if (!Number.isFinite(n)) return '—'
  const sign = n > 0 ? '+' : ''
  return `${sign}${fmtNum(n, digits)}`
}

export function isTWSEQuery(text) {
  const raw = String(text || '').trim()
  if (!raw || raw.length > 60 || raw.includes('\n')) return false
  if (/^(?:總結|总结|摘要|整理|分析|幫我總結|幫我整理|幫我看|看一下|翻譯|翻译|改寫|改写|評一下|评一下)/.test(raw)) return false
  // Match TAIEX / market index / moving averages queries
  if (/大盤|加權指數|台股指數|台灣大盤|十年線|五年線|半年線|年線|季線|月線/.test(raw)) return true
  // Match explicit stock price queries like "股價 2330", "查 0050", "台積電股價"
  if (/(?:股價|行情|現價|收盤價|台股)\s*\d{4,6}[A-Z]?/i.test(raw)) return true
  if (/\d{4,6}\s*(?:股價|行情|現價|收盤)/.test(raw)) return true
  if (Object.keys(STOCK_ALIASES).some((name) => raw.includes(name) && /股價|多少|現價|行情|收盤/.test(raw))) return true
  return false
}

function extractStockCode(text) {
  const raw = String(text || '').trim()
  if (/大盤|加權指數|台股指數|台灣大盤|十年線|五年線|半年線|年線|季線|月線/.test(raw)) {
    return null // TAIEX index mode
  }
  const m = raw.match(/(?<!\d)(\d{4,6}[A-Z]?)(?!\d)/i)
  if (m) return m[1].toUpperCase()
  for (const [name, code] of Object.entries(STOCK_ALIASES)) {
    if (raw.includes(name)) return code
  }
  return null
}

async function fetchTwseMis(exCh) {
  const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0`
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AI-Factory-TWSE/1.0' },
  })
  if (!res.ok) throw new Error(`證交所 MIS API 失敗 (HTTP ${res.status})`)
  const json = await res.json()
  return json?.msgArray?.[0] || null
}

async function fetchTaiexMovingAverages() {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?range=12y&interval=1d'
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AI-Factory-TWSE/1.0' },
  })
  if (!res.ok) throw new Error(`歷史日線查詢失敗 (HTTP ${res.status})`)
  const json = await res.json()
  const result = json?.chart?.result?.[0]
  const rawCloses = result?.indicators?.quote?.[0]?.close || []
  const closes = rawCloses.filter((v) => typeof v === 'number' && Number.isFinite(v))
  const ma = (n) => (closes.length >= n ? closes.slice(-n).reduce((a, b) => a + b, 0) / n : null)
  return {
    tradingDays: closes.length,
    latestClose: closes[closes.length - 1] ?? null,
    ma5: ma(5),
    ma20: ma(20),
    ma60: ma(60),
    ma120: ma(120),
    ma240: ma(240),
    ma1200: ma(1200),
    ma2400: ma(2400),
  }
}

export async function queryTWSE(text) {
  const stockCode = extractStockCode(text)

  if (stockCode) {
    // Try listed (tse) first, then OTC (otc)
    let row = await fetchTwseMis(`tse_${stockCode}.tw`)
    if (!row || !row.c) row = await fetchTwseMis(`otc_${stockCode}.tw`)
    if (!row || !row.c) {
      throw new Error(`查無股票代號 ${stockCode} 的證交所／櫃買即時報價`)
    }
    const price = Number(row.z) || Number(row.y)
    const prev = Number(row.y)
    const diff = Number.isFinite(price) && Number.isFinite(prev) ? price - prev : NaN
    const pct = Number.isFinite(diff) && prev > 0 ? (diff / prev) * 100 : NaN
    const trend = diff > 0 ? '🔺' : diff < 0 ? '🟢' : '➖'
    const dateStr = row.d ? `${row.d.slice(0, 4)}/${row.d.slice(4, 6)}/${row.d.slice(6, 8)}` : ''

    return [
      `📈 台股官方即時報價｜${row.n || stockCode}（${row.c}）`,
      `🕒 ${dateStr} ${row.t || ''}（TWSE MIS）`,
      `──────────────`,
      `${trend} 成交價：${fmtNum(price)}（${fmtSigned(diff)} / ${fmtSigned(pct)}%）`,
      `• 昨收：${fmtNum(prev)}｜開盤：${fmtNum(Number(row.o))}`,
      `• 最高：${fmtNum(Number(row.h))}｜最低：${fmtNum(Number(row.l))}`,
      `• 累計成交量：${Number(row.v || 0).toLocaleString('en-US')} 張`,
      `──────────────`,
      `ℹ️ 資料來源：台灣證券交易所公開資訊（純查詢，非投資建議）。`,
    ].join('\n')
  }

  // TAIEX Index + Exact Moving Averages
  const [mis, mas] = await Promise.all([fetchTwseMis('tse_t00.tw'), fetchTaiexMovingAverages()])
  const current = Number(mis?.z) || mas.latestClose
  const prev = Number(mis?.y)
  const diff = Number.isFinite(current) && Number.isFinite(prev) ? current - prev : NaN
  const pct = Number.isFinite(diff) && prev > 0 ? (diff / prev) * 100 : NaN
  const trend = diff > 0 ? '🔺' : diff < 0 ? '🟢' : '➖'
  const dateStr = mis?.d ? `${mis.d.slice(0, 4)}/${mis.d.slice(4, 6)}/${mis.d.slice(6, 8)}` : ''

  const bias = (maVal) => {
    if (!Number.isFinite(current) || !Number.isFinite(maVal) || maVal <= 0) return ''
    const p = ((current - maVal) / maVal) * 100
    return `（${p >= 0 ? '+' : ''}${p.toFixed(1)}%）`
  }

  return [
    `📊 台股加權指數（TWSE 官方實算）`,
    `🕒 ${dateStr} ${mis?.t || ''}｜近 ${mas.tradingDays} 交易日精準均線`,
    `──────────────`,
    `${trend} 加權指數：${fmtNum(current)}（${fmtSigned(diff)} / ${fmtSigned(pct)}%）`,
    `• 開 ${fmtNum(Number(mis?.o))}｜高 ${fmtNum(Number(mis?.h))}｜低 ${fmtNum(Number(mis?.l))}`,
    `──────────────`,
    `📐 各期均線（與現價乖離率）：`,
    `• 週線 (5日)：${fmtNum(mas.ma5)}${bias(mas.ma5)}`,
    `• 月線 (20日)：${fmtNum(mas.ma20)}${bias(mas.ma20)}`,
    `• 季線 (60日)：${fmtNum(mas.ma60)}${bias(mas.ma60)}`,
    `• 半年線 (120日)：${fmtNum(mas.ma120)}${bias(mas.ma120)}`,
    `• 年線 (240日)：${fmtNum(mas.ma240)}${bias(mas.ma240)}`,
    `• 五年線 (1200日)：${fmtNum(mas.ma1200)}${bias(mas.ma1200)}`,
    `• 十年線 (2400日)：${fmtNum(mas.ma2400)}${bias(mas.ma2400)}`,
    `──────────────`,
    `ℹ️ 資料來源：證交所 MIS 即時行情＋^TWII 歷史收盤精準實算（0 AI 幻覺，非投資建議）。`,
  ].join('\n')
}

// CLI self-test
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())
if (isMain) {
  const q = process.argv.slice(2).join(' ').trim() || '台灣大盤指數 十年線 五年線 年線 半年線'
  try {
    console.log(await queryTWSE(q))
  } catch (err) {
    console.error(`❌ 查詢失敗：${err.message}`)
    process.exit(1)
  }
}
