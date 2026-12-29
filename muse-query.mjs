#!/usr/bin/env node
/**
 * Route B: General Research / Q&A via Isolated Headless Muse (muse-browser)
 * - Strictly locked to `enginePref: 'headless'` (NEVER touches daily Chrome).
 * - Resolves `muse-bridge.mjs` automatically from ~/.config/orca-muse-browser/mcp-entry.json
 *   or MUSE_BRIDGE_PATH env var.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

let cachedBridge = null
let cachedHeadless = null
let lastMuseActivityAt = 0
const lastReplyBySession = new Map()
const STALE_RELOAD_MS = 3 * 60 * 1000 // Reload muse.ai if idle > 3 min to prevent stale WebSocket

function resolveMuseBridgePath() {
  const fromEnv = String(process.env.MUSE_BRIDGE_PATH || '').trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  // Auto-discover from Orca muse-browser plugin registration
  const entryJson = join(homedir(), '.config', 'orca-muse-browser', 'mcp-entry.json')
  if (existsSync(entryJson)) {
    try {
      const mcpPath = JSON.parse(readFileSync(entryJson, 'utf8'))?.path || ''
      if (mcpPath) {
        const sibling = join(dirname(mcpPath), 'muse-bridge.mjs')
        if (existsSync(sibling)) return sibling
      }
    } catch {
      // ignore malformed entry file
    }
  }

  return ''
}

async function getMuseBridge() {
  if (cachedBridge) return cachedBridge
  const bridgePath = resolveMuseBridgePath()
  if (!bridgePath) {
    throw new Error(
      '找不到 muse-bridge.mjs。請確認已在 Orca 安裝 Muse (Unofficial) 外掛，或在 .env 設定 MUSE_BRIDGE_PATH。'
    )
  }
  const mod = await import(pathToFileURL(bridgePath).href)
  if (typeof mod.createMuseBridge !== 'function') {
    throw new Error('muse-bridge.mjs 未匯出 createMuseBridge')
  }
  const headlessPath = join(dirname(bridgePath), 'headless-browser.mjs')
  if (existsSync(headlessPath)) {
    const hMod = await import(pathToFileURL(headlessPath).href)
    if (typeof hMod.createHeadlessBrowser === 'function') {
      cachedHeadless = hMod.createHeadlessBrowser()
    }
  }
  cachedBridge = mod.createMuseBridge({
    enginePref: 'headless', // 🔒 Strictly isolated headless Chrome; never daily Chrome
    headlessBrowser: cachedHeadless || undefined,
    replyTimeoutMs: Math.max(30000, Number(process.env.MUSE_TIMEOUT_MS || 90000)),
  })
  return cachedBridge
}

async function reloadIfStale(force = false) {
  if (!cachedHeadless) return
  if (!force && lastMuseActivityAt > 0 && Date.now() - lastMuseActivityAt < STALE_RELOAD_MS) return
  try {
    await cachedHeadless.evaluate('location.reload(); true', 10000)
    await new Promise((r) => setTimeout(r, 5000))
  } catch {
    // ignore reload errors; checkStatus/sendMessage will surface real connectivity issues
  }
}

async function checkPendingApproval() {
  if (!cachedHeadless) return null
  try {
    const r = await cachedHeadless.evaluate(
      `(() => {
        const t = document.body?.innerText || '';
        if (!/Approval required|Needs approval/i.test(t)) return null;
        const m =
          t.match(/Needs approval\\s*·\\s*([^\\n]+)/i) ||
          t.match(/Allow Muse to access content in\\s+([^?\\n]+)/i) ||
          t.match(/Starting with\\s+([^\\n]+)/i);
        return m ? m[1].trim() : '外部網站或服務';
      })()`,
      5000
    )
    return r?.value || null
  } catch {
    return null
  }
}

export async function resolvePendingApproval(decision, opts = {}) {
  const wantAllow = decision === 'allow'
  const bridge = await getMuseBridge()
  const pendingDomain = await checkPendingApproval()
  if (!pendingDomain) {
    return { ok: false, message: '目前沒有等待核准的 Muse 請求，對話正常運作中。' }
  }

  // Record current latest assistant message before clicking Allow so we can detect the new reply
  let beforeLastId = ''
  let targetSessionId = opts.sessionId ? String(opts.sessionId) : null
  let targetIsPrimary = opts.sessionId ? Boolean(opts.isPrimary) : true
  try {
    if (!targetSessionId) {
      const curPath = (await cachedHeadless?.evaluate('location.pathname', 4000))?.value || ''
      const m = String(curPath).match(/^\/thread\/([^/]+)/)
      if (m) {
        targetSessionId = m[1]
        targetIsPrimary = false
      } else {
        const list = await bridge.listSessions({ forceLive: true })
        const primary = list?.sessions?.find((s) => s.isPrimary)
        targetSessionId = primary?.sessionId || null
        targetIsPrimary = true
      }
    }
    if (targetSessionId) {
      const h = await bridge.readHistory({
        sessionId: targetSessionId,
        isPrimary: targetIsPrimary,
        forceLive: true,
        limit: 10,
      })
      const lastAst = [...(h?.messages || [])].reverse().find((m) => m.role === 'assistant')
      beforeLastId = lastAst?.id || ''
    }
  } catch {
    // ignore snapshot errors
  }

  const r = await cachedHeadless.evaluate(
    `(() => {
      const wantAllow = ${wantAllow ? 'true' : 'false'};
      const btns = [...document.querySelectorAll('button')].filter(b => b.offsetParent !== null);
      const btn = btns.find(b => {
        const label = (b.innerText || '').trim().toLowerCase();
        return wantAllow
          ? (label === 'allow' || label === 'allow for this task')
          : label === 'deny';
      });
      if (!btn) return { clicked: false };
      btn.click();
      return { clicked: true, label: (btn.innerText || '').trim() };
    })()`,
    8000
  )
  if (!r?.value?.clicked) {
    return { ok: false, message: `找不到 Muse 畫面上的 ${wantAllow ? 'Allow' : 'Deny'} 按鈕，請稍後再試。` }
  }
  lastMuseActivityAt = Date.now()

  if (!wantAllow) {
    return {
      ok: true,
      domain: pendingDomain,
      decision,
      message: `🛑 已遠端點選「Deny（拒絕）」阻擋 ${pendingDomain}，Muse 已解除暫停恢復正常問答！`,
    }
  }

  // After clicking Allow, wait up to 45s for Muse to finish reading the URL and replying
  let newReply = ''
  const deadline = Date.now() + 45000
  let stableCount = 0
  let prevText = ''
  while (Date.now() < deadline && targetSessionId) {
    await new Promise((res) => setTimeout(res, 3000))
    const stillNeedsApproval = await checkPendingApproval()
    if (stillNeedsApproval) {
      return {
        ok: true,
        domain: pendingDomain,
        decision,
        message: `✅ 已放行 ${pendingDomain}，但 Muse 接著又請求存取「${stillNeedsApproval}」，請再回覆「小幫手 允許」或「小幫手 拒絕」。`,
      }
    }
    try {
      const h = await bridge.readHistory({
        sessionId: targetSessionId,
        isPrimary: targetIsPrimary,
        forceLive: true,
        limit: 10,
      })
      const lastAst = [...(h?.messages || [])].reverse().find((m) => m.role === 'assistant')
      const content = String(lastAst?.content || '').trim()
      if (lastAst && lastAst.id !== beforeLastId && content) {
        if (content === prevText && !lastAst.isStreaming) {
          stableCount++
          if (stableCount >= 2) {
            newReply = content
            break
          }
        } else {
          prevText = content
          stableCount = 0
        }
      }
    } catch {
      // keep polling until deadline
    }
  }

  if (newReply) {
    if (targetSessionId) lastReplyBySession.set(targetSessionId, newReply)
    lastMuseActivityAt = Date.now()
    const trimmed = newReply.length > 3600 ? `${newReply.slice(0, 3600)}…` : newReply
    return {
      ok: true,
      domain: pendingDomain,
      decision,
      message: `✅ 已放行 ${pendingDomain}，Muse 回覆如下：\n──────────────\n${trimmed}`,
    }
  }

  return {
    ok: true,
    domain: pendingDomain,
    decision,
    message: `✅ 已放行 ${pendingDomain}，但 Muse 讀取網頁時間較長尚未完成，請稍候再問一次即可。`,
  }
}

async function attachImageInMemory(image) {
  if (!cachedHeadless || !image?.base64) return
  const mimeType = image.mimeType || 'image/jpeg'
  const ext = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg'
  const fileName = image.fileName || `line-photo.${ext}`
  const r = await cachedHeadless.evaluate(
    `(async () => {
      const input = document.querySelector('input[type="file"]');
      if (!input) return { ok: false, error: '找不到 Muse 圖片上傳欄位' };
      const bin = atob(${JSON.stringify(image.base64)});
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], ${JSON.stringify(fileName)}, { type: ${JSON.stringify(mimeType)} });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(res => setTimeout(res, 2000));
      return { ok: true };
    })()`,
    15000
  )
  if (!r?.value?.ok) {
    throw new Error(r?.value?.error || '圖片附加至 Muse 失敗')
  }
}

async function extractGeneratedImageAsJpeg(messages) {
  if (!cachedHeadless || !Array.isArray(messages) || !messages.length) return null
  // Only inspect the VERY LAST assistant message so we never accidentally re-send an older image from earlier turns
  const lastAst = [...messages].reverse().find((m) => m.role === 'assistant')
  const imgMedia = (lastAst?.media || []).find((x) => x.kind === 'image' && (x.blobUrl || x.path))
  if (!imgMedia?.blobUrl) return null

  // Convert blob (often image/webp) to JPEG in browser memory via Canvas so LINE image message displays universally
  const r = await cachedHeadless.evaluate(
    `(async () => {
      const resp = await fetch(${JSON.stringify(imgMedia.blobUrl)});
      const blob = await resp.blob();
      const bmp = await createImageBitmap(blob);
      const maxDim = 1280;
      const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bmp, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
      const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      return { ok: true, base64, mimeType: 'image/jpeg', width: w, height: h };
    })()`,
    20000
  )
  if (!r?.value?.ok || !r.value.base64) return null
  return { base64: r.value.base64, mimeType: r.value.mimeType || 'image/jpeg' }
}

function isImageGenIntent(text) {
  return /生一張|生一张|畫一張|画一张|生成.*(?:圖|图|賀卡|贺卡|卡片|海報|海报)|做一張.*(?:圖|图|賀卡|贺卡|卡片)|賀卡|贺卡|改圖|改图|修圖|修图|改成|換背景|换背景|去背|重畫|重画|轉成.*(?:風格|风格|版)|改為.*(?:風格|风格|版)/.test(
    String(text || '')
  )
}

function buildMusePrompt(cleanQ, hasImage) {
  const q = cleanQ.replace(/\s+/g, ' ')
  const isoNote = '本次為獨立單次查詢，請勿引用先前無關對話；'
  if (hasImage && isImageGenIntent(q)) {
    return `${isoNote}請參考我附加的這張圖片，直接生成一張全新精美圖片並附上圖片回覆（不要只給文字描述，請實際生圖）：${q}`
  }
  if (hasImage) {
    const extraHint = /比價|比价/.test(q)
      ? '請先辨識圖片中的商品名稱、品牌與容量規格，再搜尋台灣常見通路（如 Momo、PChome、蝦皮、好市多或官網）整理目前參考價格區間與購買建議。'
      : '請先看懂這張圖片內容，再依使用者意圖簡潔回答。'
    return `請用繁體中文簡潔條列重點回答（適合手機 LINE 閱讀，控制在 500 字內，勿加冗長前言；${isoNote}請查完直接給最終答案，不要先回「正在查／稍後補上」等過渡訊息）。${extraHint}使用者需求：${q}`
  }
  if (isImageGenIntent(q)) {
    return `${isoNote}請直接生成一張精美圖片並附上圖片回覆（不要只給文字描述，請實際生圖）：${q}`
  }
  return `請用繁體中文簡潔條列重點回答（適合手機 LINE 閱讀，控制在 500 字內，勿加冗長前言；${isoNote}請查完直接給最終答案，若查無公開資料也請直接說明，不要先回「正在查／稍後補上」等過渡訊息）：${q}`
}

export async function askMuse(question, opts = {}) {
  const cleanQ = String(question || '').trim()
  if (!cleanQ) throw new Error('請輸入想查詢的問題')

  const bridge = await getMuseBridge()
  const pendingDomain = await checkPendingApproval()
  if (pendingDomain) {
    throw new Error(
      `⏸️ Muse 等待核准存取「${pendingDomain}」。請回覆「小幫手 允許」或「小幫手 拒絕」即可遠端解鎖！`
    )
  }
  await reloadIfStale(false)

  const sendOnce = async () => {
    const status = await bridge.checkStatus()
    if (!status.connected || status.needsLogin) {
      throw new Error('Muse 尚未連線或需要重新登入（請在 Orca Muse 面板點選「彈窗登入後台靜默版」）')
    }

    const newChat = Boolean(opts.newChat)
    let sessionId = opts.sessionId ? String(opts.sessionId) : null
    const isPrimary = !newChat && (opts.isPrimary !== undefined ? Boolean(opts.isPrimary) : !sessionId)
    if (isPrimary && !sessionId) {
      const list = await bridge.listSessions({ forceLive: true })
      const primary = list?.sessions?.find((s) => s.isPrimary)
      if (primary) sessionId = primary.sessionId
    }

    const sessionKey = sessionId || '__primary__'
    let beforeReplyText = lastReplyBySession.get(sessionKey) || ''
    if (!newChat && sessionId) {
      try {
        const h = await bridge.readHistory({ sessionId, isPrimary, forceLive: true, limit: 5 })
        const lastAst = [...(h?.messages || [])].reverse().find((m) => m.role === 'assistant')
        if (lastAst?.content) beforeReplyText = String(lastAst.content).trim()
      } catch {
        // fallback to in-memory lastReplyBySession
      }
    }

    // If attaching an image to a specific Side Chat, navigate to that Side Chat BEFORE injecting the file input
    if (opts.image?.base64) {
      const desiredPath = isPrimary ? '/' : sessionId ? `/thread/${sessionId}` : '/'
      await cachedHeadless?.evaluate(
        `(async () => {
          if (location.pathname === ${JSON.stringify(desiredPath)}) return true;
          const router = window.next && window.next.router;
          if (router && typeof router.push === 'function') {
            router.push(${JSON.stringify(desiredPath)});
            for (let i = 0; i < 40 && location.pathname !== ${JSON.stringify(desiredPath)}; i++) {
              await new Promise(r => setTimeout(r, 100));
            }
          } else {
            location.assign('https://muse.ai' + ${JSON.stringify(desiredPath)});
            await new Promise(r => setTimeout(r, 2500));
          }
          return true;
        })()`,
        10000
      )
      await attachImageInMemory(opts.image)
    }

    // Keep prompt single-line so web composer never splits on newline before submit
    const prompt = buildMusePrompt(cleanQ, Boolean(opts.image?.base64))

    const wantImageGen = isImageGenIntent(cleanQ)
    const res = await bridge.sendMessage({
      sessionId,
      isPrimary,
      newChat,
      text: prompt,
      includeMessages: true, // Always inspect the latest assistant message for any generated/edited image
    })

    if (!res?.ok || (!res.reply && !wantImageGen)) {
      throw new Error(res?.error || 'Muse 未回傳有效內容，請稍後再試')
    }

    const generatedImage = await extractGeneratedImageAsJpeg(res.messages)

    return {
      text: String(res.reply || (generatedImage ? '🎨 圖片已生成完成！' : '')).trim(),
      generatedImage,
      beforeReplyText,
      sessionKey,
    }
  }

  let out = await sendOnce()

  // Stale-reply guard: check if this query itself triggered a web-access approval prompt,
  // or if Muse returned the exact previous answer (works even on the first query after poller restart!).
  const afterApproval = await checkPendingApproval()
  if (afterApproval) {
    throw new Error(
      `⏸️ Muse 需要您核准存取「${afterApproval}」才能繼續。請回覆「小幫手 允許」或「小幫手 拒絕」即可遠端解鎖！`
    )
  }
  const prevRef = out.beforeReplyText || lastReplyBySession.get(out.sessionKey) || ''
  if (!out.generatedImage && prevRef && out.text === prevRef) {
    await reloadIfStale(true)
    out = await sendOnce()
    if (!out.generatedImage && prevRef && out.text === prevRef) {
      throw new Error('Muse 頁面連線剛逾時重整，未能取得新回覆，請再傳一次問題即可')
    }
  }

  lastMuseActivityAt = Date.now()
  lastReplyBySession.set(out.sessionKey, out.text)
  return opts.returnObject ? out : out.text
}

export function formatMuseLineMessage(question, reply, hasImage = false) {
  const trimmedReply = reply.length > 3800 ? `${reply.slice(0, 3800)}…\n（內容過長已截斷）` : reply
  return [
    hasImage ? `📷 萬能小幫手（看圖＋Muse）` : `🤖 萬能小幫手（Muse）`,
    `💬 需求：${question.slice(0, 80)}${question.length > 80 ? '…' : ''}`,
    `──────────────`,
    trimmedReply,
  ].join('\n')
}

// CLI self-test: node muse-query.mjs "左營高鐵站附近走路10分鐘評價高的咖啡廳推薦3間"
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())
if (isMain) {
  const q = process.argv.slice(2).join(' ').trim() || '台灣高鐵早鳥優惠最多幾折？請一句話回答。'
  try {
    const reply = await askMuse(q)
    console.log(formatMuseLineMessage(q, reply))
    process.exit(0)
  } catch (err) {
    console.error(`❌ Muse 查詢失敗：${err.message}`)
    process.exit(1)
  }
}
