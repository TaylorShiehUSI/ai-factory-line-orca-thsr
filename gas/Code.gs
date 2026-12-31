/**
 * AI Factory Universal LINE Assistant v6 - Resource-Aware Architecture
 *
 * Resource Tiering:
 *   Tier 1 (External Stateless Fast Resources -> Answered directly by GAS in 1-2s, 24/7, multi-group concurrent):
 *     - Route A: THSR Official Public Timetable + Early Bird + T-EX Circuit Breaker
 *     - Route C: TWSE Official MIS Real-Time TAIEX / Stocks + Exact 5~2400d Moving Averages
 *
 *   Tier 2 (Scarce Local Single-Threaded Muse Resource -> Protected by GAS Traffic-Light State Machine):
 *     - Route B: General Research / Image-Intent (看圖比價) / Image Generation (生賀卡)
 *     - MUSE_LOCK (IDLE / BUSY, 90s auto-TTL) prevents queue pileups & replyToken timeouts across multiple groups
 *     - Owner-only Remote Approval (允許/拒絕) & Owner-only Group Binding (小幫手 綁定群組)
 *
 * Script Properties (專案設定 -> 指令碼屬性):
 *   LINE_CHANNEL_ACCESS_TOKEN : LINE Messaging API Channel Access Token
 *   POLL_SECRET               : 32+ char random secret shared with local .env
 *   ALLOWED_USER_IDS          : Owner/allowed LINE userIds (comma-separated)
 *   ALLOWED_GROUP_IDS         : Allowed LINE groupIds (comma-separated)
 */

const SHEET_NAME = 'Queue';
const CARD_FOLDER_NAME = 'AI-Factory-LINE-Images';
const MUSE_LOCK_KEY = 'MUSE_LOCK_V6';
const MUSE_LOCK_TTL_SEC = 90;
const PC_HEARTBEAT_KEY = 'PC_HEARTBEAT_V6';
const PC_HEARTBEAT_TTL_SEC = 25;

// In group chats, ONLY messages starting with explicit wake prefixes trigger the bot
const GROUP_WAKE_REGEX = /^(?:[@＠]?\s*(?:高鐵查票小幫手|高鐵小幫手|萬能小幫手|小幫手)|查高鐵|查高铁|高鐵|高铁|照護|照护|照顧|照顾|失智|長照|长照|查筆記|查笔记|筆記本|笔记本|SOP|sop|工廠|工厂|手冊|手册|問\s+|问\s+|查\s+|muse\s+)/i;
const IMAGE_INTENT_REGEX = /^(?:看圖|看图|這張圖|这张图|這張|这张|比價|比价)/;

function authorizeDrive() {
  const folder = getImageFolder_();
  Logger.log('Drive folder ready: ' + folder.getName() + ' (' + folder.getId() + ')');
}

function getImageFolder_() {
  const it = DriveApp.getFoldersByName(CARD_FOLDER_NAME);
  if (it.hasNext()) return it.next();
  return DriveApp.createFolder(CARD_FOLDER_NAME);
}

function saveImageToDriveUrl_(base64, mimeType, jobId) {
  const bytes = Utilities.base64Decode(base64);
  const ext = (mimeType || '').indexOf('png') !== -1 ? 'png' : 'jpg';
  const blob = Utilities.newBlob(bytes, mimeType || 'image/jpeg', (jobId || 'card') + '.' + ext);
  const folder = getImageFolder_();
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  const fileId = file.getId();
  return {
    originalContentUrl: 'https://lh3.googleusercontent.com/d/' + fileId + '=w1200',
    previewImageUrl: 'https://lh3.googleusercontent.com/d/' + fileId + '=w480',
  };
}

function getProps_() {
  const p = PropertiesService.getScriptProperties();
  return {
    lineToken: (p.getProperty('LINE_CHANNEL_ACCESS_TOKEN') || '').trim(),
    pollSecret: (p.getProperty('POLL_SECRET') || '').trim(),
    allowedUsers: (p.getProperty('ALLOWED_USER_IDS') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    allowedGroups: (p.getProperty('ALLOWED_GROUP_IDS') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

function getQueueSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(['id', 'created_at', 'target_id', 'query_text', 'status', 'result_text', 'updated_at', 'source_type', 'reply_token', 'image_message_id']);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function stripWakePrefix_(text) {
  return String(text || '')
    .trim()
    .replace(/^(?:[@＠]?\s*(?:高鐵查票小幫手|高鐵小幫手|萬能小幫手|小幫手)\s*[,，:：]?\s*)+/i, '')
    .trim();
}

function lineReplyMessages_(token, replyToken, messages) {
  if (!token || !replyToken || !messages || !messages.length) return { ok: false, code: 0, body: 'missing token or replyToken' };
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({
      replyToken: replyToken,
      messages: messages,
    }),
    muteHttpExceptions: true,
  });
  return { ok: res.getResponseCode() >= 200 && res.getResponseCode() < 300, code: res.getResponseCode(), body: res.getContentText() };
}

function lineReply_(token, replyToken, text) {
  return lineReplyMessages_(token, replyToken, [{ type: 'text', text: String(text || '').slice(0, 4900) }]);
}

function linePushMessages_(token, targetId, messages) {
  if (!token || !targetId || !messages || !messages.length) return { ok: false, error: 'missing token or targetId' };
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({
      to: targetId,
      messages: messages,
    }),
    muteHttpExceptions: true,
  });
  return { ok: res.getResponseCode() >= 200 && res.getResponseCode() < 300, code: res.getResponseCode(), body: res.getContentText() };
}

