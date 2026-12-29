#!/usr/bin/env node
/**
 * AI Factory Universal LINE Pull Worker (No Orca Cloud, No Public Tunnel)
 *
 * Dual-Route Architecture:
 *   Route A (Fast / Zero-Token): THSR official timetable lookup (thsr-query.mjs)
 *   Route B (Open Research):     Isolated headless Muse via muse-bridge.mjs (muse-query.mjs)
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isTHSRQuery, parseQueryText, searchTHSR, formatLineMessage } from './thsr-query.mjs'
import { isTWSEQuery, queryTWSE } from './twse-query.mjs'
import { isNLMQuery, askNotebookLM, formatNlmLineMessage } from './nlm-query.mjs'
import { askMuse, formatMuseLineMessage, resolvePendingApproval } from './muse-query.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

function loadEnv() {
  const envPath = join(__dirname, '.env')
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (!process.env[key]) process.env[key] = val
  }
}

loadEnv()

const GAS_URL = (process.env.GAS_WEBAPP_URL || '').trim()
const POLL_SECRET = (process.env.POLL_SECRET || '').trim()
const POLL_INTERVAL_MS = Math.max(1500, Number(process.env.POLL_INTERVAL_MS || 2000))
const ENABLE_MUSE_ROUTE = String(process.env.ENABLE_MUSE_ROUTE ?? 'true').toLowerCase() !== 'false'
const GROUP_SESSIONS_PATH = join(__dirname, 'group-sessions.json')

function loadGroupSessionsConfig() {
  if (!existsSync(GROUP_SESSIONS_PATH)) return null
  try {
    return JSON.parse(readFileSync(GROUP_SESSIONS_PATH, 'utf8'))
  } catch (err) {
    console.warn(`⚠️ 無法解析 group-sessions.json：${err.message}`)
    return null
  }
}

/**
 * Multi-tenant hard isolation (v8):
 * Route each LINE groupId/roomId strictly to its own dedicated Muse Side Chat sessionId.
 * Unmapped groups are blocked from Muse to guarantee zero cross-group context leakage.
 */
function resolveMuseSessionForJob(job) {
  const cfg = loadGroupSessionsConfig()
  if (!cfg || !cfg.sessions) return { sessionId: null, isPrimary: true, label: 'Main' }
  const targetId = String(job.targetId || '').trim()
  const entry = targetId ? cfg.sessions[targetId] : null
  if (entry && entry.sessionId) {
    return {
      sessionId: String(entry.sessionId),
      isPrimary: Boolean(entry.isPrimary),
      label: entry.label || targetId.slice(0, 8),
    }
  }
  const isGroupLike = job.sourceType === 'group' || job.sourceType === 'room'
  if (cfg.strictGroupIsolation !== false && isGroupLike) {
    throw new Error(
      '🔒 為防止跨群組對話串台，本群組尚未配對專屬 Muse 獨立對話室（高鐵、台股與無狀態照護手冊仍可正常使用）。'
    )
  }
  return { sessionId: null, isPrimary: true, label: 'Main' }
}

if (!GAS_URL || !POLL_SECRET) {
  console.error('❌ 請先建立 .env，並填入 GAS_WEBAPP_URL 與 POLL_SECRET（可參考 .env.example）')
  process.exit(1)
}

function stripWakePrefix(text) {
  return String(text || '')
    .trim()
    .replace(/^(?:[@＠]?\s*(?:高鐵查票小幫手|高鐵小幫手|萬能小幫手|小幫手)\s*[,，:：]?\s*)+/i, '')
    .trim()
}

async function pullJob() {
  const url = `${GAS_URL}?action=pull&secret=${encodeURIComponent(POLL_SECRET)}`
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`GAS pull HTTP ${res.status}`)
  const data = await res.json()
  if (!data.ok) throw new Error(`GAS pull error: ${data.error || 'unknown'}`)
  return data.job || null
}

