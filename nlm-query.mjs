#!/usr/bin/env node
/**
 * Route D: Local Isolated NotebookLM Query Engine (Pure Node.js + Local 127.0.0.1 CDP)
 * - ZERO third-party packages, ZERO cloud credential sharing (Google login stays 100% local in isolated profile).
 * - Connects to a dedicated headless Chrome (`NLM_PROFILE_DIR`) bound strictly to `127.0.0.1`.
 * - Works for family elder-care notebooks (老人失智照顧) AND factory SOP/maintenance notebooks!
 * - Appends a clear medical/1966 safety disclaimer for care queries.
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import net from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

function loadEnvIfNeeded() {
  if (process.env.NLM_CARE_NOTEBOOK_ID) return
  const envPath = join(__dirname, '.env')
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    const k = trimmed.slice(0, eq).trim()
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '')
    if (!process.env[k]) process.env[k] = v
  }
}

loadEnvIfNeeded()

function resolveChromeBin() {
  const candidates = [
    process.env.NLM_CHROME_BIN,
    process.env.CHROME_BIN,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
  ].filter(Boolean)
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  throw new Error('找不到本機 Chrome 執行檔，請在 .env 設定 NLM_CHROME_BIN')
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

export function isNLMQuery(text) {
  const raw = String(text || '').trim()
  if (!raw) return false
  return /^(?:照護|照护|照顧|照顾|失智|長照|长照|查筆記|查笔记|筆記本|笔记本|SOP|sop|工廠|工厂|手冊|手册)/.test(raw)
}

class LocalNlmSession {
  constructor() {
    this.proc = null
    this.port = null
    this.ws = null
    this.currentNotebookId = null
    this.nextId = 1
    this.pending = new Map()
  }

  async ensureConnected(notebookId) {
    const profileDir = (process.env.NLM_PROFILE_DIR || 'C:\\dev\\chrome-nlm-profile\\chrome-profile').trim()
    const targetUrl = `https://notebook.google.com/notebook/${encodeURIComponent(notebookId)}`

    // Check if existing session is alive
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.currentNotebookId === notebookId) {
      try {
        const ok = await this.evalJs('Boolean(document.querySelector("textarea.query-box-input"))', 5000)
        if (ok) return
      } catch {
        this.close()
      }
    }

    this.close()
    const fixedPort = Number(process.env.NLM_CDP_PORT || 9333)
    let target = null

    // Reuse an already-running isolated NLM headless Chrome on fixedPort if alive (prevents profile lock timeout across poller restarts)
    try {
      const existingList = await fetch(`http://127.0.0.1:${fixedPort}/json/list`).then((r) => r.json())
      target =
        existingList.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && String(t.url || '').includes(notebookId)) ||
        existingList.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (target) {
        this.port = fixedPort
      }
    } catch {
      // No existing isolated NLM Chrome on fixedPort; spawn a fresh one below
    }

    if (!target) {
      const chromeBin = resolveChromeBin()
      this.port = fixedPort
      this.proc = spawn(
        chromeBin,
        [
          '--headless=new',
          `--remote-debugging-port=${this.port}`,
          '--remote-debugging-address=127.0.0.1',
          `--user-data-dir=${profileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-gpu',
          targetUrl,
        ],
        { stdio: 'ignore' }
      )
      this.proc.on('exit', () => {
        this.proc = null
        this.ws = null
      })

      for (let i = 0; i < 24; i++) {
        await new Promise((r) => setTimeout(r, 500))
        try {
          const list = await fetch(`http://127.0.0.1:${this.port}/json/list`).then((r) => r.json())
          target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
          if (target) break
        } catch {
          // retry until CDP ready
        }
      }
    }
    if (!target) {
      this.close()
      throw new Error('隔離 NotebookLM 無頭 Chrome 啟動逾時（請確認沒有開啟同一個隔離登入視窗）')
    }

    // Verify WebSocket is strictly loopback 127.0.0.1
    const wsUrl = new URL(target.webSocketDebuggerUrl)
    if (wsUrl.hostname !== '127.0.0.1' && wsUrl.hostname !== 'localhost') {
      this.close()
      throw new Error('拒絕非本機 CDP 連線')
    }

    this.ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP WebSocket 連線逾時')), 10000)
      this.ws.onopen = () => {
        clearTimeout(timer)
        res()
      }
      this.ws.onerror = (e) => {
        clearTimeout(timer)
        rej(e)
      }
    })

    this.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data))
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject, timer } = this.pending.get(msg.id)
          clearTimeout(timer)
          this.pending.delete(msg.id)
          if (msg.error) reject(new Error(msg.error.message || 'CDP error'))
          else resolve(msg.result)
        }
      } catch {
        // ignore parse errors
      }
    })

    // Wait up to 15s for NotebookLM chat input box to mount
    for (let i = 0; i < 30; i++) {
      const state = await this.evalJs(
        `({
          url: location.href,
          hasInput: Boolean(document.querySelector('textarea.query-box-input')),
          needsLogin: /accounts\\.google\\.com/i.test(location.href)
        })`,
        5000
      )
      if (state?.needsLogin) {
        this.close()
        throw new Error('NotebookLM Google 登入已過期，請雙擊 C:\\dev\\chrome-nlm-profile\\NLM-Isolated-Chrome.lnk 重新登入專用帳號後關閉視窗')
      }
      if (state?.hasInput) {
        this.currentNotebookId = notebookId
        return
      }
      await new Promise((r) => setTimeout(r, 500))
    }

    this.close()
    throw new Error('NotebookLM 頁面載入逾時，未找到提問輸入框')
  }

  cdp(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('CDP WebSocket 未連線'))
      }
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} 逾時`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evalJs(expression, timeoutMs = 15000) {
    const res = await this.cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs)
    return res?.result?.value
  }

  close() {
    try {
      this.ws?.close()
    } catch {}
    try {
      this.proc?.kill()
    } catch {}
    this.ws = null
    this.proc = null
    this.currentNotebookId = null
  }
}

const session = new LocalNlmSession()

async function resetChatHistory() {
  // Stateless guard: automatically clear NotebookLM chat history before each query
  // so multiple groups/users NEVER contaminate each other's context (sources remain 100% intact).
  const res = await session.evalJs(
    `(async () => {
      const before = document.querySelectorAll('.chat-message-pair').length;
      if (before === 0) return { ok: true, cleared: false, before: 0, after: 0 };

      const btns = [...document.querySelectorAll('button')].filter(b => b.offsetParent !== null);
      const more = btns.find(b => /筆記本設定|Notebook settings|對話選項|Chat options|more_vert/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')));
      if (!more) return { ok: false, reason: 'more button not found' };
      more.click();
      await new Promise(r => setTimeout(r, 450));

      const items = [...document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item, button')].filter(el => el.offsetParent !== null);
      const delItem = items.find(el => /刪除對話記[錄錄]|Delete chat history/i.test(el.innerText || el.getAttribute('aria-label') || ''));
      if (!delItem) {
        document.body.click();
        return { ok: false, reason: 'delete history menuitem not found' };
      }
      delItem.click();
      await new Promise(r => setTimeout(r, 500));

      // Click confirmation button if a modal dialog appears
      const confirmBtn = [...document.querySelectorAll('mat-dialog-container button, [role="dialog"] button, button')]
        .filter(b => b.offsetParent !== null)
        .find(b => /^(?:刪除|確定刪除|Delete|Confirm)$/i.test((b.innerText || '').trim()));
      if (confirmBtn) {
        confirmBtn.click();
        // Wait up to 5s until DOM actually clears all .chat-message-pair nodes to 0
        for (let k = 0; k < 20; k++) {
          await new Promise(r => setTimeout(r, 250));
          if (document.querySelectorAll('.chat-message-pair').length === 0) break;
        }
      }

      const after = document.querySelectorAll('.chat-message-pair').length;
      return { ok: true, cleared: true, before, after };
    })()`,
    10000
  )
  return res
}

export async function askNotebookLM(question, opts = {}) {
  loadEnvIfNeeded()
  const notebookId = String(opts.notebookId || process.env.NLM_CARE_NOTEBOOK_ID || '').trim()
  if (!notebookId) {
    throw new Error('尚未在 .env 設定 NLM_CARE_NOTEBOOK_ID（NotebookLM 筆記本 ID）')
  }
  const cleanQ = String(question || '')
    .trim()
    .replace(/^(?:照護|照护|照顧|照顾|長照|长照|查筆記|查笔记|筆記本|笔记本|SOP|sop|工廠|工厂|手冊|手册)\s*[,，:：]?\s*/i, '')
    .trim()
  if (!cleanQ) throw new Error('請輸入想查詢的照護或手冊問題')

  await session.ensureConnected(notebookId)

  // Wait briefly for existing chat history to mount, then programmatically reset to 0 pairs (Stateless!)
  await new Promise((r) => setTimeout(r, 1200))
  await resetChatHistory()
  const beforePairs = await session.evalJs(`document.querySelectorAll('.chat-message-pair').length`, 5000)

  const prompt = `請嚴格根據本筆記本來源，用繁體中文簡潔條列重點回答（適合手機 LINE 閱讀，控制在 450 字內）：${cleanQ}`

  const fillAndSubmit = async () => {
    await session.cdp('Page.bringToFront').catch(() => {})
    // Focus & click textarea, clear any leftover value, and type via real CDP Input.insertText (Angular-compatible!)
    await session.evalJs(`(() => {
      const ta = document.querySelector('textarea.query-box-input');
      if (ta) { ta.click(); ta.focus(); ta.select(); }
      return Boolean(ta);
    })()`, 5000)
    await session.cdp('Input.insertText', { text: prompt })
    await new Promise((r) => setTimeout(r, 500))

    // Fallback if Input.insertText didn't populate Angular textarea (e.g. unfocused background tab)
    await session.evalJs(`(() => {
      const ta = document.querySelector('textarea.query-box-input');
      if (!ta || (ta.value || '').trim().length > 0) return true;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(ta, ${JSON.stringify(prompt)});
      else ta.value = ${JSON.stringify(prompt)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`, 5000)
    await new Promise((r) => setTimeout(r, 400))

    return session.evalJs(
      `(() => {
        const btn =
          document.querySelector('button.submit-button:not([disabled])') ||
          document.querySelector('button[type="submit"]:not([disabled])') ||
          [...document.querySelectorAll('button')].find(b => {
            const lbl = (b.getAttribute('aria-label') || b.innerText || '').trim();
            return /^(提交|Submit|Send|傳送|送出)$/i.test(lbl) && !b.disabled;
          });
        if (!btn) return { ok: false, error: '送出按鈕未啟用' };
        btn.click();
        return { ok: true };
      })()`,
      8000
    )
  }

  let submitRes = await fillAndSubmit()
  if (!submitRes?.ok) {
    // Stale NLM tab (e.g. sitting open for days): reload page once and retry cleanly
    await session.evalJs('location.reload(); true', 5000).catch(() => {})
    await new Promise((r) => setTimeout(r, 5000))
    await resetChatHistory().catch(() => {})
    submitRes = await fillAndSubmit()
  }

  if (!submitRes?.ok) {
    throw new Error(submitRes?.error || '送出 NotebookLM 問題失敗')
  }

  // Poll last .chat-message-pair until generation finishes (up to 60s)
  const deadline = Date.now() + 60000
  let lastText = ''
  let stableTicks = 0
  let title = ''

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500))
    const snap = await session.evalJs(
      `(() => {
        const pairs = [...document.querySelectorAll('.chat-message-pair')];
        const last = pairs[pairs.length - 1];
        const hasStop = [...document.querySelectorAll('button')].some(b =>
          b.offsetParent !== null && /^stop$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())
        );
        let raw = last ? (last.innerText || '').trim() : '';
        // Strip the echoed prompt line at the top of .chat-message-pair
        const promptText = ${JSON.stringify(prompt)};
        if (raw.startsWith(promptText)) raw = raw.slice(promptText.length).trim();
        // Strip thinking / UI footer artifacts (including NotebookLM's English "Reviewing ... expand_more" banner)
        const onlyThinkingBanner = /^[^\\n]{1,180}(?:\\.{3}|…)\\s*expand_more\\s*$/i.test(raw) || /expand_more\\s*$/i.test(raw);
        const cleaned = raw
          .replace(/^[^\\n]{1,200}expand_more\\s*/i, '')
          .replace(/^正在搜尋來源\\.{0,3}\\s*/i, '')
          .replace(/^Thoughts\\s*/i, '')
          .replace(/\\n*(?:keep_pin|儲存至記事|Save to note|copy|thumb_up|thumb_down)[\\s\\S]*$/i, '')
          .replace(/\\n(\\d{1,2})\\n/g, '[$1]')
          .trim();
        const isThinking =
          hasStop ||
          onlyThinkingBanner ||
          !cleaned ||
          /^(?:正在搜尋來源|思考中|正在產生|正在閱讀|正在整理|Searching|Thinking|Reviewing|Analyzing|Checking|Reading|Gathering|Synthesizing|Finding|Exploring)\\b/i.test(cleaned);
        return {
          title: (document.title || '').replace(/\\s*-\\s*Gemini Notebook.*$|\\s*-\\s*NotebookLM.*$/i, '').trim(),
          pairCount: pairs.length,
          text: cleaned,
          isThinking
        };
      })()`,
      8000
    )

    if (snap?.title) title = snap.title
    const txt = String(snap?.text || '').trim()
    if (snap && snap.pairCount > beforePairs && txt && !snap.isThinking) {
      if (txt === lastText) {
        stableTicks++
        if (stableTicks >= 2) {
          return { title: title || 'NotebookLM 知識庫', question: cleanQ, reply: txt }
        }
      } else {
        lastText = txt
        stableTicks = 0
      }
    }
  }

  if (lastText) {
    return { title: title || 'NotebookLM 知識庫', question: cleanQ, reply: lastText }
  }
  throw new Error('NotebookLM 回覆逾時，請稍後再試')
}

export function formatNlmLineMessage(res) {
  const trimmed = res.reply.length > 3600 ? `${res.reply.slice(0, 3600)}…` : res.reply
  return [
    `📚 NotebookLM 知識庫｜${res.title}`,
    `💬 問題：${res.question.slice(0, 80)}${res.question.length > 80 ? '…' : ''}`,
    `──────────────`,
    trimmed,
    `──────────────`,
    `ℹ️ 本回覆嚴格整理自專屬筆記本來源；如遇緊急醫療或用藥疑問，請務必洽詢醫師或撥打 1966 長照專線。`,
  ].join('\n')
}

export function closeNlmSession() {
  session.close()
}

// CLI self-test
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())
if (isMain) {
  const q = process.argv.slice(2).join(' ').trim() || '台灣目前有哪些針對失智症與失能者的長照資源與補助方案？'
  try {
    const res = await askNotebookLM(q)
    console.log(formatNlmLineMessage(res))
    closeNlmSession()
    process.exit(0)
  } catch (err) {
    console.error(`❌ NotebookLM 查詢失敗：${err.message}`)
    closeNlmSession()
    process.exit(1)
  }
}