/* ============================================================================
 * TIER 1 FAST RESOURCE A: THSR Official Public Timetable (Direct GAS, ~1s)
 * ========================================================================== */

const THSR_STATIONS_ = [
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
];

function isTHSRQuery_(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 80 || raw.indexOf('\n') !== -1) return false;
  if (/^(?:總結|总结|摘要|整理|分析|幫我總結|幫我整理|幫我看|看一下|翻譯|翻译|改寫|改写|評一下|评一下)/.test(raw)) return false;
  if (/台鐵|臺鐵|台铁|火車|火车|自強|區間|莒光|普悠瑪|太魯閣|客運|公車|捷運|飛機|航班/.test(raw) && !/高鐵|高铁/.test(raw)) return false;
  if (/^(?:muse|問|问)\s+/i.test(raw) && !/高鐵|高铁/.test(raw)) return false;
  if (/^(?:查高鐵|查高铁|高鐵|高铁)/.test(raw)) return true;
  let count = 0;
  for (let i = 0; i < THSR_STATIONS_.length; i++) {
    const aliases = THSR_STATIONS_[i].aliases;
    if (aliases.some((a) => raw.indexOf(a) !== -1)) count++;
  }
  return count >= 2;
}

function zhNumToInt_(s) {
  const map = { 零: 0, 一: 1, 二: 2, 兩: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.indexOf('十') === 0 && s.length === 2 && map[s[1]] != null) return 10 + map[s[1]];
  if (s.indexOf('十') === 1 && s.length === 2 && map[s[0]] != null) return map[s[0]] * 10;
  if (s.length === 3 && s[1] === '十' && map[s[0]] != null && map[s[2]] != null) return map[s[0]] * 10 + map[s[2]];
  if (s.length === 1 && map[s] != null) return map[s];
  return null;
}

function pad2_(n) {
  return String(n).padStart(2, '0');
}

function parseMinutes_(hhmm) {
  const parts = String(hhmm).split(':');
  return Number(parts[0]) * 60 + Number(parts[1]);
}

function parsePrice_(str) {
  const n = Number(String(str || '').replace(/[^\d]/g, ''));
  return isFinite(n) && n > 0 ? n : null;
}