async function fetchJobImage(messageId) {
  const url = `${GAS_URL}?action=image&secret=${encodeURIComponent(POLL_SECRET)}&messageId=${encodeURIComponent(messageId)}`
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`GAS image HTTP ${res.status}`)
  const data = await res.json()
  if (!data.ok || !data.base64) throw new Error(`下載圖片失敗：${data.error || 'unknown'}`)
  return { base64: data.base64, mimeType: data.mimeType || 'image/jpeg' }
}

async function completeJob(id, ok, resultText, generatedImage = null) {
  const payload = {
    action: 'complete',
    secret: POLL_SECRET,
    id,
    ok,
    resultText,
  }
  if (generatedImage?.base64) {
    payload.imageBase64 = generatedImage.base64
    payload.imageMimeType = generatedImage.mimeType || 'image/jpeg'
  }
  const res = await fetch(GAS_URL, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error(`GAS complete HTTP ${res.status}`)
  return res.json()
}

async function handleJob(job) {
  const rawText = String(job.text || '').trim()
  const cleanText = stripWakePrefix(rawText)
  const sourceLabel = job.sourceType === 'group' ? '家庭群組' : '私聊'
  console.log(`[${new Date().toLocaleTimeString()}] 📥 收到${sourceLabel}任務 ${job.id}：「${cleanText}」`)

  try {
    let reply = ''
    let generatedImage = null
    if (/^(?:允許|允许|allow)$/i.test(cleanText)) {
      const museSess = resolveMuseSessionForJob(job)
      console.log(`   ↳ [遠端審批] 執行 Muse Allow (${museSess.label})...`)
      const res = await resolvePendingApproval('allow', museSess)
      reply = res.message
    } else if (/^(?:拒絕|拒绝|deny)$/i.test(cleanText)) {
      const museSess = resolveMuseSessionForJob(job)
      console.log(`   ↳ [遠端審批] 執行 Muse Deny (${museSess.label})...`)
      const res = await resolvePendingApproval('deny', museSess)
      reply = res.message
    } else if (job.imageMessageId && ENABLE_MUSE_ROUTE) {
      const museSess = resolveMuseSessionForJob(job)
      const museQuestion = cleanText.replace(/^(?:看圖|看图|muse|問|问|查)\s*/i, '').trim() || cleanText
      console.log(`   ↳ [路由 B+｜看圖意圖｜${museSess.label}] 從 GAS 下載圖片 (${job.imageMessageId}) 並送入專屬 Muse Side Chat...`)
      const image = await fetchJobImage(job.imageMessageId)
      const out = await askMuse(museQuestion, {
        image,
        returnObject: true,
        sessionId: museSess.sessionId,
        isPrimary: museSess.isPrimary,
      })
      generatedImage = out.generatedImage || null
      reply = generatedImage
        ? `🎨 萬能小幫手（看圖＋Muse 生圖）\n💬 需求：${museQuestion.slice(0, 80)}\n${out.text}`
        : formatMuseLineMessage(cleanText, out.text, true)
    } else if (isTHSRQuery(cleanText)) {
      console.log(`   ↳ [路由 A｜高鐵快車道] 查詢高鐵官方時刻表...`)
      const query = parseQueryText(cleanText)
      const result = await searchTHSR(query)
      reply = formatLineMessage(result)
    } else if (isTWSEQuery(cleanText)) {
      console.log(`   ↳ [路由 C｜台股官方行情快車道] 直連證交所 MIS ＋ 精準實算均線...`)
      reply = await queryTWSE(cleanText)
    } else if (isNLMQuery(cleanText)) {
      console.log(`   ↳ [路由 D｜本機隔離 NotebookLM 知識庫] 查詢專屬筆記本...`)
      const nlmRes = await askNotebookLM(cleanText)
      reply = formatNlmLineMessage(nlmRes)
    } else if (ENABLE_MUSE_ROUTE) {
      const museSess = resolveMuseSessionForJob(job)
      const museQuestion = cleanText.replace(/^(?:muse|問|问|查)\s+/i, '').trim() || cleanText
      console.log(`   ↳ [路由 B｜Muse 專屬車道｜${museSess.label}] 透過獨立 Side Chat (${(museSess.sessionId || 'Main').slice(0, 8)}) 查詢中...`)
      const out = await askMuse(museQuestion, {
        returnObject: true,
        sessionId: museSess.sessionId,
        isPrimary: museSess.isPrimary,
      })
      generatedImage = out.generatedImage || null
      reply = generatedImage
        ? `🎨 萬能小幫手（Muse 生圖）\n💬 需求：${museQuestion.slice(0, 80)}\n${out.text}`
        : formatMuseLineMessage(museQuestion, out.text)
    } else {
      throw new Error('目前未啟用 Muse 萬用路由，請輸入高鐵起訖站（如：明天早上9點 台北到左營）')
    }

    const ack = await completeJob(job.id, true, reply, generatedImage)
    const p = ack?.push || {}
    console.log(`[${new Date().toLocaleTimeString()}] ✅ 已回報 LINE（mode=${p.mode || 'push'} ok=${p.ok} code=${p.code || ''}${p.ok ? '' : ' ' + (p.body || '')}）`)
  } catch (err) {
    const errMsg = [
      `❌ 無法完成查詢「${cleanText}」`,
      `原因：${err.message}`,
      '',
      '📌 使用範例：',
      '• 高鐵：12/28 早上10點 台中到台北（加「直達」優先排直達車）',
      '• 萬用查詢：問 左營高鐵站附近走路10分鐘商務旅館推薦',
    ].join('\n')
    const ack = await completeJob(job.id, false, errMsg)
    console.warn(`[${new Date().toLocaleTimeString()}] ⚠️ 任務失敗已回報（push ok=${ack?.push?.ok} code=${ack?.push?.code}）：${err.message}`)
  }
}

const initSessionsCfg = loadGroupSessionsConfig()
const mappedCount = initSessionsCfg?.sessions ? Object.keys(initSessionsCfg.sessions).length : 0
console.log(`🤖 AI Factory 萬能小幫手本機 Pull Worker 已啟動 (v8 多群組 Side Chat 硬隔離)`)
console.log(`   • 路由 A：高鐵快車道（官方時刻表，0 Token）`)
console.log(`   • 路由 B：Muse 萬用研究車道（隔離無頭 Chrome：${ENABLE_MUSE_ROUTE ? '啟用' : '停用'}｜專屬 Side Chat 綁定：${mappedCount} 組｜嚴格隔離：${initSessionsCfg?.strictGroupIsolation !== false ? 'ON' : 'OFF'}）`)
console.log(`   • 路由 C：台股官方行情快車道（TWSE MIS ＋ 精準均線實算，0 Token）`)
console.log(`   • 路由 D：本機隔離 NotebookLM 知識庫（${process.env.NLM_CARE_NOTEBOOK_ID ? '已啟用' : '未設定 ID'}）`)
console.log(`   • 輪詢間隔：每 ${POLL_INTERVAL_MS / 1000} 秒｜按 Ctrl+C 停止\n`)

try {
  const ping = await fetch(`${GAS_URL}?action=ping&secret=${encodeURIComponent(POLL_SECRET)}`, { redirect: 'follow' })
  const pingJson = await ping.json()
  if (pingJson.ok) {
    console.log(`✅ GAS 私有佇列連線正常 (${pingJson.ts})`)
  } else {
    console.error(`❌ GAS 驗證失敗：${pingJson.error}`)
    process.exit(1)
  }
} catch (err) {
  console.error(`❌ 無法連線 GAS：${err.message}`)
  process.exit(1)
}

while (true) {
  try {
    const job = await pullJob()
    if (job) {
      await handleJob(job)
      continue
    }
  } catch (err) {
    console.error(`[${new Date().toLocaleTimeString()}] ⚠️ 輪詢異常：${err.message}`)
  }
  await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
}
