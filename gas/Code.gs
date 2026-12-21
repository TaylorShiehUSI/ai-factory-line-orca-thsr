/**
 * AI Factory Universal LINE Assistant - Google Apps Script (Private Sheet Queue + Family Group Support)
 *
 * Architecture:
 *   LINE (1-on-1 or Family Group) -> doPost(LINE Webhook) -> Google Sheet (PENDING) + immediate LINE Reply
 *   Local PC poller.mjs -> doGet(?action=pull&secret=...) -> claims PENDING job
 *   Local PC poller.mjs -> doPost(action=complete&secret=...) -> updates Sheet (DONE) + LINE Push
 *
 * Script Properties (專案設定 -> 指令碼屬性):
 *   LINE_CHANNEL_ACCESS_TOKEN : LINE Messaging API Channel Access Token
 *   POLL_SECRET               : 32+ char random secret shared with local .env
 *   ALLOWED_USER_IDS          : Owner/allowed LINE userIds (comma-separated)
 *   ALLOWED_GROUP_IDS         : Allowed family LINE groupIds (comma-separated)
 *                               (Owner in ALLOWED_USER_IDS can type「小幫手 綁定群組」in a group to bind it automatically!)
 */

const SHEET_NAME = 'Queue';
const CARD_FOLDER_NAME = 'AI-Factory-LINE-Images';

// Run this once manually in Apps Script editor if upgrading from v4 to grant DriveApp permission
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

// In group chats, ONLY messages starting with explicit wake prefixes trigger the bot (prevents false triggers in family chat)
const GROUP_WAKE_REGEX = /^(?:[@＠]?\s*(?:高鐵查票小幫手|高鐵小幫手|萬能小幫手|小幫手)|查高鐵|查高铁|高鐵|高铁|問\s+|问\s+|查\s+|muse\s+)/i;
const IMAGE_INTENT_REGEX = /看圖|看图|這張圖|这张图|這張|这张|比價|比价/;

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

function linePush_(token, targetId, text) {
  return linePushMessages_(token, targetId, [{ type: 'text', text: String(text || '').slice(0, 4900) }]);
}

/**
 * Local Pull endpoint:
 *   GET <WEB_APP_URL>?action=pull&secret=<POLL_SECRET>
 */
function doGet(e) {
  const props = getProps_();
  const action = (e && e.parameter && e.parameter.action) || '';
  const secret = (e && e.parameter && e.parameter.secret) || '';

  if (!props.pollSecret || secret !== props.pollSecret) {
    return jsonResponse_({ ok: false, error: 'unauthorized' });
  }

  if (action === 'ping') {
    return jsonResponse_({ ok: true, service: 'ai-factory-line-queue', version: '4.0', ts: new Date().toISOString() });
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
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      const sheet = getQueueSheet_();
      const rows = sheet.getDataRange().getValues();
      for (let i = 1; i < rows.length; i++) {
        if (rows[i][4] === 'PENDING') {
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

/**
 * Handles BOTH:
 *   1. Local Poller completion callback (JSON with { action: 'complete', secret, id, resultText })
 *   2. LINE Messaging API Webhook (JSON with { events: [...] })
 */
function doPost(e) {
  const props = getProps_();
  let body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return jsonResponse_({ ok: false, error: 'invalid json' });
  }

  // Case 1: Local Poller reporting result back to GAS -> Push to LINE (user or group)
  if (body.action === 'complete') {
    if (!props.pollSecret || body.secret !== props.pollSecret) {
      return jsonResponse_({ ok: false, error: 'unauthorized' });
    }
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

          // Reply-First (100% FREE & UNLIMITED even in large family groups!); fallback to Push only if replyToken expired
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
  for (const ev of events) {
    if (ev.type !== 'message' || !ev.message) continue;
    const source = ev.source || {};
    const sourceType = source.type || 'user';
    const userId = source.userId || '';
    const groupId = source.groupId || source.roomId || '';
    const targetId = groupId || userId;
    const replyToken = ev.replyToken || '';
    const isOwner = props.allowedUsers.length > 0 && props.allowedUsers.indexOf(userId) !== -1;

    // --- Silent Image Memory (no reply, zero spam on morning greetings / life photos!) ---
    if (ev.message.type === 'image') {
      const authorized =
        sourceType === 'group' || sourceType === 'room'
          ? props.allowedGroups.indexOf(groupId) !== -1
          : props.allowedUsers.length === 0 || isOwner;
      if (authorized && targetId && ev.message.id) {
        cache.put('LAST_IMG_' + targetId, String(ev.message.id), 600); // Remember latest photo for 10 min
      }
      continue;
    }

    if (ev.message.type !== 'text') continue;
    const text = String(ev.message.text || '').trim();

    // --- Group / Room chat handling ---
    if (sourceType === 'group' || sourceType === 'room') {
      // Owner-authenticated one-line group binding: 「小幫手 綁定群組」
      if (/^(?:小幫手|萬能小幫手)\s*綁定群組$/.test(text)) {
        if (!isOwner) continue; // Ignore non-owners silently
        const list = props.allowedGroups.slice();
        if (groupId && list.indexOf(groupId) === -1) {
          list.push(groupId);
          PropertiesService.getScriptProperties().setProperty('ALLOWED_GROUP_IDS', list.join(','));
        }
        lineReply_(
          props.lineToken,
          replyToken,
          '✅ 已將本群組加入家庭白名單！\n\n現在大家在群組裡只要開頭打：\n• 「高鐵 12/28 早上10點 台中到台北」\n• 「問 左營高鐵站附近推薦餐廳」\n• 傳一張商品照再打「小幫手 看圖 比價」\n就會自動幫大家查囉（平常聊天與早安圖不會干擾）！'
        );
        continue;
      }

      // Check group allowlist (silently ignore unauthorized groups so strangers cannot spam)
      if (props.allowedGroups.indexOf(groupId) === -1) {
        continue;
      }

      // Anti-spam: only react when explicitly called by wake prefix
      if (!GROUP_WAKE_REGEX.test(text)) {
        continue;
      }
    } else {
      // --- 1-on-1 private chat handling ---
      if (props.allowedUsers.length > 0 && !isOwner) {
        lineReply_(props.lineToken, replyToken, '此小幫手僅限本人或授權家庭群組使用。');
        continue;
      }
    }

    // Attach latest remembered image (within 10 min) if the message expresses image intent (看圖 / 比價)
    let imageMessageId = '';
    if (IMAGE_INTENT_REGEX.test(text)) {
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

    const jobId = 'job_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
    const now = new Date().toISOString();
    // Save replyToken in col I (0-Push free unlimited Reply) & optional imageMessageId in col J
    sheet.appendRow([jobId, now, targetId, text, 'PENDING', '', now, sourceType, replyToken, imageMessageId]);
  }

  return jsonResponse_({ ok: true });
}