function queryTHSRGas_(text) {
  const raw = String(text || '')
    .trim()
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/(\d)[Oo〇](?=\d|[點点時时分年])/g, '$10')
    .replace(/[Oo〇](?=\d)/g, '0');

  // Stations in order of appearance
  const hits = [];
  for (let i = 0; i < THSR_STATIONS_.length; i++) {
    const st = THSR_STATIONS_[i];
    for (let j = 0; j < st.aliases.length; j++) {
      const alias = st.aliases[j];
      let idx = raw.indexOf(alias);
      while (idx !== -1) {
        hits.push({ idx: idx, st: st });
        idx = raw.indexOf(alias, idx + alias.length);
      }
    }
  }
  hits.sort((a, b) => a.idx - b.idx);
  const uniq = [];
  for (let i = 0; i < hits.length; i++) {
    if (!uniq.length || uniq[uniq.length - 1].code !== hits[i].st.code) uniq.push(hits[i].st);
  }
  if (uniq.length < 2) {
    return '❌ 請提供高鐵起訖站（例如：「高鐵 明天早上9點 台北到左營」或「高鐵 12/28 10點 台中出發直達 台北」）';
  }
  const fromSt = uniq[0];
  const toSt = uniq[1];

  // Taiwan time (UTC+8)
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const targetDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const fullM = raw.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  const mdM = raw.match(/(?:^|[^\d])(\d{1,2})[\/月](\d{1,2})日?/);
  if (fullM) {
    targetDate.setUTCFullYear(Number(fullM[1]), Number(fullM[2]) - 1, Number(fullM[3]));
  } else if (mdM) {
    targetDate.setUTCMonth(Number(mdM[1]) - 1, Number(mdM[2]));
    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    if ((targetDate.getTime() - todayUtc) / 86400000 < -1) {
      targetDate.setUTCFullYear(targetDate.getUTCFullYear() + 1);
    }
  } else if (raw.indexOf('大後天') !== -1) {
    targetDate.setUTCDate(targetDate.getUTCDate() + 3);
  } else if (raw.indexOf('後天') !== -1) {
    targetDate.setUTCDate(targetDate.getUTCDate() + 2);
  } else if (raw.indexOf('明天') !== -1 || raw.indexOf('明日') !== -1) {
    targetDate.setUTCDate(targetDate.getUTCDate() + 1);
  }

  let hour = null;
  let minute = 0;
  const isAfternoon = /下午|晚上|傍晚|晚間/.test(raw);
  const isMorning = /早上|上午|清晨|早班/.test(raw);
  const isNoon = /中午/.test(raw);
  const hhmmM = raw.match(/(?:^|[^\d])(\d{1,2}):(\d{2})(?:[^\d]|$)/);
  const zhM = raw.match(/(?:^|[^\d])(\d{1,2}|十[一二]?|[一二兩两三四五六七八九])\s*[點点時时](?:\s*(半|(\d{1,2})分?))?/);
  if (hhmmM) {
    hour = Number(hhmmM[1]);
    minute = Number(hhmmM[2]);
  } else if (zhM) {
    hour = zhNumToInt_(zhM[1]);
    if (zhM[2] === '半') minute = 30;
    else if (zhM[3]) minute = Number(zhM[3]);
  } else if (isMorning) {
    hour = 8;
  } else if (isNoon) {
    hour = 12;
  } else if (/下午/.test(raw)) {
    hour = 14;
  } else if (/晚上|傍晚|晚間/.test(raw)) {
    hour = 18;
  } else {
    hour = Math.min(22, Math.max(6, now.getUTCHours() + 1));
  }
  if (isAfternoon && hour >= 1 && hour <= 11) hour += 12;
  if (hour === 24) hour = 0;
  hour = Math.max(5, Math.min(23, hour));
  minute = Math.max(0, Math.min(59, minute));

  const dateSlash = targetDate.getUTCFullYear() + '/' + pad2_(targetDate.getUTCMonth() + 1) + '/' + pad2_(targetDate.getUTCDate());
  const days = ['日', '一', '二', '三', '四', '五', '六'];
  const dateLabel = dateSlash + ' (週' + days[targetDate.getUTCDay()] + ')';
  const timeStr = pad2_(hour) + ':' + pad2_(minute);
  const preferDirect = /直達|直达|最快/.test(raw);

  const res = UrlFetchApp.fetch('https://www.thsrc.com.tw/TimeTable/Search', {
    method: 'post',
    payload: {
      SearchType: 'S',
      Lang: 'TW',
      StartStation: fromSt.code,
      EndStation: toSt.code,
      OutWardSearchDate: dateSlash,
      OutWardSearchTime: timeStr,
      OutWardSearchType: 'D',
      DiscountType: '',
    },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) {
    throw new Error('高鐵時刻表查詢失敗 (HTTP ' + res.getResponseCode() + ')');
  }
  const json = JSON.parse(res.getContentText());
  if (!json || !json.success || !json.data || !json.data.DepartureTable || !json.data.DepartureTable.TrainItem) {
    throw new Error('高鐵時刻表暫無該日班次資料');
  }

  const trains = json.data.DepartureTable.TrainItem.slice().sort(
    (a, b) => parseMinutes_(a.DepartureTime) - parseMinutes_(b.DepartureTime)
  );
  const pt = json.data.PriceTable || {};
  const coachFull = parsePrice_(pt.Coach && pt.Coach[0]);
  const unreservedFull = parsePrice_(pt.Unreserved && pt.Unreserved[0]);
  const businessFull = parsePrice_(pt.Business && pt.Business[0]);
  const targetMin = parseMinutes_(timeStr);

  let candidates = trains.filter((t) => parseMinutes_(t.DepartureTime) >= targetMin - 15);
  if (candidates.length < 3) candidates = trains.slice(-3);

  const enriched = candidates.slice(0, 8).map((t) => {
    const depMin = parseMinutes_(t.DepartureTime);
    const durMin = parseMinutes_(t.Duration);
    const stops = (t.StationInfo || []).filter((s) => s.Show).length;
    const discounts = Array.isArray(t.Discount) ? t.Discount : [];
    const eb = discounts.find((d) => String(d.Name || '').indexOf('早鳥') !== -1);
    let ebPrice = null;
    if (eb && coachFull) {
      const pm = String(eb.Discount || eb.Value || '').match(/(\d{1,2})/);
      if (pm) {
        let pct = Number(pm[1]);
        if (pct < 10) pct *= 10;
        ebPrice = Math.floor((coachFull * pct) / 100 / 5) * 5;
      }
    }
    return {
      trainNo: t.TrainNumber,
      dep: t.DepartureTime,
      arr: t.DestinationTime,
      duration: t.Duration,
      durMin: durMin,
      depDiff: depMin - targetMin,
      stops: stops,
      isDirect: stops <= 5,
      nonReservedCar: t.NonReservedCar || '',
      earlyBird: eb ? eb.Name + eb.Value : null,
      earlyBirdPrice: ebPrice,
    };
  });

  const picked = [];
  const pickOne = (item, tag) => {
    if (!item || picked.some((p) => p.trainNo === item.trainNo)) return;
    picked.push(Object.assign({}, item, { tag: tag }));
  };
  const onOrAfter = enriched.filter((t) => t.depDiff >= 0);
  const pool = onOrAfter.length ? onOrAfter : enriched;

  if (preferDirect) {
    const bySpeed = pool.slice().sort((a, b) => a.stops - b.stops || a.durMin - b.durMin || a.depDiff - b.depDiff);
    for (let i = 0; i < bySpeed.length && picked.length < 3; i++) {
      pickOne(bySpeed[i], bySpeed[i].isDirect ? '直達優先' : '少停推薦（停' + bySpeed[i].stops + '站）');
    }
  } else {
    pickOne(pool[0], '最貼近時段');
    const ebTrain = pool.find((t) => t.earlyBird && t.trainNo !== (pool[0] && pool[0].trainNo));
    if (ebTrain) pickOne(ebTrain, '省錢首選 ' + ebTrain.earlyBird);
    const fastest = pool.slice().sort((a, b) => a.durMin - b.durMin || a.depDiff - b.depDiff)[0];
    if (fastest) pickOne(fastest, fastest.isDirect ? '最快直達' : '行車最快');
    for (let i = 0; i < pool.length && picked.length < 3; i++) {
      pickOne(pool[i], pool[i].earlyBird ? '早鳥 ' + pool[i].earlyBird : '彈性備選');
    }
  }
  picked.sort((a, b) => parseMinutes_(a.dep) - parseMinutes_(b.dep));

  const lines = [
    '🚄 高鐵推薦｜' + fromSt.name + ' → ' + toSt.name,
    '📅 ' + dateLabel + ' ' + timeStr + ' 前後',
    '💰 標準全票 $' + (coachFull || '?') + '｜自由座 $' + (unreservedFull || '?') + '｜商務 $' + (businessFull || '?'),
    '──────────────',
  ];
  const nums = ['1️⃣', '2️⃣', '3️⃣'];
  for (let i = 0; i < Math.min(3, picked.length); i++) {
    const t = picked[i];
    const typeTag = t.isDirect ? '直達' : '停' + t.stops + '站';
    lines.push(nums[i] + ' 【' + t.trainNo + ' 次】' + t.dep + ' → ' + t.arr + '（' + t.duration + '｜' + typeTag + '）');
    const meta = ['🏷️ ' + t.tag];
    if (t.earlyBird) meta.push('🐦 ' + t.earlyBird + (t.earlyBirdPrice ? ' 約$' + t.earlyBirdPrice : ''));
    else meta.push('早鳥：依實際餘位');
    if (t.nonReservedCar) meta.push('自由座 ' + t.nonReservedCar + ' 節');
    lines.push('   ' + meta.join(' · '));
  }
  lines.push('──────────────');
  lines.push('📱 確認班次後，請直接開啟「T-EX 行動購票 App」輸入車次訂票付款取票（AI 不觸碰驗證碼與信用卡）。');
  return lines.join('\n');
}

/* ============================================================================
 * TIER 1 FAST RESOURCE C: TWSE Official MIS + Exact Moving Averages (Direct GAS, ~1s)
 * ========================================================================== */

const TWSE_ALIASES_ = {
  台積電: '2330',
  鴻海: '2317',
  聯發科: '2454',
  台達電: '2308',
  廣達: '2382',
  元大台灣50: '0050',
  高股息: '0056',
};

function isTWSEQuery_(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 60 || raw.indexOf('\n') !== -1) return false;
  if (/^(?:總結|总结|摘要|整理|分析|幫我總結|幫我整理|幫我看|看一下|翻譯|翻译|改寫|改写|評一下|评一下)/.test(raw)) return false;
  if (/大盤|加權指數|台股指數|台灣大盤|十年線|五年線|半年線|年線|季線|月線/.test(raw)) return true;
  if (/(?:股價|行情|現價|收盤價|台股)\s*\d{4,6}[A-Z]?/i.test(raw)) return true;
  if (/\d{4,6}\s*(?:股價|行情|現價|收盤)/.test(raw)) return true;
  const names = Object.keys(TWSE_ALIASES_);
  for (let i = 0; i < names.length; i++) {
    if (raw.indexOf(names[i]) !== -1 && /股價|多少|現價|行情|收盤/.test(raw)) return true;
  }
  return false;
}

function fmtNum_(n) {
  if (!isFinite(n)) return '—';
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtSigned_(n) {
  if (!isFinite(n)) return '—';
  return (n > 0 ? '+' : '') + fmtNum_(n);
}

function fetchTwseMisGas_(exCh) {
  const url = 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=' + encodeURIComponent(exCh) + '&json=1&delay=0';
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) return null;
  const json = JSON.parse(res.getContentText());
  return (json && json.msgArray && json.msgArray[0]) || null;
}

function queryTWSEGas_(text) {
  const raw = String(text || '').trim();
  let stockCode = null;
  if (!/大盤|加權指數|台股指數|台灣大盤|十年線|五年線|半年線|年線|季線|月線/.test(raw)) {
    const m = raw.match(/(?:^|[^\d])(\d{4,6}[A-Z]?)(?:[^\d]|$)/i);
    if (m) stockCode = m[1].toUpperCase();
    else {
      const names = Object.keys(TWSE_ALIASES_);
      for (let i = 0; i < names.length; i++) {
        if (raw.indexOf(names[i]) !== -1) {
          stockCode = TWSE_ALIASES_[names[i]];
          break;
        }
      }
    }
  }

  if (stockCode) {
    let row = fetchTwseMisGas_('tse_' + stockCode + '.tw');
    if (!row || !row.c) row = fetchTwseMisGas_('otc_' + stockCode + '.tw');
    if (!row || !row.c) throw new Error('查無股票代號 ' + stockCode + ' 的證交所／櫃買即時報價');
    const price = Number(row.z) || Number(row.y);
    const prev = Number(row.y);
    const diff = isFinite(price) && isFinite(prev) ? price - prev : NaN;
    const pct = isFinite(diff) && prev > 0 ? (diff / prev) * 100 : NaN;
    const trend = diff > 0 ? '🔺' : diff < 0 ? '🟢' : '➖';
    const dateStr = row.d ? row.d.slice(0, 4) + '/' + row.d.slice(4, 6) + '/' + row.d.slice(6, 8) : '';
    return [
      '📈 台股官方即時報價｜' + (row.n || stockCode) + '（' + row.c + '）',
      '🕒 ' + dateStr + ' ' + (row.t || '') + '（TWSE MIS）',
      '──────────────',
      trend + ' 成交價：' + fmtNum_(price) + '（' + fmtSigned_(diff) + ' / ' + fmtSigned_(pct) + '%）',
      '• 昨收：' + fmtNum_(prev) + '｜開盤：' + fmtNum_(Number(row.o)),
      '• 最高：' + fmtNum_(Number(row.h)) + '｜最低：' + fmtNum_(Number(row.l)),
      '• 累計成交量：' + Number(row.v || 0).toLocaleString('en-US') + ' 張',
      '──────────────',
      'ℹ️ 資料來源：台灣證券交易所公開資訊（純查詢，非投資建議）。',
    ].join('\n');
  }

  // TAIEX Index + 12y exact moving averages
  const mis = fetchTwseMisGas_('tse_t00.tw');
  const yRes = UrlFetchApp.fetch('https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?range=12y&interval=1d', {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    muteHttpExceptions: true,
  });
  const yJson = yRes.getResponseCode() === 200 ? JSON.parse(yRes.getContentText()) : {};
  const rawCloses = (yJson.chart && yJson.chart.result && yJson.chart.result[0] && yJson.chart.result[0].indicators.quote[0].close) || [];
  const closes = rawCloses.filter((v) => typeof v === 'number' && isFinite(v));
  const ma = (n) => (closes.length >= n ? closes.slice(-n).reduce((a, b) => a + b, 0) / n : NaN);

  const current = Number(mis && mis.z) || closes[closes.length - 1];
  const prev = Number(mis && mis.y);
  const diff = isFinite(current) && isFinite(prev) ? current - prev : NaN;
  const pct = isFinite(diff) && prev > 0 ? (diff / prev) * 100 : NaN;
  const trend = diff > 0 ? '🔺' : diff < 0 ? '🟢' : '➖';
  const dateStr = mis && mis.d ? mis.d.slice(0, 4) + '/' + mis.d.slice(4, 6) + '/' + mis.d.slice(6, 8) : '';
  const bias = (m) => (isFinite(current) && isFinite(m) && m > 0 ? '（' + (current >= m ? '+' : '') + (((current - m) / m) * 100).toFixed(1) + '%）' : '');

  const ma5 = ma(5), ma20 = ma(20), ma60 = ma(60), ma120 = ma(120), ma240 = ma(240), ma1200 = ma(1200), ma2400 = ma(2400);
  return [
    '📊 台股加權指數（TWSE 官方實算）',
    '🕒 ' + dateStr + ' ' + ((mis && mis.t) || '') + '｜近 ' + closes.length + ' 交易日精準均線',
    '──────────────',
    trend + ' 加權指數：' + fmtNum_(current) + '（' + fmtSigned_(diff) + ' / ' + fmtSigned_(pct) + '%）',
    '• 開 ' + fmtNum_(Number(mis && mis.o)) + '｜高 ' + fmtNum_(Number(mis && mis.h)) + '｜低 ' + fmtNum_(Number(mis && mis.l)),
    '──────────────',
    '📐 各期均線（與現價乖離率）：',
    '• 週線 (5日)：' + fmtNum_(ma5) + bias(ma5),
    '• 月線 (20日)：' + fmtNum_(ma20) + bias(ma20),
    '• 季線 (60日)：' + fmtNum_(ma60) + bias(ma60),
    '• 半年線 (120日)：' + fmtNum_(ma120) + bias(ma120),
    '• 年線 (240日)：' + fmtNum_(ma240) + bias(ma240),
    '• 五年線 (1200日)：' + fmtNum_(ma1200) + bias(ma1200),
    '• 十年線 (2400日)：' + fmtNum_(ma2400) + bias(ma2400),
    '──────────────',
    'ℹ️ 資料來源：證交所 MIS 即時行情＋^TWII 歷史收盤精準實算（0 AI 幻覺，非投資建議）。',
  ].join('\n');
}

function getLineGroupInfo_(token, groupId) {
  const id = String(groupId || '').trim();
  const isRoom = id.indexOf('R') === 0;
  const info = {
    id: id,
    type: isRoom ? 'room' : 'group',
    active: false,
    name: isRoom ? '(多人聊天室，LINE無群組名稱)' : '(未知或已退群)',
    memberCount: null,
  };
  if (!token || !id) return info;

  if (!isRoom) {
    try {
      const sumRes = UrlFetchApp.fetch('https://api.line.me/v2/bot/group/' + encodeURIComponent(id) + '/summary', {
        method: 'get',
        headers: { Authorization: 'Bearer ' + token },
        muteHttpExceptions: true,
      });
      if (sumRes.getResponseCode() === 200) {
        const sum = JSON.parse(sumRes.getContentText() || '{}');
        info.active = true;
        if (sum.groupName) info.name = String(sum.groupName);
      }
    } catch (e) {}
  }

  try {
    const cntUrl = isRoom
      ? 'https://api.line.me/v2/bot/room/' + encodeURIComponent(id) + '/members/count'
      : 'https://api.line.me/v2/bot/group/' + encodeURIComponent(id) + '/members/count';
    const cntRes = UrlFetchApp.fetch(cntUrl, {
      method: 'get',
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true,
    });
    if (cntRes.getResponseCode() === 200) {
      const cnt = JSON.parse(cntRes.getContentText() || '{}');
      info.active = true;
      if (typeof cnt.count === 'number') info.memberCount = cnt.count;
    }
  } catch (e) {}

  return info;
}

function listAuthorizedGroups_(props) {
  const ids = props.allowedGroups || [];
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    out.push(getLineGroupInfo_(props.lineToken, ids[i]));
  }
  return out;
}

function removeAuthorizedGroup_(groupId) {
  const target = String(groupId || '').trim();
  if (!target) return { removed: false, remaining: [] };
  const raw = PropertiesService.getScriptProperties().getProperty('ALLOWED_GROUP_IDS') || '';
  const list = raw
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(Boolean);
  const next = list.filter(function (id) {
    return id !== target;
  });
  if (next.length !== list.length) {
    PropertiesService.getScriptProperties().setProperty('ALLOWED_GROUP_IDS', next.join(','));
    return { removed: true, remaining: next };
  }
  return { removed: false, remaining: list };
}

function lineLeaveGroupOrRoom_(token, targetId) {
  const id = String(targetId || '').trim();
  if (!token || !id) return { ok: false, code: 0 };
  const isRoom = id.indexOf('R') === 0;
  const url = isRoom
    ? 'https://api.line.me/v2/bot/room/' + encodeURIComponent(id) + '/leave'
    : 'https://api.line.me/v2/bot/group/' + encodeURIComponent(id) + '/leave';
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  return { ok: code >= 200 && code < 300, code: code };
}

function formatGroupListMessage_(groups) {
  if (!groups || !groups.length) {
    return '📋 目前沒有任何已授權的群組或聊天室。';
  }
  const lines = ['📋 目前已授權群組清單（共 ' + groups.length + ' 組）', '──────────────'];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const status = g.active ? '🟢 仍在群' : '🔴 已退群/無權限';
    const cnt = typeof g.memberCount === 'number' ? '（' + g.memberCount + '人）' : '';
    lines.push(i + 1 + '. ' + g.name + cnt + '｜' + status + '｜' + g.id.slice(0, 8) + '…');
  }
  lines.push('──────────────');
  lines.push('🧹 私聊清理指令（僅限本人）：');
  lines.push('• 小幫手 移除群組 編號 → 只停用不退群');
  lines.push('• 小幫手 退出群組 編號 → 停用＋自動退群');
  lines.push('• 群內亦可喊「小幫手 解綁群組」或「小幫手 退出群組」');
  return lines.join('\n');
}

/* ============================================================================
 * HTTP ENDPOINTS: Local Pull (doGet) + LINE Webhook & Complete (doPost)
 * ========================================================================== */

function doGet(e) {
  const props = getProps_();
  const action = (e && e.parameter && e.parameter.action) || '';
  const secret = (e && e.parameter && e.parameter.secret) || '';

  if (!props.pollSecret || secret !== props.pollSecret) {
    return jsonResponse_({ ok: false, error: 'unauthorized' });
  }

  if (action === 'ping') {
    CacheService.getScriptCache().put(PC_HEARTBEAT_KEY, String(Date.now()), PC_HEARTBEAT_TTL_SEC);
    const busy = Boolean(CacheService.getScriptCache().get(MUSE_LOCK_KEY));
    return jsonResponse_({ ok: true, service: 'ai-factory-line-queue', version: '7.9', museBusy: busy, ts: new Date().toISOString() });
  }

  if (action === 'groups') {
    const groups = listAuthorizedGroups_(props);
    return jsonResponse_({ ok: true, count: groups.length, groups: groups });
  }

  if (action === 'removeGroup') {
    const gid = (e && e.parameter && e.parameter.groupId) || '';
    const res = removeAuthorizedGroup_(gid);
    return jsonResponse_({ ok: true, removed: res.removed, remainingCount: res.remaining.length });
  }

  // Secure image proxy: local poller fetches LINE image bytes via GAS so LINE token never leaves GAS
  if (action === 'image') {
    const messageId = (e && e.parameter && e.parameter.messageId) || '';
    if (!messageId || !/^[A-Za-z0-9_-]+$/.test(messageId)) {
      return jsonResponse_({ ok: false, error: 'invalid messageId' });
    }
    const res = UrlFetchApp.fetch('https://api-data.line.me/v2/bot/message/' + encodeURIComponent(messageId) + '/content', {
      method: 'get',
      headers: { Authorization: 'Bearer ' + props.lineToken },
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) {
      return jsonResponse_({ ok: false, error: 'line content http ' + res.getResponseCode() });
    }
    const blob = res.getBlob();
    const bytes = blob.getBytes();
    if (bytes.length > 8 * 1024 * 1024) {
      return jsonResponse_({ ok: false, error: 'image too large (>8MB)' });
    }
    return jsonResponse_({
      ok: true,
      mimeType: blob.getContentType() || 'image/jpeg',
      size: bytes.length,
      base64: Utilities.base64Encode(bytes),
    });
  }

  if (action === 'pull') {
    // Refresh PC online heartbeat (25s TTL; poller calls every 4s)
    CacheService.getScriptCache().put(PC_HEARTBEAT_KEY, String(Date.now()), PC_HEARTBEAT_TTL_SEC);
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      const sheet = getQueueSheet_();
      const rows = sheet.getDataRange().getValues();
      const nowMs = Date.now();
      for (let i = 1; i < rows.length; i++) {
        if (rows[i][4] === 'PENDING') {
          const createdMs = new Date(rows[i][1]).getTime();
          // Skip stale jobs older than 90s (e.g. from overnight sleep) so replyToken never wastes compute
          if (isFinite(createdMs) && nowMs - createdMs > 90000) {
            sheet.getRange(i + 1, 5).setValue('EXPIRED');
            sheet.getRange(i + 1, 7).setValue(new Date().toISOString());
            continue;
          }
          const now = new Date().toISOString();
          sheet.getRange(i + 1, 5).setValue('PROCESSING');
          sheet.getRange(i + 1, 7).setValue(now);
          return jsonResponse_({
            ok: true,
            job: {
              row: i + 1,
              id: rows[i][0],
              targetId: rows[i][2],
              text: rows[i][3],
              sourceType: rows[i][7] || (String(rows[i][2]).startsWith('C') ? 'group' : 'user'),
              imageMessageId: String(rows[i][9] || ''),
            },
          });
        }
      }
      return jsonResponse_({ ok: true, job: null });
    } finally {
      lock.releaseLock();
    }
  }

  return jsonResponse_({ ok: false, error: 'unknown action' });
}

function doPost(e) {
  const props = getProps_();
  let body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return jsonResponse_({ ok: false, error: 'invalid json' });
  }

  // Case 1: Local Poller reporting result back to GAS -> Release MUSE_LOCK + Reply/Push to LINE
  if (body.action === 'complete') {
    if (!props.pollSecret || body.secret !== props.pollSecret) {
      return jsonResponse_({ ok: false, error: 'unauthorized' });
    }
    // Always release traffic-light lock as soon as local Muse finishes (or errors)
    CacheService.getScriptCache().remove(MUSE_LOCK_KEY);

    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      const sheet = getQueueSheet_();
      const rows = sheet.getDataRange().getValues();
      for (let i = 1; i < rows.length; i++) {
        if (String(rows[i][0]) === String(body.id)) {
          const targetId = String(rows[i][2]);
          const replyToken = String(rows[i][8] || '');
          const status = body.ok === false ? 'ERROR' : 'DONE';
          const outText = String(body.resultText || '查詢完成');
          sheet.getRange(i + 1, 5).setValue(status);
          sheet.getRange(i + 1, 6).setValue(outText);
          sheet.getRange(i + 1, 7).setValue(new Date().toISOString());

          const messages = [];
          if (body.imageBase64) {
            try {
              const imgUrls = saveImageToDriveUrl_(body.imageBase64, body.imageMimeType || 'image/jpeg', body.id);
              messages.push({
                type: 'image',
                originalContentUrl: imgUrls.originalContentUrl,
                previewImageUrl: imgUrls.previewImageUrl,
              });
            } catch (driveErr) {
              messages.push({ type: 'text', text: '⚠️ 圖片已生成，但上傳 Google Drive 失敗：' + String(driveErr) });
            }
          }
          if (outText) {
            messages.push({ type: 'text', text: outText.slice(0, 4900) });
          }

          let delivery = { mode: 'reply', ok: false, code: 0, body: '' };
          if (replyToken) {
            const rRes = lineReplyMessages_(props.lineToken, replyToken, messages);
            delivery = { mode: 'reply', ok: rRes.ok, code: rRes.code, body: rRes.body };
          }
          if (!delivery.ok) {
            const pRes = linePushMessages_(props.lineToken, targetId, messages);
            delivery = { mode: 'push', ok: pRes.ok, code: pRes.code, body: pRes.body };
          }
          return jsonResponse_({ ok: true, status: status, push: delivery });
        }
      }
      return jsonResponse_({ ok: false, error: 'job not found' });
    } finally {
      lock.releaseLock();
    }
  }

  // Case 2: LINE Messaging API Webhook
  const events = Array.isArray(body.events) ? body.events : [];
  if (!events.length) {
    return jsonResponse_({ ok: true, message: 'webhook verified' });
  }

  const sheet = getQueueSheet_();
  const cache = CacheService.getScriptCache();

  for (let idx = 0; idx < events.length; idx++) {
    const ev = events[idx];
    const source = ev.source || {};
    const sourceType = source.type || 'user';
    const userId = source.userId || '';
    const groupId = source.groupId || source.roomId || '';
    const targetId = groupId || userId;
    const replyToken = ev.replyToken || '';

    // Auto-unbind when Bot leaves or is removed from a group/room
    if (ev.type === 'leave' && groupId) {
      removeAuthorizedGroup_(groupId);
      continue;
    }

    if (ev.type !== 'message' || !ev.message) continue;
    const isOwner = props.allowedUsers.length > 0 && props.allowedUsers.indexOf(userId) !== -1;

    // --- Silent Image Memory (zero spam on morning greetings / life photos) ---
    if (ev.message.type === 'image') {
      const authorized =
        sourceType === 'group' || sourceType === 'room'
          ? props.allowedGroups.indexOf(groupId) !== -1
          : props.allowedUsers.length === 0 || isOwner;
      if (authorized && targetId && ev.message.id) {
        cache.put('LAST_IMG_' + targetId, String(ev.message.id), 600);
      }
      continue;
    }

    if (ev.message.type !== 'text') continue;
    const text = String(ev.message.text || '').trim();

    // --- Group / Room authorization & wake-word gate ---
    if (sourceType === 'group' || sourceType === 'room') {
      if (/^(?:小幫手|萬能小幫手)\s*綁定群組$/.test(text)) {
        if (!isOwner) continue;
        const list = props.allowedGroups.slice();
        if (groupId && list.indexOf(groupId) === -1) {
          list.push(groupId);
          PropertiesService.getScriptProperties().setProperty('ALLOWED_GROUP_IDS', list.join(','));
        }
        lineReply_(
          props.lineToken,
          replyToken,
          '✅ 已將本群組加入授權白名單！\n\n現在大家只要開頭點名就能用（平常聊天與早安圖不打擾）：\n• 高鐵 明天早上9點 台北到左營（秒回）\n• 小幫手 查大盤十年線（秒回）\n• 照顧 長照補助方案有哪些？（查專屬照護手冊）\n• 傳照片再打「小幫手 看圖 比價」\n• 小幫手 生一張生日賀卡…'
        );
        continue;
      }
      if (/^(?:小幫手|萬能小幫手)\s*解綁群組$/.test(text)) {
        if (!isOwner) continue;
        const r = removeAuthorizedGroup_(groupId);
        lineReply_(
          props.lineToken,
          replyToken,
          r.removed ? '🧹 已將本群組從授權白名單移除（僅靜音停用，不退群）。' : 'ℹ️ 本群組原本就未在授權白名單中。'
        );
        continue;
      }
      if (/^(?:小幫手|萬能小幫手)\s*退出群組$/.test(text)) {
        if (!isOwner) continue;
        removeAuthorizedGroup_(groupId);
        lineReply_(props.lineToken, replyToken, '👋 已解除本群組授權並自動退出群組，後會有期！');
        lineLeaveGroupOrRoom_(props.lineToken, groupId);
        continue;
      }
      if (props.allowedGroups.indexOf(groupId) === -1) continue;
      if (!GROUP_WAKE_REGEX.test(text)) continue;
    } else {
      if (props.allowedUsers.length > 0 && !isOwner) {
        lineReply_(props.lineToken, replyToken, '此小幫手僅限本人或授權群組使用。');
        continue;
      }
    }

    const cleanText = stripWakePrefix_(text);

    // Owner-only group management commands (works in 1-on-1 or authorized group)
    if (isOwner && /^(?:查群組清單|查群組|群組清單)$/.test(cleanText)) {
      const groups = listAuthorizedGroups_(props);
      lineReply_(props.lineToken, replyToken, formatGroupListMessage_(groups));
      continue;
    }
    const rmMatch = isOwner ? cleanText.match(/^(移除群組|退出群組)\s+([A-Za-z0-9]+)$/) : null;
    if (rmMatch) {
      const wantLeave = rmMatch[1] === '退出群組';
      const tokenArg = rmMatch[2];
      let targetRemoveId = '';
      if (/^\d+$/.test(tokenArg)) {
        const idxNum = Number(tokenArg) - 1;
        if (idxNum >= 0 && idxNum < props.allowedGroups.length) targetRemoveId = props.allowedGroups[idxNum];
      } else {
        targetRemoveId =
          props.allowedGroups.find(function (id) {
            return id === tokenArg || id.indexOf(tokenArg) === 0;
          }) || '';
      }
      if (!targetRemoveId) {
        lineReply_(props.lineToken, replyToken, '❌ 找不到對應群組「' + tokenArg + '」，請先輸入「小幫手 查群組清單」確認編號。');
      } else {
        const info = getLineGroupInfo_(props.lineToken, targetRemoveId);
        removeAuthorizedGroup_(targetRemoveId);
        if (wantLeave) {
          const lv = lineLeaveGroupOrRoom_(props.lineToken, targetRemoveId);
          lineReply_(
            props.lineToken,
            replyToken,
            '👋 已解綁並退出：' + info.name + '（' + targetRemoveId.slice(0, 8) + '…｜leave ' + (lv.ok ? '成功' : 'HTTP ' + lv.code) + '）'
          );
        } else {
          lineReply_(props.lineToken, replyToken, '🧹 已從白名單移除（僅停用不退群）：' + info.name + '（' + targetRemoveId.slice(0, 8) + '…）');
        }
      }
      continue;
    }

    const isApprovalCmd = /^(?:允許|允许|allow|拒絕|拒绝|deny)$/i.test(cleanText);

    // Owner-only security gate for remote Muse web-access Allow/Deny
    if (isApprovalCmd && props.allowedUsers.length > 0 && !isOwner) {
      lineReply_(props.lineToken, replyToken, '🔐 為確保安全，遠端核准外部網站存取僅限管理員本人操作。');
      continue;
    }

    // --- TIER 1: External Fast Resources (Direct GAS 1-2s FREE Reply, 24/7, no Muse lock!) ---
    if (!isApprovalCmd && !IMAGE_INTENT_REGEX.test(cleanText)) {
      if (isTHSRQuery_(cleanText)) {
        try {
          const thsrReply = queryTHSRGas_(cleanText);
          lineReply_(props.lineToken, replyToken, thsrReply);
        } catch (err) {
          lineReply_(props.lineToken, replyToken, '❌ 高鐵查詢失敗：' + String(err.message || err));
        }
        continue;
      }
      if (isTWSEQuery_(cleanText)) {
        try {
          const twseReply = queryTWSEGas_(cleanText);
          lineReply_(props.lineToken, replyToken, twseReply);
        } catch (err) {
          lineReply_(props.lineToken, replyToken, '❌ 台股行情查詢失敗：' + String(err.message || err));
        }
        continue;
      }
    }

    // --- Optional Image Attachment for 看圖 / 比價 (only when command starts with 看圖/比價/這張圖) ---
    let imageMessageId = '';
    if (IMAGE_INTENT_REGEX.test(cleanText)) {
      imageMessageId = cache.get('LAST_IMG_' + targetId) || '';
      if (!imageMessageId) {
        lineReply_(
          props.lineToken,
          replyToken,
          '📷 請先傳一張商品、菜單或照片，再於 10 分鐘內回覆「小幫手 看圖 比價」（或「小幫手 看圖 查評價／翻譯」）！'
        );
        continue;
      }
    }

    // --- TIER 2: Scarce Local Resource (Muse / NotebookLM) -> Heartbeat + Traffic-Light Gate ---
    if (!cache.get(PC_HEARTBEAT_KEY)) {
      lineReply_(
        props.lineToken,
        replyToken,
        '😴 家裡電腦目前休眠／離線中，AI 查詢、看圖、畫賀卡與照護手冊暫時下班囉！\n⚡ 高鐵時刻表與台股大盤 24 小時都能隨時秒查。'
      );
      continue;
    }

    const jobId = 'job_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
    if (!isApprovalCmd) {
      const lock = LockService.getScriptLock();
      lock.waitLock(5000);
      let busyJob = null;
      try {
        busyJob = cache.get(MUSE_LOCK_KEY);
        if (!busyJob) {
          cache.put(MUSE_LOCK_KEY, jobId, MUSE_LOCK_TTL_SEC);
        }
      } finally {
        lock.releaseLock();
      }
      if (busyJob) {
        lineReply_(
          props.lineToken,
          replyToken,
          '🚦 小幫手目前正在幫另一個查詢／畫圖忙線中，請約 25 秒後再問一次喔！\n（查高鐵與台股大盤不需排隊，可隨時秒查 ⚡）'
        );
        continue;
      }
    }

    const now = new Date().toISOString();
    sheet.appendRow([jobId, now, targetId, text, 'PENDING', '', now, sourceType, replyToken, imageMessageId]);
  }

  return jsonResponse_({ ok: true });
}
