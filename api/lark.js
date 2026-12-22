import { createHash, randomBytes } from 'crypto';

const APP_ID = (process.env.LARK_APP_ID || '').trim();
const APP_SECRET = (process.env.LARK_APP_SECRET || '').trim();
const APP_TOKEN = (process.env.LARK_APP_TOKEN || '').trim();
// 付款申請單獨立 Base（會計用），其餘 7 張表仍用上面的 APP_TOKEN
const APP_TOKEN_PAYMENTS = (process.env.LARK_APP_TOKEN_PAYMENTS || '').trim();
const ACC_APP_ID = (process.env.ACC_LARK_APP_ID || 'cli_aa09098841211e17').trim();
const ACC_APP_SECRET = (process.env.ACC_LARK_APP_SECRET || '').trim();
const ACC_APP_TOKEN = (process.env.ACC_LARK_APP_TOKEN || 'EdCtb1I9laEhI9s9DFlj7gkDphe').trim();
const ACC_TABLE_EXPENSES = (process.env.ACC_LARK_EXPENSES_TABLE_ID || 'tbliSHhFiXOPTbL0').trim();
const ACC_TABLE_PROJECTS = (process.env.ACC_LARK_PROJECTS_TABLE_ID || 'tblQ6D2B6PrUNvXn').trim();
const ACC_TABLE_WORKITEMS = (process.env.ACC_LARK_WORKITEMS_TABLE_ID || 'tbl9XgSrDZWqQ74I').trim();
const BASE_URL = 'https://open.larksuite.com/open-apis';

/** OAuth 重定向 URL — 須與 Lark 開發者後台「安全設定 > 重定向 URL」完全一致 */
function normalizeRedirectUri(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    let path = u.pathname || '/';
    if (path === '/' || path === '/index.html') return u.origin + '/';
    return u.origin + path.replace(/\/$/, '');
  } catch {
    const trimmed = s.replace(/\/$/, '');
    return trimmed ? trimmed + '/' : '';
  }
}

function redirectUriVariants(raw) {
  const list = [];
  const add = function(v) {
    const n = String(v || '').trim();
    if (n && list.indexOf(n) < 0) list.push(n);
  };
  const canonical = normalizeRedirectUri(raw);
  add(canonical);
  if (canonical) {
    add(canonical.replace(/\/$/, ''));
    add(canonical.replace(/\/$/, '') + '/');
  }
  return list;
}

function getCanonicalRedirectUri() {
  const raw = (process.env.LARK_REDIRECT_URI || process.env.SITE_URL || 'https://ximo-pm.vercel.app').trim();
  return normalizeRedirectUri(raw);
}

function getRedirectAllowlist() {
  const list = [];
  redirectUriVariants(getCanonicalRedirectUri()).forEach(function(v) {
    if (list.indexOf(v) < 0) list.push(v);
  });
  const extra = (process.env.LARK_REDIRECT_URI_ALLOWLIST || '').split(',');
  extra.forEach(function(item) {
    redirectUriVariants(item.trim()).forEach(function(v) {
      if (list.indexOf(v) < 0) list.push(v);
    });
  });
  return list;
}

function getRedirectUriForRequest(req) {
  const canonical = getCanonicalRedirectUri();
  const fromQuery = req && req.query && req.query.origin ? String(req.query.origin).trim() : '';
  if (fromQuery) {
    const normalized = normalizeRedirectUri(fromQuery);
    if (getRedirectAllowlist().indexOf(normalized) >= 0) return normalized;
  }
  return canonical;
}
 
// 取得 tenant_access_token（模組內快取，避免同次請求重複換 token）
let _tenantTokenCache = null;
let _membersRecordsCache = null;
const MEMBERS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 小時，降低登入／權限檢查耗額
let _larkQuotaExceededUntil = 0;

function isLarkQuotaExceededError(err) {
  const msg = String((err && err.message) || err || '');
  return msg.indexOf('99991403') >= 0 || /API call quota has been exceeded/i.test(msg);
}

function markLarkQuotaExceeded() {
  // 額度用盡後短時間內少打 API，避免雪崩
  _larkQuotaExceededUntil = Date.now() + 15 * 60 * 1000;
}

function isLarkQuotaCoolingDown() {
  return Date.now() < _larkQuotaExceededUntil;
}

async function getToken() {
  const now = Date.now();
  if (_tenantTokenCache && _tenantTokenCache.expiresAt > now + 60000) {
    return _tenantTokenCache.token;
  }
  if (!APP_ID || !APP_SECRET) {
    throw new Error('缺少 LARK_APP_ID 或 LARK_APP_SECRET');
  }
  const res = await fetch(BASE_URL + '/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET })
  });
  const data = await res.json();
  if (data.code !== 0) {
    throw new Error('Token error: ' + data.msg + ' (code ' + data.code + ')');
  }
  _tenantTokenCache = {
    token: data.tenant_access_token,
    expiresAt: now + Math.max(60, (data.expire || 7200)) * 1000
  };
  return _tenantTokenCache.token;
}

// 各資料表所屬的 app_token：有 LARK_APP_TOKEN_BACKEND 時，讀寫皆以後台 Base 為準（與 Lark 手動編輯同源）
function getOperationalBitableConfig() {
  const backend = getBackendBitableConfig();
  if (backend && backend.appToken) return backend;
  return getFrontBitableConfig();
}

function tableIdFor(tableKey) {
  const cfg = getOperationalBitableConfig();
  return cfg.tables[tableKey] || TABLES[tableKey] || '';
}

function appTokenForTable(tableKey) {
  return getOperationalBitableConfig().appToken;
}
 
// 讀取表格資料（自動翻頁取回全部記錄）
async function getRecords(token, tableId, appToken, opts) {
  if (isLarkQuotaCoolingDown()) {
    throw new Error('Records error: This month\'s API call quota has been exceeded code:99991403');
  }
  const targetAppToken = appToken || APP_TOKEN;
  var items = [];
  var pageToken = '';
  do {
    var url = BASE_URL + '/bitable/v1/apps/' + targetAppToken + '/tables/' + tableId + '/records?page_size=500';
    if (opts && opts.userIdType) url += '&user_id_type=' + encodeURIComponent(opts.userIdType);
    if (pageToken) url += '&page_token=' + encodeURIComponent(pageToken);
    const res = await fetch(url, {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    const data = await res.json();
    if (data.code !== 0) {
      if (data.code === 99991403 || isLarkQuotaExceededError(data.msg)) markLarkQuotaExceeded();
      throw new Error('Records error: ' + data.msg + ' code:' + data.code);
    }
    if (data.data && data.data.items) items = items.concat(data.data.items);
    pageToken = data.data && data.data.has_more ? (data.data.page_token || '') : '';
  } while (pageToken);
  return items;
}

async function getRecordById(token, tableId, recordId, appToken, opts) {
  const targetAppToken = appToken || APP_TOKEN;
  let url = BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(targetAppToken)
    + '/tables/' + encodeURIComponent(tableId) + '/records/' + encodeURIComponent(recordId);
  if (opts && opts.userIdType) url += '?user_id_type=' + encodeURIComponent(opts.userIdType);
  const res = await fetch(url, { headers: { 'Authorization': 'Bearer ' + token } });
  const data = await res.json();
  if (data.code !== 0) throw new Error('Record error: ' + data.msg + ' code:' + data.code);
  return data.data && data.data.record;
}

async function batchGetRecords(token, tableId, recordIds, appToken, opts) {
  const ids = (recordIds || []).filter(Boolean);
  if (!ids.length) return [];
  const targetAppToken = appToken || APP_TOKEN;
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    let url = BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(targetAppToken)
      + '/tables/' + encodeURIComponent(tableId) + '/records/batch_get?'
      + chunk.map(function(id) { return 'record_ids=' + encodeURIComponent(id); }).join('&');
    if (opts && opts.userIdType) url += '&user_id_type=' + encodeURIComponent(opts.userIdType);
    const res = await fetch(url, { headers: { 'Authorization': 'Bearer ' + token } });
    const data = await res.json();
    if (data.code !== 0) throw new Error('Batch get error: ' + data.msg + ' code:' + data.code);
    if (data.data && data.data.records) out.push.apply(out, data.data.records);
  }
  return out;
}

async function searchRecords(token, tableId, appToken, filter, opts) {
  const targetAppToken = appToken || APP_TOKEN;
  var items = [];
  var pageToken = '';
  do {
    var url = BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(targetAppToken)
      + '/tables/' + encodeURIComponent(tableId) + '/records/search?page_size=500';
    if (opts && opts.userIdType) url += '&user_id_type=' + encodeURIComponent(opts.userIdType);
    if (pageToken) url += '&page_token=' + encodeURIComponent(pageToken);
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ filter: filter })
    });
    const data = await res.json();
    if (data.code !== 0) throw new Error('Search error: ' + data.msg + ' code:' + data.code);
    if (data.data && data.data.items) items = items.concat(data.data.items);
    pageToken = data.data && data.data.has_more ? (data.data.page_token || '') : '';
  } while (pageToken);
  return items;
}

function mergeRecordsById() {
  const seen = {};
  const out = [];
  for (let a = 0; a < arguments.length; a++) {
    (arguments[a] || []).forEach(function(r) {
      if (!r || !r.record_id || seen[r.record_id]) return;
      seen[r.record_id] = 1;
      out.push(r);
    });
  }
  return out;
}

async function searchRecordsByLinkFieldsAny(token, tableId, fieldName, recordIds, appToken, opts) {
  const ids = (recordIds || []).filter(Boolean);
  if (!ids.length) return [];
  const chunkSize = 20;
  let merged = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const filter = {
      conjunction: 'or',
      conditions: chunk.map(function(id) {
        return { field_name: fieldName, operator: 'contains', value: [id] };
      })
    };
    const rows = await searchRecords(token, tableId, appToken, filter, opts);
    merged = mergeRecordsById(merged, rows);
  }
  return merged;
}
 
// 新增記錄
function buildMainRecordUrl(tableId, recordId, appToken, asUser) {
  const targetAppToken = appToken || APP_TOKEN;
  let path = '/bitable/v1/apps/' + encodeURIComponent(targetAppToken) + '/tables/' + encodeURIComponent(tableId) + '/records';
  if (recordId) path += '/' + encodeURIComponent(recordId);
  if (asUser) path += '?user_id_type=open_id';
  return BASE_URL + path;
}

function formatLarkWriteError(action, data) {
  const msg = (data && data.msg) || action + ' failed';
  const code = data && data.code;
  if (/forbidden/i.test(msg)) {
    return 'Forbidden（Lark 拒絕寫入）。請確認：① 多維表格已「添加文件應用」且為可管理；② 若開啟「高级权限／進階權限」，需允許應用或你的帳號新增記錄；③ 開發者後台 bitable:app 已發布。' + (code ? ' code:' + code : '');
  }
  return msg + (code ? ' (code:' + code + ')' : '');
}

async function createRecord(token, tableId, fields, appToken, asUser) {
  const url = buildMainRecordUrl(tableId, null, appToken, asUser);
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: fields })
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error(formatLarkWriteError('create', data));
  return data;
}

// 更新記錄
async function updateRecord(token, tableId, recordId, fields, appToken, asUser) {
  const url = buildMainRecordUrl(tableId, recordId, appToken, asUser);
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: fields })
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error(formatLarkWriteError('update', data));
  return data;
}

// 刪除記錄
async function deleteRecord(token, tableId, recordId, appToken, asUser) {
  const url = buildMainRecordUrl(tableId, recordId, appToken, asUser);
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error(data.msg || 'delete failed');
  return data;
}

// 多維表格寫入：優先用應用 tenant token（已添加文件應用），失敗再試登入者 user token
async function writeWithUserFallback(tenantToken, userToken, writeFn) {
  const errors = [];
  try {
    return await writeFn(tenantToken, false);
  } catch (tenantErr) {
    errors.push('應用：' + (tenantErr.message || String(tenantErr)));
  }
  if (userToken) {
    try {
      return await writeFn(userToken, true);
    } catch (userErr) {
      errors.push('使用者：' + (userErr.message || String(userErr)));
    }
  }
  throw new Error(errors.join('；') || '寫入失敗');
}

// AI 分析等需記「觸發人」的寫入：優先用登入者 user token，避免紀錄變成應用機器人
async function writePreferUserFirst(tenantToken, userToken, writeFn) {
  const errors = [];
  if (userToken) {
    try {
      return await writeFn(userToken, true);
    } catch (userErr) {
      errors.push('使用者：' + (userErr.message || String(userErr)));
    }
  }
  try {
    return await writeFn(tenantToken, false);
  } catch (tenantErr) {
    errors.push('應用：' + (tenantErr.message || String(tenantErr)));
  }
  throw new Error(errors.join('；') || '寫入失敗');
}

async function updateBitableRecord(token, appToken, tableId, recordId, fields) {
  const url = BASE_URL + '/bitable/v1/apps/' + appToken + '/tables/' + tableId + '/records/' + recordId + '?user_id_type=open_id';
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: fields })
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error(data.msg || 'update failed');
  return data;
}

// 各表 table_id：兩套獨立 Lark Base 用 LARK_TABLE_PROFILE 切換（joanne | yd），或單表用 LARK_TABLE_* 覆寫
// LARK_APP_TOKEN = 主要多維表格 base 的 app_token
const TABLE_PROFILES = {
  joanne: {
    projects:  'tbl8ldUZKRcteYFu',
    workitems: 'tblc5QbFf04I3DFl',
    tasks:     'tbl7mC8KaVVXQOVG',
    expenses:  'tblsUdkQN56T6Jnk',
    payments:  'tblv9SmBvbhxNftU',
    designs:   'tbluS9ppqTwA72vd',
    design_versions: 'tblAL5SlqdzByAPg',
    journal:   'tblVs9L5WAJcE2a3',
    members:   'tblIHdb6u6S2xdJH',
    milestones: 'tblhESKN2KGGx9zx'
  },
  yd: {
    projects:  'tblM49Vzl0ZgKGDa',
    workitems: 'tbl9wBZj2UXXmuQv',
    tasks:     'tblqmQCM0N5KFtBH',
    expenses:  'tbl72u0sONmWjZn2',
    payments:  'tblxn7BG7bllcpk0',
    designs:   'tblgtz8A3sqbaj6C',
    design_versions: 'tblmOSQnOUlh0xTW',
    journal:   'tbl4Q2bKqkfGm0t6',
    members:   'tblrXjQ5GOLfzWrQ',
    milestones: 'tblhESKN2KGGx9zx'
  }
};

function resolveTableProfileKey() {
  const raw = (process.env.LARK_TABLE_PROFILE || 'joanne').trim().toLowerCase();
  if (TABLE_PROFILES[raw]) return raw;
  return 'joanne';
}

function buildTables() {
  const profileKey = resolveTableProfileKey();
  const base = TABLE_PROFILES[profileKey];
  const out = {};
  Object.keys(base).forEach(function(key) {
    const envKey = 'LARK_TABLE_' + key.toUpperCase();
    out[key] = (process.env[envKey] || base[key] || '').trim();
  });
  return out;
}

const TABLES = buildTables();
// AI 分析表——不放進 TABLE_PROFILES，因為只有這個 Base 有這張表
TABLES.ai_analysis = (process.env.LARK_TABLE_AI_ANALYSIS || 'tblzMPq8qJ0SiPnN').trim();
// 履約里程碑獨立表（可用 LARK_TABLE_MILESTONES 覆寫）
TABLES.milestones = (process.env.LARK_TABLE_MILESTONES || TABLES.milestones || 'tblhESKN2KGGx9zx').trim();
const PAYMENTS_TABLE_MAIN = (process.env.LARK_TABLE_PAYMENTS_MAIN || '').trim();
const PAYMENTS_TABLE_ACCOUNTING = (process.env.LARK_TABLE_PAYMENTS_ACCOUNTING || '').trim();

function getFrontBitableConfig() {
  return { appToken: APP_TOKEN, tables: TABLES };
}

function getBackendBitableConfig() {
  const appToken = (process.env.LARK_APP_TOKEN_BACKEND || '').trim();
  if (!appToken) return null;
  const profileKey = (process.env.LARK_TABLE_PROFILE_BACKEND || resolveTableProfileKey()).trim().toLowerCase();
  const profile = TABLE_PROFILES[profileKey] || TABLE_PROFILES.joanne;
  const tables = {};
  Object.keys(profile).forEach(function(key) {
    const envKey = 'LARK_TABLE_BACKEND_' + key.toUpperCase();
    tables[key] = (process.env[envKey] || profile[key] || '').trim();
  });
  tables.milestones = (process.env.LARK_TABLE_BACKEND_MILESTONES || process.env.LARK_TABLE_MILESTONES || tables.milestones || TABLES.milestones || '').trim();
  return { appToken: appToken, tables: tables };
}

/** 寫入目標：primary = 前台讀取來源；mirrors = 另一套 Base（需設 LARK_APP_TOKEN_BACKEND） */
function getBitableWriteTargets() {
  const primary = getOperationalBitableConfig();
  const front = getFrontBitableConfig();
  const backend = getBackendBitableConfig();
  const mirrors = [];
  const seen = {};
  if (primary && primary.appToken) seen[primary.appToken] = true;
  if (front.appToken && !seen[front.appToken]) {
    mirrors.push(front);
    seen[front.appToken] = true;
  }
  if (backend && backend.appToken && !seen[backend.appToken]) {
    mirrors.push(backend);
    seen[backend.appToken] = true;
  }
  return { primary: primary, mirrors: mirrors };
}

function cfgDataLabel(cfg) {
  const backend = getBackendBitableConfig();
  const front = getFrontBitableConfig();
  if (backend && cfg.appToken === backend.appToken) return '後台';
  if (cfg.appToken === front.appToken) return '前台';
  return '資料庫';
}

const TABLE_NAME_KEYWORDS = {
  projects: ['標案', '專案', 'project'],
  workitems: ['工作項目', 'workitem'],
  tasks: ['任務', 'task'],
  expenses: ['支出', 'expense', '費用'],
  designs: ['設計需求', '設計', 'design'],
  design_versions: ['設計版本', '版本紀錄'],
  members: ['人員', '成員', 'member'],
  journal: ['日誌', 'journal', '工作日誌'],
  payments: ['付款', '金費'],
  milestones: ['履約', '里程碑', 'milestone']
};

function formatBitableWriteError(cfg, err) {
  const label = cfgDataLabel(cfg);
  const msg = (err && err.message) || String(err || '');
  const envName = label === '後台' ? 'LARK_APP_TOKEN_BACKEND' : 'LARK_APP_TOKEN';
  if (msg.indexOf('NOTEXIST') >= 0) {
    return label + '資料庫：找不到 Base 或無權限（NOTEXIST）。請確認 ' + envName + ' 是多維表格網址 /base/ 後面那段 app_token（不是 table_id），且 Lark 應用已加入該 Base。';
  }
  if (msg.indexOf('TableIdNotFound') >= 0 || msg.indexOf('1254041') >= 0) {
    return label + '資料庫：表格 ID 不符（TableIdNotFound）。請設 LARK_TABLE_PROFILE' + (label === '後台' ? '_BACKEND' : '') + '。';
  }
  return label + '資料庫：' + msg;
}

function extractRecordId(res) {
  if (!res || !res.data) return null;
  const d = res.data;
  if (d.record && d.record.record_id) return d.record.record_id;
  if (d.record_id) return d.record_id;
  if (d.records && d.records[0] && d.records[0].record_id) return d.records[0].record_id;
  return null;
}

function isValidPersonOpenId(id) {
  const s = String(id || '').trim();
  return /^ou_/i.test(s) || /^on_/i.test(s);
}

function stripPersonTypeFields(body, fieldMeta) {
  const out = Object.assign({}, body || {});
  Object.keys(out).forEach(function(name) {
    const meta = fieldMeta[name];
    if (meta && meta.type === 11) delete out[name];
  });
  return out;
}

function isRetryableWriteError(err) {
  const msg = (err && err.message) || String(err || '');
  return /forbidden/i.test(msg)
    || /UserFieldConvFail/i.test(msg)
    || /1254066/i.test(msg)
    || /91403/i.test(msg)
    || /Field types do not match|ConvFail/i.test(msg);
}

async function enrichPersonFieldsForWrite(tenantToken, cfg, rawFields) {
  const out = Object.assign({}, rawFields || {});
  const personKeys = ['主PM', '負責PM', '負責夥伴', '執行夥伴', '負責人', '設計師', '申請人'];
  let members = null;

  async function loadMembers() {
    if (members) return members;
    const membersTableId = cfg.tables.members;
    if (!membersTableId) return [];
    try {
      members = await getRecords(tenantToken, membersTableId, cfg.appToken);
    } catch (e) {
      members = [];
    }
    return members;
  }

  for (let i = 0; i < personKeys.length; i++) {
    const key = personKeys[i];
    if (out[key] === undefined || out[key] === null || out[key] === '') continue;
    const norm = normalizePersonFieldValue(out[key]);
    if (norm && norm[0] && isValidPersonOpenId(norm[0].id)) {
      out[key] = norm;
      continue;
    }
    let nameHint = personDisplayName(out[key]);
    if (!nameHint && typeof out[key] === 'string') nameHint = out[key].trim();
    if (nameHint) {
      const list = await loadMembers();
      for (let j = 0; j < list.length; j++) {
        const mf = list[j].fields || {};
        const mn = getMemberName(mf);
        if (mn && namesMatch(mn, nameHint)) {
          const openId = getMemberPersonOpenId(mf);
          if (isValidPersonOpenId(openId)) {
            out[key] = [{ id: openId }];
            break;
          }
        }
      }
    }
    const again = normalizePersonFieldValue(out[key]);
    if (!again || !again[0] || !isValidPersonOpenId(again[0].id)) delete out[key];
  }
  return out;
}

async function createNormalizedRecord(tenantToken, userToken, cfg, tableKey, rawFields) {
  const tableId = cfg.tables[tableKey];
  if (!tableId) throw new Error('找不到資料表：' + tableKey);
  const enriched = await enrichPersonFieldsForWrite(tenantToken, cfg, rawFields);
  const schemaCache = {};
  const schemas = await getTableFieldSchemas(tenantToken, cfg.appToken, tableId, schemaCache);
  const body = await normalizeWriteFields(tenantToken, tableId, enriched, cfg.appToken);
  const bodyNoPerson = stripPersonTypeFields(body, schemas.fieldMeta);

  const attempts = [];
  if (Object.keys(body).length) {
    attempts.push({ token: tenantToken, asUser: false, fields: body, label: '應用' });
  }
  if (Object.keys(bodyNoPerson).length && JSON.stringify(bodyNoPerson) !== JSON.stringify(body)) {
    attempts.push({ token: tenantToken, asUser: false, fields: bodyNoPerson, label: '應用(略過人員欄位)' });
  }
  if (userToken) {
    if (Object.keys(body).length) {
      attempts.push({ token: userToken, asUser: true, fields: body, label: '使用者' });
    }
    if (Object.keys(bodyNoPerson).length) {
      attempts.push({ token: userToken, asUser: true, fields: bodyNoPerson, label: '使用者(略過人員欄位)' });
    }
  }

  const errors = [];
  for (let i = 0; i < attempts.length; i++) {
    const att = attempts[i];
    try {
      const result = await createRecord(att.token, tableId, att.fields, cfg.appToken, att.asUser);
      const id = extractRecordId(result);
      if (!id) throw new Error('建立記錄失敗：' + tableKey);
      return { id: id, result: result, personOmitted: att.fields !== body };
    } catch (err) {
      if (!isRetryableWriteError(err)) throw err;
      errors.push(att.label + '：' + (err.message || String(err)));
    }
  }
  throw new Error(errors.join('；') || '寫入失敗');
}

async function updateNormalizedRecord(tenantToken, userToken, cfg, tableKey, recordId, rawFields) {
  const tableId = cfg.tables[tableKey];
  if (!tableId) throw new Error('找不到資料表：' + tableKey);
  const body = await normalizeWriteFields(tenantToken, tableId, rawFields, cfg.appToken);
  return writeWithUserFallback(tenantToken, userToken, function(tok, asUser) {
    return updateRecord(tok, tableId, recordId, body, cfg.appToken, asUser);
  });
}

function projectRecordDisplayNames(fields) {
  const f = fields || {};
  return [
    f['標案名稱'],
    f['案名'],
    f['完整名稱'],
    f['名稱'],
    f['專案名稱']
  ].map(function(v) { return String(v || '').trim(); }).filter(Boolean);
}

async function findProjectIdByName(token, cfg, name) {
  const trim = String(name || '').trim();
  if (!trim) return null;
  const tableId = cfg.tables.projects;
  if (!tableId) return null;
  const records = await getRecords(token, tableId, cfg.appToken);
  let hit = records.find(function(r) {
    return projectRecordDisplayNames(r.fields).indexOf(trim) >= 0;
  });
  if (hit) return hit.record_id;
  hit = records.find(function(r) {
    return projectRecordDisplayNames(r.fields).some(function(n) { return accNamesMatch(n, trim); });
  });
  return hit ? hit.record_id : null;
}

async function appendWorkItemsToProject(tenantToken, userToken, cfg, projId, workItemFieldsList) {
  const projRecords = await getRecords(tenantToken, cfg.tables.projects, cfg.appToken);
  const projRec = projRecords.find(function(r) { return r.record_id === projId; });
  if (!projRec) throw new Error('找不到標案');

  const wiIds = [];
  for (let i = 0; i < workItemFieldsList.length; i++) {
    const linked = Object.assign({}, workItemFieldsList[i]);
    linked['所屬標案'] = [projId];
    const wi = await createNormalizedRecord(tenantToken, userToken, cfg, 'workitems', linked);
    wiIds.push(wi.id);
  }
  if (wiIds.length) {
    const existingIds = getLinkIds((projRec.fields || {})['工作項目']);
    const merged = existingIds.slice();
    wiIds.forEach(function(id) { if (merged.indexOf(id) < 0) merged.push(id); });
    await updateNormalizedRecord(tenantToken, userToken, cfg, 'projects', projId, { '工作項目': merged });
  }
  return wiIds;
}

async function mirrorProjectBundleToCfg(tenantToken, userToken, cfg, projectFields, workItemFieldsList) {
  const proj = await createNormalizedRecord(tenantToken, userToken, cfg, 'projects', projectFields);
  const wiIds = [];
  for (let i = 0; i < workItemFieldsList.length; i++) {
    const linked = Object.assign({}, workItemFieldsList[i]);
    linked['所屬標案'] = [proj.id];
    const wi = await createNormalizedRecord(tenantToken, userToken, cfg, 'workitems', linked);
    wiIds.push(wi.id);
  }
  if (wiIds.length) {
    await updateNormalizedRecord(tenantToken, userToken, cfg, 'projects', proj.id, { '工作項目': wiIds });
  }
  return { id: proj.id, result: proj.result, workItemIds: wiIds };
}

async function createProjectImportBundle(tenantToken, userToken, projectFields, workItemFieldsList) {
  const targets = getBitableWriteTargets();
  const mirrorErrors = [];

  const primary = await resolveBitableConfig(tenantToken, targets.primary);
  const primaryBundle = await mirrorProjectBundleToCfg(
    tenantToken, userToken, primary, projectFields, workItemFieldsList
  );

  for (let i = 0; i < targets.mirrors.length; i++) {
    let cfg = targets.mirrors[i];
    try {
      cfg = await resolveBitableConfig(tenantToken, cfg);
      await mirrorProjectBundleToCfg(tenantToken, userToken, cfg, projectFields, workItemFieldsList);
    } catch (err) {
      mirrorErrors.push(formatBitableWriteError(cfg, err));
    }
  }

  const out = Object.assign({}, primaryBundle.result || {});
  out.projectId = primaryBundle.id;
  out.workItemIds = primaryBundle.workItemIds;
  if (mirrorErrors.length) out.partialErrors = mirrorErrors;
  return out;
}

async function createWorkItemsBundle(tenantToken, userToken, primaryProjId, workItemFieldsList) {
  const targets = getBitableWriteTargets();
  const mirrorErrors = [];

  const primary = await resolveBitableConfig(tenantToken, targets.primary);
  const projRecords = await getRecords(tenantToken, primary.tables.projects, primary.appToken);
  const projRec = projRecords.find(function(r) { return r.record_id === primaryProjId; });
  if (!projRec) throw new Error('找不到標案');
  const projName = String((projRec.fields || {})['標案名稱'] || '').trim();

  const wiIds = await appendWorkItemsToProject(
    tenantToken, userToken, primary, primaryProjId, workItemFieldsList
  );

  for (let i = 0; i < targets.mirrors.length; i++) {
    let cfg = targets.mirrors[i];
    try {
      cfg = await resolveBitableConfig(tenantToken, cfg);
      let mirrorProjId = primaryProjId;
      if (cfg.appToken !== primary.appToken) {
        mirrorProjId = await findProjectIdByName(tenantToken, cfg, projName);
        if (!mirrorProjId) throw new Error('找不到標案「' + projName + '」');
      }
      await appendWorkItemsToProject(tenantToken, userToken, cfg, mirrorProjId, workItemFieldsList);
    } catch (err) {
      mirrorErrors.push(formatBitableWriteError(cfg, err));
    }
  }

  const out = { code: 0, workItemIds: wiIds };
  if (mirrorErrors.length) out.partialErrors = mirrorErrors;
  return out;
}

function parseBitableShareUrl(url) {
  const out = { appToken: '', tableId: '' };
  if (!url) return out;
  const s = String(url).trim();
  const baseMatch = s.match(/\/base\/([A-Za-z0-9]+)/);
  if (baseMatch) out.appToken = baseMatch[1];
  const tableMatch = s.match(/[?&]table=([A-Za-z0-9]+)/);
  if (tableMatch) out.tableId = tableMatch[1];
  return out;
}

function paymentsFrontConfig() {
  const fromUrl = parseBitableShareUrl(process.env.LARK_PAYMENTS_FRONTEND_URL || '');
  return {
    appToken: (process.env.LARK_APP_TOKEN_PAYMENTS_FRONTEND || fromUrl.appToken || APP_TOKEN).trim(),
    tableId: (PAYMENTS_TABLE_MAIN || fromUrl.tableId || TABLES.payments).trim()
  };
}

function paymentsAccountingConfig() {
  const fromUrl = parseBitableShareUrl(process.env.LARK_PAYMENTS_ACCOUNTING_URL || '');
  return {
    appToken: (APP_TOKEN_PAYMENTS || fromUrl.appToken || '').trim(),
    tableId: (PAYMENTS_TABLE_ACCOUNTING || fromUrl.tableId || TABLES.payments).trim()
  };
}
const ARCHIVE_OAUTH_SCOPES = 'wiki:wiki wiki:node:read bitable:app';

const ARCHIVE_TABLE_KEYWORDS = {
  projects: ['標案', '專案', 'project'],
  workitems: ['工作項目', 'workitem'],
  tasks: ['任務', 'task'],
  expenses: ['支出', 'expense', '費用'],
  designs: ['設計需求', '設計', 'design'],
  design_versions: ['設計版本', '版本紀錄'],
  milestones: ['履約', '里程碑', 'milestone']
};

const OPERATIONAL_TABLE_KEYWORDS = Object.assign({}, ARCHIVE_TABLE_KEYWORDS, {
  members: ['人員', '成員', 'member', '用戶', '員工'],
  journal: ['日誌', 'journal', '工作日誌'],
  payments: ['付款', '金費'],
  milestones: ['履約', '里程碑', 'milestone'],
  design_versions: ['設計版本', '版本紀錄']
});

const bitableConfigResolveCache = {};

async function resolveTableMapForApp(token, appToken, configuredTables) {
  let listed;
  try {
    listed = await listBitableTables(token, appToken);
  } catch (err) {
    const msg = err.message || String(err);
    if (msg.indexOf('NOTEXIST') >= 0) {
      throw new Error('找不到 Base 或 Lark 應用無權限（NOTEXIST）。請確認 app_token 正確且應用已加入該多維表格');
    }
    throw err;
  }
  const idSet = {};
  listed.forEach(function(t) {
    const id = t.table_id || t.id || '';
    if (id) idSet[id] = true;
  });
  const out = {};
  const keys = Object.keys(configuredTables || {});
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const configuredId = String(configuredTables[key] || '').trim();
    if (configuredId && idSet[configuredId]) {
      out[key] = configuredId;
      continue;
    }
    const profileKeys = Object.keys(TABLE_PROFILES);
    for (let p = 0; p < profileKeys.length; p++) {
      const altId = (TABLE_PROFILES[profileKeys[p]][key] || '').trim();
      if (altId && idSet[altId]) {
        out[key] = altId;
        break;
      }
    }
    if (out[key]) continue;
    const keywords = OPERATIONAL_TABLE_KEYWORDS[key];
    if (keywords) {
      const matched = matchArchiveTableByKeywords(listed, keywords);
      if (matched) {
        out[key] = matched.table_id || matched.id || '';
        continue;
      }
    }
    if (configuredId) out[key] = configuredId;
  }
  return out;
}

async function resolveBitableConfig(token, cfg) {
  if (!cfg || !cfg.appToken) return cfg;
  const tables = await resolveTableMapForApp(token, cfg.appToken, cfg.tables);
  return { appToken: cfg.appToken, tables: tables };
}

async function resolveBitableConfigCached(token, cfg) {
  if (!cfg || !cfg.appToken) return cfg;
  const key = cfg.appToken;
  if (bitableConfigResolveCache[key]) return bitableConfigResolveCache[key];
  const resolved = await resolveBitableConfig(token, cfg);
  bitableConfigResolveCache[key] = resolved;
  return resolved;
}

function requireWikiUserToken(userAccessToken) {
  const t = String(userAccessToken || '').trim();
  if (!t) {
    throw new Error('請先 Lark 登入以取得知識庫授權（知識庫操作無法使用應用身分，否則會出現 tenant needs read permission）');
  }
  return t;
}

function formatArchiveCopyError(msg) {
  const s = String(msg || '').trim();
  if (!s) return s;
  if (/LARK_WIKI_ARCHIVE_TEMPLATE|知識庫內範本/i.test(s)) return s;
  if (/wiki:wiki|wiki:node|Access denied/i.test(s)) {
    return s + '。請確認：① 開發者後台已發布 wiki:wiki、bitable:app；② 已設定 LARK_WIKI_ARCHIVE_TEMPLATE（wiki 範本連結）；③ 重新 Lark 登入。';
  }
  if (/not found/i.test(s)) {
    return '找不到知識庫頁面或範本。請確認封存位置與 LARK_WIKI_ARCHIVE_TEMPLATE 連結正確。';
  }
  if (/FieldNameNotFound/i.test(s)) {
    if (/標案|projects|狀態|封存摘要/i.test(s)) {
      return '後台標案表缺少部分欄位（如「封存摘要」或連結欄位），資料可能已寫入知識庫。請在後台將標案狀態改為「封存」。';
    }
    return '範本欄位與後台不一致。請從現行後台複製最新範本至知識庫並更新 LARK_WIKI_ARCHIVE_TEMPLATE。';
  }
  if (/Duplex Link|UserFieldConvFail|WrongRequestBody|Field types do not match|ConvFail/i.test(s)) {
    return s + '（欄位格式問題，請確認範本與後台結構一致後再封存）';
  }
  return s;
}

async function parseLarkJsonResponse(res, apiPath) {
  const text = await res.text();
  if (!text || !text.trim()) {
    throw new Error('Lark API 空回應（' + apiPath + ', HTTP ' + res.status + '）');
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error('Lark API 回應非 JSON（' + apiPath + ', HTTP ' + res.status + '）：' + text.slice(0, 160));
  }
}

async function larkApiGet(accessToken, apiPath) {
  const res = await fetch(BASE_URL + apiPath, {
    headers: { Authorization: 'Bearer ' + accessToken }
  });
  const data = await parseLarkJsonResponse(res, apiPath);
  if (data.code !== 0) throw new Error(data.msg || 'Lark API error');
  return data.data;
}

async function larkApiPost(accessToken, apiPath, body) {
  const res = await fetch(BASE_URL + apiPath, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body || {})
  });
  const data = await parseLarkJsonResponse(res, apiPath);
  if (data.code !== 0) throw new Error(data.msg || 'Lark API error');
  return data.data;
}

function buildWikiNodeUrl(baseUrl, nodeToken) {
  try {
    const u = new URL(String(baseUrl || '').trim());
    return u.origin + '/wiki/' + nodeToken;
  } catch (e) {
    return 'https://www.larksuite.com/wiki/' + nodeToken;
  }
}

async function copyWikiNode(accessToken, spaceId, nodeToken, opts) {
  const path = '/wiki/v2/spaces/' + encodeURIComponent(spaceId) + '/nodes/' + encodeURIComponent(nodeToken) + '/copy';
  const body = {};
  if (opts && opts.targetParentToken) body.target_parent_token = opts.targetParentToken;
  if (opts && opts.targetSpaceId) body.target_space_id = opts.targetSpaceId;
  if (opts && opts.title) body.title = opts.title;
  const data = await larkApiPost(accessToken, path, body);
  return data.node;
}

function isBitableCopyingError(err) {
  const msg = (err && err.message) || String(err || '');
  return msg.indexOf('copying') >= 0 || msg.indexOf('1254036') >= 0;
}

async function ensureBitableReady(accessToken, appToken, maxRetries) {
  const tries = maxRetries || 12;
  for (let i = 0; i < tries; i++) {
    try {
      await listBitableTables(accessToken, appToken);
      return;
    } catch (err) {
      if (isBitableCopyingError(err) && i < tries - 1) {
        await new Promise(function(r) { setTimeout(r, 2000); });
        continue;
      }
      throw err;
    }
  }
}

async function resolveBitableFromWikiNode(accessToken, node, baseUrl) {
  if (!node) throw new Error('找不到知識庫節點');
  let appToken = '';
  if (node.obj_type === 'bitable' && node.obj_token) appToken = node.obj_token;
  if (!appToken && node.obj_type === 'docx' && node.obj_token) {
    appToken = await findBitableAppTokenInDocx(accessToken, node.obj_token);
  }
  if (!appToken) {
    appToken = await findBitableAppTokenInWikiSubtree(accessToken, node.space_id, node.node_token);
  }
  if (!appToken) throw new Error('此知識庫頁面找不到多維表格');
  await ensureBitableReady(accessToken, appToken);
  const tableMap = await resolveArchiveTableMap(accessToken, appToken);
  return {
    appToken: appToken,
    tableMap: tableMap,
    wikiUrl: buildWikiNodeUrl(baseUrl, node.node_token)
  };
}

function buildWikiAccessTokens(userToken, tenantToken) {
  const tokens = [];
  const userTok = String(userToken || '').trim();
  const tenantTok = String(tenantToken || '').trim();
  if (userTok) tokens.push(userTok);
  if (tenantTok && tenantTok !== userTok) tokens.push(tenantTok);
  return tokens;
}

function resolveWikiParentTargetFromUrl(wikiUrl) {
  const normalized = normalizeWikiInputUrl(wikiUrl);
  const parsed = extractLarkUrlToken(normalized);
  if (!parsed || !parsed.token) return null;
  if (parsed.kind === 'wiki_space') {
    return { space_id: parsed.token, node_token: '', wikiUrl: normalized };
  }
  return null;
}

async function resolveWikiParentTarget(accessToken, wikiUrl) {
  const normalized = normalizeWikiInputUrl(wikiUrl);
  const parsed = extractLarkUrlToken(normalized);
  if (!parsed || !parsed.token) {
    throw new Error('知識庫存放位置連結無效。請貼完整網址，例如：https://…/wiki/space/7650032628065668632');
  }

  if (parsed.kind === 'wiki_space') {
    return { space_id: parsed.token, node_token: '', wikiUrl: normalized };
  }

  if (parsed.kind === 'wiki') {
    const node = await getWikiNode(accessToken, parsed.token, 'Wiki 封存位置');
    if (!node) throw new Error('找不到知識庫存放位置');
    return { space_id: node.space_id, node_token: node.node_token, node: node, wikiUrl: normalized };
  }

  if (parsed.kind === 'base') {
    throw new Error('這是 /base/ 多維表格連結，不是知識庫連結。請改貼 wiki/space/… 或 wiki/節點ID');
  }

  if (parsed.token) {
    try {
      const node = await getWikiNode(accessToken, parsed.token, 'Wiki 封存位置');
      if (node) {
        return { space_id: node.space_id, node_token: node.node_token, node: node, wikiUrl: normalized };
      }
    } catch (e) { /* try next */ }
  }

  throw new Error('Wiki 封存位置須為 wiki/space/… 或 wiki/節點ID 連結（不能是 /base/ 連結）');
}

async function copyArchiveViaWikiTemplate(tenantToken, parent, title, wikiTemplateUrl, wikiTok, parentWikiUrl) {
  const templateParsed = extractLarkUrlToken(wikiTemplateUrl);
  if (!templateParsed || !templateParsed.token) throw new Error('知識庫封存範本連結無效');

  const wikiTokens = buildWikiAccessTokens(wikiTok, tenantToken);
  let templateNode = null;
  const nodeErrors = [];
  for (let i = 0; i < wikiTokens.length; i++) {
    try {
      templateNode = await getWikiNode(wikiTokens[i], templateParsed.token, '封存範本');
      if (templateNode) break;
    } catch (e) {
      nodeErrors.push((i === 0 ? 'user' : 'app') + ':' + (e.message || String(e)));
    }
  }
  if (!templateNode) {
    throw new Error('找不到知識庫封存範本。請確認範本頁面 wiki 連結正確。' + (nodeErrors.length ? ' ' + nodeErrors.join(' | ') : ''));
  }

  const copyOpts = { targetSpaceId: parent.space_id, title: title };
  if (parent.node_token) copyOpts.targetParentToken = parent.node_token;

  const copyErrors = [];
  let copied = null;
  for (let j = 0; j < wikiTokens.length; j++) {
    try {
      copied = await copyWikiNode(wikiTokens[j], templateNode.space_id, templateNode.node_token, copyOpts);
      if (copied) break;
    } catch (e) {
      copyErrors.push((j === 0 ? 'user' : 'app') + ':' + (e.message || String(e)));
    }
  }
  if (!copied || !copied.node_token) {
    throw new Error(
      '無法在知識庫內複製封存範本（需要 wiki:wiki 或 wiki:node:copy）。'
      + (copyErrors.length ? ' ' + copyErrors.join(' | ') : '')
      + ' 請確認：① 開發者後台已開通 wiki:wiki 並發布；② 重新 Lark 登入；③ 您對目標知識庫有編輯權限。'
    );
  }

  let appToken = '';
  let tableMap = null;
  let wikiUrlOut = buildWikiNodeUrl(parent.wikiUrl || parentWikiUrl, copied.node_token);
  const resolveErrors = [];
  for (let k = 0; k < wikiTokens.length; k++) {
    try {
      const resolved = await resolveBitableFromWikiNode(wikiTokens[k], copied, parentWikiUrl);
      appToken = resolved.appToken;
      tableMap = await resolveArchiveTableMap(tenantToken, appToken);
      wikiUrlOut = resolved.wikiUrl || wikiUrlOut;
      break;
    } catch (e) {
      resolveErrors.push((k === 0 ? 'user' : 'app') + ':' + (e.message || String(e)));
    }
  }
  if (!appToken || !tableMap) {
    throw new Error('範本已複製到知識庫，但無法讀取其中的多維表格。' + (resolveErrors.length ? ' ' + resolveErrors.join(' | ') : ''));
  }

  return {
    appToken: appToken,
    tableMap: tableMap,
    wikiUrl: wikiUrlOut,
    wikiFolderUrl: parentWikiUrl
  };
}

async function copyArchiveTemplateToParent(tenantToken, parentWikiUrl, projectName, wikiToken) {
  const wikiTemplateUrl = resolveWikiArchiveTemplateUrl();
  if (!wikiTemplateUrl) {
    throw new Error('請在 Vercel 設定 LARK_WIKI_ARCHIVE_TEMPLATE（已遷入知識庫的範本 wiki 連結）。/base/ 範本無法自動封存。');
  }

  const normalizedFolder = normalizeWikiInputUrl(parentWikiUrl);
  let parent = resolveWikiParentTargetFromUrl(normalizedFolder);
  const wikiTok = String(wikiToken || '').trim();
  if (!parent) {
    if (!wikiTok) throw new Error('請先 Lark 登入（或貼 wiki/space/… 連結）');
    parent = await resolveWikiParentTarget(wikiTok, parentWikiUrl);
  }
  if (!wikiTok) throw new Error('封存至知識庫必須先 Lark 登入');

  const title = projectName || '封存標案';
  return await copyArchiveViaWikiTemplate(tenantToken, parent, title, wikiTemplateUrl, wikiTok, parentWikiUrl);
}

async function resolveOrCreateWikiBitableTarget(tenantToken, wikiUrl, projectName, wikiToken) {
  const wikiTok = requireWikiUserToken(wikiToken);
  const spaceParent = resolveWikiParentTargetFromUrl(wikiUrl);
  if (!spaceParent) {
    try {
      const appToken = await resolveBitableAppTokenFromUrl(wikiTok, wikiUrl);
      await ensureBitableReady(tenantToken, appToken);
      const tableMap = await resolveArchiveTableMap(tenantToken, appToken);
      return { appToken: appToken, tableMap: tableMap, wikiUrl: wikiUrl, wikiFolderUrl: wikiUrl };
    } catch (directErr) {
      if (!isArchiveTemplateConfigured()) throw directErr;
    }
  }
  if (!isArchiveTemplateConfigured()) {
    throw new Error('尚未設定 LARK_WIKI_ARCHIVE_TEMPLATE');
  }
  return await copyArchiveTemplateToParent(tenantToken, wikiUrl, projectName, wikiTok);
}

function normalizeWikiInputUrl(raw) {
  var s = String(raw || '').trim();
  if (!s) return '';
  if (s.charAt(0) === '{') {
    try {
      var o = JSON.parse(s);
      if (o && o.link) s = String(o.link).trim();
    } catch (e) {}
  }
  if (!/^https?:\/\//i.test(s)) {
    if (/wiki\//i.test(s) || /larksuite\.com/i.test(s) || /feishu\.cn/i.test(s)) {
      s = 'https://' + s.replace(/^\/+/, '');
    }
  }
  s = s.replace(/\/wiki\/settings\/(\d+)/i, '/wiki/space/$1');
  return s;
}

function isWikiArchiveUrl(url) {
  var s = normalizeWikiInputUrl(url);
  if (!s) return false;
  if (/\/base\//i.test(s)) return false;
  return /\/wiki\/space\/[^/?#]+/i.test(s) || /\/wiki\/(?!space)[^/?#]+/i.test(s);
}

function extractLarkUrlToken(url) {
  const normalized = normalizeWikiInputUrl(url);
  if (!normalized) return null;
  try {
    const u = new URL(normalized);
    const parts = u.pathname.split('/').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === 'wiki' && parts[i + 1] === 'space' && parts[i + 2]) {
        return { kind: 'wiki_space', token: parts[i + 2] };
      }
      if (parts[i] === 'wiki' || parts[i] === 'base' || parts[i] === 'docx') {
        const next = parts[i + 1] || '';
        if (parts[i] === 'wiki' && next === 'space') continue;
        if (next) return { kind: parts[i], token: next };
      }
    }
    const last = parts[parts.length - 1];
    if (last && last.length >= 8) return { kind: 'unknown', token: last };
  } catch (e) { /* ignore */ }
  return null;
}

function resolveWikiArchiveTemplateUrl() {
  const wikiEnv = normalizeWikiInputUrl(process.env.LARK_WIKI_ARCHIVE_TEMPLATE || '');
  const mainEnv = normalizeWikiInputUrl(process.env.LARK_ARCHIVE_TEMPLATE || '');
  if (wikiEnv) {
    const p = extractLarkUrlToken(wikiEnv);
    if (p && p.kind !== 'base') return wikiEnv;
  }
  if (mainEnv) {
    const p = extractLarkUrlToken(mainEnv);
    if (p && p.kind !== 'base') return mainEnv;
  }
  return '';
}

function isArchiveTemplateConfigured() {
  return !!resolveWikiArchiveTemplateUrl();
}

function parseBitableAppTokenFromBlockToken(blockToken) {
  if (!blockToken) return '';
  const idx = blockToken.indexOf('_');
  return idx > 0 ? blockToken.slice(0, idx) : blockToken;
}

async function getWikiNode(accessToken, nodeToken, label) {
  const token = String(nodeToken || '').trim();
  if (!token || token.length < 6) {
    throw new Error((label || '知識庫連結') + '無效，請貼上完整的 wiki 或 base 連結');
  }
  try {
    const data = await larkApiGet(accessToken, '/wiki/v2/spaces/get_node?token=' + encodeURIComponent(token));
    return data.node;
  } catch (err) {
    const msg = err.message || '';
    if (/not found/i.test(msg)) {
      throw new Error('找不到' + (label || '知識庫頁面') + '（token: ' + token + '）。請在 Lark 開啟該知識庫頁面，從瀏覽器複製完整網址（須含 wiki/ 後面的節點 ID）。');
    }
    throw err;
  }
}

async function listWikiChildNodes(accessToken, spaceId, parentNodeToken) {
  const items = [];
  let pageToken = '';
  do {
    let path = '/wiki/v2/spaces/' + encodeURIComponent(spaceId) + '/nodes?page_size=50';
    if (parentNodeToken) path += '&parent_node_token=' + encodeURIComponent(parentNodeToken);
    if (pageToken) path += '&page_token=' + encodeURIComponent(pageToken);
    const data = await larkApiGet(accessToken, path);
    if (data.items) items.push.apply(items, data.items);
    pageToken = data.has_more ? (data.page_token || '') : '';
  } while (pageToken);
  return items;
}

async function findBitableAppTokenInDocx(accessToken, docToken) {
  const apps = [];
  let pageToken = '';
  do {
    let path = '/docx/v1/documents/' + encodeURIComponent(docToken) + '/blocks?page_size=500';
    if (pageToken) path += '&page_token=' + encodeURIComponent(pageToken);
    const data = await larkApiGet(accessToken, path);
    (data.items || []).forEach(function(block) {
      const bitable = block.bitable || (block.block && block.block.bitable);
      const raw = bitable && (bitable.token || (bitable.view && bitable.view.token));
      const app = parseBitableAppTokenFromBlockToken(raw);
      if (app && apps.indexOf(app) < 0) apps.push(app);
    });
    pageToken = data.has_more ? (data.page_token || '') : '';
  } while (pageToken);
  return apps[0] || '';
}

async function findBitableAppTokenInWikiSubtree(accessToken, spaceId, nodeToken) {
  const node = await getWikiNode(accessToken, nodeToken, '知識庫頁面');
  if (!node) return '';

  if (node.obj_type === 'bitable') return node.obj_token || '';

  if (node.obj_type === 'docx') {
    const fromDocx = await findBitableAppTokenInDocx(accessToken, node.obj_token);
    if (fromDocx) return fromDocx;
  }

  if (!node.has_child) return '';

  const children = await listWikiChildNodes(accessToken, spaceId, node.node_token);
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.obj_type === 'bitable' && child.obj_token) return child.obj_token;
    if (child.obj_type === 'docx') {
      const fromDocx = await findBitableAppTokenInDocx(accessToken, child.obj_token);
      if (fromDocx) return fromDocx;
    }
    if (child.has_child) {
      const deep = await findBitableAppTokenInWikiSubtree(accessToken, spaceId, child.node_token);
      if (deep) return deep;
    }
  }
  return '';
}

async function resolveBitableAppTokenFromUrl(accessToken, url) {
  const parsed = extractLarkUrlToken(url);
  if (!parsed || !parsed.token) throw new Error('無法從連結解析 token');

  if (parsed.kind === 'base') return parsed.token;

  if (parsed.kind === 'wiki_space') {
    throw new Error('知識庫空間連結尚無表格，將從範本複製');
  }

  if (parsed.kind === 'docx') {
    const app = await findBitableAppTokenInDocx(accessToken, parsed.token);
    if (!app) throw new Error('文件中找不到嵌入的多維表格');
    return app;
  }

  const wikiToken = parsed.token;
  const node = await getWikiNode(accessToken, wikiToken, '知識庫連結');
  if (!node) throw new Error('找不到知識庫節點');

  if (node.obj_type === 'bitable' && node.obj_token) return node.obj_token;

  if (node.obj_type === 'docx') {
    const fromDocx = await findBitableAppTokenInDocx(accessToken, node.obj_token);
    if (fromDocx) return fromDocx;
  }

  const fromSubtree = await findBitableAppTokenInWikiSubtree(accessToken, node.space_id, node.node_token);
  if (fromSubtree) return fromSubtree;

  throw new Error('此知識庫頁面找不到多維表格，請貼上該標案專用的知識庫頁面連結');
}

async function listBitableTables(accessToken, appToken) {
  const items = [];
  let pageToken = '';
  do {
    let path = '/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables?page_size=100';
    if (pageToken) path += '&page_token=' + encodeURIComponent(pageToken);
    const data = await larkApiGet(accessToken, path);
    if (data.items) items.push.apply(items, data.items);
    pageToken = data.has_more ? (data.page_token || '') : '';
  } while (pageToken);
  return items;
}

async function listBitableFields(accessToken, appToken, tableId) {
  const items = [];
  let pageToken = '';
  do {
    let path = '/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables/' + encodeURIComponent(tableId) + '/fields?page_size=100';
    if (pageToken) path += '&page_token=' + encodeURIComponent(pageToken);
    const data = await larkApiGet(accessToken, path);
    if (data.items) items.push.apply(items, data.items);
    pageToken = data.has_more ? (data.page_token || '') : '';
  } while (pageToken);
  return items;
}

const ARCHIVE_FIELD_ALIASES = {
  '所數標案': ['所屬標案'],
  '所屬標案': ['所數標案'],
  '主PM': ['負責PM', 'PM'],
  '負責PM': ['主PM', 'PM'],
  '負責夥伴': ['負責人'],
  '負責人': ['負責夥伴'],
  '設計師': ['Designer'],
  'Wiki存放位置': ['Wiki連結', '知識庫連結', '封存連結'],
  'Wiki連結': ['Wiki存放位置', '知識庫連結', '封存連結'],
  '知識庫連結': ['Wiki連結', 'Wiki存放位置', '封存連結'],
  '封存連結': ['Wiki連結', 'Wiki存放位置', '知識庫連結']
};

const ARCHIVE_PERSON_KEYS = ['主PM', '負責PM', '負責夥伴', '執行夥伴', '負責人', '設計師', '申請人'];

const BITABLE_LINK_FIELD_TYPES = { 18: 1, 21: 1 };
const BITABLE_SKIP_FIELD_TYPES = { 22: 1, 23: 1, 1001: 1, 1002: 1, 1003: 1, 1004: 1 };

async function getTableFieldSchemas(accessToken, appToken, tableId, cache) {
  const setKey = appToken + ':' + tableId;
  const metaKey = appToken + ':' + tableId + ':meta';
  if (cache[setKey] && cache[metaKey]) {
    return { allowedSet: cache[setKey], fieldMeta: cache[metaKey] };
  }
  const fields = await listBitableFields(accessToken, appToken, tableId);
  const set = {};
  const meta = {};
  fields.forEach(function(f) {
    if (f.field_name) {
      set[f.field_name] = 1;
      meta[f.field_name] = { type: f.type, field_id: f.field_id || f.id || '', property: f.property || {} };
    }
  });
  cache[setKey] = set;
  cache[metaKey] = meta;
  return { allowedSet: set, fieldMeta: meta };
}

function normalizeLinkFieldValue(val) {
  return getLinkIds(val).map(function(id) { return String(id); });
}

function normalizePersonFieldValue(val) {
  if (!val) return null;
  const items = Array.isArray(val) ? val : [val];
  const out = [];
  items.forEach(function(x) {
    if (!x) return;
    if (typeof x === 'string' && x) {
      if (isValidPersonOpenId(x)) out.push({ id: String(x) });
      return;
    }
    if (x && x.id && isValidPersonOpenId(x.id)) out.push({ id: String(x.id) });
    else if (x && x.open_id && isValidPersonOpenId(x.open_id)) out.push({ id: String(x.open_id) });
  });
  return out.length ? out : null;
}

function normalizeArchiveUrlValue(val) {
  if (!val) return null;
  if (typeof val === 'string' && val.trim()) {
    let url = val.trim();
    // NAS／本機路徑不要硬加 https://
    if (/^(\\\\|\/|[A-Za-z]:[\\/])/.test(url) || url.indexOf('\\\\') === 0) {
      return { link: url, text: url.length > 48 ? url.slice(0, 48) + '…' : url };
    }
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    const text = url.replace(/^https?:\/\//, '');
    return { link: url, text: text.length > 48 ? text.slice(0, 48) + '…' : text };
  }
  if (val && typeof val === 'object' && val.link) {
    return { link: String(val.link), text: String(val.text || val.link).slice(0, 48) };
  }
  return null;
}

/** NAS 路徑欄：文字欄直接存；超連結欄用可還原的 https 包裝（Lark URL 欄不接受純路徑） */
var NAS_PATH_FIELD_NAMES = {
  'NAS路徑位置': 1,
  '路徑位置': 1
};
var NAS_PATH_URL_PREFIX = 'https://ximo-nas.local/?p=';

function isNasPathFieldName(name) {
  return !!(name && NAS_PATH_FIELD_NAMES[name]);
}

function encodeNasPathForUrlField(path) {
  const s = String(path || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s) && s.indexOf('ximo-nas.local') < 0) {
    return { link: s, text: s.length > 80 ? s.slice(0, 80) + '…' : s };
  }
  return {
    link: NAS_PATH_URL_PREFIX + encodeURIComponent(s),
    text: s.length > 80 ? s.slice(0, 80) + '…' : s
  };
}

function normalizeNasPathWriteValue(meta, val) {
  const raw = val == null ? '' : String(val).trim();
  const t = meta && meta.type;
  if (t === 15) {
    if (!raw) return null;
    return encodeNasPathForUrlField(raw);
  }
  // 文字／條碼等
  if (t === 1 || t === 13 || !t) return raw;
  if (typeof val === 'string') return val;
  return raw;
}

function normalizeArchiveDateValue(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number' && isFinite(val)) return val;
  if (typeof val === 'string' && /^\d+$/.test(val)) return parseInt(val, 10);
  return null;
}

function normalizeArchiveNumberValue(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number' && isFinite(val)) return val;
  const n = parseFloat(String(val).replace(/[^0-9.-]/g, ''));
  return isNaN(n) ? null : n;
}

function normalizeArchiveSelectValue(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'string') return val;
  if (typeof val === 'number') return String(val);
  if (Array.isArray(val) && val.length) {
    const first = val[0];
    if (typeof first === 'string') return first;
    if (first && first.text) return String(first.text);
    if (first && first.name) return String(first.name);
  }
  if (val && typeof val === 'object') {
    if (val.text) return String(val.text);
    if (val.name) return String(val.name);
  }
  return null;
}

function normalizeArchiveMultiSelectValue(val) {
  if (!val) return null;
  if (typeof val === 'string') {
    const parts = val.split(/[、,，/|]/).map(function(s) { return s.trim(); }).filter(Boolean);
    if (parts.length) return parts;
  }
  const raw = Array.isArray(val) ? val : [val];
  const out = [];
  raw.forEach(function(x) {
    if (!x) return;
    if (typeof x === 'string' && x) out.push(x);
    else if (x && x.text) out.push(String(x.text));
    else if (x && x.name) out.push(String(x.name));
  });
  return out.length ? out : null;
}

function normalizeAttachmentFieldValue(val) {
  if (!val) return null;
  if (!Array.isArray(val)) return null;
  const out = [];
  val.forEach(function(item) {
    if (!item) return;
    if (typeof item === 'string' && item.trim()) out.push({ file_token: item.trim() });
    else if (item.file_token) out.push({ file_token: String(item.file_token).trim() });
  });
  return out.length ? out : null;
}

async function uploadBitableMedia(token, appToken, fileName, buffer) {
  const form = new FormData();
  form.append('file_name', fileName);
  form.append('parent_type', 'bitable_file');
  form.append('parent_node', appToken);
  form.append('size', String(buffer.length));
  form.append('file', new Blob([buffer]), fileName);
  const res = await fetch(BASE_URL + '/drive/v1/medias/upload_all', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token },
    body: form
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error(data.msg || 'upload failed');
  return {
    file_token: data.data && data.data.file_token,
    name: fileName,
    size: buffer.length
  };
}

function encodeBitableMediaExtra(opts, fileToken) {
  if (!opts || !opts.tableId) return '';
  const perm = { tableId: opts.tableId };
  if (opts.fieldId && opts.recordId && fileToken) {
    const recMap = {};
    recMap[opts.recordId] = [fileToken];
    const attachments = {};
    attachments[opts.fieldId] = recMap;
    perm.attachments = attachments;
  }
  return encodeURIComponent(JSON.stringify({ bitablePerm: perm }));
}

async function getMediaDownloadUrl(token, fileToken, extraOpts) {
  const extra = encodeBitableMediaExtra(extraOpts, fileToken);
  const paths = [];
  if (extra) paths.push(BASE_URL + '/drive/v1/medias/' + encodeURIComponent(fileToken) + '/download?extra=' + extra);
  paths.push(BASE_URL + '/drive/v1/medias/' + encodeURIComponent(fileToken) + '/download');
  let data = null;
  for (let i = 0; i < paths.length; i++) {
    const res = await fetch(paths[i], {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'manual'
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (loc) return loc;
    }
    try { data = await res.json(); } catch (e) { data = null; }
    if (data && data.code === 0 && data.data) {
      return data.data.download_url || data.data.tmp_download_url || '';
    }
  }
  const tmpUrls = [];
  if (extra) {
    tmpUrls.push(BASE_URL + '/drive/v1/medias/batch_get_tmp_download_url?file_tokens=' + encodeURIComponent(fileToken) + '&extra=' + extra);
  }
  tmpUrls.push(BASE_URL + '/drive/v1/medias/batch_get_tmp_download_url?file_tokens=' + encodeURIComponent(fileToken));
  for (let i = 0; i < tmpUrls.length; i++) {
    const tmpRes = await fetch(tmpUrls[i], {
      headers: { Authorization: 'Bearer ' + token }
    });
    const tmpData = await tmpRes.json().catch(function() { return {}; });
    if (tmpData.code === 0 && tmpData.data && tmpData.data.tmp_download_urls && tmpData.data.tmp_download_urls[0]) {
      return tmpData.data.tmp_download_urls[0].tmp_download_url || '';
    }
    if (!data || data.code) data = tmpData;
  }
  throw new Error((data && data.msg) || 'download failed');
}

function isJsonContentType(res) {
  return /application\/json/i.test(String((res && res.headers && res.headers.get('content-type')) || ''));
}

async function fetchBinaryFromUrl(url, token) {
  const headers = {};
  if (token && /larksuite\.com|feishu\.cn/i.test(String(url || ''))) {
    headers.Authorization = 'Bearer ' + token;
  }
  const res = await fetch(url, {
    headers: headers,
    redirect: 'manual'
  });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location');
    if (!loc) return null;
    const fileRes = await fetch(loc);
    if (fileRes.ok && !isJsonContentType(fileRes)) return Buffer.from(await fileRes.arrayBuffer());
    return null;
  }
  if (res.ok && !isJsonContentType(res)) return Buffer.from(await res.arrayBuffer());
  return null;
}

async function downloadMediaBuffer(token, file, extraOpts) {
  const fileToken = typeof file === 'string'
    ? file
    : String((file && (file.file_token || file.token)) || '').trim();
  const directUrls = [];
  if (file && typeof file === 'object') {
    if (file.tmp_url) directUrls.push(file.tmp_url);
    if (file.url) directUrls.push(file.url);
  }
  let lastErr = 'download media failed';
  for (let i = 0; i < directUrls.length; i++) {
    try {
      const buf = await fetchBinaryFromUrl(directUrls[i], token);
      if (buf && buf.length) return buf;
    } catch (err) {
      lastErr = (err && err.message) || lastErr;
    }
  }
  if (!fileToken) throw new Error(lastErr);
  try {
    const url = await getMediaDownloadUrl(token, fileToken, extraOpts);
    if (url) {
      const buf = await fetchBinaryFromUrl(url, token);
      if (buf && buf.length) return buf;
      lastErr = 'tmp download failed';
    }
  } catch (err) {
    lastErr = (err && err.message) || lastErr;
  }
  const extra = encodeBitableMediaExtra(extraOpts, fileToken);
  const downloadUrl = BASE_URL + '/drive/v1/medias/' + encodeURIComponent(fileToken) + '/download'
    + (extra ? ('?extra=' + extra) : '');
  const res = await fetch(downloadUrl, {
    headers: { Authorization: 'Bearer ' + token }
  });
  if (res.ok && !isJsonContentType(res)) {
    return Buffer.from(await res.arrayBuffer());
  }
  if (isJsonContentType(res)) {
    const data = await res.json().catch(function() { return {}; });
    throw new Error((data && data.msg) || lastErr);
  }
  throw new Error(lastErr);
}

async function downloadMediaBufferWithFallback(tenantToken, userToken, file, extraOpts) {
  try {
    return await downloadMediaBuffer(tenantToken, file, extraOpts);
  } catch (err) {
    if (userToken && userToken !== tenantToken) {
      try {
        return await downloadMediaBuffer(userToken, file, extraOpts);
      } catch (err2) {}
    }
    throw err;
  }
}

function attachmentDisplayName(item, idx) {
  if (!item || typeof item === 'string') return '';
  return String(item.name || item.file_name || item.fileName || '').trim();
}

function mergePaymentAttachmentMeta(fromRec, original) {
  const origList = Array.isArray(original) ? original : (original ? [original] : []);
  const nameByToken = {};
  origList.forEach(function(item) {
    if (!item || typeof item === 'string') return;
    const token = String(item.file_token || item.token || '').trim();
    const name = attachmentDisplayName(item);
    if (token && name) nameByToken[token] = name;
  });
  const recList = Array.isArray(fromRec) ? fromRec : (fromRec ? [fromRec] : []);
  if (!recList.length) return origList;
  return recList.map(function(item, idx) {
    const origName = attachmentDisplayName(origList[idx]);
    if (typeof item === 'string') {
      const token = item.trim();
      return { file_token: token, name: nameByToken[token] || origName || '' };
    }
    const token = String((item && (item.file_token || item.token)) || '').trim();
    const name = attachmentDisplayName(item) || nameByToken[token] || origName;
    return Object.assign({}, item || {}, { name: name || '' });
  });
}

function encodeRfc5987(str) {
  return encodeURIComponent(String(str || '')).replace(/['()*]/g, function(ch) {
    return '%' + ch.charCodeAt(0).toString(16).toUpperCase();
  });
}

function approvalFileName(fileName, asciiOnly) {
  const raw = String(fileName || 'file.bin').replace(/[\\/\r\n]/g, '_').trim() || 'file.bin';
  const extMatch = raw.match(/(\.[A-Za-z0-9]{1,8})$/);
  const ext = extMatch ? extMatch[1] : '';
  if (asciiOnly && /[^\x20-\x7E]/.test(raw)) return 'file' + (ext || '.bin');
  return raw;
}

function approvalUploadDisplayName(file, idx) {
  const raw = String((file && (file.name || file.file_name)) || '').trim();
  if (raw && !/^附件\d+$/.test(raw)) return raw.replace(/[\r\n]/g, ' ');
  const extMatch = raw.match(/(\.[A-Za-z0-9]{1,8})$/);
  return 'file' + (idx + 1) + (extMatch ? extMatch[1] : '.bin');
}

function buildApprovalUploadMultipart(name, type, bytes, fileName) {
  const boundary = '----LarkApproval' + randomBytes(12).toString('hex');
  const fileBuf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const displayName = approvalFileName(name || fileName, false);
  const asciiName = approvalFileName(displayName, true);
  const head = Buffer.from(
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="name"\r\n\r\n' + displayName + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="type"\r\n\r\n' + type + '\r\n' +
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="content"; filename="' + asciiName.replace(/"/g, '') + '"; filename*=UTF-8\'\'' + encodeRfc5987(displayName) + '\r\n' +
    'Content-Type: application/octet-stream\r\n\r\n',
    'utf8'
  );
  const tail = Buffer.from('\r\n--' + boundary + '--\r\n', 'utf8');
  return {
    body: Buffer.concat([head, fileBuf, tail]),
    contentType: 'multipart/form-data; boundary=' + boundary
  };
}

function approvalUploadCodeFromData(data) {
  if (!data) return '';
  if (data.code !== 0 && data.code !== '0') return '';
  const payload = data.data;
  if (!payload) return '';
  if (typeof payload === 'string' && payload.trim()) return payload.trim();
  const code = payload.code || payload.file_code || payload.fileCode || payload.id;
  return code ? String(code) : '';
}

async function uploadApprovalFile(token, fileName, buffer, fileType) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
  const type = /image/i.test(String(fileType || '')) && !/attach/i.test(String(fileType || '')) ? 'image' : 'attachment';
  const urls = [
    'https://www.larksuite.com/approval/openapi/v2/file/upload',
    'https://open.larksuite.com/approval/openapi/v2/file/upload'
  ];
  const names = [approvalFileName(fileName, false)];
  const asciiName = approvalFileName(fileName, true);
  if (asciiName !== names[0]) names.push(asciiName);
  let lastErr = 'upload approval file failed';
  for (let u = 0; u < urls.length; u++) {
    for (let n = 0; n < names.length; n++) {
      const safeName = names[n];
      const packed = buildApprovalUploadMultipart(safeName, type, bytes, safeName);
      const res = await fetch(urls[u], {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': packed.contentType
        },
        body: packed.body
      });
      const rawText = await res.text().catch(function() { return ''; });
      let data = {};
      try { data = rawText ? JSON.parse(rawText) : {}; } catch (e) { data = {}; }
      const code = approvalUploadCodeFromData(data);
      if (code) return code;
      lastErr = (data && (data.msg || data.message)) || ('HTTP ' + res.status + (rawText ? (': ' + rawText.slice(0, 180)) : ''));
    }
  }
  throw new Error(lastErr);
}

function formatNtAmount(n) {
  const num = Math.round(Number(n) || 0);
  return 'NT$' + num.toLocaleString('zh-TW');
}

function normalizeArchiveFieldValue(meta, val) {
  if (val === undefined || val === null) return null;
  if (val === '' && (!meta || meta.type !== 1)) return null;
  if (!meta) return null;
  const t = meta.type;

  if (BITABLE_SKIP_FIELD_TYPES[t] || t === 17) return null;
  if (BITABLE_LINK_FIELD_TYPES[t]) return null;

  if (t === 11) return normalizePersonFieldValue(val);
  if (t === 15) return normalizeArchiveUrlValue(val);
  if (t === 5) return normalizeArchiveDateValue(val);
  if (t === 2) return normalizeArchiveNumberValue(val);
  if (t === 3) return normalizeArchiveSelectValue(val);
  if (t === 4) return normalizeArchiveMultiSelectValue(val);
  if (t === 7) {
    if (typeof val === 'boolean') return val;
    if (val === 1 || val === '1' || val === 'true' || val === '是' || val === '已簽核' || val === '已檢核') return true;
    if (val === 0 || val === '0' || val === 'false' || val === '否' || val === '未簽核' || val === '待檢核' || val === '未檢核') return false;
    return null;
  }
  if (t === 13) {
    if (typeof val === 'string') return val;
    return null;
  }
  if (t === 1) {
    if (typeof val === 'string') return val;
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
    if (val && typeof val === 'object') {
      if (val.text != null && String(val.text).trim()) return String(val.text);
      if (val.link != null && String(val.link).trim()) {
        let link = String(val.link).trim();
        if (/^https?:\/\/(\\\\|\/|[A-Za-z]:[\\/])/i.test(link)) {
          link = link.replace(/^https?:\/\//i, '');
        }
        return link;
      }
      if (val.url != null && String(val.url).trim()) return String(val.url);
    }
    return null;
  }

  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
  return null;
}

function applyWikiUrlOverrides(overrides, allowedSet, fieldMeta, url, onlyNames) {
  if (!url) return;
  const names = onlyNames || ['知識庫連結', '封存連結', 'Wiki存放位置', 'Wiki連結'];
  names.forEach(function(name) {
    if (!allowedSet[name]) return;
    const meta = fieldMeta[name];
    if (!meta) return;
    if (meta.type === 15) overrides[name] = makeWikiLink(url);
    else if (meta.type === 1 || meta.type === 13) overrides[name] = url;
  });
}

function buildArchiveRecordFields(rawFields, allowedSet, fieldMeta, overrides) {
  overrides = overrides || {};
  const remapped = remapFieldsForTarget(rawFields, allowedSet);
  const out = {};
  Object.keys(remapped).forEach(function(name) {
    if (overrides[name] !== undefined) return;
    const meta = fieldMeta[name];
    if (!meta) return;
    // Select options differ between PM and wiki tables; person fields need valid open_id.
    if (meta.type === 3 || meta.type === 4) return;
    const normalized = normalizeArchiveFieldValue(meta, remapped[name]);
    if (normalized !== null && normalized !== undefined) out[name] = normalized;
  });
  Object.keys(overrides).forEach(function(name) {
    if (!allowedSet[name]) return;
    const meta = fieldMeta[name];
    const val = overrides[name];
    if (meta && BITABLE_LINK_FIELD_TYPES[meta.type]) {
      const ids = normalizeLinkFieldValue(val);
      if (ids.length) out[name] = ids;
      return;
    }
    if (meta && meta.type === 11) {
      const normalized = normalizePersonFieldValue(val);
      if (normalized) out[name] = normalized;
      return;
    }
    if (meta) {
      const normalized = normalizeArchiveFieldValue(meta, val);
      if (normalized !== null && normalized !== undefined) out[name] = normalized;
      return;
    }
    out[name] = val;
  });
  return out;
}

function personDisplayName(field) {
  if (!field) return '';
  if (typeof field === 'string') return field.trim();
  const items = Array.isArray(field) ? field : [field];
  for (let i = 0; i < items.length; i++) {
    const x = items[i];
    if (!x) continue;
    if (typeof x === 'string' && x.trim()) return x.trim();
    if (x.name) return String(x.name).trim();
    if (x.en_name) return String(x.en_name).trim();
    if (x.enName) return String(x.enName).trim();
    if (x.text) return String(x.text).trim();
  }
  return fieldTextValue(field);
}

async function resolvePersonOpenIdFromMembers(tenantToken, rawName) {
  const name = String(rawName || '').trim();
  if (!name) return '';
  const cfg = getOperationalBitableConfig();
  const membersTableId = cfg.tables.members;
  if (!membersTableId) return '';
  let members = [];
  try {
    members = await getRecords(tenantToken, membersTableId, cfg.appToken, { userIdType: 'open_id' });
  } catch (e) {
    return '';
  }
  for (let i = 0; i < members.length; i++) {
    const mf = members[i].fields || {};
    const mn = getMemberName(mf);
    if (mn && namesMatch(mn, name)) {
      const openId = getMemberPersonOpenId(mf);
      if (isValidPersonOpenId(openId)) return openId;
    }
  }
  return '';
}

async function enrichArchivePersonFields(tenantToken, rawFields) {
  const cfg = getOperationalBitableConfig();
  const source = cloneFields(rawFields);
  let out = await enrichPersonFieldsForWrite(tenantToken, cfg, source);
  for (let i = 0; i < ARCHIVE_PERSON_KEYS.length; i++) {
    const key = ARCHIVE_PERSON_KEYS[i];
    const norm = normalizePersonFieldValue(out[key]);
    if (norm && norm[0] && isValidPersonOpenId(norm[0].id)) continue;
    const nameHint = personDisplayName(source[key]);
    if (!nameHint) continue;
    const openId = await resolvePersonOpenIdFromMembers(tenantToken, nameHint);
    if (openId) out[key] = [{ id: openId }];
    else delete out[key];
  }
  return out;
}

async function buildEnrichedArchiveFields(tenantToken, rawFields, allowedSet, fieldMeta, overrides) {
  const enriched = await enrichArchivePersonFields(tenantToken, rawFields);
  const fields = buildArchiveRecordFields(enriched, allowedSet, fieldMeta, overrides || {});
  const personPatch = extractArchivePersonPatch(enriched, allowedSet, fieldMeta);
  return { fields: fields, personPatch: personPatch };
}

function extractArchivePersonPatch(enriched, allowedSet, fieldMeta) {
  const remapped = remapFieldsForTarget(enriched, allowedSet);
  const out = {};
  Object.keys(remapped).forEach(function(name) {
    const meta = fieldMeta[name];
    if (!meta || meta.type !== 11) return;
    const norm = normalizePersonFieldValue(remapped[name]);
    if (norm) out[name] = norm;
  });
  return out;
}

async function patchArchivePersonFields(token, appToken, tableId, recordId, personPatch) {
  if (!personPatch || !Object.keys(personPatch).length || !recordId) return false;
  try {
    await updateBitableRecord(token, appToken, tableId, recordId, personPatch);
    return true;
  } catch (err) {
    if (!isRetryableWriteError(err)) return false;
    let any = false;
    const names = Object.keys(personPatch);
    for (let i = 0; i < names.length; i++) {
      try {
        await updateBitableRecord(token, appToken, tableId, recordId, { [names[i]]: personPatch[names[i]] });
        any = true;
      } catch (e) {}
    }
    return any;
  }
}

function remapFieldsForTarget(fields, allowedSet) {
  const out = {};
  Object.keys(fields || {}).forEach(function(name) {
    let targetName = name;
    if (!allowedSet[targetName]) {
      const aliases = ARCHIVE_FIELD_ALIASES[name];
      if (aliases) {
        for (let i = 0; i < aliases.length; i++) {
          if (allowedSet[aliases[i]]) {
            targetName = aliases[i];
            break;
          }
        }
      }
    }
    if (allowedSet[targetName]) out[targetName] = fields[name];
  });
  return out;
}

function pickProjectLinkFieldName(allowedSet) {
  if (allowedSet['所屬標案']) return '所屬標案';
  if (allowedSet['所數標案']) return '所數標案';
  return '';
}

function matchArchiveTableByKeywords(tables, keywords) {
  return tables.find(function(t) {
    const name = (t.name || '').toLowerCase();
    return keywords.some(function(kw) { return name.indexOf(kw.toLowerCase()) >= 0; });
  });
}

async function resolveArchiveTableMap(accessToken, appToken) {
  const tables = await listBitableTables(accessToken, appToken);
  const map = {};
  const missing = [];
  // 履約里程碑、設計版本為選配：知識庫範本尚未建表時不阻擋封存
  const optionalKeys = { milestones: 1, design_versions: 1 };
  const requiredKeys = Object.keys(ARCHIVE_TABLE_KEYWORDS).filter(function(k) { return !optionalKeys[k]; });
  requiredKeys.forEach(function(key) {
    const matched = matchArchiveTableByKeywords(tables, ARCHIVE_TABLE_KEYWORDS[key]);
    if (matched) map[key] = matched.table_id;
    else missing.push(key);
  });
  Object.keys(optionalKeys).forEach(function(key) {
    const matched = matchArchiveTableByKeywords(tables, ARCHIVE_TABLE_KEYWORDS[key] || []);
    if (matched) map[key] = matched.table_id;
  });
  if (missing.length) {
    const avail = tables.map(function(t) { return t.name; }).join('、');
    throw new Error('目標多維表格缺少資料表（' + missing.join('、') + '）。現有：' + avail);
  }
  return map;
}

async function normalizeWriteFields(token, tableId, fields, appToken) {
  if (!fields || !tableId) return fields;
  const targetAppToken = appToken || APP_TOKEN;
  const cache = {};
  const schemas = await getTableFieldSchemas(token, targetAppToken, tableId, cache);
  const meta = schemas.fieldMeta;
  const allowed = schemas.allowedSet;
  const out = {};
  const paymentAliases = {
    '申請人': ['申請人員', 'Applicant', '申请人'],
    '所屬標案': ['所數標案', '標案', '所屬專案'],
    '所數標案': ['所屬標案', '標案'],
    '所屬工作項目': ['工作項目'],
    '附件': ['檔案', '上傳附件'],
    '狀態': ['審核狀態'],
    '審批編號': ['審批實例', '審批單號', 'instance_code'],
    '待簽核人': ['待签核人', 'Pending Approver'],
    '會計狀態': ['會計進度', 'Accounting Status'],
    '會計待簽核人': ['會計簽核人'],
    '會計審批編號': ['會計審批實例'],
    '支出明細': ['關聯支出', '支出紀錄'],
    '請款公司': ['公司', '所屬公司', 'Company'],
    '公司': ['請款公司', '所屬公司', 'Company'],
    '所屬公司': ['請款公司', '公司', 'Company']
  };
  // yd 工作項目表欄位為「可用成本未稅」；前端仍寫「可用成本」
  // 設計需求：審核／檢核、路徑欄位名稱在不同 Base 可能不一致
  const fieldAliases = Object.assign({
    '可用成本': ['可用成本未稅'],
    '可用成本未稅': ['可用成本'],
    'PM主管內容審核': ['PM主管內容檢核'],
    'PM主管內容檢核': ['PM主管內容審核'],
    '設計主管圖面檢核': ['設計主管圖面審核'],
    '設計主管圖面審核': ['設計主管圖面檢核'],
    'NAS路徑位置': ['路徑位置'],
    '路徑位置': ['NAS路徑位置'],
    '價格(含稅)': ['含稅價格', '價格含稅'],
    '含稅價格': ['價格(含稅)', '價格含稅'],
    '備註': ['備註（工作細項說明）'],
    '備註（工作細項說明）': ['備註'],
    '設計師備註時間': ['設計師備註更新時間'],
    'PM 回饋時間': ['PM回饋時間', 'PM 回饋更新時間']
  }, paymentAliases);
  const src = Object.assign({}, fields);
  Object.keys(fieldAliases).forEach(function(canonical) {
    if (allowed[canonical]) return;
    fieldAliases[canonical].forEach(function(alt) {
      if (allowed[alt] && src[canonical] !== undefined && src[alt] === undefined) {
        src[alt] = src[canonical];
        delete src[canonical];
      }
    });
  });
  Object.keys(src).forEach(function(name) {
    if (!allowed[name]) return;
    const m = meta[name];
    const val = src[name];
    if (!m) {
      out[name] = val;
      return;
    }
    if (m.type === 5 && val === null) {
      out[name] = null;
      return;
    }
    if (m.type === 2) {
      // 允許 null／空字串清空數字欄（例：履約改金額模式時清掉給付比例）
      if (val === null || val === '') {
        out[name] = null;
        return;
      }
      const n = normalizeArchiveNumberValue(val);
      if (n == null) return;
      const fmt = String((m.property && m.property.formatter) || '');
      out[name] = (/%/.test(fmt) && Math.abs(n) > 1) ? n / 100 : n;
      return;
    }
    if (m.type === 3) {
      const text = normalizeArchiveSelectValue(val);
      if (text == null) return;
      const options = ((m.property && m.property.options) || []).map(function(o) {
        return o && o.name;
      }).filter(Boolean);
      // 狀態／廠商／抬頭／設計狀態：允許寫入未在清單中的選項（Lark 會自動建新選項）
      var allowNewSelect = (
        name === '狀態' ||
        name === '發包廠商' ||
        name === '發票抬頭' ||
        name === '設計狀態' ||
        name === '支付方式'
      );
      if (options.length && options.indexOf(text) < 0) {
        var soft = '';
        for (var oi = 0; oi < options.length; oi++) {
          if (String(options[oi]).trim() === text.trim()) {
            soft = options[oi];
            break;
          }
        }
        if (soft) {
          out[name] = soft;
          return;
        }
        if (!allowNewSelect) return;
      }
      out[name] = text;
      return;
    }
    if (isNasPathFieldName(name)) {
      const nasVal = normalizeNasPathWriteValue(m, val);
      if (nasVal !== undefined && nasVal !== null) out[name] = nasVal;
      else if (val === '' || val === null) {
        // 文字欄可清空；超連結清空略過（Lark 對 URL null 支援不一）
        if (m.type === 1 || m.type === 13) out[name] = '';
      }
      return;
    }
    if (BITABLE_LINK_FIELD_TYPES[m.type]) {
      out[name] = normalizeLinkFieldValue(val);
      return;
    }
    if (m.type === 11) {
      const normalized = normalizePersonFieldValue(val);
      if (normalized) out[name] = normalized;
      return;
    }
    if (m.type === 17) {
      const normalized = normalizeAttachmentFieldValue(val);
      if (normalized) out[name] = normalized;
      return;
    }
    const normalized = normalizeArchiveFieldValue(m, val);
    if (normalized !== null && normalized !== undefined) out[name] = normalized;
  });
  return out;
}

async function enrichPaymentApplicant(tenantToken, userToken, fields, hintOpenId) {
  const raw = fields['申請人'];
  let rawName = typeof raw === 'string' ? raw.trim() : paymentApplicantText(fields);
  if (!rawName && fields._applicantDisplayName) rawName = String(fields._applicantDisplayName).trim();

  let openId = String(hintOpenId || '').trim();
  if (openId && !/^ou_/i.test(openId) && !/^on_/i.test(openId)) openId = '';

  if (!openId && Array.isArray(raw) && raw[0]) {
    const rid = String(raw[0].id || raw[0].open_id || '').trim();
    if (rid && (/^ou_/i.test(rid) || /^on_/i.test(rid))) openId = rid;
    if (!rawName && raw[0].name) rawName = String(raw[0].name).trim();
  }

  if (!openId) {
    openId = await resolveApplicantOpenId(tenantToken, userToken, rawName, hintOpenId);
  }

  if (openId) {
    fields['申請人'] = [{ id: openId }];
    if (!rawName && userToken) {
      try {
        const loginUser = await getUserInfoFromToken(userToken);
        rawName = String(loginUser.name || loginUser.en_name || '').trim();
      } catch (e) {}
    }
    if (rawName) fields._applicantDisplayName = rawName;
  } else if (rawName) {
    fields._applicantDisplayName = rawName;
    delete fields['申請人'];
  }
  return fields;
}

async function resolvePaymentsTableId(token, appToken, preferredId) {
  const preferred = (preferredId || '').trim();
  if (preferred) {
    try {
      const fields = await listBitableFields(token, appToken, preferred);
      if (fields && fields.length) return preferred;
    } catch (err) {
      const msg = String(err.message || err);
      if (msg.indexOf('TableIdNotFound') < 0 && msg.indexOf('NOTEXIST') < 0) throw err;
    }
  }
  const tables = await listBitableTables(token, appToken);
  const exactNames = ['付款金費單', '付款申請單', '付款申請'];
  for (let i = 0; i < exactNames.length; i++) {
    const hit = tables.find(function(t) { return t.name === exactNames[i]; });
    if (hit && hit.table_id) return hit.table_id;
  }
  const fuzzy = tables.find(function(t) {
    return t.name && (t.name.indexOf('付款') >= 0 || t.name.indexOf('金費') >= 0);
  });
  if (fuzzy && fuzzy.table_id) return fuzzy.table_id;
  return preferred;
}

function paymentApprovalCode() {
  return (process.env.LARK_PAYMENT_APPROVAL_CODE || '6FA791B1-2767-4621-86B4-98E22D2E86E4').trim();
}

function paymentCashApprovalCode() {
  return (process.env.LARK_PAYMENT_CASH_APPROVAL_CODE || '').trim();
}

let _paymentApprovalFieldsReady = false;
async function ensurePaymentApprovalFields(token, appToken, tableId) {
  if (_paymentApprovalFieldsReady || !token || !appToken || !tableId) return;
  const existing = await listBitableFields(token, appToken, tableId);
  const names = {};
  (existing || []).forEach(function(f) { names[f.field_name] = true; });
  const specs = [
    { field_name: '審批編號', type: 1 },
    { field_name: '待簽核人', type: 1 },
    { field_name: '審批留言', type: 1 },
    { field_name: '審批流水號', type: 1 }
  ];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    if (names[spec.field_name]) continue;
    const created = await fetch(
      BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(appToken)
        + '/tables/' + encodeURIComponent(tableId) + '/fields',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ field_name: spec.field_name, type: spec.type })
      }
    ).then(function(r) { return r.json(); });
    if (created.code !== 0) {
      throw new Error('新增付款欄位失敗: ' + spec.field_name + ' ' + (created.msg || created.code));
    }
    names[spec.field_name] = true;
  }
  _paymentApprovalFieldsReady = true;
}

function paymentFieldText(fields, names) {
  const f = fields || {};
  for (let i = 0; i < names.length; i++) {
    const raw = f[names[i]];
    if (raw == null || raw === '') continue;
    if (Array.isArray(raw)) {
      const parts = raw.map(function(item) {
        if (item == null) return '';
        if (typeof item === 'string') return item;
        if (item.text) return String(item.text);
        if (item.name) return String(item.name);
        return '';
      }).filter(Boolean);
      if (parts.length) return parts.join('、');
      continue;
    }
    if (typeof raw === 'object') {
      if (raw.text) return String(raw.text);
      if (raw.name) return String(raw.name);
    }
    return String(raw);
  }
  return '';
}

function paymentAmountNumber(fields) {
  const n = parseFloat(String((fields && fields['付款總金額']) || '').replace(/[^0-9.]/g, ''));
  return isNaN(n) ? 0 : n;
}

function taipeiYmd(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date || new Date());
  const pick = function(type) {
    const hit = parts.find(function(p) { return p.type === type; });
    return hit ? hit.value : '';
  };
  return pick('year') + '-' + pick('month') + '-' + pick('day');
}

function taipeiMidnightMs(ymd) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(ymd || '')) ? ymd : taipeiYmd(new Date());
  return new Date(day + 'T00:00:00+08:00').getTime();
}

function paymentDateRfc3339(fields) {
  const raw = fields && fields['申請日期'];
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1] + 'T00:00:00+08:00';
  }
  let d = null;
  if (typeof raw === 'number') d = new Date(raw < 1e12 ? raw * 1000 : raw);
  else if (typeof raw === 'string' && raw.trim()) d = new Date(raw.trim());
  if (!d || isNaN(d.getTime())) d = new Date();
  return taipeiYmd(d) + 'T00:00:00+08:00';
}

function paymentApplicantOpenId(fields, hint) {
  if (isValidPersonOpenId(hint)) return String(hint).trim();
  const raw = fields && fields['申請人'];
  if (!raw) return '';
  if (Array.isArray(raw) && raw[0]) {
    const id = raw[0].id || raw[0].open_id || '';
    if (isValidPersonOpenId(id)) return String(id);
  }
  if (raw.id && isValidPersonOpenId(raw.id)) return String(raw.id);
  return '';
}

function widgetDisplayName(w) {
  const n = w && w.name;
  if (typeof n === 'string') return n.trim();
  if (n && typeof n === 'object') {
    return String(n.zh_tw || n['zh-TW'] || n.zh_cn || n['zh-CN'] || n.en_us || Object.values(n)[0] || '').trim();
  }
  return String((w && (w.custom_id || w.id)) || '').trim();
}

function asApprovalWidgetList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { return asApprovalWidgetList(JSON.parse(raw)); } catch (e) { return []; }
  }
  if (typeof raw !== 'object') return [];
  if (Array.isArray(raw.children)) return raw.children;
  if (Array.isArray(raw.widgets)) return raw.widgets;
  if (Array.isArray(raw.form)) return raw.form;
  if (Array.isArray(raw.list)) return raw.list;
  return [];
}

function parseApprovalFormWidgets(formRaw) {
  let parsed = formRaw;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch (e) { return []; }
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch (e) { return []; }
    }
  }
  const start = asApprovalWidgetList(parsed);
  const flat = [];
  const seen = {};
  const layoutTypes = { fieldList: 1, column: 1, columnSet: 1, tab: 1, grid: 1, layout: 1 };
  (function walk(list) {
    (list || []).forEach(function(w) {
      if (!w || typeof w !== 'object') return;
      ['children', 'widgets', 'fields', 'list', 'items', 'elements'].forEach(function(key) {
        if (Array.isArray(w[key]) && w[key].length) walk(w[key]);
      });
      const id = String(w.id || w.custom_id || w.widget_id || '').trim();
      const customId = String(w.custom_id || '').trim();
      const type = String(w.type || w.widget_type || '').trim();
      const name = widgetDisplayName(w);
      const compactName = name.replace(/\s+/g, '');
      const isAttachName = compactName === '附件' || compactName === '檔案' || /attach/i.test(type);
      if (!id) return;
      if (layoutTypes[type] && !isAttachName) return;
      if (!type && !isAttachName) return;
      const key = id + '|' + type + '|' + name;
      if (seen[key]) return;
      seen[key] = 1;
      const option = w.option || w.options || null;
      flat.push({
        id: id,
        custom_id: customId,
        type: type || (isAttachName ? 'attachmentV2' : 'input'),
        name: name,
        option: option,
        currency: (option && option.option && option.currencyRange && option.currencyRange[0]) || (option && option.currencyRange && option.currencyRange[0]) || w.currency || 'TWD'
      });
    });
  })(start);
  return flat;
}

function matchApprovalWidgetOption(widget, label) {
  const want = String(label || '').trim();
  const opts = widget && widget.option;
  if (!want || !Array.isArray(opts) || !opts.length) return '';
  for (let i = 0; i < opts.length; i++) {
    const opt = opts[i] || {};
    const text = String(opt.text || opt.name || opt.value || '').trim();
    if (text === want || text.indexOf(want) >= 0 || want.indexOf(text) >= 0) {
      return String(opt.value != null ? opt.value : opt.text || '');
    }
  }
  const widgetName = String(widgetDisplayName(widget) || '').replace(/\s+/g, '');
  if (widgetName === '支付方式' || widgetName === '付款方式') return '';
  return String(opts[0].value != null ? opts[0].value : '');
}

function approvalWidgetShouldSkip(name) {
  const n = String(name || '').replace(/\s+/g, '');
  // 所屬標案／標案名稱改為文字帶入審批；工作項目關聯 ID 仍略過（避免把 record_id 塞進表單）
  // 工作項目欄位（所屬工項／所屬工作項目）已改成文字帶入，不再略過
  const skip = {
    '所數標案': 1
  };
  return !!skip[n];
}

function approvalHasWorkitemWidget(widgets) {
  return (widgets || []).some(function(w) {
    const n = String((w && w.name) || '').replace(/\s+/g, '');
    return n === '所屬工項' || n === '所屬工作項目' || n === '工作項目' || n === '工作項目名稱';
  });
}

function paymentFieldsForApproval(fields, widgets) {
  const f = Object.assign({}, fields || {});
  const projName = String(f['標案名稱'] || '').trim()
    || getLinkText(f['所屬標案'] || f['所數標案'] || f['所屬專案'])
    || '';
  const wiName = String(f['工作項目名稱'] || '').trim()
    || getLinkText(f['所屬工作項目'])
    || '';
  const company = String(f['請款公司'] || f['公司'] || f['所屬公司'] || '').trim();
  // 關聯欄改成文字再送審批（Lark 審批表單是短答，不是多維表格關聯）
  delete f['所屬標案'];
  delete f['所數標案'];
  delete f['所屬工作項目'];
  if (projName) {
    f['標案名稱'] = projName;
    f['所屬標案'] = projName;
    f['所屬專案'] = projName;
    f['所屬個案'] = projName;
  }
  if (wiName) {
    f['工作項目名稱'] = wiName;
    f['所屬工作項目'] = wiName;
    f['工作項目'] = wiName;
  }
  if (company) {
    f['請款公司'] = company;
    f['公司'] = company;
    f['所屬公司'] = company;
  }
  // 申請部門維持申請人填的內容，不拿來放案件或金額
  // 審批表單有「所屬工項」欄位時，工作項目放在那一欄；沒有時才暫放事由開頭
  if (wiName && !approvalHasWorkitemWidget(widgets)) {
    const reason = String(f['事由'] || '').trim();
    const prefix = '項目：' + wiName;
    if (reason.indexOf(wiName) < 0) f['事由'] = reason ? (prefix + '\n' + reason) : prefix;
  }
  return f;
}

function pickAmountCurrency(widget) {
  const range = widget && widget.option && widget.option.currencyRange;
  if (Array.isArray(range) && range.length) {
    if (range.indexOf('TWD') >= 0) return 'TWD';
    return range[0];
  }
  const def = widget && widget.currency;
  if (def && def !== 'USD') return def;
  return 'TWD';
}

function approvalWidgetAliases(name) {
  const n = String(name || '').replace(/\s+/g, '');
  const map = {
    '所屬專案': ['所屬標案', '標案名稱', '所屬個案'],
    '所屬標案': ['所屬專案', '標案名稱', '所屬個案'],
    '所屬個案': ['所屬專案', '所屬標案', '標案名稱'],
    '所屬工作項目': ['工作項目', '工作項目名稱'],
    '所屬工項': ['所屬工作項目', '工作項目', '工作項目名稱'],
    '支付對象': ['收款人'],
    '廠商名稱': ['廠商'],
    '支付性質': ['付款性質'],
    '支付方式': ['付款方式'],
    '事由': ['付款事由'],
    '備註': ['說明'],
    '付款總金額': ['金額', '總金額'],
    '附件': ['檔案'],
    '申請部門': ['部門'],
    '請款公司': ['公司', '所屬公司', 'Company'],
    '公司': ['請款公司', '所屬公司', 'Company'],
    '所屬公司': ['請款公司', '公司', 'Company'],
    '申請人': ['發起人'],
    '申請日期': ['日期']
  };
  return [n].concat(map[n] || []);
}

async function getPaymentApprovalDefinition(token) {
  const code = paymentApprovalCode();
  if (!code) throw new Error('缺少 LARK_PAYMENT_APPROVAL_CODE');
  const url = BASE_URL + '/approval/v4/approvals/' + encodeURIComponent(code) + '?locale=zh-TW';
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  const data = await res.json();
  if (data.code !== 0 || !data.data) {
    throw new Error(data.msg || '無法讀取付款審批定義（請確認應用已開審批權限）');
  }
  return data.data;
}

function buildPaymentApprovalForm(widgets, fields, openId) {
  const form = [];
  const approvalFields = paymentFieldsForApproval(fields, widgets);
  (widgets || []).forEach(function(w) {
    if (approvalWidgetShouldSkip(w.name)) return;
    const names = approvalWidgetAliases(w.name);
    const type = String(w.type || 'input');
    let item = null;
    if (type === 'amount') {
      item = { id: w.id, type: 'amount', value: paymentAmountNumber(approvalFields), currency: pickAmountCurrency(w) };
    } else if (type === 'number') {
      item = { id: w.id, type: 'number', value: paymentAmountNumber(approvalFields) };
    } else if (type === 'radio' || type === 'radioV2') {
      const label = paymentFieldText(approvalFields, names);
      const opt = matchApprovalWidgetOption(w, label);
      const widgetName = String(widgetDisplayName(w) || '').replace(/\s+/g, '');
      if (opt) item = { id: w.id, type: 'radioV2', value: opt };
      else if ((widgetName === '支付方式' || widgetName === '付款方式') && label) {
        const note = '支付方式：' + label;
        const cur = String(approvalFields['備註'] || '').trim();
        if (cur.indexOf(note) < 0) approvalFields['備註'] = cur ? (cur + '\n' + note) : note;
      }
    } else if (type === 'date') {
      item = { id: w.id, type: 'date', value: paymentDateRfc3339(approvalFields) };
    } else if (type === 'contact') {
      if (openId) item = { id: w.id, type: 'contact', value: [], open_ids: [openId] };
    } else if (type === 'textarea') {
      const text = paymentFieldText(approvalFields, names);
      if (text) item = { id: w.id, type: 'textarea', value: text };
    } else if (type === 'attachment' || type === 'attachmentV2' || /附件|檔案/.test(String(w.name || '').replace(/\s+/g, ''))) {
      return;
    } else {
      const text = paymentFieldText(approvalFields, names);
      if (/付款總金額|總金額|^金額$/.test(String(w.name || '').replace(/\s+/g, ''))) {
        const amt = paymentAmountNumber(approvalFields);
        if (amt) item = { id: w.id, type: type.indexOf('input') >= 0 ? 'input' : type, value: formatNtAmount(amt) };
      } else if (text) {
        item = { id: w.id, type: type.indexOf('input') >= 0 ? 'input' : type, value: text };
      }
    }
    if (item) form.push(item);
  });
  return form;
}

function findApprovalAttachmentWidget(widgets) {
  return (widgets || []).find(function(w) {
    const t = String(w.type || '').toLowerCase();
    const n = String(w.name || '').replace(/\s+/g, '');
    return t === 'attachment' || t === 'attachmentv2' || t.indexOf('attach') >= 0 || n === '附件' || n === '檔案' || n.indexOf('附件') >= 0;
  }) || null;
}

function approvalWidgetFormId(widget) {
  const id = String((widget && widget.id) || '').trim();
  const custom = String((widget && widget.custom_id) || '').trim();
  if (/^widget/i.test(id)) return id;
  if (custom) return custom;
  return id || custom;
}

function approvalAttachmentFormType(widget) {
  const t = String((widget && widget.type) || '');
  if (/^attachment$/i.test(t)) return 'attachment';
  if (/attach/i.test(t)) return t;
  return 'attachmentV2';
}

async function appendApprovalAttachments(token, widgets, fields, form, mediaCtx) {
  const files = paymentAttachmentItems(fields);
  if (!files.length) return { form: form, count: 0, error: '', files: 0, widget: null };
  const widget = findApprovalAttachmentWidget(widgets);
  if (!widget) {
    const names = (widgets || []).map(function(w) { return (w.name || w.type || w.id); }).filter(Boolean).join('、');
    return {
      form: form,
      count: 0,
      files: files.length,
      widget: null,
      error: '審批表單找不到附件欄' + (names ? ('（現有欄位：' + names + '）') : '（請確認已發布含附件欄的表單）')
    };
  }
  const ctx = mediaCtx || {};
  const codes = [];
  const errors = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    let buf = null;
    try {
      buf = await downloadMediaBufferWithFallback(token, ctx.userToken, file, ctx);
    } catch (err) {
      errors.push((file.name || '附件') + '：無法讀取付款表附件（' + ((err && err.message) || String(err)) + '）');
      continue;
    }
    try {
      const uploadName = approvalUploadDisplayName(file, i);
      const code = await uploadApprovalFile(token, uploadName, buf, widget.type);
      if (code) codes.push(code);
      else errors.push((uploadName || '附件') + '：未取得審批檔案代碼');
    } catch (err) {
      errors.push((file.name || '附件') + '：無法上傳到審批（' + ((err && err.message) || String(err)) + '）');
    }
  }
  if (codes.length) {
    form.push({
      id: approvalWidgetFormId(widget),
      type: approvalAttachmentFormType(widget),
      value: codes
    });
  }
  const result = {
    form: form,
    count: codes.length,
    files: files.length,
    widget: { id: widget.id, custom_id: widget.custom_id || '', type: widget.type, name: widget.name },
    error: codes.length === files.length ? '' : (errors.join('；') || '附件未寫入審批附件欄')
  };
  if (result.error) console.error('[payment-approval-attach]', result.error, result.widget);
  return result;
}

function paymentApprovalDetailUrl(instanceCode) {
  const code = String(instanceCode || '').trim();
  if (!code) return '';
  const path = 'pc/pages/in-process/index?instanceId=' + code;
  return 'https://applink.larksuite.com/client/mini_program/open?mode=appCenter&appId=cli_9c7cc8a9a9edd105&path=' + encodeURIComponent(path);
}

async function createPaymentApprovalInstance(token, fields, openIdHint, mediaCtx) {
  const approvalCode = paymentApprovalCode();
  if (!approvalCode) return { ok: false, skipped: true, error: '未設定審批代碼' };
  const openId = paymentApplicantOpenId(fields, openIdHint);
  if (!openId) return { ok: false, error: '找不到申請人 open_id，無法送審（請用 Lark 登入）' };
  const def = await getPaymentApprovalDefinition(token);
  const widgets = parseApprovalFormWidgets(def.form || def.approval_form || (def.approval && def.approval.form));
  let form = buildPaymentApprovalForm(widgets, fields, openId);
  const attached = await appendApprovalAttachments(token, widgets, fields, form, mediaCtx || {});
  form = attached.form;
  if (attached.files && attached.count === 0) {
    throw new Error(attached.error || '附件未寫入審批附件欄');
  }
  const body = {
    approval_code: approvalCode,
    open_id: openId,
    form: JSON.stringify(form)
  };
  const res = await fetch(BASE_URL + '/approval/v4/instances', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (data.code !== 0) {
    throw new Error(data.msg || ('建立審批失敗 code:' + data.code));
  }
  const instanceCode = (data.data && data.data.instance_code) || '';
  return {
    ok: true,
    approvalCode: approvalCode,
    instanceCode: instanceCode,
    url: paymentApprovalDetailUrl(instanceCode),
    attachmentCount: attached.count || 0,
    attachmentError: attached.error || '',
    attachmentDebug: attached.widget || null
  };
}

async function writePaymentApprovalCode(tenantToken, userToken, recordId, instanceCode) {
  if (!recordId || !instanceCode) return false;
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) return false;
  try {
    await ensurePaymentApprovalFields(tenantToken, frontCfg.appToken, tableId);
  } catch (e) {}
  const fields = {
    '審批編號': instanceCode,
    '審批實例': instanceCode,
    '審批單號': instanceCode
  };
  const body = await normalizeWriteFields(tenantToken, tableId, fields, frontCfg.appToken);
  if (!body || !Object.keys(body).length) {
    throw new Error('付款表缺少「審批編號」欄位，無法寫回審批實例代碼');
  }
  try {
    await writeWithUserFallback(tenantToken, userToken, function(tok, asUser) {
      return updateRecord(tok, tableId, recordId, body, frontCfg.appToken, asUser);
    });
  } catch (err) {
    await updateRecord(tenantToken, tableId, recordId, body, frontCfg.appToken, false);
  }
  return true;
}

function formatApprovalCommentTime(raw) {
  const n = Number(raw);
  if (!n) return '';
  const ms = n < 1e12 ? n * 1000 : n;
  const d = new Date(ms + 8 * 3600000);
  if (isNaN(d.getTime())) return '';
  return (d.getUTCMonth() + 1) + '/' + d.getUTCDate();
}

function approvalCommentEntries(detail) {
  const timeline = (detail && detail.timeline) || [];
  const out = [];
  timeline.forEach(function(item) {
    const text = String((item && (item.comment || item.comment_text)) || '').replace(/\s+/g, ' ').trim();
    if (!text) return;
    const typ = String((item && item.type) || '').toUpperCase();
    if (typ === 'START' || typ === 'CC') return;
    out.push({
      text: text,
      openId: String(item.open_id || item.user_id || item.userId || '').trim(),
      name: String(item.user_name || item.userName || '').trim(),
      time: item.create_time || item.createTime || ''
    });
  });
  return out;
}

async function formatApprovalCommentText(token, entries, peopleLookup) {
  const lines = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    let name = e.name;
    if (!name && e.openId) {
      name = (peopleLookup && peopleLookup[e.openId]) || '';
      if (!name) {
        try { name = await fetchLarkUserDisplayName(token, e.openId); } catch (err) { name = ''; }
      }
    }
    const when = formatApprovalCommentTime(e.time);
    lines.push((name || '主管') + '：' + e.text + (when ? '（' + when + '）' : ''));
  }
  return lines.join('\n');
}

async function writePaymentComment(tenantToken, recordId, text) {
  if (!recordId) return false;
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) return false;
  const body = await normalizeWriteFields(tenantToken, tableId, { '審批留言': text || '' }, frontCfg.appToken);
  if (!body || !Object.keys(body).length) return false;
  await updateRecord(tenantToken, tableId, recordId, body, frontCfg.appToken, false);
  return true;
}

async function persistPaymentApprovalComments(tenantToken, rec, detail, peopleLookup) {
  try {
    const entries = approvalCommentEntries(detail);
    if (!entries.length) return '';
    const text = await formatApprovalCommentText(tenantToken, entries, peopleLookup);
    if (!text) return '';
    const current = String((rec.fields || {})['審批留言'] || '').trim();
    if (text !== current) {
      await writePaymentComment(tenantToken, rec.record_id, text);
      rec.fields = Object.assign({}, rec.fields || {}, { '審批留言': text });
    }
    return text;
  } catch (e) {
    return String((rec.fields || {})['審批留言'] || '').trim();
  }
}

async function persistPaymentApprovalSerial(tenantToken, rec, detail) {
  const serial = String((detail && (detail.serial_number || detail.serial_no)) || '').trim();
  if (!serial) return '';
  const current = String((rec.fields || {})['審批流水號'] || '').trim();
  if (serial === current) return serial;
  try {
    const frontCfg = paymentsFrontConfig();
    const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
    if (!tableId) return serial;
    const body = await normalizeWriteFields(tenantToken, tableId, { '審批流水號': serial }, frontCfg.appToken);
    if (body && Object.keys(body).length) {
      await updateRecord(tenantToken, tableId, rec.record_id, body, frontCfg.appToken, false);
      rec.fields = Object.assign({}, rec.fields || {}, { '審批流水號': serial });
    }
  } catch (e) {}
  return serial;
}

async function writePaymentPendingApprover(tenantToken, recordId, approverName) {
  if (!recordId) return false;
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) return false;
  const fields = { '待簽核人': approverName || '' };
  const body = await normalizeWriteFields(tenantToken, tableId, fields, frontCfg.appToken);
  if (!body || !Object.keys(body).length) return false;
  await updateRecord(tenantToken, tableId, recordId, body, frontCfg.appToken, false);
  return true;
}

async function writePaymentStatus(tenantToken, recordId, status) {
  if (!recordId || !status) return false;
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) return false;
  const body = await normalizeWriteFields(tenantToken, tableId, { '狀態': status }, frontCfg.appToken);
  if (!body || !Object.keys(body).length) return false;
  await updateRecord(tenantToken, tableId, recordId, body, frontCfg.appToken, false);
  return true;
}

function isClosedApprovalStatus(status) {
  const st = String(status || '').toUpperCase();
  return st === 'REJECTED' || st === 'CANCELED' || st === 'CANCELLED' || st === 'TERMINATED' || st === 'DELETED';
}

const ACCOUNTING_NAME_ALIASES = {
  irisa: ['詹佳瑜', 'Irisa'],
  su: ['蘇芳玉', '艾莉'],
  lu: ['盧存莉', 'NINO', 'Nino']
};

function paymentMethodKind(fields) {
  const raw = String((fields && (fields['支付方式'] || fields['付款方式'])) || '').trim();
  if (raw.indexOf('現金') >= 0) return 'cash';
  return 'wire';
}

function paymentAccountingStatus(fields) {
  return String((fields && (fields['會計狀態'] || fields['會計進度'])) || '').trim();
}

function isAccountingDelivered(fields) {
  return paymentAccountingStatus(fields) === '已送達詹佳瑜';
}

function isXimoSignerName(name) {
  return /蔡宜君|顏楨祐|蔡清德|謝政易|董事長/.test(String(name || ''));
}

function matchAccountingAlias(name, aliases) {
  const n = String(name || '').replace(/\s+/g, '');
  if (!n) return false;
  for (let i = 0; i < aliases.length; i++) {
    const a = String(aliases[i] || '').replace(/\s+/g, '');
    if (!a) continue;
    if (n === a || n.indexOf(a) >= 0 || a.indexOf(n) >= 0) return true;
  }
  return false;
}

function accountingPersonKeyFromName(name) {
  if (matchAccountingAlias(name, ACCOUNTING_NAME_ALIASES.su)) return 'su';
  if (matchAccountingAlias(name, ACCOUNTING_NAME_ALIASES.lu)) return 'lu';
  if (matchAccountingAlias(name, ACCOUNTING_NAME_ALIASES.irisa)) return 'irisa';
  return '';
}

function isXimoStageCompleteForAccounting(approvalStatus, pendingName) {
  const st = String(approvalStatus || '').toUpperCase();
  if (st === 'APPROVED') return true;
  if (st !== 'PENDING') return false;
  const key = accountingPersonKeyFromName(pendingName);
  return key === 'su' || key === 'lu' || key === 'irisa';
}

async function findAccountingPerson(tenantToken, key) {
  const aliases = ACCOUNTING_NAME_ALIASES[key] || [];
  if (!aliases.length) return { name: aliases[0] || '', openId: '' };
  try {
    const members = await getRecords(
      tenantToken,
      tableIdFor('members'),
      appTokenForTable('members'),
      { userIdType: 'open_id' }
    );
    for (let i = 0; i < members.length; i++) {
      const mf = members[i].fields || {};
      const name = getMemberName(mf) || personDisplayName(mf['姓名'] || mf['帳號']);
      if (!matchAccountingAlias(name, aliases)) continue;
      return { name: cleanApproverDisplayName(name) || aliases[0], openId: getMemberPersonOpenId(mf) };
    }
  } catch (e) {}
  return { name: aliases[0] || '', openId: '' };
}

async function writePaymentAccountingRoute(tenantToken, recordId, patch) {
  if (!recordId || !patch) return false;
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) return false;
  const fields = {
    '會計狀態': patch.status || '',
    '會計待簽核人': patch.approver || '',
    '待簽核人': patch.approver || ''
  };
  if (patch.acctInstanceCode) fields['會計審批編號'] = patch.acctInstanceCode;
  const body = await normalizeWriteFields(tenantToken, tableId, fields, frontCfg.appToken);
  if (!body || !Object.keys(body).length) return false;
  await updateRecord(tenantToken, tableId, recordId, body, frontCfg.appToken, false);
  return true;
}

async function notifyAccountingPerson(tenantToken, person, text) {
  if (!person || !person.openId) return { ok: false, skipped: true };
  return sendImTextToOpenId(tenantToken, person.openId, text);
}

function buildAccountingNotifyText(title, fields, extra) {
  const amount = paymentAmountNumber(fields);
  const lines = [
    title,
    '申請人：' + paymentApplicantText(fields),
    '支付對象：' + String((fields && fields['支付對象']) || ''),
    '支付方式：' + String((fields && (fields['支付方式'] || fields['付款方式'])) || ''),
    '事由：' + String((fields && fields['事由']) || ''),
    '金額：' + formatNtAmount(amount)
  ];
  if (extra) lines.push(extra);
  return lines.join('\n');
}

async function routeApprovedPaymentToAccounting(tenantToken, paymentRec, opts) {
  const rec = paymentRec || {};
  const fields = rec.fields || {};
  if (isAccountingDelivered(fields)) return { skipped: true, status: '已送達詹佳瑜' };
  const kind = paymentMethodKind(fields);
  const pendingName = String((opts && opts.pendingApprover) || '').trim();
  const approvalStatus = String((opts && opts.approvalStatus) || '').toUpperCase();
  const personKey = accountingPersonKeyFromName(pendingName);
  const current = paymentAccountingStatus(fields);

  let nextStatus = '已送達詹佳瑜';
  let nextApprover = '詹佳瑜';
  let notifyKey = 'irisa';
  if (kind === 'cash') {
    if (personKey === 'su') {
      nextStatus = '待蘇芳玉簽核';
      nextApprover = '蘇芳玉';
      notifyKey = 'su';
    } else if (personKey === 'lu') {
      nextStatus = '待盧存莉簽核';
      nextApprover = '盧存莉';
      notifyKey = 'lu';
    } else if (current === '待盧存莉簽核' || personKey === 'irisa') {
      nextStatus = '已送達詹佳瑜';
      nextApprover = '詹佳瑜';
      notifyKey = 'irisa';
    } else {
      nextStatus = current === '待盧存莉簽核' ? '待盧存莉簽核' : '待蘇芳玉簽核';
      nextApprover = nextStatus === '待盧存莉簽核' ? '盧存莉' : '蘇芳玉';
      notifyKey = nextStatus === '待盧存莉簽核' ? 'lu' : 'su';
    }
  }

  if (current === nextStatus) return { skipped: true, status: nextStatus };

  const person = await findAccountingPerson(tenantToken, notifyKey);
  const display = person.name || nextApprover;
  await writePaymentAccountingRoute(tenantToken, rec.record_id, {
    status: nextStatus,
    approver: nextStatus === '已送達詹佳瑜' ? '詹佳瑜' : display
  });
  rec.fields = rec.fields || {};
  rec.fields['會計狀態'] = nextStatus;
  rec.fields['會計待簽核人'] = nextStatus === '已送達詹佳瑜' ? '詹佳瑜' : display;
  rec.fields['待簽核人'] = rec.fields['會計待簽核人'];

  let extra = '';
  if (nextStatus === '已送達詹佳瑜') extra = buildIrisaPrintNotifyExtra(fields);
  else extra = '請在 Lark 審批蓋章。蓋完後會送到詹佳瑜列印。';
  const title = nextStatus === '已送達詹佳瑜'
    ? '【付款申請·已送到詹佳瑜】'
    : ('【付款申請·現金待蓋章】' + nextStatus);
  const notified = await notifyAccountingPerson(
    tenantToken,
    person,
    buildAccountingNotifyText(title, fields, extra)
  );
  return { status: nextStatus, notified: !!(notified && notified.ok), person: display };
}

function paymentRecordStatus(fields) {
  return String((fields && (fields['狀態'] || fields['審核狀態'])) || '').trim();
}

function paymentApprovalInstanceCode(fields) {
  return String((fields && (fields['審批編號'] || fields['審批實例'] || fields['審批單號'])) || '').trim();
}

function normalizeApprovalInstanceStatus(detail) {
  const raw = (detail && (
    detail.status || detail.instance_status || detail.approval_status || detail.instanceStatus
  )) || '';
  return String(raw).trim().toUpperCase();
}

function isApprovalInstanceApprovedStatus(st) {
  const s = String(st || '').trim().toUpperCase();
  return s === 'APPROVED' || s === 'DONE' || s === 'COMPLETED' || s === 'SUCCESS' || s === 'PASSED';
}

function isApprovalDetailEffectivelyApproved(detail) {
  const st = normalizeApprovalInstanceStatus(detail);
  if (isApprovalInstanceApprovedStatus(st)) return true;
  if (st && st !== 'PENDING') return false;
  const tasks = (detail && (detail.task_list || detail.taskList)) || [];
  if (!tasks.length) return false;
  let pending = 0;
  let approved = 0;
  tasks.forEach(function(task) {
    const ts = String((task && task.status) || '').toUpperCase();
    if (ts === 'PENDING' || ts === 'IN_PROGRESS' || ts === 'PROCESSING') pending++;
    else if (ts === 'APPROVED' || ts === 'DONE' || ts === 'PASSED') approved++;
  });
  // 所有簽核節點都已通過（可能還有 CC），視為可核銷
  return approved > 0 && pending === 0;
}

function isPaymentApprovedStatus(status) {
  return status === '已核銷' || status === '已審核' || status === '已合銷';
}

function isPaymentPendingStatus(status) {
  return !status || status === '審批中' || status === '未審核' || status === '待審核';
}

function parsePaymentTs(val) {
  if (!val) return null;
  if (typeof val === 'number') {
    const n = val < 1e11 ? val * 1000 : val;
    const d = new Date(n);
    return isNaN(d.getTime()) ? null : d;
  }
  if (typeof val === 'string') {
    const d = new Date(val);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

async function getApprovalInstanceDetail(token, instanceCode) {
  if (!instanceCode) throw new Error('missing instance code');
  const url = BASE_URL + '/approval/v4/instances/' + encodeURIComponent(instanceCode) + '?locale=zh-TW';
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  const data = await res.json();
  if (data.code !== 0) throw new Error(data.msg || ('讀取審批失敗 code:' + data.code));
  return data.data || {};
}

function cleanApproverDisplayName(raw) {
  if (!raw) return '';
  return String(raw).split('_')[0].trim();
}

async function buildMembersOpenIdLookup(tenantToken) {
  const lookup = {};
  try {
    const members = await getRecords(
      tenantToken,
      tableIdFor('members'),
      appTokenForTable('members'),
      { userIdType: 'open_id' }
    );
    for (let i = 0; i < members.length; i++) {
      const mf = members[i].fields || {};
      const openId = getMemberPersonOpenId(mf);
      if (!openId) continue;
      const name = cleanApproverDisplayName(getMemberName(mf) || personDisplayName(mf['姓名'] || mf['帳號']));
      if (name) lookup[openId] = name;
      const altIds = [
        mf['Lark User ID'], mf['User ID'], mf['user_id'], mf['Open ID'], mf['open_id']
      ];
      altIds.forEach(function(raw) {
        const id = fieldTextValue(raw);
        if (id) lookup[id] = name || lookup[id] || '';
      });
    }
  } catch (e) {}
  return lookup;
}

const larkUserNameCache = {};

async function fetchLarkUserDisplayName(token, userId) {
  const uid = String(userId || '').trim();
  if (!uid) return '';
  if (larkUserNameCache[uid]) return larkUserNameCache[uid];
  const idTypes = /^ou_/i.test(uid) ? ['open_id'] : ['user_id', 'open_id'];
  for (let i = 0; i < idTypes.length; i++) {
    try {
      const url = BASE_URL + '/contact/v3/users/' + encodeURIComponent(uid) + '?user_id_type=' + idTypes[i];
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
      const data = await res.json();
      if (data.code === 0 && data.data && data.data.user) {
        const u = data.data.user;
        const name = cleanApproverDisplayName(String(u.name || u.en_name || u.nickname || '').trim());
        if (name) {
          larkUserNameCache[uid] = name;
          return name;
        }
      }
    } catch (e) {}
  }
  return '';
}

async function pendingApproverFromApprovalDetail(token, detail, peopleLookup) {
  const initiator = String(
    (detail && (detail.open_id || detail.user_id || detail.userId || (detail.user && (detail.user.open_id || detail.user.user_id)))) || ''
  ).trim();

  function collectTaskIds(task) {
    const ids = [];
    function push(v) {
      if (v == null || v === '') return;
      if (Array.isArray(v)) {
        v.forEach(push);
        return;
      }
      if (typeof v === 'object') {
        push(v.open_id || v.user_id || v.id || v.userId);
        return;
      }
      const s = String(v).trim();
      if (s) ids.push(s);
    }
    push(task && task.open_id);
    push(task && task.user_id);
    push(task && task.userId);
    push(task && task.user_id_list);
    push(task && task.open_id_list);
    push(task && task.approver_ids);
    push(task && task.id);
    return ids;
  }

  async function resolveUid(uid, userName) {
    const named = cleanApproverDisplayName(String(userName || '').trim());
    if (named) return named;
    const id = String(uid || '').trim();
    if (!id) return '';
    if (peopleLookup && peopleLookup[id]) return peopleLookup[id];
    return await fetchLarkUserDisplayName(token, id);
  }

  const tasks = (detail && (detail.task_list || detail.taskList)) || [];
  const pendingTasks = tasks.filter(function(task) {
    const st = String((task && task.status) || '').toUpperCase();
    return st === 'PENDING' || st === 'IN_PROGRESS' || st === 'PROCESSING';
  });
  const ordered = pendingTasks.length ? pendingTasks : tasks.filter(function(task) {
    const st = String((task && task.status) || '').toUpperCase();
    return st !== 'APPROVED' && st !== 'REJECTED' && st !== 'DONE' && st !== 'CANCELED' && st !== 'CANCELLED' && st !== 'PASSED';
  });

  // 先找「非申請人」的待簽核；找不到再退回任何人名／節點名
  const passes = [
    function(uid) { return !(initiator && uid && uid === initiator); },
    function() { return true; }
  ];
  for (let p = 0; p < passes.length; p++) {
    const allow = passes[p];
    for (let i = 0; i < ordered.length; i++) {
      const task = ordered[i] || {};
      const ids = collectTaskIds(task);
      for (let k = 0; k < ids.length; k++) {
        if (!allow(ids[k])) continue;
        const name = await resolveUid(ids[k], task.user_name || task.userName || task.name);
        if (name) return name;
      }
      const nodeName = cleanApproverDisplayName(String(task.node_name || task.nodeName || task.name || '').trim());
      if (nodeName && !/PENDING|APPROVED|REJECTED/i.test(nodeName)) return nodeName;
    }
  }

  const timeline = (detail && detail.timeline) || [];
  for (let t = timeline.length - 1; t >= 0; t--) {
    const item = timeline[t] || {};
    const typ = String(item.type || '').toUpperCase();
    if (typ === 'START' || typ === 'CANCEL' || typ === 'DELETE' || typ === 'REJECT') continue;
    const uid = String(item.open_id || item.user_id || item.userId || '').trim();
    if (initiator && uid && uid === initiator && typ === 'START') continue;
    const name = await resolveUid(uid, item.user_name || item.userName || item.name);
    if (name) return name;
  }
  return '';
}

async function listApprovalInstanceCodes(token, approvalCode, startMs, endMs) {
  const codes = [];
  let pageToken = '';
  let guard = 0;
  while (guard < 20) {
    guard++;
    const params = new URLSearchParams({
      approval_code: approvalCode,
      start_time: String(startMs),
      end_time: String(endMs),
      page_size: '100'
    });
    if (pageToken) params.set('page_token', pageToken);
    const url = BASE_URL + '/approval/v4/instances?' + params.toString();
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    const data = await res.json();
    if (data.code !== 0) throw new Error(data.msg || ('列出審批失敗 code:' + data.code));
    const list = (data.data && data.data.instance_code_list) || [];
    list.forEach(function(code) { if (code) codes.push(code); });
    if (!(data.data && data.data.has_more) || !data.data.page_token) break;
    pageToken = data.data.page_token;
  }
  return codes;
}

function parseApprovalInstanceForm(detail, widgets) {
  const widgetMap = {};
  (widgets || []).forEach(function(w) { widgetMap[w.id] = w.name; });
  let items = [];
  try {
    items = typeof detail.form === 'string' ? JSON.parse(detail.form) : (detail.form || []);
  } catch (e) { items = []; }
  const out = {};
  items.forEach(function(item) {
    const name = String(widgetMap[item.id] || item.name || '').trim();
    if (!name) return;
    if (item.type === 'amount' || item.type === 'number') {
      out[name] = parseFloat(String(item.value != null ? item.value : '').replace(/[^0-9.]/g, '')) || 0;
    } else {
      out[name] = String(item.value != null ? item.value : item.ext || '').trim();
    }
  });
  return out;
}

function paymentMatchesApprovalForm(fields, formValues) {
  const amount = paymentAmountNumber(fields);
  const payee = String(fields['支付對象'] || '').trim();
  const reason = String(fields['事由'] || '').trim();
  const formAmount = parseFloat(String(
    formValues['付款總金額'] || formValues['金額'] || formValues['總金額'] || 0
  ).replace(/[^0-9.]/g, '')) || 0;
  if (Math.abs(formAmount - amount) > 0.009) return false;
  const formPayee = String(formValues['支付對象'] || formValues['收款人'] || '').trim();
  const formReason = String(formValues['事由'] || formValues['付款事由'] || '').trim();
  if (payee && formPayee && payee !== formPayee && formPayee.indexOf(payee) < 0 && payee.indexOf(formPayee) < 0) return false;
  if (reason && formReason && reason !== formReason && formReason.indexOf(reason) < 0 && reason.indexOf(formReason) < 0) return false;
  return true;
}

function extractApprovalFormAmount(formValues, detail) {
  const fromMap = parseFloat(String(
    formValues['付款總金額'] || formValues['金額'] || formValues['總金額'] || 0
  ).replace(/[^0-9.]/g, '')) || 0;
  if (fromMap) return fromMap;
  let items = [];
  try {
    items = typeof detail.form === 'string' ? JSON.parse(detail.form) : (detail.form || []);
  } catch (e) { items = []; }
  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    if (item.type !== 'amount' && item.type !== 'number') continue;
    const n = parseFloat(String(item.value != null ? item.value : '').replace(/[^0-9.]/g, '')) || 0;
    if (n) return n;
  }
  return 0;
}

function paymentDetailStartMs(detail) {
  const t = Number((detail && detail.start_time) || 0);
  if (!t) return 0;
  return t < 1e12 ? t * 1000 : t;
}

function paymentMatchesApprovalDetail(fields, detail, widgets) {
  const formValues = parseApprovalInstanceForm(detail, widgets);
  const amount = paymentAmountNumber(fields);
  const formAmount = extractApprovalFormAmount(formValues, detail) || (
    paymentMatchesApprovalForm(fields, formValues)
      ? amount
      : 0
  );
  if (!amount || !formAmount || Math.abs(formAmount - amount) > 0.009) {
    if (!paymentMatchesApprovalForm(fields, formValues)) return false;
  }
  const payee = String(fields['支付對象'] || '').trim();
  const reason = String(fields['事由'] || '').trim();
  const formPayee = String(formValues['支付對象'] || formValues['收款人'] || '').trim();
  const formReason = String(formValues['事由'] || formValues['付款事由'] || '').trim();
  // 事由／對象過短（如測試用「s」）時，必須再對日期，避免多筆互搶同一審批單
  const weakText = (payee.length <= 2 && reason.length <= 2);
  const appDate = parsePaymentTs(fields['申請日期']);
  const startMs = paymentDetailStartMs(detail);
  if (weakText) {
    if (!appDate || !startMs) return false;
    return Math.abs(appDate.getTime() - startMs) < 2 * 86400000;
  }
  if (paymentMatchesApprovalForm(fields, formValues)) return true;
  if (payee && formPayee && (payee === formPayee || formPayee.indexOf(payee) >= 0 || payee.indexOf(formPayee) >= 0)) {
    if (appDate && startMs && Math.abs(appDate.getTime() - startMs) > 7 * 86400000) return false;
    return true;
  }
  if (reason && formReason && (reason === formReason || formReason.indexOf(reason) >= 0 || reason.indexOf(formReason) >= 0)) {
    if (appDate && startMs && Math.abs(appDate.getTime() - startMs) > 7 * 86400000) return false;
    return true;
  }
  if (appDate && startMs && Math.abs(appDate.getTime() - startMs) < 3 * 86400000 && Math.abs(formAmount - amount) <= 0.009) {
    return true;
  }
  return false;
}

async function resolvePaymentInstanceCode(token, paymentRec, widgets, detailCache, usedCodes) {
  const fields = paymentRec.fields || {};
  let code = paymentApprovalInstanceCode(fields);
  if (code) return code;
  const used = usedCodes || {};

  function tryMatch(ic, detail) {
    if (!ic || used[ic]) return false;
    return detail && paymentMatchesApprovalDetail(fields, detail, widgets);
  }

  const cachedCodes = Object.keys(detailCache || {});
  for (let i = 0; i < cachedCodes.length; i++) {
    const ic = cachedCodes[i];
    if (tryMatch(ic, detailCache[ic])) {
      try { await writePaymentApprovalCode(token, null, paymentRec.record_id, ic); } catch (e) {}
      return ic;
    }
  }

  const approvalCode = paymentApprovalCode();
  if (!approvalCode) return '';
  const appDate = parsePaymentTs(fields['申請日期']);
  const startMs = appDate ? (appDate.getTime() - 86400000) : (Date.now() - 90 * 86400000);
  const endMs = appDate ? (appDate.getTime() + 14 * 86400000) : Date.now();
  const codes = await listApprovalInstanceCodes(token, approvalCode, startMs, endMs);
  for (let j = 0; j < codes.length; j++) {
    const ic = codes[j];
    if (used[ic]) continue;
    let detail = detailCache[ic];
    if (!detail) {
      try {
        detail = await getApprovalInstanceDetail(token, ic);
        detailCache[ic] = detail;
      } catch (e) { continue; }
    }
    if (tryMatch(ic, detail)) {
      try { await writePaymentApprovalCode(token, null, paymentRec.record_id, ic); } catch (e) {}
      return ic;
    }
  }
  return '';
}

function mergePaymentApprovalMeta(records, approvalMeta) {
  if (!approvalMeta || !Object.keys(approvalMeta).length) return records;
  return records.map(function(rec) {
    const meta = approvalMeta[rec.record_id];
    if (!meta) return rec;
    const fields = Object.assign({}, rec.fields || {});
    if (meta.instanceCode && !paymentApprovalInstanceCode(fields)) fields['審批編號'] = meta.instanceCode;
    if (meta.pendingApprover && !String(fields['待簽核人'] || '').trim()) fields['待簽核人'] = meta.pendingApprover;
    if (meta.commentText && !String(fields['審批留言'] || '').trim()) fields['審批留言'] = meta.commentText;
    if (meta.serialNumber && !String(fields['審批流水號'] || '').trim()) fields['審批流水號'] = meta.serialNumber;
    return Object.assign({}, rec, { fields: fields, approvalMeta: meta });
  });
}

function buildExpenseFieldsFromPayment(fields, paymentRecordId) {
  const amount = paymentAmountNumber(fields);
  const wiIds = getLinkIds(fields['所屬工作項目']);
  const projIds = getLinkIds(fields['所屬標案'] || fields['所數標案']);
  const payee = String(fields['支付對象'] || '').trim();
  const reason = String(fields['事由'] || '').trim();
  const name = payee && reason ? (payee + '｜' + reason) : (payee || reason || '付款申請');
  const expense = {
    '支出細項': name,
    '實際金額': amount,
    '未稅金額': Math.round(amount / 1.05),
    '未稅金額(X)': Math.round(amount / 1.05),
    '狀態': '已合銷'
  };
  if (fields['申請日期']) expense['日期'] = fields['申請日期'];
  const company = paymentCompanyValue(fields);
  if (company) expense['公司'] = company;
  if (wiIds.length) expense['所屬工作項目'] = wiIds;
  if (projIds.length) {
    expense['所屬標案'] = projIds;
    expense['所數標案'] = projIds;
  }
  if (fields['申請人']) expense['負責人'] = fields['申請人'];
  const remark = String(fields['備註'] || '').trim();
  expense['備註'] = remark
    ? (remark + ' · payment:' + paymentRecordId)
    : ('payment:' + paymentRecordId);
  return expense;
}

function expenseLinkedPaymentId(fields) {
  const remark = String((fields && (fields['備註'] || fields['說明'])) || '');
  const m = remark.match(/payment:([A-Za-z0-9_-]+)/);
  return m ? m[1] : '';
}

function normalizeAccCompany(raw) {
  const t = String(raw || '').trim();
  if (!t) return '';
  if (t === '身土' || t.indexOf('身土') >= 0 || t.indexOf('身士') >= 0) return '身土';
  if (t === '璽墨' || t.indexOf('璽墨') >= 0 || t.indexOf('喜墨') >= 0) return '璽墨';
  return t;
}

function paymentCompanyValue(fields) {
  return normalizeAccCompany(
    accFieldText((fields || {})['請款公司'])
      || accFieldText((fields || {})['公司'])
      || accFieldText((fields || {})['所屬公司'])
      || accFieldText((fields || {})['Company'])
  );
}

async function loadPaymentCompanyMap(ximoToken) {
  const map = {};
  try {
    const frontCfg = paymentsFrontConfig();
    const tableId = await resolvePaymentsTableId(ximoToken, frontCfg.appToken, frontCfg.tableId);
    if (!tableId || !frontCfg.appToken) return map;
    const rows = await getRecords(ximoToken, tableId, frontCfg.appToken);
    rows.forEach(function(rec) {
      if (!rec || !rec.record_id) return;
      const company = paymentCompanyValue(rec.fields || {});
      if (company) map[rec.record_id] = company;
    });
  } catch (e) {
    console.warn('loadPaymentCompanyMap', e.message || e);
  }
  return map;
}

async function stampAccProjectCompany(accToken, accProject, company, opts) {
  opts = opts || {};
  if (!accProject || !accProject.record_id || !company) return false;
  const current = normalizeAccCompany(accFieldText((accProject.fields || {})['公司']));
  if (current === company) return false;
  // 預設不覆蓋已有公司（標案公司為準）；force=true 才覆寫
  if (current && !opts.force) return false;
  await updateRecord(accToken, ACC_TABLE_PROJECTS, accProject.record_id, { '公司': company }, ACC_APP_TOKEN, false);
  accProject.fields = Object.assign({}, accProject.fields || {}, { '公司': company });
  return true;
}


let _accTenantTokenCache = null;
let _accExpenseFieldsReady = false;
let _accCatalogFieldsReady = false;

async function getAccTenantToken() {
  if (!ACC_APP_SECRET) return '';
  const now = Date.now();
  if (_accTenantTokenCache && _accTenantTokenCache.expiresAt > now + 60000) {
    return _accTenantTokenCache.token;
  }
  const res = await fetch(BASE_URL + '/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: ACC_APP_ID, app_secret: ACC_APP_SECRET })
  });
  const data = await res.json();
  if (data.code !== 0 || !data.tenant_access_token) {
    throw new Error('ACC Token error: ' + (data.msg || JSON.stringify(data)));
  }
  _accTenantTokenCache = {
    token: data.tenant_access_token,
    expiresAt: now + Math.max(60, (data.expire || 7200)) * 1000
  };
  return _accTenantTokenCache.token;
}

function accNormName(s) {
  // 保留年度（114／115），避免同年計畫被誤判為同一案
  // 統一「計劃／計畫」、去掉空白與尾綴，讓 Lark 表單文字能對到 Base 標案名
  return String(s || '')
    .replace(/\s+/g, '')
    .replace(/計劃/g, '計畫')
    .replace(/計畫預算表/g, '')
    .replace(/計畫/g, '')
    .replace(/(\d{2,3})年度?/g, '$1')
    .replace(/年/g, '');
}

function accProjectYearToken(s) {
  const m = String(s || '').match(/(\d{2,3})\s*年度?/);
  return m ? m[1] : '';
}

function accNamesMatch(a, b) {
  const ya = accProjectYearToken(a);
  const yb = accProjectYearToken(b);
  // 名稱都帶年度且不同 → 一定不是同一案（例如 114／115 高雄農村社區莊園）
  if (ya && yb && ya !== yb) return false;
  const x = accNormName(a);
  const y = accNormName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const shorter = x.length <= y.length ? x : y;
  const longer = x.length <= y.length ? y : x;
  return shorter.length >= 4 && longer.indexOf(shorter) >= 0;
}

function accFieldText(raw) {
  if (raw == null || raw === '') return '';
  if (typeof raw === 'string' || typeof raw === 'number') return String(raw).trim();
  if (Array.isArray(raw)) {
    return raw.map(function(item) {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') return item.text || item.name || '';
      return '';
    }).filter(Boolean).join('、');
  }
  if (typeof raw === 'object') return String(raw.text || raw.name || '').trim();
  return String(raw).trim();
}

function accPaymentDateMs(fields) {
  const raw = fields && fields['申請日期'];
  if (typeof raw === 'number' && raw > 0) return raw < 1e11 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())
      ? new Date(raw.trim() + 'T00:00:00+08:00')
      : new Date(raw);
    if (!isNaN(d.getTime())) return d.getTime();
  }
  return Date.now();
}

async function ensureAccExpenseSourceFields(accToken) {
  if (_accExpenseFieldsReady) return;
  const res = await fetch(
    BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(ACC_APP_TOKEN)
      + '/tables/' + encodeURIComponent(ACC_TABLE_EXPENSES) + '/fields?page_size=100',
    { headers: { Authorization: 'Bearer ' + accToken } }
  );
  const data = await res.json();
  if (data.code !== 0) throw new Error('讀取會計支出欄位失敗: ' + (data.msg || data.code));
  const names = {};
  (data.data && data.data.items || []).forEach(function(f) {
    names[f.field_name] = true;
  });
  const extras = ['來源付款ID', '來源支出ID', '來源標案', '來源工項', '公司', '建立來源', '審批編號', '附件說明', '付款狀態', '傳票號碼'];
  for (let i = 0; i < extras.length; i++) {
    if (names[extras[i]]) continue;
    const created = await fetch(
      BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(ACC_APP_TOKEN)
        + '/tables/' + encodeURIComponent(ACC_TABLE_EXPENSES) + '/fields',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + accToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ field_name: extras[i], type: 1 })
      }
    ).then(function(r) { return r.json(); });
    if (created.code !== 0) throw new Error('新增會計支出欄位失敗: ' + extras[i] + ' ' + (created.msg || created.code));
  }
  _accExpenseFieldsReady = true;
}

function paymentAttachSummary(fields) {
  const items = paymentAttachmentItems(fields || {});
  if (!items.length) return '';
  return items.map(function(f, i) {
    return (f.name || ('附件' + (i + 1)));
  }).join('、');
}

function paymentStatusForAcc(fields) {
  const s = String((fields && (fields['狀態'] || fields['審核狀態'])) || '').trim();
  if (s === '封存') return '封存';
  if (s === '已核銷' || s === '已審核' || s === '已合銷') return '已核銷';
  if (s) return s;
  return '審批中';
}

function buildAccPaymentMetaFields(fields, paymentId) {
  const out = {};
  if (paymentId) out['來源付款ID'] = paymentId;
  const code = paymentApprovalInstanceCode(fields);
  if (code) out['審批編號'] = code;
  const attach = paymentAttachSummary(fields);
  if (attach) out['附件說明'] = attach;
  out['付款狀態'] = paymentStatusForAcc(fields);
  out['建立來源'] = '付款核銷';
  return out;
}

function accExpenseDateMs(fields) {
  const raw = fields && fields['日期'];
  if (typeof raw === 'number' && raw > 0) return raw < 1e11 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())
      ? new Date(raw.trim() + 'T00:00:00+08:00')
      : new Date(raw);
    if (!isNaN(d.getTime())) return d.getTime();
  }
  return 0;
}

function accExpenseDayKey(ms) {
  if (!ms) return '';
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date(ms));
  } catch (e) {
    const d = new Date(ms);
    if (isNaN(d.getTime())) return '';
    const pad = function(n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
}

function expenseAmountNumber(fields) {
  const n = parseFloat(String((fields && (fields['實際金額'] || fields['金額'] || fields['付款總金額'])) || '').replace(/[^0-9.]/g, ''));
  return isNaN(n) ? 0 : n;
}

function accExpenseFingerprint(fields, projectName, loose) {
  const f = fields || {};
  const amount = Math.round(expenseAmountNumber(f));
  const day = accExpenseDayKey(accExpenseDateMs(f) || (typeof f['日期'] === 'number' ? f['日期'] : 0));
  const summary = accFieldText(f['摘要'] || f['支出細項'] || f['事由'] || '');
  const proj = projectName || accFieldText(f['來源標案'] || '');
  if (!amount || !summary) return '';
  if (loose) return [amount, day, summary].join('|');
  return [amount, day, summary, proj].join('|');
}

/** 無摘要時仍可比對：金額+日期（用來合併 ACC 空白摘要孤兒） */
function accExpenseAmountDayKey(fields) {
  const f = fields || {};
  const amount = Math.round(expenseAmountNumber(f));
  const day = accExpenseDayKey(accExpenseDateMs(f) || (typeof f['日期'] === 'number' ? f['日期'] : 0));
  if (!amount || !day) return '';
  return amount + '|' + day;
}

/**
 * 璽墨刪支出後，同步刪 ACC 對應列（來源支出ID / 來源付款ID）。
 */
async function deleteAccExpensesLinkedToXimoExpense(expenseId, paymentId, opts) {
  opts = opts || {};
  const out = { ok: true, deleted: 0, matched: [], skipped: false, reason: '' };
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_EXPENSES) {
    out.skipped = true;
    out.reason = 'acc-env-missing';
    return out;
  }
  const eid = String(expenseId || '').trim();
  const pid = String(paymentId || '').trim();
  if (!eid && !pid) {
    out.skipped = true;
    out.reason = 'no-source-id';
    return out;
  }

  const accToken = await getAccTenantToken();
  await ensureAccExpenseSourceFields(accToken);
  const accExpenses = await getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN);
  const toDelete = [];
  for (let i = 0; i < accExpenses.length; i++) {
    const rec = accExpenses[i];
    const ef = rec.fields || {};
    const srcEid = accFieldText(ef['來源支出ID']);
    const srcPid = accFieldText(ef['來源付款ID']);
    if ((eid && srcEid === eid) || (pid && srcPid === pid)) {
      toDelete.push(rec);
    }
  }
  for (let i = 0; i < toDelete.length; i++) {
    const rec = toDelete[i];
    try {
      if (!opts.dryRun) {
        await deleteRecord(accToken, ACC_TABLE_EXPENSES, rec.record_id, ACC_APP_TOKEN, false);
      }
      out.deleted++;
      out.matched.push(rec.record_id);
    } catch (e) {
      out.ok = false;
      out.error = (out.error ? out.error + '; ' : '') + (e.message || String(e));
    }
  }
  return out;
}

let _ximoExpenseAccSourceFieldsReady = false;
async function ensureXimoExpenseAccSourceFields(ximoToken) {
  if (_ximoExpenseAccSourceFieldsReady) return;
  const tableId = tableIdFor('expenses');
  const appToken = appTokenForTable('expenses');
  if (!tableId || !appToken) return;
  try {
    const existing = await listBitableFields(ximoToken, appToken, tableId);
    const names = {};
    (existing || []).forEach(function(f) {
      if (f && f.field_name) names[f.field_name] = true;
    });
    const extras = ['來源ACC支出ID', '建立來源'];
    for (let i = 0; i < extras.length; i++) {
      if (names[extras[i]]) continue;
      const created = await fetch(
        BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(appToken)
          + '/tables/' + encodeURIComponent(tableId) + '/fields',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + ximoToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ field_name: extras[i], type: 1 })
        }
      ).then(function(r) { return r.json(); });
      if (created.code !== 0) {
        console.warn('新增璽墨支出欄位失敗', extras[i], created.msg || created.code);
      }
    }
  } catch (err) {
    console.warn('ensureXimoExpenseAccSourceFields', err && err.message ? err.message : err);
  }
  _ximoExpenseAccSourceFieldsReady = true;
}

function expenseLinkedAccId(fields) {
  const f = fields || {};
  const direct = accFieldText(f['來源ACC支出ID']);
  if (direct) return direct;
  const remark = String(f['備註'] || f['說明'] || '');
  const m = remark.match(/acc:([A-Za-z0-9_-]+)/);
  return m ? m[1] : '';
}

function stripAccExpenseSummaryPrefix(summary) {
  return String(summary || '').replace(/^【會計】\s*/, '').trim();
}

/**
 * 欄位對應（必須雙向一致）：
 * ACC.摘要 ↔ 璽墨.支出細項
 * ACC.金額 ↔ 璽墨.實際金額（並寫未稅）
 * ACC.日期 ↔ 璽墨.日期
 * ACC.對象 ↔ 璽墨.負責人（人名／person）
 * ACC.公司 ↔ 璽墨.公司
 * ACC.所屬案件 ↔ 璽墨.所屬標案（以來源Ximo標案ID對）
 * ACC.工項 ↔ 璽墨.所屬工作項目（以來源Ximo工項ID對）
 * ACC.來源標案／來源工項 ↔ 標案／工項名稱文字
 * ACC.來源支出ID ↔ 璽墨 record_id
 * 璽墨.來源ACC支出ID ↔ ACC record_id
 * ACC.建立來源 ↔ 璽墨.建立來源（會計｜璽墨｜付款核銷）
 */
async function upsertXimoExpenseFromAcc(ximoToken, payload) {
  const p = payload || {};
  const accExpenseId = String(p.accExpenseId || '').trim();
  if (!accExpenseId) return { ok: false, error: 'missing-acc-expense-id' };

  // ACC 端可能已刪除（競態）：先確認來源ACC支出ID 仍有效由呼叫端保證；
  // 若 payload.skipIfMissingAcc 且帶了確認旗標，略過建立。
  if (p.requireAccAlive === true && p.accAlive === false) {
    return { ok: true, skipped: true, reason: 'acc-already-deleted' };
  }

  const tableId = tableIdFor('expenses');
  const appToken = appTokenForTable('expenses');
  if (!tableId || !appToken) return { ok: false, error: 'ximo-expenses-table-missing' };

  await ensureXimoExpenseAccSourceFields(ximoToken);

  const amount = Math.round(Number(p.amount) || 0);
  const summary = stripAccExpenseSummaryPrefix(p.summary) || 'ACC 支出';
  const target = String(p.target || '').trim();
  const company = normalizeAccCompany(p.company);
  const origin = String(p.origin || '會計').trim() || '會計';
  const dateRaw = p.date;
  let dateMs = 0;
  if (typeof dateRaw === 'number' && dateRaw > 0) {
    dateMs = dateRaw < 1e11 ? dateRaw * 1000 : dateRaw;
  } else if (dateRaw) {
    dateMs = accExpenseDateMs({ '日期': dateRaw });
  }
  if (!dateMs) dateMs = Date.now();

  const ximoProjectId = String(p.ximoProjectId || '').trim();
  const ximoWorkitemId = String(p.ximoWorkitemId || '').trim();
  let ximoExpenseId = String(p.ximoExpenseId || '').trim();

  const rows = await loadExpenseRecords(ximoToken);
  let hit = null;
  if (ximoExpenseId) {
    hit = rows.find(function(r) { return r && r.record_id === ximoExpenseId; }) || null;
  }
  if (!hit) {
    hit = rows.find(function(r) { return expenseLinkedAccId((r && r.fields) || {}) === accExpenseId; }) || null;
  }
  if (hit && hit.record_id) ximoExpenseId = hit.record_id;

  const fields = {
    '支出細項': summary,
    '實際金額': amount,
    '未稅金額': Math.round(amount / 1.05),
    '未稅金額(X)': Math.round(amount / 1.05),
    '狀態': '已合銷',
    '日期': dateMs,
    '來源ACC支出ID': accExpenseId,
    '建立來源': origin
  };
  if (company) fields['公司'] = company;
  if (ximoWorkitemId) fields['所屬工作項目'] = [ximoWorkitemId];
  if (ximoProjectId) {
    fields['所屬標案'] = [ximoProjectId];
    fields['所數標案'] = [ximoProjectId];
  }

  // 對象 → 負責人（人員）
  if (target) {
    try {
      const openId = await resolvePersonOpenIdFromMembers(ximoToken, target);
      if (openId) fields['負責人'] = [{ id: openId }];
    } catch (e) {}
  }

  const remarkBits = [];
  if (target) remarkBits.push('對象:' + target);
  remarkBits.push('建立來源:' + origin);
  remarkBits.push('acc:' + accExpenseId);
  fields['備註'] = remarkBits.join(' · ');

  const body = await normalizeWriteFields(ximoToken, tableId, fields, appToken);
  if (!body || !Object.keys(body).length) {
    return { ok: false, error: 'ximo-expense-fields-empty' };
  }

  if (ximoExpenseId) {
    await updateRecord(ximoToken, tableId, ximoExpenseId, body, appToken, false);
    return { ok: true, updated: true, ximoExpenseId: ximoExpenseId, accExpenseId: accExpenseId };
  }

  const created = await createRecord(ximoToken, tableId, body, appToken, false);
  const newId = extractRecordId(created);
  return { ok: true, created: true, ximoExpenseId: newId, accExpenseId: accExpenseId };
}

/**
 * 璽墨單筆支出 → ACC（欄位對齊寫入／更新）
 */
async function upsertAccExpenseFromXimoRecord(ximoToken, expenseRec, opts) {
  opts = opts || {};
  const rec = expenseRec || {};
  const expenseId = String(rec.record_id || opts.ximoExpenseId || '').trim();
  if (!expenseId) return { ok: false, error: 'missing-ximo-expense-id' };
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_EXPENSES) {
    return { ok: false, skipped: true, reason: 'acc-env-missing' };
  }

  const fields = rec.fields || {};
  const accToken = await getAccTenantToken();
  await ensureAccExpenseSourceFields(accToken);
  try { await ensureAccCatalogFields(accToken); } catch (e) {}

  let labels = { projectName: '', workitemName: '' };
  try { labels = await resolveXimoPaymentLabels(ximoToken, fields); } catch (e) {}

  const amount = expenseAmountNumber(fields);
  const summary = stripAccExpenseSummaryPrefix(accFieldText(fields['支出細項']) || '支出明細');
  const assignee = personDisplayName(fields['負責人'])
    || getLinkText(fields['負責人'])
    || accFieldText(fields['負責人'])
    || '';
  const dateMs = accExpenseDateMs(fields) || Date.now();
  const paymentId = expenseLinkedPaymentId(fields);
  const accOriginId = expenseLinkedAccId(fields);
  const company = normalizeAccCompany(accFieldText(fields['公司']));
  let origin = accFieldText(fields['建立來源']);
  if (!origin) {
    if (paymentId) origin = '付款核銷';
    else if (accOriginId) origin = '會計';
    else origin = '璽墨';
  }

  const accProjects = await getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN).catch(function() { return []; });
  const accWorkitems = await getRecords(accToken, ACC_TABLE_WORKITEMS, ACC_APP_TOKEN).catch(function() { return []; });
  // 優先以來源 Ximo 標案／工項 ID 對上 ACC，避免案名模糊比對掛錯年度
  const ximoProjectId = getLinkIds(fields['所屬標案'] || fields['所數標案'])[0] || '';
  const ximoWorkitemId = getLinkIds(fields['所屬工作項目'])[0] || '';
  let accProject = await findAccProjectRecord(accToken, labels.projectName, ximoProjectId, accProjects);
  let accWorkitem = await findAccWorkitemRecord(
    accToken,
    accProject ? accProject.record_id : '',
    labels.workitemName,
    ximoWorkitemId,
    accWorkitems
  );

  const body = {
    '摘要': summary,
    '金額': amount,
    '對象': assignee,
    '日期': dateMs,
    '來源支出ID': expenseId,
    '來源標案': labels.projectName,
    '來源工項': labels.workitemName,
    '建立來源': origin
  };
  if (paymentId) body['來源付款ID'] = paymentId;
  if (company) body['公司'] = company;
  if (accProject) body['所屬案件'] = [accProject.record_id];
  if (accWorkitem) body['工項'] = [accWorkitem.record_id];

  // 找既有 ACC 列：來源支出ID → 來源ACC支出ID → 來源付款ID
  const accExpenses = await getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN);
  let hit = null;
  for (let i = 0; i < accExpenses.length; i++) {
    const ef = accExpenses[i].fields || {};
    if (accFieldText(ef['來源支出ID']) === expenseId) {
      hit = accExpenses[i];
      break;
    }
  }
  if (!hit && accOriginId) {
    hit = accExpenses.find(function(r) { return r && r.record_id === accOriginId; }) || null;
  }
  if (!hit && paymentId) {
    for (let i = 0; i < accExpenses.length; i++) {
      if (accFieldText((accExpenses[i].fields || {})['來源付款ID']) === paymentId) {
        hit = accExpenses[i];
        break;
      }
    }
  }

  if (hit && hit.record_id) {
    await updateRecord(accToken, ACC_TABLE_EXPENSES, hit.record_id, body, ACC_APP_TOKEN, false);
    // 回寫璽墨來源ACC支出ID，兩邊 ID 互鎖
    if (!accOriginId || accOriginId !== hit.record_id) {
      try {
        const xTable = tableIdFor('expenses');
        const xApp = appTokenForTable('expenses');
        await updateRecord(ximoToken, xTable, expenseId, { '來源ACC支出ID': hit.record_id }, xApp, false);
      } catch (e) {}
    }
    return { ok: true, updated: true, accExpenseId: hit.record_id, ximoExpenseId: expenseId, origin: origin };
  }

  const created = await createRecord(accToken, ACC_TABLE_EXPENSES, body, ACC_APP_TOKEN, false);
  const newId = extractRecordId(created);
  if (newId) {
    try {
      const xTable = tableIdFor('expenses');
      const xApp = appTokenForTable('expenses');
      await updateRecord(ximoToken, xTable, expenseId, { '來源ACC支出ID': newId }, xApp, false);
    } catch (e) {}
  }
  return { ok: true, created: true, accExpenseId: newId, ximoExpenseId: expenseId, origin: origin };
}

/**
 * ACC 刪支出 → 同步刪璽墨對應列（來源ACC支出ID / 明確 ximoExpenseId / 指紋備援）。
 * fingerprint: { summary, amount, date, target } 用於對不到 ID 時清會計殘留列
 */
async function deleteXimoExpenseLinkedToAcc(ximoToken, accExpenseId, ximoExpenseId, fingerprint) {
  const out = { ok: true, deleted: 0, matched: [], skipped: false, reason: '' };
  const eid = String(accExpenseId || '').trim();
  const xid = String(ximoExpenseId || '').trim();
  const fp = fingerprint && typeof fingerprint === 'object' ? fingerprint : null;
  if (!eid && !xid && !fp) {
    out.skipped = true;
    out.reason = 'no-source-id';
    return out;
  }
  const tableId = tableIdFor('expenses');
  const appToken = appTokenForTable('expenses');
  if (!tableId || !appToken) {
    out.skipped = true;
    out.reason = 'ximo-expenses-table-missing';
    return out;
  }

  await ensureXimoExpenseAccSourceFields(ximoToken);
  const rows = await loadExpenseRecords(ximoToken);
  const toDelete = [];

  function fpMatch(fields) {
    if (!fp) return false;
    const origin = accFieldText(fields['建立來源']);
    // 會計來源，或備註帶 acc:（背景同步殘留）
    const remark = String(fields['備註'] || fields['說明'] || '');
    const isAccOrigin = !origin || origin === '會計' || /acc:[A-Za-z0-9_-]+/.test(remark) || /建立來源:會計/.test(remark);
    if (!isAccOrigin) return false;

    const summary = stripAccExpenseSummaryPrefix(accFieldText(fields['支出細項']) || accFieldText(fields['摘要']));
    const wantSummary = stripAccExpenseSummaryPrefix(fp.summary);
    if (wantSummary && summary !== wantSummary) return false;

    const amount = Math.round(expenseAmountNumber(fields));
    const wantAmount = Math.round(Number(fp.amount) || 0);
    if (wantAmount && amount !== wantAmount) return false;

    const day = accExpenseDayKey(accExpenseDateMs(fields) || (typeof fields['日期'] === 'number' ? fields['日期'] : 0));
    let wantDay = '';
    if (fp.date) {
      const raw = String(fp.date).trim().replace(/\//g, '-');
      const ms = accExpenseDateMs({ '日期': raw }) || accExpenseDateMs({ '日期': String(fp.date).trim() });
      wantDay = accExpenseDayKey(ms || 0);
    }
    if (wantDay && day && day !== wantDay) return false;

    return !!(wantSummary || wantAmount);
  }

  for (let i = 0; i < rows.length; i++) {
    const rec = rows[i];
    if (!rec || !rec.record_id) continue;
    if (xid && rec.record_id === xid) {
      toDelete.push(rec);
      continue;
    }
    if (eid && expenseLinkedAccId(rec.fields || {}) === eid) {
      toDelete.push(rec);
      continue;
    }
    if (fpMatch(rec.fields || {})) {
      toDelete.push(rec);
    }
  }
  // 去重
  const seen = {};
  for (let i = 0; i < toDelete.length; i++) {
    const rec = toDelete[i];
    if (seen[rec.record_id]) continue;
    seen[rec.record_id] = true;
    try {
      await deleteRecord(ximoToken, tableId, rec.record_id, appToken, false);
      out.deleted++;
      out.matched.push(rec.record_id);
      try {
        await logDeletedRecord(null, 'expenses', rec.record_id, rec, {
          applicant: '會計系統',
          reason: '會計系統刪除'
        });
      } catch (logErr) {
        console.error('acc expense delete log', logErr);
      }
    } catch (e) {
      out.ok = false;
      out.error = (out.error ? out.error + '; ' : '') + (e.message || String(e));
    }
  }
  return out;
}

function accExpenseDupGroupKey(fields) {
  const f = fields || {};
  const ad = accExpenseAmountDayKey(f);
  if (!ad) return '';
  const wi = accFieldText(f['來源工項']) || getLinkIds(f['工項'] || [])[0] || '';
  return ad + '|' + String(wi || '').trim().toLowerCase();
}

function accExpenseKeepScore(fields) {
  const f = fields || {};
  let score = 0;
  // 來源支出ID 優先於付款ID，避免同分時刪掉剛補同步的列
  if (accFieldText(f['來源支出ID'])) score += 6;
  if (accFieldText(f['來源付款ID'])) score += 3;
  if (accFieldText(f['摘要'])) score += 2;
  if (accFieldText(f['對象'])) score += 1;
  if (accFieldText(f['來源工項']) || getLinkIds(f['工項'] || []).length) score += 1;
  return score;
}

/** 找可合併的 ACC 列：同金額同日、尚無來源支出ID，工項／標案相容 */
function findSoftAccExpenseByAmountDay(accList, amount, dateMs, workitemName, projectName, claimedIds) {
  const ad = accExpenseAmountDayKey({ '金額': amount, '日期': dateMs });
  if (!ad) return null;
  const claimed = claimedIds || {};
  const cands = [];
  for (let i = 0; i < (accList || []).length; i++) {
    const rec = accList[i];
    if (!rec || !rec.record_id || claimed[rec.record_id]) continue;
    const ef = rec.fields || {};
    if (accFieldText(ef['來源支出ID'])) continue;
    if (accExpenseAmountDayKey(ef) !== ad) continue;
    const softWi = accFieldText(ef['來源工項']);
    if (workitemName && softWi && !accNamesMatch(softWi, workitemName)) continue;
    const softProj = accFieldText(ef['來源標案']);
    if (projectName && softProj && !accNamesMatch(softProj, projectName)) continue;
    cands.push(rec);
  }
  if (!cands.length) return null;
  if (cands.length === 1) return cands[0];
  if (workitemName) {
    const exact = cands.filter(function(r) {
      return accNamesMatch(accFieldText((r.fields || {})['來源工項']), workitemName);
    });
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return exact[0];
  }
  return cands[0];
}

/**
 * 清理 ACC 支出孤兒／重複：
 * 1) 有來源支出ID 但璽墨已無該列
 * 2) 無來源 ID、摘要空白，且與已有來源 ID 的列同金額+同日
 * 3) 同金額+同日+同工項出現多筆時，保留來源較完整的一筆，刪掉較弱重複列
 */
async function pruneAccOrphanExpenses(ximoToken, opts) {
  opts = opts || {};
  const dryRun = !!opts.dryRun;
  const limit = Math.max(0, parseInt(opts.limit, 10) || 0);
  const out = {
    dryRun: dryRun,
    limit: limit || null,
    missingSourceDeleted: 0,
    blankDupDeleted: 0,
    sameGroupDupDeleted: 0,
    amountDayOrphanDeleted: 0,
    scanned: 0,
    deletedIds: [],
    keptGroups: [],
    remaining: 0,
    errors: []
  };
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_EXPENSES) {
    return { skipped: true, reason: 'acc-env-missing' };
  }

  const accToken = await getAccTenantToken();
  await ensureAccExpenseSourceFields(accToken);
  const ximoExpenses = await loadExpenseRecords(ximoToken);
  const liveExpenseIds = {};
  ximoExpenses.forEach(function(rec) {
    if (rec && rec.record_id) liveExpenseIds[rec.record_id] = true;
  });
  const accExpenses = await getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN);
  out.scanned = accExpenses.length;

  const deleteIds = {};
  async function markDelete(rec, reason) {
    if (!rec || !rec.record_id || deleteIds[rec.record_id]) return false;
    const liveEid = accFieldText((rec.fields || {})['來源支出ID']);
    if (liveEid && liveExpenseIds[liveEid]) {
      // 對應璽墨尚存在的支出：不可刪
      return false;
    }
    if (limit && out.deletedIds.length >= limit) {
      out.remaining++;
      return false;
    }
    deleteIds[rec.record_id] = reason;
    try {
      if (!dryRun) {
        await deleteRecord(accToken, ACC_TABLE_EXPENSES, rec.record_id, ACC_APP_TOKEN, false);
      }
      out.deletedIds.push({ id: rec.record_id, reason: reason });
      if (reason === 'missing-ximo-expense') out.missingSourceDeleted++;
      else if (reason === 'blank-summary-dup') out.blankDupDeleted++;
      else if (reason === 'same-group-dup') out.sameGroupDupDeleted++;
      else if (reason === 'amount-day-orphan-dup') out.amountDayOrphanDeleted++;
      return true;
    } catch (e) {
      out.errors.push({ id: rec.record_id, error: e.message || String(e) });
      return false;
    }
  }

  const sourcedByAmountDay = {};
  const byGroup = {};
  accExpenses.forEach(function(rec) {
    const ef = rec.fields || {};
    const eid = accFieldText(ef['來源支出ID']);
    const pid = accFieldText(ef['來源付款ID']);
    const ad = accExpenseAmountDayKey(ef);
    if ((eid || pid) && ad) {
      if (!sourcedByAmountDay[ad]) sourcedByAmountDay[ad] = [];
      sourcedByAmountDay[ad].push(rec);
    }
    const gk = accExpenseDupGroupKey(ef);
    if (!gk) return;
    if (!byGroup[gk]) byGroup[gk] = [];
    byGroup[gk].push(rec);
  });

  for (let i = 0; i < accExpenses.length; i++) {
    const rec = accExpenses[i];
    const ef = rec.fields || {};
    const eid = accFieldText(ef['來源支出ID']);
    const pid = accFieldText(ef['來源付款ID']);
    const summary = accFieldText(ef['摘要']);
    if (eid && !liveExpenseIds[eid]) {
      await markDelete(rec, 'missing-ximo-expense');
      continue;
    }
    if (!eid && !pid && !summary) {
      const key = accExpenseAmountDayKey(ef);
      if (key && sourcedByAmountDay[key] && sourcedByAmountDay[key].length) {
        await markDelete(rec, 'blank-summary-dup');
      }
    }
  }

  // 同金額+同日+同工項：保留來源較完整的一筆
  const groupKeys = Object.keys(byGroup);
  for (let gi = 0; gi < groupKeys.length; gi++) {
    const gk = groupKeys[gi];
    const group = (byGroup[gk] || []).filter(function(rec) { return !deleteIds[rec.record_id]; });
    if (group.length < 2) continue;
    group.sort(function(a, b) {
      const aLive = liveExpenseIds[accFieldText((a.fields || {})['來源支出ID'])] ? 1 : 0;
      const bLive = liveExpenseIds[accFieldText((b.fields || {})['來源支出ID'])] ? 1 : 0;
      if (bLive !== aLive) return bLive - aLive;
      const sa = accExpenseKeepScore(a.fields || {});
      const sb = accExpenseKeepScore(b.fields || {});
      if (sb !== sa) return sb - sa;
      return String(a.record_id).localeCompare(String(b.record_id));
    });
    const keep = group[0];
    const keepScore = accExpenseKeepScore(keep.fields || {});
    const keepFields = keep.fields || {};
    const keepHasSource = !!(accFieldText(keepFields['來源支出ID']) || accFieldText(keepFields['來源付款ID']));
    const groupHasWorkitem = gk.split('|').length >= 3 && !!gk.split('|').slice(2).join('|');
    let dropped = 0;
    for (let i = 1; i < group.length; i++) {
      const drop = group[i];
      const df = drop.fields || {};
      const dropHasSource = !!(accFieldText(df['來源支出ID']) || accFieldText(df['來源付款ID']));
      const dropScore = accExpenseKeepScore(df);
      // 無工項時只刪「完全沒來源 ID」的弱列，避免誤刪同日同額的不同支出
      if (!groupHasWorkitem) {
        if (!dropHasSource && keepHasSource) {
          await markDelete(drop, 'same-group-dup');
          dropped++;
        }
        continue;
      }
      const safe = (!dropHasSource && keepHasSource)
        || (keepHasSource && dropScore < keepScore)
        || (keepHasSource && dropHasSource
            && accFieldText(keepFields['來源付款ID'])
            && accFieldText(df['來源支出ID'])
            && !accFieldText(df['來源付款ID'])
            && accFieldText(keepFields['來源付款ID']) === accFieldText(df['來源付款ID']));
      const bothSourcedSameLogical = keepHasSource && dropHasSource && dropScore <= keepScore;
      if (safe || bothSourcedSameLogical) {
        await markDelete(drop, 'same-group-dup');
        dropped++;
      }
    }
    if (dropped) {
      out.keptGroups.push({
        key: gk,
        keepId: keep.record_id,
        dropCount: dropped
      });
    }
  }

  // 額外：有活著來源支出ID 的列，清掉同金額同日且無來源支出ID 的舊列（工項鍵不一致時）
  const liveByAmountDay = {};
  for (let i = 0; i < accExpenses.length; i++) {
    const rec = accExpenses[i];
    if (!rec || deleteIds[rec.record_id]) continue;
    const ef = rec.fields || {};
    const eid = accFieldText(ef['來源支出ID']);
    if (!eid || !liveExpenseIds[eid]) continue;
    const ad = accExpenseAmountDayKey(ef);
    if (!ad) continue;
    if (!liveByAmountDay[ad]) liveByAmountDay[ad] = rec;
  }
  for (let i = 0; i < accExpenses.length; i++) {
    const rec = accExpenses[i];
    if (!rec || deleteIds[rec.record_id]) continue;
    const ef = rec.fields || {};
    const eid = accFieldText(ef['來源支出ID']);
    if (eid && liveExpenseIds[eid]) continue;
    const ad = accExpenseAmountDayKey(ef);
    if (!ad || !liveByAmountDay[ad]) continue;
    const liveRec = liveByAmountDay[ad];
    if (liveRec.record_id === rec.record_id) continue;
    const liveProj = accFieldText((liveRec.fields || {})['來源標案']);
    const recProj = accFieldText(ef['來源標案']);
    if (liveProj && recProj && !accNamesMatch(liveProj, recProj)) continue;
    await markDelete(rec, 'amount-day-orphan-dup');
  }

  return out;
}

/**
 * 以璽墨支出為主，對齊 ACC：
 * 1) 先把璽墨缺的補進 ACC
 * 2) 盡量把僅有付款來源／無來源的 ACC 列補上來源支出ID
 * 3) 刪掉沒有對應璽墨支出的 ACC 列（含失效來源、純 ACC 舊資料）
 * 4) 同一來源支出ID 多列時只留一筆
 */
async function backfillAccCompanyFromPayments(ximoToken, opts) {
  opts = opts || {};
  const dryRun = !!opts.dryRun;
  const limit = Math.max(0, parseInt(opts.limit, 10) || 0);
  const out = {
    dryRun: dryRun,
    scannedExpenses: 0,
    scannedPayments: 0,
    scannedXimoProjects: 0,
    expenseUpdated: 0,
    projectUpdated: 0,
    remaining: 0,
    paymentCompanyByProject: {},
    errors: []
  };
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_EXPENSES) {
    return { skipped: true, reason: 'acc-env-missing' };
  }
  const accToken = await getAccTenantToken();
  await ensureAccExpenseSourceFields(accToken);
  try { await ensureAccCatalogFields(accToken); } catch (e) {}

  const paymentCompanyMap = await loadPaymentCompanyMap(ximoToken);
  out.scannedPayments = Object.keys(paymentCompanyMap).length;

  // 標案公司為準（優先於付款單）
  const companyByXimoProjectId = {};
  const companyByProjectName = {};
  try {
    const ximoProjects = await getRecords(ximoToken, tableIdFor('projects'), appTokenForTable('projects'));
    out.scannedXimoProjects = ximoProjects.length;
    ximoProjects.forEach(function(rec) {
      if (!rec || !rec.record_id) return;
      const fields = rec.fields || {};
      const company = normalizeAccCompany(
        accFieldText(fields['公司']) || accFieldText(fields['所屬公司']) || accFieldText(fields['Company'])
      );
      if (!company) return;
      companyByXimoProjectId[rec.record_id] = company;
      const name = accFieldText(fields['標案名稱']);
      if (name) companyByProjectName[String(name).trim().toLowerCase()] = company;
    });
  } catch (e) {
    out.errors.push({ id: 'ximo-projects', error: e.message || String(e) });
  }

  // 付款單公司僅作備援
  const companyVotesByProjectName = {};
  try {
    const frontCfg = paymentsFrontConfig();
    const tableId = await resolvePaymentsTableId(ximoToken, frontCfg.appToken, frontCfg.tableId);
    const rows = tableId ? await getRecords(ximoToken, tableId, frontCfg.appToken) : [];
    out.scannedPayments = rows.length;
    rows.forEach(function(rec) {
      const fields = rec.fields || {};
      const company = paymentCompanyValue(fields);
      if (!company) return;
      if (rec.record_id) paymentCompanyMap[rec.record_id] = company;
      const projName = getLinkText(fields['所屬標案'] || fields['所數標案'] || [])
        || accFieldText(fields['標案名稱']);
      if (projName) {
        const key = String(projName).trim().toLowerCase();
        if (!companyVotesByProjectName[key]) companyVotesByProjectName[key] = {};
        companyVotesByProjectName[key][company] = (companyVotesByProjectName[key][company] || 0) + 1;
      }
    });
  } catch (e) {
    out.errors.push({ id: 'payments', error: e.message || String(e) });
  }

  function topCompany(votes) {
    const keys = Object.keys(votes || {});
    if (!keys.length) return '';
    keys.sort(function(a, b) { return votes[b] - votes[a]; });
    return keys[0];
  }

  const ximoExpenses = await loadExpenseRecords(ximoToken);
  const expensePaymentMap = {};
  ximoExpenses.forEach(function(rec) {
    if (!rec || !rec.record_id) return;
    const pid = expenseLinkedPaymentId(rec.fields || {});
    if (pid) expensePaymentMap[rec.record_id] = pid;
  });

  const accExpenses = await getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN);
  const accProjects = await getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN).catch(function() { return []; });
  const projectCompanyByAccId = {};
  out.scannedExpenses = accExpenses.length;

  // 先用璽墨標案公司寫入 ACC 案件
  for (let i = 0; i < accProjects.length; i++) {
    const proj = accProjects[i];
    if (!proj || !proj.record_id) continue;
    const pf = proj.fields || {};
    const ximoId = accFieldText(pf['來源Ximo標案ID']);
    const name = accFieldText(pf['案名']) || accFieldText(pf['完整名稱']);
    let company = '';
    if (ximoId && companyByXimoProjectId[ximoId]) company = companyByXimoProjectId[ximoId];
    if (!company && name && companyByProjectName[String(name).trim().toLowerCase()]) {
      company = companyByProjectName[String(name).trim().toLowerCase()];
    }
    if (!company && name) company = topCompany(companyVotesByProjectName[String(name).trim().toLowerCase()]);
    if (!company) continue;
    out.paymentCompanyByProject[name || proj.record_id] = company;
    projectCompanyByAccId[proj.record_id] = company;
    const current = normalizeAccCompany(accFieldText(pf['公司']));
    if (current === company) continue;
    try {
      if (!dryRun) {
        await stampAccProjectCompany(accToken, proj, company, { force: true });
      }
      out.projectUpdated++;
    } catch (e) {
      out.errors.push({ id: proj.record_id, error: e.message || String(e) });
    }
  }

  for (let i = 0; i < accExpenses.length; i++) {
    const rec = accExpenses[i];
    const ef = rec.fields || {};
    const current = normalizeAccCompany(accFieldText(ef['公司']));
    const paymentId = accFieldText(ef['來源付款ID']);
    const expenseId = accFieldText(ef['來源支出ID']);
    const sourceProject = accFieldText(ef['來源標案']);
    const projectIds = getLinkIds(ef['所屬案件'] || []);
    let company = '';
    // 優先：所屬 ACC 案件／來源標案對應的標案公司
    if (projectIds[0] && projectCompanyByAccId[projectIds[0]]) company = projectCompanyByAccId[projectIds[0]];
    if (!company && sourceProject && companyByProjectName[String(sourceProject).trim().toLowerCase()]) {
      company = companyByProjectName[String(sourceProject).trim().toLowerCase()];
    }
    // 備援：付款單公司
    if (!company && paymentId && paymentCompanyMap[paymentId]) company = paymentCompanyMap[paymentId];
    if (!company && expenseId && expensePaymentMap[expenseId] && paymentCompanyMap[expensePaymentMap[expenseId]]) {
      company = paymentCompanyMap[expensePaymentMap[expenseId]];
    }
    if (!company && sourceProject) {
      company = topCompany(companyVotesByProjectName[String(sourceProject).trim().toLowerCase()]);
    }
    if (!company) continue;

    if (current === company) continue;
    if (limit && out.expenseUpdated >= limit) {
      out.remaining++;
      continue;
    }
    try {
      if (!dryRun) {
        await updateRecord(accToken, ACC_TABLE_EXPENSES, rec.record_id, { '公司': company }, ACC_APP_TOKEN, false);
      }
      out.expenseUpdated++;
    } catch (e) {
      out.errors.push({ id: rec.record_id, error: e.message || String(e) });
    }
  }

  return out;
}

async function reconcileAccExpensesToXimo(ximoToken, opts) {
  opts = opts || {};
  const dryRun = !!opts.dryRun;
  const limit = Math.max(0, parseInt(opts.limit, 10) || 0);
  const out = {
    dryRun: dryRun,
    limit: limit || null,
    sync: null,
    scanned: 0,
    kept: 0,
    backfilled: 0,
    deleted: 0,
    deletedIds: [],
    remaining: 0,
    errors: []
  };
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_EXPENSES) {
    return { skipped: true, reason: 'acc-env-missing' };
  }

  out.sync = await syncXimoExpensesToAccPortal(ximoToken, {
    dryRun: dryRun,
    limit: dryRun ? 0 : (limit || 80)
  });

  const accToken = await getAccTenantToken();
  await ensureAccExpenseSourceFields(accToken);
  const ximoExpenses = await loadExpenseRecords(ximoToken);
  const liveExpenseIds = {};
  const byPaymentId = {};
  const ximoByAmountDay = {};
  ximoExpenses.forEach(function(rec) {
    if (!rec || !rec.record_id) return;
    liveExpenseIds[rec.record_id] = rec;
    const fields = rec.fields || {};
    const pid = expenseLinkedPaymentId(fields);
    if (pid && !byPaymentId[pid]) byPaymentId[pid] = rec.record_id;
    const amount = expenseAmountNumber(fields);
    const dateMs = accExpenseDateMs(fields) || 0;
    const ad = accExpenseAmountDayKey({ '金額': amount, '日期': dateMs });
    if (!ad) return;
    if (!ximoByAmountDay[ad]) ximoByAmountDay[ad] = [];
    ximoByAmountDay[ad].push(rec);
  });

  const accExpenses = await getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN);
  out.scanned = accExpenses.length;

  const claimedExpenseIds = {};
  const byLiveExpenseAcc = {};
  accExpenses.forEach(function(rec) {
    const eid = accFieldText((rec.fields || {})['來源支出ID']);
    if (eid && liveExpenseIds[eid]) {
      if (!byLiveExpenseAcc[eid]) byLiveExpenseAcc[eid] = [];
      byLiveExpenseAcc[eid].push(rec);
      claimedExpenseIds[eid] = true;
    }
  });

  async function del(rec, reason) {
    if (!rec || !rec.record_id) return false;
    if (limit && out.deleted >= limit) {
      out.remaining++;
      return false;
    }
    try {
      if (!dryRun) {
        await deleteRecord(accToken, ACC_TABLE_EXPENSES, rec.record_id, ACC_APP_TOKEN, false);
      }
      out.deleted++;
      out.deletedIds.push({ id: rec.record_id, reason: reason });
      return true;
    } catch (e) {
      out.errors.push({ id: rec.record_id, error: e.message || String(e) });
      return false;
    }
  }

  // 同一來源支出ID 多列 → 留分數最高
  const dupKeys = Object.keys(byLiveExpenseAcc);
  for (let i = 0; i < dupKeys.length; i++) {
    const eid = dupKeys[i];
    const group = byLiveExpenseAcc[eid] || [];
    if (group.length < 2) continue;
    group.sort(function(a, b) {
      const sa = accExpenseKeepScore(a.fields || {});
      const sb = accExpenseKeepScore(b.fields || {});
      if (sb !== sa) return sb - sa;
      return String(a.record_id).localeCompare(String(b.record_id));
    });
    for (let j = 1; j < group.length; j++) {
      await del(group[j], 'dup-same-expense-id');
    }
  }

  for (let i = 0; i < accExpenses.length; i++) {
    const rec = accExpenses[i];
    if (!rec || !rec.record_id) continue;
    // 已被當重複刪掉的略過（dryRun 時仍在列表，靠 deletedIds 判斷）
    if (out.deletedIds.some(function(d) { return d.id === rec.record_id; })) continue;

    const ef = rec.fields || {};
    const eid = accFieldText(ef['來源支出ID']);
    const pid = accFieldText(ef['來源付款ID']);

    if (eid && liveExpenseIds[eid]) {
      out.kept++;
      continue;
    }

    // 來源支出已不在璽墨
    if (eid && !liveExpenseIds[eid]) {
      await del(rec, 'not-in-ximo');
      continue;
    }

    // 無來源支出ID：嘗試用付款ID / 金額日期掛回璽墨
    let linkExpenseId = '';
    if (pid && byPaymentId[pid] && !claimedExpenseIds[byPaymentId[pid]]) {
      linkExpenseId = byPaymentId[pid];
    }
    if (!linkExpenseId) {
      const ad = accExpenseAmountDayKey(ef);
      const cands = (ad && ximoByAmountDay[ad]) ? ximoByAmountDay[ad] : [];
      const free = cands.filter(function(xr) {
        return xr && xr.record_id && !claimedExpenseIds[xr.record_id];
      });
      let pick = null;
      if (free.length === 1) pick = free[0];
      else if (free.length > 1) {
        const wi = accFieldText(ef['來源工項']);
        const proj = accFieldText(ef['來源標案']);
        const matched = free.filter(function(xr) {
          const xf = xr.fields || {};
          const xwi = getLinkText(xf['所屬工作項目']) || accFieldText(xf['工作項目名稱']);
          const xproj = getLinkText(xf['所屬標案'] || xf['所數標案']) || accFieldText(xf['標案名稱']);
          if (wi && xwi && !accNamesMatch(wi, xwi)) return false;
          if (proj && xproj && !accNamesMatch(proj, xproj)) return false;
          return true;
        });
        pick = matched.length ? matched[0] : null;
      }
      if (pick) linkExpenseId = pick.record_id;
    }

    if (linkExpenseId) {
      if (!dryRun) {
        try {
          const patch = { '來源支出ID': linkExpenseId };
          if (pid) patch['來源付款ID'] = pid;
          await updateRecord(accToken, ACC_TABLE_EXPENSES, rec.record_id, patch, ACC_APP_TOKEN, false);
          out.backfilled++;
          claimedExpenseIds[linkExpenseId] = true;
          out.kept++;
          continue;
        } catch (e) {
          out.errors.push({ id: rec.record_id, error: e.message || String(e) });
        }
      } else {
        out.backfilled++;
        claimedExpenseIds[linkExpenseId] = true;
        out.kept++;
        continue;
      }
    }

    // ACC 獨有列 → 同步新增到璽墨（雙向），不再刪 ACC
    try {
      let ximoProjectId = '';
      let ximoWorkitemId = '';
      const accProjectId = getLinkIds(ef['所屬案件'])[0] || '';
      const accWorkitemId = getLinkIds(ef['工項'])[0] || '';
      if (accProjectId) {
        try {
          const pref = await getRecordById(accToken, ACC_TABLE_PROJECTS, accProjectId, ACC_APP_TOKEN);
          ximoProjectId = accFieldText(((pref && pref.fields) || {})['來源Ximo標案ID']);
        } catch (e) {}
      }
      if (accWorkitemId) {
        try {
          const wref = await getRecordById(accToken, ACC_TABLE_WORKITEMS, accWorkitemId, ACC_APP_TOKEN);
          ximoWorkitemId = accFieldText(((wref && wref.fields) || {})['來源Ximo工項ID']);
        } catch (e) {}
      }
      if (!dryRun) {
        const up = await upsertXimoExpenseFromAcc(ximoToken, {
          accExpenseId: rec.record_id,
          summary: accFieldText(ef['摘要']) || 'ACC 支出',
          amount: expenseAmountNumber(ef),
          date: ef['日期'],
          target: accFieldText(ef['對象']),
          company: normalizeAccCompany(ef['公司']),
          ximoProjectId: ximoProjectId,
          ximoWorkitemId: ximoWorkitemId
        });
        if (up && up.ok && up.ximoExpenseId) {
          try {
            await updateRecord(
              accToken,
              ACC_TABLE_EXPENSES,
              rec.record_id,
              { '來源支出ID': up.ximoExpenseId },
              ACC_APP_TOKEN,
              false
            );
          } catch (e) {}
          claimedExpenseIds[up.ximoExpenseId] = true;
          out.backfilled++;
          out.kept++;
          continue;
        }
        out.errors.push({
          id: rec.record_id,
          error: (up && up.error) || 'upsert-ximo-failed'
        });
      } else {
        out.backfilled++;
        out.kept++;
      }
    } catch (e) {
      out.errors.push({ id: rec.record_id, error: e.message || String(e) });
    }
  }

  return out;
}

async function resolveXimoPaymentLabels(ximoToken, fields) {
  let projectName = getLinkText(fields['所屬標案'] || fields['所數標案'])
    || accFieldText(fields['標案名稱']);
  let workitemName = getLinkText(fields['所屬工作項目'])
    || accFieldText(fields['工作項目名稱']);
  const projIds = getLinkIds(fields['所屬標案'] || fields['所數標案']);
  const wiIds = getLinkIds(fields['所屬工作項目']);
  if (!projectName && projIds[0]) {
    try {
      const rec = await getRecordById(ximoToken, tableIdFor('projects'), projIds[0], appTokenForTable('projects'));
      projectName = accFieldText((rec && rec.fields) ? rec.fields['標案名稱'] : '');
    } catch (e) {}
  }
  if (!workitemName && wiIds[0]) {
    try {
      const rec = await getRecordById(ximoToken, tableIdFor('workitems'), wiIds[0], appTokenForTable('workitems'));
      const wf = (rec && rec.fields) || {};
      workitemName = accFieldText(wf['工作項目名稱'] || wf['名稱'] || wf['工作項目']);
    } catch (e) {}
  }
  return { projectName: projectName || '', workitemName: workitemName || '' };
}

async function ensureAccTableFields(accToken, tableId, specs) {
  if (!tableId || !specs || !specs.length) return;
  const existing = await listBitableFields(accToken, ACC_APP_TOKEN, tableId);
  const names = {};
  (existing || []).forEach(function(f) { names[f.field_name] = true; });
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    if (!spec || !spec.field_name || names[spec.field_name]) continue;
    const created = await fetch(
      BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(ACC_APP_TOKEN)
        + '/tables/' + encodeURIComponent(tableId) + '/fields',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + accToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ field_name: spec.field_name, type: spec.type })
      }
    ).then(function(r) { return r.json(); });
    if (created.code !== 0) {
      throw new Error('新增會計欄位失敗: ' + spec.field_name + ' ' + (created.msg || created.code));
    }
    names[spec.field_name] = true;
  }
}

let _ximoProjectAdjustFieldsReady = false;
async function ensureXimoProjectAdjustFields(ximoToken) {
  if (_ximoProjectAdjustFieldsReady) return;
  const tableId = tableIdFor('projects');
  const appToken = appTokenForTable('projects');
  if (!tableId || !appToken) return;
  try {
    const existing = await listBitableFields(ximoToken, appToken, tableId);
    const names = {};
    (existing || []).forEach(function(f) {
      if (f && f.field_name) names[f.field_name] = true;
    });
    const extras = ['合約擴充金額', '合約追減金額'];
    for (let i = 0; i < extras.length; i++) {
      if (names[extras[i]]) continue;
      const created = await fetch(
        BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(appToken)
          + '/tables/' + encodeURIComponent(tableId) + '/fields',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + ximoToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ field_name: extras[i], type: 2 })
        }
      ).then(function(r) { return r.json(); });
      if (created.code !== 0) {
        console.warn('新增璽墨標案欄位失敗', extras[i], created.msg || created.code);
      }
    }
  } catch (err) {
    console.warn('ensureXimoProjectAdjustFields', err && err.message ? err.message : err);
  }
  _ximoProjectAdjustFieldsReady = true;
}

async function ensureAccCatalogFields(accToken) {
  if (_accCatalogFieldsReady) return;
  await ensureAccTableFields(accToken, ACC_TABLE_PROJECTS, [
    { field_name: '來源Ximo標案ID', type: 1 },
    { field_name: '合約金額', type: 2 },
    { field_name: '合約未稅', type: 2 },
    { field_name: '含稅金額', type: 2 },
    { field_name: '合約擴充金額', type: 2 },
    { field_name: '合約追減金額', type: 2 },
    { field_name: '可用成本', type: 2 },
    { field_name: '公司', type: 1 }
  ]);
  await ensureAccTableFields(accToken, ACC_TABLE_WORKITEMS, [
    { field_name: '來源Ximo工項ID', type: 1 },
    { field_name: '執行進度', type: 2 },
    { field_name: '權重', type: 2 }
  ]);
  _accCatalogFieldsReady = true;
}

let _milestoneFieldsReady = false;
async function ensureMilestoneTableFields(token) {
  if (_milestoneFieldsReady) return;
  const tableId = tableIdFor('milestones');
  const appToken = appTokenForTable('milestones');
  if (!tableId || !appToken) return;
  try {
    const existing = await listBitableFields(token, appToken, tableId);
    const names = {};
    existing.forEach(function(f) {
      if (f && f.field_name) names[f.field_name] = f;
    });
    const specs = [
      { field_name: '可請款工項進度％', type: 1 },
      { field_name: '請款金額', type: 2 },
      { field_name: '實收金額', type: 2 },
      { field_name: '可申請通知時間', type: 1 }
    ];
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      if (names[spec.field_name]) continue;
      const created = await fetch(
        BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(appToken)
          + '/tables/' + encodeURIComponent(tableId) + '/fields',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ field_name: spec.field_name, type: spec.type })
        }
      ).then(function(r) { return r.json(); });
      if (created.code !== 0) {
        console.warn('新增履約欄位失敗', spec.field_name, created.msg || created.code);
        continue;
      }
      names[spec.field_name] = true;
    }
    const statusField = names['狀態'];
    const statusFieldId = statusField && (statusField.field_id || statusField.id);
    if (statusField && statusField.type === 3 && statusFieldId) {
      const wanted = ['未開始', '可申請', '申請中', '已完成'];
      const have = {};
      const options = ((statusField.property && statusField.property.options) || []).slice();
      options.forEach(function(o) {
        if (o && o.name) have[o.name] = true;
      });
      let changed = false;
      wanted.forEach(function(name) {
        if (have[name]) return;
        options.push({ name: name });
        changed = true;
      });
      if (changed) {
        const updated = await fetch(
          BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(appToken)
            + '/tables/' + encodeURIComponent(tableId)
            + '/fields/' + encodeURIComponent(statusFieldId),
          {
            method: 'PUT',
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ field_name: '狀態', type: 3, property: { options: options } })
          }
        ).then(function(r) { return r.json(); });
        if (updated.code !== 0) {
          console.warn('更新履約狀態選項失敗', updated.msg || updated.code);
        }
      }
    }
  } catch (err) {
    console.warn('ensureMilestoneTableFields', err && err.message ? err.message : err);
  }
  _milestoneFieldsReady = true;
}

function parseXimoProjectYear(name, fields) {
  const text = String(name || '');
  const m = text.match(/(\d{2,3})\s*年度?/);
  if (m) return Number(m[1]);
  const start = fields && (fields['合約開始日'] || fields['開始日']);
  if (typeof start === 'number' && start > 0) {
    const ms = start < 1e11 ? start * 1000 : start;
    const y = new Date(ms).getFullYear();
    if (y >= 1911) return y - 1911;
  }
  return new Date().getFullYear() - 1911;
}

function accDateMsFromField(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && raw > 0) return raw < 1e11 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())
      ? new Date(raw.trim() + 'T00:00:00+08:00')
      : new Date(raw);
    if (!isNaN(d.getTime())) return d.getTime();
  }
  return null;
}

function calcXimoWiProgressPct(wf) {
  const f = wf || {};
  function rollup(val) {
    if (val === '' || val == null) return null;
    if (typeof val === 'object') {
      if (val.value != null) return rollup(val.value);
      if (val.text != null) return rollup(val.text);
    }
    const n = typeof val === 'number' ? val : parseFloat(String(val).replace(/[^0-9.-]/g, ''));
    return isNaN(n) ? null : n;
  }
  const taskRaw = rollup(f['任務平均進度']);
  const designRaw = rollup(f['設計平均進度']);
  if (designRaw != null && designRaw > 0) {
    const t = taskRaw != null ? taskRaw : 0;
    return Math.min(100, Math.round((t + designRaw) / 200 * 100));
  }
  if (taskRaw != null) {
    if (taskRaw <= 1) return Math.min(100, Math.round(taskRaw * 100));
    if (taskRaw <= 100) return Math.min(100, Math.round(taskRaw));
    return Math.min(100, Math.round(taskRaw / 100));
  }
  return null;
}

function calcXimoWiProgressFromLinked(wiId, tasks, designs) {
  if (!wiId) return null;
  let taskSum = 0;
  let taskCount = 0;
  let designSum = 0;
  let designCount = 0;
  function progressOf(fields) {
    const f = fields || {};
    const status = String(f['進度狀態'] || '').trim();
    const num = f['進度數值'];
    if (typeof num === 'number' && !isNaN(num)) {
      if (num > 0 && num <= 1) return num * 100;
      return Math.min(100, num);
    }
    if (/完成|已完成|done/i.test(status)) return 100;
    if (/進行|處理中/i.test(status)) return 50;
    if (/未開始|待辦/i.test(status)) return 0;
    return null;
  }
  (tasks || []).forEach(function(t) {
    const ids = getLinkIds((t.fields || {})['所屬工作項目']);
    if (ids.indexOf(wiId) < 0) return;
    const p = progressOf(t.fields);
    if (p == null) return;
    taskSum += p;
    taskCount++;
  });
  (designs || []).forEach(function(d) {
    const ids = getLinkIds((d.fields || {})['所屬工作項目']);
    if (ids.indexOf(wiId) < 0) return;
    const p = progressOf(d.fields);
    if (p == null) return;
    designSum += p;
    designCount++;
  });
  if (!taskCount && !designCount) return null;
  const taskAvg = taskCount ? taskSum / taskCount : null;
  const designAvg = designCount ? designSum / designCount : null;
  if (designCount > 0) {
    const t = taskAvg != null ? taskAvg : 0;
    const d = designAvg != null ? designAvg : 0;
    return Math.min(100, Math.round((t + d) / 2));
  }
  return Math.min(100, Math.round(taskAvg != null ? taskAvg : designAvg));
}

async function findAccProjectRecord(accToken, projectName, ximoProjectId, cachedRows) {
  const rows = cachedRows || await getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN);
  if (ximoProjectId) {
    for (let i = 0; i < rows.length; i++) {
      const f = rows[i].fields || {};
      if (accFieldText(f['來源Ximo標案ID']) === ximoProjectId) return rows[i];
    }
  }
  if (!projectName) return null;
  for (let i = 0; i < rows.length; i++) {
    const f = rows[i].fields || {};
    // 已綁定其他 Ximo 標案 ID 的列，不可再靠案名併案
    const existingSource = accFieldText(f['來源Ximo標案ID']);
    if (existingSource && ximoProjectId && existingSource !== ximoProjectId) continue;
    if (accNamesMatch(projectName, f['案名']) || accNamesMatch(projectName, f['完整名稱'])) {
      return rows[i];
    }
  }
  return null;
}

async function findAccWorkitemRecord(accToken, projectRecordId, workitemName, ximoWorkitemId, cachedRows) {
  const rows = cachedRows || await getRecords(accToken, ACC_TABLE_WORKITEMS, ACC_APP_TOKEN);
  if (ximoWorkitemId) {
    for (let i = 0; i < rows.length; i++) {
      const f = rows[i].fields || {};
      if (accFieldText(f['來源Ximo工項ID']) === ximoWorkitemId) return rows[i];
    }
  }
  if (!workitemName) return null;
  const aliases = accWorkitemAliases(workitemName);
  let fallback = null;
  for (let i = 0; i < rows.length; i++) {
    const f = rows[i].fields || {};
    const wn = accFieldText(f['工作項目']);
    const code = accFieldText(f['代號']);
    const nameHit = aliases.some(function(a) {
      return accNamesMatch(a, wn) || accNamesMatch(a, code) || accNamesMatch(workitemName, wn);
    });
    if (!nameHit) continue;
    const linked = getLinkIds(f['所屬案件']);
    if (projectRecordId && linked.indexOf(projectRecordId) >= 0) return rows[i];
    if (!fallback) fallback = rows[i];
  }
  return projectRecordId ? null : fallback;
}

function parseXimoContractAmount(fields) {
  const f = fields || {};
  const raw = f['合約金額'] != null ? f['合約金額'] : f['含稅金額'];
  const n = Number(raw);
  return !isNaN(n) && n > 0 ? n : 0;
}

function parseXimoTaxedAdjust(fields, name) {
  const n = Number((fields || {})[name]);
  return !isNaN(n) && n > 0 ? n : 0;
}

function taxedToUntaxedAmount(n) {
  return n > 0 ? Math.round(n / 1.05) : 0;
}

function parseXimoContractUntaxed(fields) {
  const f = fields || {};
  const direct = Number(f['合約未稅金額'] != null ? f['合約未稅金額'] : f['合約未稅']);
  if (!isNaN(direct) && direct > 0) return direct;
  const taxed = parseXimoContractAmount(f);
  return taxed > 0 ? Math.round(taxed / 1.05) : 0;
}

function parseXimoAvailableCost(fields, contractUntaxed) {
  const f = fields || {};
  const direct = Number(f['可用成本'] != null ? f['可用成本'] : f['可用成本未稅']);
  if (!isNaN(direct) && direct > 0) return Math.round(direct);
  return contractUntaxed > 0 ? Math.round(contractUntaxed * 0.5) : 0;
}

function accMoneyNumber(raw) {
  const n = Number(raw);
  return !isNaN(n) && n > 0 ? Math.round(n) : 0;
}

async function upsertAccProjectFromXimo(accToken, ximoProject, cachedAccProjects) {
  const fields = (ximoProject && ximoProject.fields) || {};
  const ximoId = ximoProject && ximoProject.record_id;
  const name = accFieldText(fields['標案名稱']);
  if (!ximoId || !name) return { skipped: true, reason: 'missing-project' };
  const existing = await findAccProjectRecord(accToken, name, ximoId, cachedAccProjects);
  const due = accDateMsFromField(fields['合約結束日'] || fields['截止日']);
  const contractTaxed = parseXimoContractAmount(fields);
  const contractUntaxed = parseXimoContractUntaxed(fields);
  const body = {
    '案名': name,
    '完整名稱': name,
    '年度': parseXimoProjectYear(name, fields),
    '來源Ximo標案ID': ximoId
  };
  const projectCompany = normalizeAccCompany(
    accFieldText(fields['公司']) || accFieldText(fields['所屬公司']) || accFieldText(fields['Company'])
  );
  if (projectCompany) body['公司'] = projectCompany;
  if (due) body['到期日'] = due;
  if (contractTaxed > 0) {
    body['合約金額'] = contractTaxed;
    body['含稅金額'] = contractTaxed;
  }
  if (contractUntaxed > 0) body['合約未稅'] = contractUntaxed;
  // PM 填含稅；ACC 匯總一律未稅
  body['合約擴充金額'] = taxedToUntaxedAmount(parseXimoTaxedAdjust(fields, '合約擴充金額'));
  body['合約追減金額'] = taxedToUntaxedAmount(parseXimoTaxedAdjust(fields, '合約追減金額'));
  const availableCost = parseXimoAvailableCost(fields, contractUntaxed);
  if (availableCost > 0) body['可用成本'] = availableCost;
  if (existing && existing.record_id) {
    await updateRecord(accToken, ACC_TABLE_PROJECTS, existing.record_id, body, ACC_APP_TOKEN, false);
    existing.fields = Object.assign({}, existing.fields || {}, body);
    return { updated: true, recordId: existing.record_id, record: existing };
  }
  const created = await createRecord(accToken, ACC_TABLE_PROJECTS, body, ACC_APP_TOKEN, false);
  const rec = (created.data && created.data.record) || { record_id: extractRecordId(created), fields: body };
  if (cachedAccProjects) cachedAccProjects.push(rec);
  return { created: true, recordId: rec.record_id, record: rec };
}

async function upsertAccWorkitemFromXimo(accToken, ximoWorkitem, accProjectId, progressPct, cachedAccWorkitems) {
  const fields = (ximoWorkitem && ximoWorkitem.fields) || {};
  const ximoId = ximoWorkitem && ximoWorkitem.record_id;
  const name = accFieldText(fields['工作項目名稱'] || fields['名稱'] || fields['工作項目']);
  if (!ximoId || !name || !accProjectId) return { skipped: true, reason: 'missing-workitem' };
  const existing = await findAccWorkitemRecord(accToken, accProjectId, name, ximoId, cachedAccWorkitems);
  const cost = Number(fields['可用成本'] || fields['可用成本未稅'] || 0) || 0;
  const body = {
    '工作項目': name,
    '所屬案件': [accProjectId],
    '來源Ximo工項ID': ximoId
  };
  if (cost > 0) body['可用成本'] = cost;
  const weight = Number(fields['權重'] || 0) || 0;
  if (weight > 0) body['權重'] = weight;
  if (progressPct != null && !isNaN(progressPct)) body['執行進度'] = Math.max(0, Math.min(100, Number(progressPct)));
  if (existing && existing.record_id) {
    const ef = existing.fields || {};
    // Keep Acc budget sheet fields (項次/數量/單價…) if already filled.
    await updateRecord(accToken, ACC_TABLE_WORKITEMS, existing.record_id, body, ACC_APP_TOKEN, false);
    existing.fields = Object.assign({}, ef, body);
    return { updated: true, recordId: existing.record_id, record: existing };
  }
  const created = await createRecord(accToken, ACC_TABLE_WORKITEMS, body, ACC_APP_TOKEN, false);
  const rec = (created.data && created.data.record) || { record_id: extractRecordId(created), fields: body };
  if (cachedAccWorkitems) cachedAccWorkitems.push(rec);
  return { created: true, recordId: rec.record_id, record: rec };
}

async function syncXimoCatalogToAcc(ximoToken, opts) {
  opts = opts || {};
  const onlyProjectIds = Array.isArray(opts.onlyProjectIds)
    ? opts.onlyProjectIds.map(function(id) { return String(id || '').trim(); }).filter(Boolean)
    : null;
  const incremental = !!(onlyProjectIds && onlyProjectIds.length);
  const skipPrune = opts.skipPrune != null ? !!opts.skipPrune : incremental;
  const skipExpenseRematch = opts.skipExpenseRematch != null ? !!opts.skipExpenseRematch : incremental;

  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_PROJECTS || !ACC_TABLE_WORKITEMS) {
    return { skipped: true, reason: 'acc-env-missing' };
  }
  const accToken = await getAccTenantToken();
  await ensureXimoProjectAdjustFields(ximoToken);
  await ensureAccCatalogFields(accToken);

  let projects = await getRecords(ximoToken, tableIdFor('projects'), appTokenForTable('projects'));
  let workitems = await getRecords(ximoToken, tableIdFor('workitems'), appTokenForTable('workitems'));
  if (incremental) {
    const idSet = {};
    onlyProjectIds.forEach(function(id) { idSet[id] = 1; });
    projects = projects.filter(function(p) { return idSet[p.record_id]; });
    workitems = workitems.filter(function(wi) {
      const ids = getLinkIds((wi.fields || {})['所屬標案'] || (wi.fields || {})['所數標案']);
      for (let i = 0; i < ids.length; i++) {
        if (idSet[ids[i]]) return true;
      }
      return false;
    });
  }

  // 增量也要撈任務／設計，否則工項執行進度算不出來，ACC 履約會卡在 0%
  let tasks = [];
  let designs = [];
  try { tasks = await getRecords(ximoToken, tableIdFor('tasks'), appTokenForTable('tasks')); } catch (e) {}
  try { designs = await getRecords(ximoToken, tableIdFor('designs'), appTokenForTable('designs')); } catch (e) {}
  if (incremental) {
    const wiIdSet = {};
    workitems.forEach(function(wi) {
      if (wi && wi.record_id) wiIdSet[wi.record_id] = 1;
    });
    tasks = tasks.filter(function(t) {
      const ids = getLinkIds((t.fields || {})['所屬工作項目'] || (t.fields || {})['工作項目']);
      for (let i = 0; i < ids.length; i++) {
        if (wiIdSet[ids[i]]) return true;
      }
      return false;
    });
    designs = designs.filter(function(d) {
      const ids = getLinkIds((d.fields || {})['所屬工作項目'] || (d.fields || {})['工作項目']);
      for (let i = 0; i < ids.length; i++) {
        if (wiIdSet[ids[i]]) return true;
      }
      return false;
    });
  }

  const accProjects = await getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN);
  const accWorkitems = await getRecords(accToken, ACC_TABLE_WORKITEMS, ACC_APP_TOKEN);
  const result = {
    incremental: incremental,
    projectsCreated: 0,
    projectsUpdated: 0,
    workitemsCreated: 0,
    workitemsUpdated: 0,
    workitemsRemoved: 0,
    progressSynced: 0,
    errors: []
  };
  const projectMap = {};

  for (let i = 0; i < projects.length; i++) {
    try {
      const up = await upsertAccProjectFromXimo(accToken, projects[i], accProjects);
      if (up.created) result.projectsCreated++;
      else if (up.updated) result.projectsUpdated++;
      if (up.recordId) projectMap[projects[i].record_id] = up.recordId;
    } catch (err) {
      result.errors.push({
        type: 'project',
        id: projects[i].record_id,
        error: err.message || String(err)
      });
    }
  }

  for (let i = 0; i < workitems.length; i++) {
    const wi = workitems[i];
    const wf = wi.fields || {};
    try {
      const projIds = getLinkIds(wf['所屬標案'] || wf['所數標案']);
      let accProjectId = '';
      for (let p = 0; p < projIds.length; p++) {
        if (projectMap[projIds[p]]) {
          accProjectId = projectMap[projIds[p]];
          break;
        }
      }
      if (!accProjectId && projIds[0]) {
        const ximoProj = projects.find(function(r) { return r.record_id === projIds[0]; });
        const pname = ximoProj
          ? accFieldText((ximoProj.fields || {})['標案名稱'])
          : getLinkText(wf['所屬標案'] || wf['所數標案']);
        const found = await findAccProjectRecord(accToken, pname, projIds[0], accProjects);
        if (found) {
          accProjectId = found.record_id;
          projectMap[projIds[0]] = accProjectId;
        }
      }
      if (!accProjectId) {
        result.errors.push({ type: 'workitem', id: wi.record_id, error: '找不到對應 ACC 案件' });
        continue;
      }
      let progress = calcXimoWiProgressPct(wf);
      if (progress == null) {
        progress = calcXimoWiProgressFromLinked(wi.record_id, tasks, designs);
      }
      const up = await upsertAccWorkitemFromXimo(accToken, wi, accProjectId, progress, accWorkitems);
      if (up.created) result.workitemsCreated++;
      else if (up.updated) result.workitemsUpdated++;
      if (progress != null) result.progressSynced++;
    } catch (err) {
      result.errors.push({
        type: 'workitem',
        id: wi.record_id,
        error: err.message || String(err)
      });
    }
  }

  // 刪除沒有璽墨來源的 ACC 工項（例如舊的「行政管理費」「相關稅捐」拆項）
  if (!skipPrune) {
  try {
    const latestAccWis = await getRecords(accToken, ACC_TABLE_WORKITEMS, ACC_APP_TOKEN);
    const combinedByProject = {};
    latestAccWis.forEach(function(rec) {
      const f = rec.fields || {};
      if (!accFieldText(f['來源Ximo工項ID'])) return;
      const compact = accFieldText(f['工作項目']).replace(/\s+/g, '');
      if (!/配合相關|行政作業費.*稅|稅捐/.test(compact)) return;
      const pid = getLinkIds(f['所屬案件'])[0];
      if (pid) combinedByProject[pid] = rec.record_id;
    });
    let expenses = [];
    try { expenses = await getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN); } catch (e) {}
    for (let i = 0; i < latestAccWis.length; i++) {
      const rec = latestAccWis[i];
      const f = rec.fields || {};
      if (accFieldText(f['來源Ximo工項ID'])) continue;
      const pid = getLinkIds(f['所屬案件'])[0] || '';
      const targetWi = combinedByProject[pid] || '';
      for (let e = 0; e < expenses.length; e++) {
        const ef = expenses[e].fields || {};
        if (getLinkIds(ef['工項']).indexOf(rec.record_id) < 0) continue;
        try {
          await updateRecord(
            accToken,
            ACC_TABLE_EXPENSES,
            expenses[e].record_id,
            targetWi ? { '工項': [targetWi] } : { '工項': [] },
            ACC_APP_TOKEN,
            false
          );
        } catch (err) {}
      }
      try {
        await deleteRecord(accToken, ACC_TABLE_WORKITEMS, rec.record_id, ACC_APP_TOKEN, false);
        result.workitemsRemoved++;
      } catch (err) {
        result.errors.push({
          type: 'workitem-delete',
          id: rec.record_id,
          name: accFieldText(f['工作項目']),
          error: err.message || String(err)
        });
      }
    }
  } catch (pruneErr) {
    result.errors.push({ type: 'prune', error: pruneErr.message || String(pruneErr) });
  }
  }

  if (!skipExpenseRematch) {
  try {
    const rematch = await rematchAccExpensesFromSourceLabels(accToken);
    result.expensesRematched = rematch.updated || 0;
    result.expensesStillUnmatched = rematch.stillUnmatched || 0;
    if (rematch.errors && rematch.errors.length) {
      result.errors = result.errors.concat(rematch.errors);
    }
  } catch (rematchErr) {
    result.errors.push({ type: 'expense-rematch', error: rematchErr.message || String(rematchErr) });
  }
  }

  return result;
}

async function listMissingXimoProjectIds(ximoToken) {
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_PROJECTS) return [];
  const accToken = await getAccTenantToken();
  const [projects, accProjects] = await Promise.all([
    getRecords(ximoToken, tableIdFor('projects'), appTokenForTable('projects')),
    getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN)
  ]);
  const missing = [];
  for (let i = 0; i < projects.length; i++) {
    const project = projects[i];
    const name = accFieldText((project.fields || {})['標案名稱']);
    if (!project.record_id || !name) continue;
    const existing = await findAccProjectRecord(accToken, name, project.record_id, accProjects);
    if (!existing) missing.push(project.record_id);
  }
  return missing;
}

function idSet(list) {
  const set = {};
  (list || []).forEach(function(id) {
    const key = String(id || '').trim();
    if (key) set[key] = true;
  });
  return set;
}

async function detachAccExpensesFromCatalog(accToken, projectIds, workitemIds) {
  const out = { expensesUnlinked: 0, errors: [] };
  const projectDrop = idSet(projectIds);
  const workitemDrop = idSet(workitemIds);
  if (!Object.keys(projectDrop).length && !Object.keys(workitemDrop).length) return out;
  let expenses = [];
  try {
    expenses = await getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN);
  } catch (err) {
    out.errors.push({ type: 'expense-list', error: err.message || String(err) });
    return out;
  }
  for (let i = 0; i < expenses.length; i++) {
    const rec = expenses[i];
    const f = rec.fields || {};
    const projects = getLinkIds(f['所屬案件']);
    const workitems = getLinkIds(f['工項']);
    const nextProjects = projects.filter(function(id) { return !projectDrop[id]; });
    const nextWorkitems = workitems.filter(function(id) { return !workitemDrop[id]; });
    if (nextProjects.length === projects.length && nextWorkitems.length === workitems.length) continue;
    const patch = {};
    if (nextProjects.length !== projects.length) patch['所屬案件'] = nextProjects;
    if (nextWorkitems.length !== workitems.length) patch['工項'] = nextWorkitems;
    try {
      await updateRecord(accToken, ACC_TABLE_EXPENSES, rec.record_id, patch, ACC_APP_TOKEN, false);
      out.expensesUnlinked++;
    } catch (err) {
      out.errors.push({ type: 'expense-unlink', id: rec.record_id, error: err.message || String(err) });
    }
  }
  return out;
}

async function deleteAccCatalogMissingFromXimo(accToken, accProjects, accWorkitems, deadProjectSources, deadWorkitemSources, dryRun) {
  const projectDrop = {};
  const projects = [];
  (accProjects || []).forEach(function(rec) {
    const source = accFieldText((rec.fields || {})['來源Ximo標案ID']);
    if (!source || !deadProjectSources[source]) return;
    projectDrop[rec.record_id] = true;
    projects.push({
      id: rec.record_id,
      name: accFieldText((rec.fields || {})['案名'] || (rec.fields || {})['完整名稱']),
      sourceId: source
    });
  });
  const workitemIds = [];
  const workitems = [];
  (accWorkitems || []).forEach(function(rec) {
    const f = rec.fields || {};
    const source = accFieldText(f['來源Ximo工項ID']);
    const parent = getLinkIds(f['所屬案件'])[0] || '';
    if (!((source && deadWorkitemSources[source]) || projectDrop[parent])) return;
    workitemIds.push(rec.record_id);
    workitems.push({
      id: rec.record_id,
      name: accFieldText(f['工作項目']),
      sourceId: source
    });
  });
  const projectIds = Object.keys(projectDrop);
  const out = {
    dryRun: !!dryRun,
    projectsRemoved: 0,
    workitemsRemoved: 0,
    expensesUnlinked: 0,
    projects: projects,
    workitems: workitems,
    errors: []
  };
  if (!projectIds.length && !workitemIds.length) return out;
  if (dryRun) {
    out.projectsRemoved = projectIds.length;
    out.workitemsRemoved = workitemIds.length;
    return out;
  }
  const detached = await detachAccExpensesFromCatalog(accToken, projectIds, workitemIds);
  out.expensesUnlinked = detached.expensesUnlinked;
  out.errors = out.errors.concat(detached.errors);
  for (let i = 0; i < workitemIds.length; i++) {
    try {
      await deleteRecord(accToken, ACC_TABLE_WORKITEMS, workitemIds[i], ACC_APP_TOKEN, false);
      out.workitemsRemoved++;
    } catch (err) {
      out.errors.push({ type: 'workitem-delete', id: workitemIds[i], error: err.message || String(err) });
    }
  }
  for (let i = 0; i < projectIds.length; i++) {
    try {
      await deleteRecord(accToken, ACC_TABLE_PROJECTS, projectIds[i], ACC_APP_TOKEN, false);
      out.projectsRemoved++;
    } catch (err) {
      out.errors.push({ type: 'project-delete', id: projectIds[i], error: err.message || String(err) });
    }
  }
  return out;
}

async function removeAccCatalogDeletedFromXimo(ximoToken, opts) {
  opts = opts || {};
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_PROJECTS || !ACC_TABLE_WORKITEMS) {
    return { skipped: true, reason: 'acc-env-missing', projectsRemoved: 0, workitemsRemoved: 0 };
  }
  const [projects, workitems] = await Promise.all([
    getRecords(ximoToken, tableIdFor('projects'), appTokenForTable('projects')),
    getRecords(ximoToken, tableIdFor('workitems'), appTokenForTable('workitems'))
  ]);
  if (!projects.length) {
    return { skipped: true, reason: 'empty-ximo-projects', projectsRemoved: 0, workitemsRemoved: 0 };
  }
  const liveProjects = {};
  projects.forEach(function(rec) {
    if (rec && rec.record_id) liveProjects[rec.record_id] = true;
  });
  const liveWorkitems = {};
  workitems.forEach(function(rec) {
    if (rec && rec.record_id) liveWorkitems[rec.record_id] = true;
  });
  const accToken = await getAccTenantToken();
  const [accProjects, accWorkitems] = await Promise.all([
    getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN),
    getRecords(accToken, ACC_TABLE_WORKITEMS, ACC_APP_TOKEN)
  ]);
  const deadProjectSources = {};
  accProjects.forEach(function(rec) {
    const source = accFieldText((rec.fields || {})['來源Ximo標案ID']);
    if (source && !liveProjects[source]) deadProjectSources[source] = true;
  });
  const deadWorkitemSources = {};
  if (workitems.length) {
    accWorkitems.forEach(function(rec) {
      const source = accFieldText((rec.fields || {})['來源Ximo工項ID']);
      if (source && !liveWorkitems[source]) deadWorkitemSources[source] = true;
    });
  }
  return deleteAccCatalogMissingFromXimo(
    accToken,
    accProjects,
    accWorkitems,
    deadProjectSources,
    deadWorkitemSources,
    !!opts.dryRun
  );
}

async function removeAccCatalogByDeletedSourceIds(deadProjectSources, deadWorkitemSources) {
  if (!Object.keys(deadProjectSources).length && !Object.keys(deadWorkitemSources).length) {
    return { projectsRemoved: 0, workitemsRemoved: 0, projects: [], workitems: [] };
  }
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_PROJECTS || !ACC_TABLE_WORKITEMS) {
    return { skipped: true, reason: 'acc-env-missing', projectsRemoved: 0, workitemsRemoved: 0 };
  }
  const accToken = await getAccTenantToken();
  const [accProjects, accWorkitems] = await Promise.all([
    getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN),
    getRecords(accToken, ACC_TABLE_WORKITEMS, ACC_APP_TOKEN)
  ]);
  return deleteAccCatalogMissingFromXimo(accToken, accProjects, accWorkitems, deadProjectSources, deadWorkitemSources, false);
}

function findAccProjectForContractRefresh(ximoProject, accProjects) {
  const fields = (ximoProject && ximoProject.fields) || {};
  const ximoId = ximoProject && ximoProject.record_id;
  const name = accFieldText(fields['標案名稱']);
  if (ximoId) {
    for (let i = 0; i < accProjects.length; i++) {
      const source = accFieldText((accProjects[i].fields || {})['來源Ximo標案ID']);
      if (source && source === ximoId) return accProjects[i];
    }
  }
  if (!name) return null;
  const hits = [];
  for (let i = 0; i < accProjects.length; i++) {
    const f = accProjects[i].fields || {};
    const accName = accFieldText(f['案名']) || accFieldText(f['完整名稱']);
    if (accName && accName === name) hits.push(accProjects[i]);
  }
  return hits.length === 1 ? hits[0] : null;
}

async function refreshAccContractsFromXimo(ximoToken, opts) {
  opts = opts || {};
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_PROJECTS) {
    return { skipped: true, reason: 'acc-env-missing', updated: 0 };
  }
  await ensureXimoProjectAdjustFields(ximoToken);
  const [projects, accToken] = await Promise.all([
    getRecords(ximoToken, tableIdFor('projects'), appTokenForTable('projects')),
    getAccTenantToken()
  ]);
  await ensureAccCatalogFields(accToken);
  const accProjects = await getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN);
  const out = { dryRun: !!opts.dryRun, updated: 0, unchanged: 0, skipped: 0, changes: [], errors: [] };
  for (let i = 0; i < projects.length; i++) {
    const project = projects[i];
    const fields = project.fields || {};
    const name = accFieldText(fields['標案名稱']);
    if (!name) {
      out.skipped++;
      continue;
    }
    const acc = findAccProjectForContractRefresh(project, accProjects);
    if (!acc) {
      out.skipped++;
      continue;
    }
    const taxed = parseXimoContractAmount(fields);
    const untaxed = parseXimoContractUntaxed(fields);
    const available = parseXimoAvailableCost(fields, untaxed);
    const af = acc.fields || {};
    const body = {};
    if (taxed > 0 && accMoneyNumber(af['合約金額']) !== taxed) body['合約金額'] = taxed;
    if (taxed > 0 && accMoneyNumber(af['含稅金額']) !== taxed) body['含稅金額'] = taxed;
    if (untaxed > 0 && accMoneyNumber(af['合約未稅']) !== untaxed) body['合約未稅'] = untaxed;
    if (available > 0 && accMoneyNumber(af['可用成本']) !== available) body['可用成本'] = available;
    const expandUntax = taxedToUntaxedAmount(parseXimoTaxedAdjust(fields, '合約擴充金額'));
    const reduceUntax = taxedToUntaxedAmount(parseXimoTaxedAdjust(fields, '合約追減金額'));
    if (accMoneyNumber(af['合約擴充金額']) !== expandUntax) body['合約擴充金額'] = expandUntax;
    if (accMoneyNumber(af['合約追減金額']) !== reduceUntax) body['合約追減金額'] = reduceUntax;
    if (!Object.keys(body).length) {
      out.unchanged++;
      continue;
    }
    const change = {
      name: name,
      fromUntaxed: accMoneyNumber(af['合約未稅']),
      toUntaxed: untaxed,
      fromAvailable: accMoneyNumber(af['可用成本']),
      toAvailable: available
    };
    out.changes.push(change);
    if (opts.dryRun) {
      out.updated++;
      continue;
    }
    try {
      await updateRecord(accToken, ACC_TABLE_PROJECTS, acc.record_id, body, ACC_APP_TOKEN, false);
      acc.fields = Object.assign({}, af, body);
      out.updated++;
    } catch (err) {
      out.errors.push({ name: name, error: err.message || String(err) });
    }
  }
  return out;
}

async function syncMissingXimoProjectsToAcc(ximoToken, opts) {
  opts = opts || {};
  const removed = await removeAccCatalogDeletedFromXimo(ximoToken, { dryRun: !!opts.dryRun });
  const contracts = await refreshAccContractsFromXimo(ximoToken, { dryRun: !!opts.dryRun });
  const missing = await listMissingXimoProjectIds(ximoToken);
  if (opts.dryRun) return { ok: true, dryRun: true, missing: missing.length, removed: removed, contracts: contracts };
  if (!missing.length) return { ok: true, missing: 0, removed: removed, contracts: contracts };
  const sync = await syncXimoCatalogToAcc(ximoToken, {
    onlyProjectIds: missing,
    skipPrune: true,
    skipExpenseRematch: true
  });
  return { ok: true, missing: missing.length, removed: removed, contracts: contracts, sync: sync };
}

function ximoBitableTokenSet() {
  const set = {};
  const operational = getOperationalBitableConfig();
  const backend = getBackendBitableConfig();
  if (operational && operational.appToken) set[operational.appToken] = true;
  if (APP_TOKEN) set[APP_TOKEN] = true;
  if (backend && backend.appToken) set[backend.appToken] = true;
  return set;
}

async function projectIdsFromBitableChange(ximoToken, event) {
  const tableId = String((event && event.table_id) || '').trim();
  const projectTable = tableIdFor('projects');
  const workitemTable = tableIdFor('workitems');
  const actions = Array.isArray(event && event.action_list) ? event.action_list : [];
  const recordIds = [];
  actions.forEach(function(item) {
    if (!item || !item.record_id) return;
    if (item.action === 'record_added' || item.action === 'record_edited') recordIds.push(item.record_id);
  });
  if (!recordIds.length) return [];
  if (tableId === projectTable) return recordIds;
  if (tableId !== workitemTable) return [];
  const appToken = appTokenForTable('workitems');
  const projectIds = {};
  for (let i = 0; i < recordIds.length; i++) {
    try {
      const rec = await getRecordById(ximoToken, workitemTable, recordIds[i], appToken);
      const links = getLinkIds((rec && rec.fields && (rec.fields['所屬標案'] || rec.fields['所數標案'])) || []);
      links.forEach(function(id) { if (id) projectIds[id] = true; });
    } catch (err) {}
  }
  return Object.keys(projectIds);
}

function deletedSourceIdsFromBitableChange(event) {
  const tableId = String((event && event.table_id) || '').trim();
  const actions = Array.isArray(event && event.action_list) ? event.action_list : [];
  const projects = {};
  const workitems = {};
  actions.forEach(function(item) {
    if (!item || item.action !== 'record_deleted' || !item.record_id) return;
    if (tableId === tableIdFor('projects')) projects[item.record_id] = true;
    else if (tableId === tableIdFor('workitems')) workitems[item.record_id] = true;
  });
  return { projects: projects, workitems: workitems };
}

async function confirmXimoRecordsGone(token, tableKey, idMap) {
  const gone = {};
  const ids = Object.keys(idMap || {});
  const tableId = tableIdFor(tableKey);
  const appToken = appTokenForTable(tableKey);
  for (let i = 0; i < ids.length; i++) {
    try {
      const rec = await getRecordById(token, tableId, ids[i], appToken);
      if (rec && rec.record_id) continue;
      gone[ids[i]] = true;
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (/not found|NotFound|1254043|RecordId/i.test(msg)) gone[ids[i]] = true;
    }
  }
  return gone;
}

async function syncAccFromBitableEvent(body) {
  const event = (body && body.event) || {};
  const fileToken = String(event.file_token || '').trim();
  const known = ximoBitableTokenSet();
  if (fileToken && !known[fileToken]) return { ignored: true, reason: 'other-base' };
  const token = await getToken();
  const deleted = deletedSourceIdsFromBitableChange(event);
  const goneProjects = await confirmXimoRecordsGone(token, 'projects', deleted.projects);
  const goneWorkitems = await confirmXimoRecordsGone(token, 'workitems', deleted.workitems);
  let removed = null;
  if (Object.keys(goneProjects).length || Object.keys(goneWorkitems).length) {
    removed = await removeAccCatalogByDeletedSourceIds(goneProjects, goneWorkitems);
  }
  const projectIds = await projectIdsFromBitableChange(token, event);
  if (!projectIds.length) {
    if (removed) return { ok: true, removed: removed };
    return { ignored: true, reason: 'no-project' };
  }
  const sync = await syncXimoCatalogToAcc(token, {
    onlyProjectIds: projectIds,
    skipPrune: true,
    skipExpenseRematch: true
  });
  return { ok: true, projectIds: projectIds, removed: removed, sync: sync };
}

function accWorkitemAliases(name) {
  const n = String(name || '').replace(/\s+/g, '');
  const aliases = [n];
  if (/行政管理費|相關稅捐|相關稅收|行政作業費|稅捐/.test(n)) {
    aliases.push('配合相關四行政作業費、稅捐');
    aliases.push('配合相關四行政作業費稅捐');
  }
  if (/配合相關.*行政|行政作業費.*稅/.test(n)) {
    aliases.push('行政管理費');
    aliases.push('相關稅捐');
    aliases.push('相關稅收');
  }
  if (/雜項/.test(n)) aliases.push('雜項費用');
  return aliases.filter(Boolean);
}

/**
 * 依 Ximo 支出「所屬標案」重掛 ACC 支出到正確案件。
 * 用於 114／115 併案拆開後，把已同步支出從錯誤案件改掛到正確年度。
 */
async function relinkAccExpensesByXimoProjectIds(ximoToken, opts) {
  opts = opts || {};
  const projectIds = (opts.projectIds || []).map(function(id) { return String(id || '').trim(); }).filter(Boolean);
  const createMissing = opts.createMissing !== false;
  const out = {
    projectIds: projectIds,
    ximoMatched: 0,
    relinked: 0,
    created: 0,
    unchanged: 0,
    missingAccProject: [],
    errors: []
  };
  if (!projectIds.length) return out;
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_EXPENSES) {
    return Object.assign(out, { skipped: true, reason: 'acc-env-missing' });
  }

  const want = {};
  projectIds.forEach(function(id) { want[id] = true; });
  const accToken = await getAccTenantToken();
  await ensureAccExpenseSourceFields(accToken);
  try { await ensureAccCatalogFields(accToken); } catch (e) {}

  const [ximoExpenses, accProjects, accExpenses, accWorkitems] = await Promise.all([
    loadExpenseRecords(ximoToken),
    getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN),
    getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN),
    getRecords(accToken, ACC_TABLE_WORKITEMS, ACC_APP_TOKEN).catch(function() { return []; })
  ]);

  const accProjectByXimoId = {};
  accProjects.forEach(function(p) {
    const xid = accFieldText((p.fields || {})['來源Ximo標案ID']);
    if (xid) accProjectByXimoId[xid] = p;
  });
  const accExpenseByXimoExpenseId = {};
  accExpenses.forEach(function(e) {
    const xid = accFieldText((e.fields || {})['來源支出ID']);
    if (xid) accExpenseByXimoExpenseId[xid] = e;
  });
  const accWorkitemByXimoId = {};
  (accWorkitems || []).forEach(function(w) {
    const xid = accFieldText((w.fields || {})['來源Ximo工項ID']);
    if (xid) accWorkitemByXimoId[xid] = w;
  });

  for (let i = 0; i < projectIds.length; i++) {
    if (!accProjectByXimoId[projectIds[i]]) out.missingAccProject.push(projectIds[i]);
  }

  for (let i = 0; i < ximoExpenses.length; i++) {
    const rec = ximoExpenses[i];
    const fields = rec.fields || {};
    const ximoExpenseId = rec.record_id;
    const ximoProjectId = getLinkIds(fields['所屬標案'] || fields['所數標案'])[0] || '';
    if (!ximoExpenseId || !want[ximoProjectId]) continue;
    out.ximoMatched++;
    const accProject = accProjectByXimoId[ximoProjectId];
    if (!accProject) continue;
    const ximoWorkitemId = getLinkIds(fields['所屬工作項目'])[0] || '';
    const accWorkitem = ximoWorkitemId ? accWorkitemByXimoId[ximoWorkitemId] : null;
    const hit = accExpenseByXimoExpenseId[ximoExpenseId];
    if (hit) {
      const currentPid = getLinkIds((hit.fields || {})['所屬案件'])[0] || '';
      const currentWid = getLinkIds((hit.fields || {})['工項'])[0] || '';
      const nextPid = accProject.record_id;
      const nextWid = accWorkitem ? accWorkitem.record_id : currentWid;
      if (currentPid === nextPid && (!accWorkitem || currentWid === nextWid)) {
        out.unchanged++;
        continue;
      }
      try {
        const body = { '所屬案件': [nextPid] };
        if (accWorkitem) body['工項'] = [nextWid];
        await updateRecord(accToken, ACC_TABLE_EXPENSES, hit.record_id, body, ACC_APP_TOKEN, false);
        out.relinked++;
      } catch (err) {
        out.errors.push({ expenseId: ximoExpenseId, error: err.message || String(err) });
      }
      continue;
    }
    if (!createMissing) continue;
    try {
      const up = await upsertAccExpenseFromXimoRecord(ximoToken, rec, {});
      if (up && up.ok && up.created) out.created++;
      else if (up && up.ok) out.relinked++;
      else out.errors.push({ expenseId: ximoExpenseId, error: (up && up.error) || 'upsert-failed' });
    } catch (err) {
      out.errors.push({ expenseId: ximoExpenseId, error: err.message || String(err) });
    }
  }
  return out;
}

async function rematchAccExpensesFromSourceLabels(accToken) {
  const token = accToken || await getAccTenantToken();
  await ensureAccExpenseSourceFields(token);
  const [expenses, projects, workitems] = await Promise.all([
    getRecords(token, ACC_TABLE_EXPENSES, ACC_APP_TOKEN),
    getRecords(token, ACC_TABLE_PROJECTS, ACC_APP_TOKEN),
    getRecords(token, ACC_TABLE_WORKITEMS, ACC_APP_TOKEN)
  ]);
  const validProject = {};
  const validWorkitem = {};
  projects.forEach(function(p) { validProject[p.record_id] = true; });
  workitems.forEach(function(w) { validWorkitem[w.record_id] = true; });

  const workitemsByProject = {};
  workitems.forEach(function(w) {
    const f = w.fields || {};
    if (!accFieldText(f['工作項目'])) return;
    const pid = getLinkIds(f['所屬案件'])[0] || '';
    if (!pid) return;
    if (!workitemsByProject[pid]) workitemsByProject[pid] = [];
    workitemsByProject[pid].push(w);
  });

  const out = { checked: expenses.length, updated: 0, stillUnmatched: 0, errors: [] };

  for (let i = 0; i < expenses.length; i++) {
    const rec = expenses[i];
    const f = rec.fields || {};
    let projectId = getLinkIds(f['所屬案件'])[0] || '';
    let workitemId = getLinkIds(f['工項'])[0] || '';
    if (projectId && !validProject[projectId]) projectId = '';
    if (workitemId && !validWorkitem[workitemId]) workitemId = '';

    const sourceProject = accFieldText(f['來源標案']);
    const sourceWorkitem = accFieldText(f['來源工項']);
    if (projectId && workitemId && validProject[projectId] && validWorkitem[workitemId]) continue;

    let nextProjectId = projectId;
    let nextWorkitemId = workitemId;

    if (!nextProjectId && sourceProject) {
      const found = await findAccProjectRecord(token, sourceProject, '', projects);
      if (found) nextProjectId = found.record_id;
    }

    if (nextProjectId && !nextWorkitemId && sourceWorkitem) {
      const candidates = workitemsByProject[nextProjectId] || [];
      let hit = null;
      const aliases = accWorkitemAliases(sourceWorkitem);
      for (let a = 0; a < aliases.length && !hit; a++) {
        for (let c = 0; c < candidates.length; c++) {
          const wn = accFieldText((candidates[c].fields || {})['工作項目']);
          if (accNamesMatch(aliases[a], wn) || accNamesMatch(sourceWorkitem, wn)) {
            hit = candidates[c];
            break;
          }
        }
      }
      if (!hit) {
        hit = await findAccWorkitemRecord(token, nextProjectId, sourceWorkitem, '', workitems);
      }
      if (hit) nextWorkitemId = hit.record_id;
    }

    if (!nextProjectId && nextWorkitemId) {
      const wi = workitems.find(function(w) { return w.record_id === nextWorkitemId; });
      const pid = wi ? (getLinkIds((wi.fields || {})['所屬案件'])[0] || '') : '';
      if (pid) nextProjectId = pid;
    }

    if (nextProjectId !== projectId || nextWorkitemId !== workitemId) {
      try {
        const body = {};
        if (nextProjectId) body['所屬案件'] = [nextProjectId];
        if (nextWorkitemId) body['工項'] = [nextWorkitemId];
        if (!Object.keys(body).length) {
          out.stillUnmatched++;
          continue;
        }
        await updateRecord(token, ACC_TABLE_EXPENSES, rec.record_id, body, ACC_APP_TOKEN, false);
        out.updated++;
        projectId = nextProjectId;
        workitemId = nextWorkitemId;
      } catch (err) {
        out.errors.push({
          id: rec.record_id,
          error: err.message || String(err),
          sourceProject: sourceProject,
          sourceWorkitem: sourceWorkitem
        });
      }
    }

    if (!projectId || !workitemId) out.stillUnmatched++;
  }

  return out;
}

async function syncSettledPaymentToAccPortal(ximoToken, paymentRec) {
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_EXPENSES) {
    return { skipped: true, reason: 'acc-env-missing' };
  }
  const rec = paymentRec || {};
  const fields = rec.fields || {};
  const paymentId = rec.record_id;
  if (!paymentId) return { skipped: true, reason: 'no-payment-id' };

  const accToken = await getAccTenantToken();
  await ensureAccExpenseSourceFields(accToken);

  const company = paymentCompanyValue(fields);
  const metaFields = buildAccPaymentMetaFields(fields, paymentId);
  const existing = await getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN);
  for (let i = 0; i < existing.length; i++) {
    const ef = existing[i].fields || {};
    if (accFieldText(ef['來源付款ID']) === paymentId) {
      // 已同步：補公司／審批／附件說明
      const patch = Object.assign({}, metaFields);
      if (company) patch['公司'] = company;
      try {
        await updateRecord(accToken, ACC_TABLE_EXPENSES, existing[i].record_id, patch, ACC_APP_TOKEN, false);
      } catch (e) {}
      return { skipped: true, reason: 'already-synced', recordId: existing[i].record_id, company: company, metaUpdated: true };
    }
  }

  const labels = await resolveXimoPaymentLabels(ximoToken, fields);
  try {
    await ensureAccCatalogFields(accToken);
  } catch (e) {}
  const accProjects = await getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN).catch(function() { return []; });
  const accWorkitems = await getRecords(accToken, ACC_TABLE_WORKITEMS, ACC_APP_TOKEN).catch(function() { return []; });
  let accProject = await findAccProjectRecord(accToken, labels.projectName, '', accProjects);
  let accWorkitem = await findAccWorkitemRecord(
    accToken,
    accProject ? accProject.record_id : '',
    labels.workitemName,
    '',
    accWorkitems
  );

  const payee = accFieldText(fields['支付對象']);
  const reason = accFieldText(fields['事由']) || accFieldText(fields['支出細項']);
  const summary = payee && reason ? (payee + '｜' + reason) : (payee || reason || '付款申請');
  const amount = paymentAmountNumber(fields);
  const dateMs = accPaymentDateMs(fields);
  const out = Object.assign({
    '摘要': summary,
    '金額': amount,
    '對象': payee,
    '日期': dateMs,
    '來源標案': labels.projectName,
    '來源工項': labels.workitemName
  }, metaFields);
  if (company) out['公司'] = company;
  if (accProject) out['所屬案件'] = [accProject.record_id];
  if (accWorkitem) out['工項'] = [accWorkitem.record_id];
  if (accProject && company) {
    try { await stampAccProjectCompany(accToken, accProject, company); } catch (e) {}
  }

  // 若 ACC 已有同金額同日、無來源 ID 的空白摘要列，直接覆寫合併，避免重複數字
  const softKey = accExpenseAmountDayKey({ '金額': amount, '日期': dateMs });
  if (softKey) {
    for (let i = 0; i < existing.length; i++) {
      const soft = existing[i];
      const ef = soft.fields || {};
      if (accFieldText(ef['來源支出ID']) || accFieldText(ef['來源付款ID'])) continue;
      if (accExpenseAmountDayKey(ef) !== softKey) continue;
      const softProj = accFieldText(ef['來源標案']);
      if (softProj && labels.projectName && !accNamesMatch(softProj, labels.projectName)) continue;
      await updateRecord(accToken, ACC_TABLE_EXPENSES, soft.record_id, out, ACC_APP_TOKEN, false);
      return {
        ok: true,
        merged: true,
        recordId: soft.record_id,
        linkedProject: !!(accProject),
        linkedWorkitem: !!(accWorkitem),
        sourceProject: labels.projectName
      };
    }
  }

  const created = await createRecord(accToken, ACC_TABLE_EXPENSES, out, ACC_APP_TOKEN, false);
  return {
    ok: true,
    recordId: extractRecordId(created),
    linkedProject: !!(accProject),
    linkedWorkitem: !!(accWorkitem),
    sourceProject: labels.projectName
  };
}

/**
 * 把璽墨付款審批（含審批編號、附件說明）補進／更新 ACC 支出列。
 * - 已有「來源付款ID」列：一律更新審批／附件說明
 * - 尚未入帳：僅「已核銷」才新建（避免審批中金額灌進匯總）
 */
async function syncPaymentsMetaToAccPortal(ximoToken, opts) {
  opts = opts || {};
  const dryRun = !!opts.dryRun;
  const limit = Math.max(0, parseInt(opts.limit, 10) || 0);
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_EXPENSES) {
    return { skipped: true, reason: 'acc-env-missing' };
  }
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(ximoToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) return { skipped: true, reason: 'payments-table-missing' };
  const rows = await getRecords(ximoToken, tableId, frontCfg.appToken);
  const accToken = await getAccTenantToken();
  await ensureAccExpenseSourceFields(accToken);
  const accExpenses = await getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN);
  const accByPaymentId = {};
  for (let i = 0; i < accExpenses.length; i++) {
    const pid = accFieldText((accExpenses[i].fields || {})['來源付款ID']);
    if (pid) accByPaymentId[pid] = accExpenses[i];
  }
  const out = { total: rows.length, updated: 0, created: 0, skipped: 0, errors: [] };
  let touched = 0;
  for (let i = 0; i < rows.length; i++) {
    if (limit && touched >= limit) break;
    const rec = rows[i];
    const paymentId = rec.record_id;
    if (!paymentId) { out.skipped++; continue; }
    const fields = rec.fields || {};
    const status = paymentStatusForAcc(fields);
    const existing = accByPaymentId[paymentId];
    if (existing) {
      if (dryRun) { out.skipped++; touched++; continue; }
      try {
        const patch = buildAccPaymentMetaFields(fields, paymentId);
        const company = paymentCompanyValue(fields);
        if (company) patch['公司'] = company;
        await updateRecord(accToken, ACC_TABLE_EXPENSES, existing.record_id, patch, ACC_APP_TOKEN, false);
        out.updated++;
        touched++;
      } catch (err) {
        out.errors.push({ recordId: paymentId, error: err.message || String(err) });
      }
      continue;
    }
    if (status !== '已核銷') {
      out.skipped++;
      continue;
    }
    if (dryRun) { out.skipped++; touched++; continue; }
    try {
      const result = await syncSettledPaymentToAccPortal(ximoToken, rec);
      if (result && result.ok) out.created++;
      else out.skipped++;
      touched++;
    } catch (err) {
      out.errors.push({ recordId: paymentId, error: err.message || String(err) });
    }
  }
  return out;
}

/**
 * 把 ximo 支出明細（含非付款申請手動建的）補進 ACC 會計支出表。
 * 去重：來源支出ID → 來源付款ID → 金額+日期+摘要+標案指紋（僅對無來源 ID 的舊 ACC 列）。
 */
async function syncXimoExpensesToAccPortal(ximoToken, opts) {
  opts = opts || {};
  const dryRun = !!opts.dryRun;
  const limit = Math.max(0, parseInt(opts.limit, 10) || 0);
  if (!ACC_APP_SECRET || !ACC_APP_TOKEN || !ACC_TABLE_EXPENSES) {
    return { skipped: true, reason: 'acc-env-missing' };
  }

  const accToken = await getAccTenantToken();
  await ensureAccExpenseSourceFields(accToken);
  try { await ensureAccCatalogFields(accToken); } catch (e) {}

  const ximoExpenses = await loadExpenseRecords(ximoToken);
  const paymentCompanyMap = await loadPaymentCompanyMap(ximoToken);
  const accExpenses = await getRecords(accToken, ACC_TABLE_EXPENSES, ACC_APP_TOKEN);
  const accProjects = await getRecords(accToken, ACC_TABLE_PROJECTS, ACC_APP_TOKEN).catch(function() { return []; });
  const accWorkitems = await getRecords(accToken, ACC_TABLE_WORKITEMS, ACC_APP_TOKEN).catch(function() { return []; });

  const byExpenseId = {};
  const byPaymentId = {};
  const byFingerprint = {};
  const byAmountDayBlank = {};
  const byGroupNoExpenseId = {};
  accExpenses.forEach(function(rec) {
    const ef = rec.fields || {};
    const eid = accFieldText(ef['來源支出ID']);
    const pid = accFieldText(ef['來源付款ID']);
    if (eid) byExpenseId[eid] = rec;
    if (pid) byPaymentId[pid] = rec;
    const loose = accExpenseFingerprint(ef, '', true);
    if (loose && !eid && !pid) byFingerprint[loose] = rec;
    // 空白摘要、無來源 ID 的舊列：用金額+日期當軟指紋
    if (!eid && !pid && !accFieldText(ef['摘要'])) {
      const ad = accExpenseAmountDayKey(ef);
      if (ad && !byAmountDayBlank[ad]) byAmountDayBlank[ad] = rec;
    }
    // 尚無來源支出ID：可用金額+日期+工項合併，避免重複建列
    if (!eid) {
      const gk = accExpenseDupGroupKey(ef);
      if (gk && !byGroupNoExpenseId[gk]) byGroupNoExpenseId[gk] = rec;
    }
  });

  // 只鎖「已有來源支出ID」的 ACC 列；有付款ID但無支出ID者仍可供手動支出合併
  const claimedAccIds = {};
  Object.keys(byExpenseId).forEach(function(k) {
    const rec = byExpenseId[k];
    if (rec && rec.record_id) claimedAccIds[rec.record_id] = true;
  });

  const out = {
    dryRun: dryRun,
    limit: limit || null,
    scanned: 0,
    manualMissing: 0,
    paymentLinkedMissing: 0,
    created: 0,
    backfilled: 0,
    skipped: 0,
    remaining: 0,
    errors: [],
    missing: []
  };

  for (let i = 0; i < ximoExpenses.length; i++) {
    const rec = ximoExpenses[i];
    const fields = rec.fields || {};
    const expenseId = rec.record_id;
    if (!expenseId) continue;
    out.scanned++;

    const paymentId = expenseLinkedPaymentId(fields);
    const existingByExpense = byExpenseId[expenseId];
    if (existingByExpense) {
      // 已有對應列：欄位對齊更新（摘要／金額／日期／對象／公司／工項…）
      if (!dryRun) {
        try {
          const up = await upsertAccExpenseFromXimoRecord(ximoToken, rec, {});
          if (up && up.ok && (up.updated || up.created)) out.backfilled++;
          else out.skipped++;
        } catch (e) {
          out.skipped++;
        }
      } else {
        out.skipped++;
      }
      continue;
    }

    // ACC 建的支出已有 record_id：補寫來源支出ID，避免再開一筆
    const accOriginId = expenseLinkedAccId(fields);
    if (accOriginId) {
      const accHit = accExpenses.find(function(r) { return r && r.record_id === accOriginId; });
      if (accHit) {
        if (!dryRun) {
          try {
            const patch = { '來源支出ID': expenseId };
            if (paymentId) patch['來源付款ID'] = paymentId;
            await updateRecord(accToken, ACC_TABLE_EXPENSES, accOriginId, patch, ACC_APP_TOKEN, false);
            byExpenseId[expenseId] = accHit;
            if (accHit.record_id) claimedAccIds[accHit.record_id] = true;
            out.backfilled++;
          } catch (e) {
            out.skipped++;
          }
        } else {
          out.backfilled++;
        }
        continue;
      }
    }

    if (paymentId && byPaymentId[paymentId]) {
      // 已由付款申請同步；補寫來源支出ID 避免之後重複
      if (!dryRun) {
        try {
          await updateRecord(
            accToken,
            ACC_TABLE_EXPENSES,
            byPaymentId[paymentId].record_id,
            { '來源支出ID': expenseId },
            ACC_APP_TOKEN,
            false
          );
          byExpenseId[expenseId] = byPaymentId[paymentId];
          out.backfilled++;
        } catch (e) {
          out.skipped++;
        }
      } else {
        out.skipped++;
      }
      continue;
    }

    let labels = { projectName: '', workitemName: '' };
    try {
      labels = await resolveXimoPaymentLabels(ximoToken, fields);
    } catch (e) {}
    const amount = expenseAmountNumber(fields);
    const summary = accFieldText(fields['支出細項']) || '支出明細';
    const assignee = accFieldText(fields['負責人']);
    const dateMs = accExpenseDateMs(fields) || Date.now();
    const loose = accExpenseFingerprint({
      '金額': amount,
      '日期': dateMs,
      '摘要': summary
    }, '', true);

    let soft = loose && byFingerprint[loose] ? byFingerprint[loose] : null;
    if (!soft) {
      const ad = accExpenseAmountDayKey({ '金額': amount, '日期': dateMs });
      soft = ad && byAmountDayBlank[ad] ? byAmountDayBlank[ad] : null;
    }
    if (!soft) {
      const gk = accExpenseDupGroupKey({
        '金額': amount,
        '日期': dateMs,
        '來源工項': labels.workitemName
      });
      soft = gk && byGroupNoExpenseId[gk] ? byGroupNoExpenseId[gk] : null;
    }
    if (!soft) {
      soft = findSoftAccExpenseByAmountDay(
        accExpenses,
        amount,
        dateMs,
        labels.workitemName,
        labels.projectName,
        claimedAccIds
      );
    }
    if (soft) {
      const softProj = accFieldText((soft.fields || {})['來源標案']);
      if (softProj && labels.projectName && !accNamesMatch(softProj, labels.projectName)) {
        soft = null;
      }
    }

    // 會計已有同筆（無來源 ID）→ 只補來源 ID，不算「缺少」
    if (soft) {
      if (!dryRun) {
        try {
          const patch = { '來源支出ID': expenseId };
          if (paymentId) patch['來源付款ID'] = paymentId;
          const softCompany = normalizeAccCompany(
            accFieldText(fields['公司']) || (paymentId ? paymentCompanyMap[paymentId] : '')
          );
          if (softCompany && !normalizeAccCompany(accFieldText((soft.fields || {})['公司']))) {
            patch['公司'] = softCompany;
          }
          if (!accFieldText((soft.fields || {})['摘要']) && summary) patch['摘要'] = summary;
          if (labels.projectName && !accFieldText((soft.fields || {})['來源標案'])) {
            patch['來源標案'] = labels.projectName;
          }
          if (labels.workitemName && !accFieldText((soft.fields || {})['來源工項'])) {
            patch['來源工項'] = labels.workitemName;
          }
          await updateRecord(accToken, ACC_TABLE_EXPENSES, soft.record_id, patch, ACC_APP_TOKEN, false);
          byExpenseId[expenseId] = soft;
          if (paymentId) byPaymentId[paymentId] = soft;
          if (soft.record_id) claimedAccIds[soft.record_id] = true;
          delete byFingerprint[loose];
          const adClear = accExpenseAmountDayKey(soft.fields || {});
          if (adClear) delete byAmountDayBlank[adClear];
          const gkClear = accExpenseDupGroupKey(Object.assign({}, soft.fields || {}, {
            '來源工項': labels.workitemName || accFieldText((soft.fields || {})['來源工項'])
          }));
          if (gkClear) delete byGroupNoExpenseId[gkClear];
          out.backfilled++;
        } catch (err) {
          out.errors.push({
            expenseId: expenseId,
            summary: summary,
            error: err.message || String(err)
          });
        }
      } else {
        out.backfilled++;
      }
      continue;
    }

    const item = {
      expenseId: expenseId,
      paymentId: paymentId || '',
      summary: summary,
      amount: amount,
      date: accExpenseDayKey(dateMs),
      project: labels.projectName,
      workitem: labels.workitemName,
      assignee: assignee,
      manual: !paymentId
    };
    if (!paymentId) out.manualMissing++;
    else out.paymentLinkedMissing++;
    out.missing.push(item);

    if (dryRun) continue;
    if (limit && out.created >= limit) {
      out.remaining++;
      continue;
    }

    try {
      let accProject = await findAccProjectRecord(accToken, labels.projectName, '', accProjects);
      let accWorkitem = await findAccWorkitemRecord(
        accToken,
        accProject ? accProject.record_id : '',
        labels.workitemName,
        '',
        accWorkitems
      );
      const body = {
        '摘要': summary,
        '金額': amount,
        '對象': assignee,
        '日期': dateMs,
        '來源支出ID': expenseId,
        '來源標案': labels.projectName,
        '來源工項': labels.workitemName,
        '建立來源': paymentId ? '付款核銷' : (expenseLinkedAccId(fields) ? '會計' : '璽墨')
      };
      if (paymentId) body['來源付款ID'] = paymentId;
      const company = normalizeAccCompany(
        accFieldText(fields['公司']) || (paymentId ? paymentCompanyMap[paymentId] : '')
      );
      if (company) body['公司'] = company;
      if (accProject) body['所屬案件'] = [accProject.record_id];
      if (accWorkitem) body['工項'] = [accWorkitem.record_id];
      if (accProject && company && !dryRun) {
        try { await stampAccProjectCompany(accToken, accProject, company); } catch (e) {}
      }

      const created = await createRecord(accToken, ACC_TABLE_EXPENSES, body, ACC_APP_TOKEN, false);
      const newId = extractRecordId(created);
      const createdRec = { record_id: newId, fields: body };
      byExpenseId[expenseId] = createdRec;
      if (paymentId) byPaymentId[paymentId] = createdRec;
      out.created++;
    } catch (err) {
      out.errors.push({
        expenseId: expenseId,
        summary: summary,
        error: err.message || String(err)
      });
    }
  }

  return out;
}

async function loadExpenseRecords(tenantToken) {
  const tableId = tableIdFor('expenses');
  const appToken = appTokenForTable('expenses');
  if (!tableId || !appToken) return [];
  return getRecords(tenantToken, tableId, appToken);
}

async function findExpenseIdsForPayment(tenantToken, paymentRecordId, expenseCache) {
  const rows = expenseCache || await loadExpenseRecords(tenantToken);
  return rows.filter(function(rec) {
    return expenseLinkedPaymentId(rec.fields || {}) === paymentRecordId;
  }).map(function(rec) { return rec.record_id; });
}

async function deleteDuplicatePaymentExpenses(tenantToken, keepId, extraIds) {
  const tableId = tableIdFor('expenses');
  const appToken = appTokenForTable('expenses');
  if (!tableId || !appToken || !keepId) return 0;
  let removed = 0;
  for (let i = 0; i < extraIds.length; i++) {
    if (!extraIds[i] || extraIds[i] === keepId) continue;
    try {
      let paymentId = '';
      try {
        const snap = await getRecordById(tenantToken, tableId, extraIds[i], appToken);
        paymentId = expenseLinkedPaymentId((snap && snap.fields) || {});
      } catch (e) {}
      await deleteRecord(tenantToken, tableId, extraIds[i], appToken, false);
      try {
        await deleteAccExpensesLinkedToXimoExpense(extraIds[i], paymentId);
      } catch (accErr) {
        console.warn('ACC expense delete sync failed', extraIds[i], accErr.message || accErr);
      }
      removed++;
    } catch (e) {}
  }
  return removed;
}

async function createExpenseFromPayment(tenantToken, paymentRecordId, fields, expenseCache) {
  const tableId = tableIdFor('expenses');
  const appToken = appTokenForTable('expenses');
  if (!tableId || !appToken) throw new Error('找不到支出明細資料表');
  const existing = await findExpenseIdsForPayment(tenantToken, paymentRecordId, expenseCache);
  if (existing.length) {
    await deleteDuplicatePaymentExpenses(tenantToken, existing[0], existing.slice(1));
    return existing[0];
  }
  const body = await normalizeWriteFields(
    tenantToken,
    tableId,
    buildExpenseFieldsFromPayment(fields, paymentRecordId),
    appToken
  );
  if (!body || !Object.keys(body).length) throw new Error('支出明細欄位無法寫入');
  const res = await createRecord(tenantToken, tableId, body, appToken, false);
  const id = extractRecordId(res);
  if (id && expenseCache) {
    expenseCache.push({ record_id: id, fields: body });
  }
  return id;
}

async function finalizeApprovedPaymentRecord(tenantToken, paymentRec, expenseCache, opts) {
  const rec = paymentRec || {};
  const recordId = rec.record_id;
  const fields = rec.fields || {};
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) throw new Error('找不到付款資料表');

  // 核銷前若缺標案關聯，用表單／標案名稱文字補上，避免 ACC 落入「未指定標案」
  try {
    await ensurePaymentProjectLink(tenantToken, rec, (opts && opts.formValues) || null);
  } catch (e) {}

  let expenseId = getLinkIds(fields['支出明細'] || fields['關聯支出'])[0] || '';
  let expenseError = '';
  try {
    const existing = await findExpenseIdsForPayment(tenantToken, recordId, expenseCache);
    if (!expenseId && existing.length) expenseId = existing[0];
    if (existing.length > 1) {
      await deleteDuplicatePaymentExpenses(tenantToken, expenseId || existing[0], existing);
      expenseId = expenseId || existing[0];
    }
    if (!expenseId) {
      expenseId = await createExpenseFromPayment(tenantToken, recordId, rec.fields || fields, expenseCache);
    }
  } catch (e) {
    expenseError = e.message || String(e);
  }

  // 即便支出寫入失敗，也要先把狀態改成已核銷，避免畫面卡在審批中
  const updateFields = { '狀態': '已核銷' };
  if (expenseId) {
    updateFields['支出明細'] = [expenseId];
    updateFields['關聯支出'] = [expenseId];
  }
  const body = await normalizeWriteFields(tenantToken, tableId, updateFields, frontCfg.appToken);
  if (body && Object.keys(body).length) {
    await updateRecord(tenantToken, tableId, recordId, body, frontCfg.appToken, false);
  }
  rec.fields = Object.assign({}, fields, { '狀態': '已核銷' });
  let accounting = null;
  try {
    accounting = await routeApprovedPaymentToAccounting(tenantToken, rec, opts || {});
  } catch (e) {
    accounting = { error: e.message || String(e) };
  }
  let accPortal = null;
  try {
    accPortal = await syncSettledPaymentToAccPortal(tenantToken, rec);
  } catch (e) {
    accPortal = { error: e.message || String(e) };
  }
  // 付款核銷後立刻用支出列對齊 ACC 全部欄位（含來源支出ID／建立來源）
  if (expenseId) {
    try {
      const expenseApp = appTokenForTable('expenses');
      const expenseRec = await getRecordById(tenantToken, tableIdFor('expenses'), expenseId, expenseApp);
      if (expenseRec) {
        // 標成付款核銷
        try {
          await ensureXimoExpenseAccSourceFields(tenantToken);
          await updateRecord(
            tenantToken,
            tableIdFor('expenses'),
            expenseId,
            { '建立來源': '付款核銷' },
            expenseApp,
            false
          );
          expenseRec.fields = Object.assign({}, expenseRec.fields || {}, { '建立來源': '付款核銷' });
        } catch (e) {}
        const linked = await upsertAccExpenseFromXimoRecord(tenantToken, expenseRec, {});
        accPortal = Object.assign({}, accPortal || {}, { expenseSync: linked });
      }
    } catch (e) {
      accPortal = Object.assign({}, accPortal || {}, { expenseSyncError: e.message || String(e) });
    }
  }
  return {
    recordId: recordId,
    expenseId: expenseId,
    status: '已核銷',
    expenseError: expenseError || '',
    accounting: accounting,
    accPortal: accPortal
  };
}

async function dedupePaymentExpenses(tenantToken, expenseCache) {
  const rows = expenseCache || await loadExpenseRecords(tenantToken);
  const grouped = {};
  rows.forEach(function(rec) {
    const pid = expenseLinkedPaymentId(rec.fields || {});
    if (pid) {
      if (!grouped[pid]) grouped[pid] = [];
      grouped[pid].push(rec.record_id);
      return;
    }
    const f = rec.fields || {};
    const name = String(f['支出細項'] || '');
    if (name.indexOf('｜') < 0 && name.indexOf('|') < 0) return;
    const amount = paymentAmountNumber({ '付款總金額': f['實際金額'] });
    const date = String(f['日期'] || '');
    if (!amount || !name) return;
    const key = 'same:' + name + '|' + amount + '|' + date;
    if (!grouped[key]) grouped[key] = [];
    grouped[key].push(rec.record_id);
  });
  let removed = 0;
  const ids = Object.keys(grouped);
  for (let i = 0; i < ids.length; i++) {
    const list = grouped[ids[i]];
    if (list.length < 2) continue;
    removed += await deleteDuplicatePaymentExpenses(tenantToken, list[0], list.slice(1));
  }
  return removed;
}

let paymentApprovalSyncInflight = null;

async function syncPendingPaymentApprovals(tenantToken) {
  if (isLarkQuotaCoolingDown()) {
    return { checked: 0, updated: 0, approverSynced: 0, removedDupes: 0, errors: ['quota_exceeded'], approvalMeta: {}, skipped: true };
  }
  if (paymentApprovalSyncInflight) return paymentApprovalSyncInflight;
  paymentApprovalSyncInflight = syncPendingPaymentApprovalsInner(tenantToken).finally(function() {
    paymentApprovalSyncInflight = null;
  });
  return paymentApprovalSyncInflight;
}

/**
 * 稽核：表格仍「審批中」，但 Lark 審批實例其實已通過（應改已核銷卻還沒改）。
 * 因多數單缺少審批編號，會用金額／對象／事由對近期審批實例做比對。
 */
async function matchPendingPaymentsToApprovals(tenantToken, pending) {
  const out = {
    pending: (pending || []).length,
    withCode: 0,
    withoutCode: 0,
    checkedInstances: 0,
    detailCache: {},
    widgets: [],
    matches: {}, // recordId -> { instanceCode, detail, approved, approvalStatus }
    unmatched: [],
    errors: []
  };
  if (!pending || !pending.length) return out;

  const approvalCode = paymentApprovalCode();
  if (!approvalCode) {
    out.errors.push('未設定付款審批代碼');
    return out;
  }

  try {
    const def = await getPaymentApprovalDefinition(tenantToken);
    out.widgets = parseApprovalFormWidgets(def.form || def.approval_form || (def.approval && def.approval.form));
  } catch (e) {
    out.errors.push('讀取審批定義：' + (e.message || String(e)));
  }

  let minTs = Date.now();
  let maxTs = 0;
  pending.forEach(function(rec) {
    const t = parsePaymentTs((rec.fields || {})['申請日期']);
    const ms = t ? t.getTime() : 0;
    if (ms && ms < minTs) minTs = ms;
    if (ms && ms > maxTs) maxTs = ms;
  });
  if (!maxTs) maxTs = Date.now();
  if (!minTs || minTs === Date.now()) minTs = maxTs - 45 * 86400000;
  const startMs = minTs - 2 * 86400000;
  const endMs = Math.max(maxTs + 3 * 86400000, Date.now());

  let instanceCodes = [];
  try {
    instanceCodes = await listApprovalInstanceCodes(tenantToken, approvalCode, startMs, endMs);
  } catch (e) {
    out.errors.push('列出審批實例：' + (e.message || String(e)));
    return out;
  }
  out.checkedInstances = instanceCodes.length;

  const MAX_DETAIL = 100;
  for (let i = 0; i < instanceCodes.length && i < MAX_DETAIL; i++) {
    const ic = instanceCodes[i];
    try {
      out.detailCache[ic] = await getApprovalInstanceDetail(tenantToken, ic);
    } catch (e) {
      out.errors.push({ instanceCode: ic, error: e.message || String(e) });
    }
  }

  const usedCodes = {};
  for (let p = 0; p < pending.length; p++) {
    const rec = pending[p];
    const fields = rec.fields || {};
    let code = paymentApprovalInstanceCode(fields);
    if (code) out.withCode++;
    else out.withoutCode++;

    if (!code) {
      const keys = Object.keys(out.detailCache);
      for (let k = 0; k < keys.length; k++) {
        const ic = keys[k];
        if (usedCodes[ic]) continue;
        if (paymentMatchesApprovalDetail(fields, out.detailCache[ic], out.widgets)) {
          code = ic;
          break;
        }
      }
    } else if (usedCodes[code] && usedCodes[code] !== rec.record_id) {
      // 已被其他單佔用，改走比對
      code = '';
      const keys = Object.keys(out.detailCache);
      for (let k = 0; k < keys.length; k++) {
        const ic = keys[k];
        if (usedCodes[ic]) continue;
        if (paymentMatchesApprovalDetail(fields, out.detailCache[ic], out.widgets)) {
          code = ic;
          break;
        }
      }
    }

    if (!code || !out.detailCache[code]) {
      out.unmatched.push(rec.record_id);
      continue;
    }
    usedCodes[code] = rec.record_id;
    const detail = out.detailCache[code];
    const st = normalizeApprovalInstanceStatus(detail);
    const approved = isApprovalDetailEffectivelyApproved(detail)
      || isApprovalInstanceApprovedStatus(st)
      || isXimoStageCompleteForAccounting(st, '');
    out.matches[rec.record_id] = {
      instanceCode: code,
      detail: detail,
      approved: !!approved,
      approvalStatus: st || ''
    };
  }
  return out;
}

function paymentProjectLabel(fields) {
  const v = fields && fields['所屬標案'];
  if (Array.isArray(v) && v[0] && v[0].text) return String(v[0].text);
  return '';
}

function paymentApplyDateLabel(fields) {
  const t = parsePaymentTs(fields && fields['申請日期']);
  return t ? t.toISOString().slice(0, 10) : '';
}

async function auditStuckPaymentApprovals(tenantToken) {
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) return { pending: 0, stuck: [], unmatched: [], errors: ['no-payments-table'] };

  try {
    await ensurePaymentApprovalFields(tenantToken, frontCfg.appToken, tableId);
  } catch (e) {}

  const records = await getRecords(tenantToken, tableId, frontCfg.appToken);
  const pending = records.filter(function(rec) {
    return isPaymentPendingStatus(paymentRecordStatus(rec.fields || {}));
  });
  const matched = await matchPendingPaymentsToApprovals(tenantToken, pending);
  const out = {
    pending: pending.length,
    withCode: matched.withCode,
    withoutCode: matched.withoutCode,
    checkedInstances: matched.checkedInstances,
    stuck: [],
    stillPending: [],
    unmatched: [],
    errors: matched.errors || []
  };

  pending.forEach(function(rec) {
    const fields = rec.fields || {};
    const base = {
      recordId: rec.record_id,
      status: paymentRecordStatus(fields) || '審批中',
      amount: paymentAmountNumber(fields),
      payee: String(fields['支付對象'] || '').slice(0, 40),
      reason: String(fields['事由'] || '').slice(0, 60),
      project: paymentProjectLabel(fields).slice(0, 40),
      applyDate: paymentApplyDateLabel(fields),
      instanceCode: ''
    };
    const m = matched.matches[rec.record_id];
    if (!m) {
      out.unmatched.push(base);
      return;
    }
    const row = Object.assign({}, base, {
      instanceCode: m.instanceCode,
      approvalStatus: m.approvalStatus,
      approved: m.approved
    });
    if (m.approved) out.stuck.push(row);
    else out.stillPending.push(row);
  });
  return out;
}

/** 把 Lark 已拒絕／已取消、但 Base 仍審批中的付款改為封存 */
async function archiveClosedPaymentApprovals(tenantToken) {
  const audit = await auditStuckPaymentApprovals(tenantToken);
  const targets = (audit.stillPending || []).filter(function(row) {
    return isClosedApprovalStatus(row.approvalStatus);
  });
  const out = {
    pending: audit.pending || 0,
    closed: targets.length,
    archived: 0,
    details: [],
    errors: audit.errors || []
  };
  for (let i = 0; i < targets.length; i++) {
    const row = targets[i];
    try {
      await writePaymentStatus(tenantToken, row.recordId, '封存');
      out.archived++;
      out.details.push({
        recordId: row.recordId,
        instanceCode: row.instanceCode || '',
        approvalStatus: row.approvalStatus || '',
        amount: row.amount,
        payee: row.payee,
        reason: row.reason
      });
    } catch (e) {
      out.errors.push({ recordId: row.recordId, error: e.message || String(e) });
    }
  }
  return out;
}

/**
 * 全量對帳：以 Lark 付款審批為主，檢查是否都有對應 Base 列。
 * - linked: 審批有、Base 有（含審批編號或模糊比對）
 * - orphanApprovals: 審批有、Base 沒有（漏建／未匯入）
 * - stuckStatus: Base 仍審批中，但 Lark 已通過
 */
async function auditPaymentApprovalCoverage(tenantToken, opts) {
  opts = opts || {};
  const days = Math.max(7, Math.min(180, parseInt(opts.days, 10) || 60));
  const maxDetail = Math.max(10, Math.min(80, parseInt(opts.maxDetail, 10) || 30));
  const offset = Math.max(0, parseInt(opts.offset, 10) || 0);
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  const out = {
    days: days,
    maxDetail: maxDetail,
    offset: offset,
    approvalCode: paymentApprovalCode(),
    baseTotal: 0,
    baseWithCode: 0,
    approvalListed: 0,
    approvalScanned: 0,
    linked: [],
    orphanApprovals: [],
    stuckStatus: [],
    toArchive: [],
    rejectedOrCanceled: [],
    pendingInLark: [],
    errors: [],
    reasons: []
  };
  if (!tableId) {
    out.errors.push('找不到付款 Base 資料表');
    return out;
  }
  if (!out.approvalCode) {
    out.errors.push('未設定付款審批代碼');
    return out;
  }

  let widgets = [];
  try {
    const def = await getPaymentApprovalDefinition(tenantToken);
    widgets = parseApprovalFormWidgets(def.form || def.approval_form || (def.approval && def.approval.form));
  } catch (e) {
    out.errors.push('讀取審批定義：' + (e.message || String(e)));
  }

  const records = await getRecords(tenantToken, tableId, frontCfg.appToken);
  out.baseTotal = records.length;
  const byCode = {};
  const pendingWithoutCode = [];
  records.forEach(function(rec) {
    const fields = rec.fields || {};
    const code = paymentApprovalInstanceCode(fields);
    if (code) {
      out.baseWithCode++;
      byCode[String(code).toUpperCase()] = rec;
    } else if (isPaymentPendingStatus(paymentRecordStatus(fields))) {
      pendingWithoutCode.push(rec);
    }
  });

  const endMs = Date.now();
  const startMs = endMs - days * 86400000;
  let instanceCodes = [];
  try {
    instanceCodes = await listApprovalInstanceCodes(tenantToken, out.approvalCode, startMs, endMs);
  } catch (e) {
    out.errors.push('列出審批實例：' + (e.message || String(e)));
    return out;
  }
  out.approvalListed = instanceCodes.length;

  const usedBaseIds = {};
  // 已被審批編號佔用的 Base，分段掃描時避免互搶
  Object.keys(byCode).forEach(function(k) {
    const rec = byCode[k];
    if (rec && rec.record_id) usedBaseIds[rec.record_id] = 1;
  });

  const end = Math.min(instanceCodes.length, offset + maxDetail);
  out.sliceStart = offset;
  out.sliceEnd = end;
  for (let i = offset; i < end; i++) {
    const ic = instanceCodes[i];
    let detail;
    try {
      detail = await getApprovalInstanceDetail(tenantToken, ic);
      out.approvalScanned++;
    } catch (e) {
      out.errors.push({ instanceCode: ic, error: e.message || String(e) });
      continue;
    }
    const formValues = parseApprovalInstanceForm(detail, widgets);
    const st = normalizeApprovalInstanceStatus(detail);
    const approved = isApprovalDetailEffectivelyApproved(detail)
      || isApprovalInstanceApprovedStatus(st)
      || isXimoStageCompleteForAccounting(st, '');
    const canceled = /CANCEL|REJECT|DELETED|TERMINAT/i.test(st || '');
    const serial = String(detail.serial_number || detail.serial_no || '').trim();
    const amount = extractApprovalFormAmount(formValues, detail);
    const payee = String(formValues['支付對象'] || formValues['收款人'] || '').slice(0, 40);
    const reason = String(formValues['事由'] || formValues['付款事由'] || '').slice(0, 60);
    const method = String(formValues['支付方式'] || formValues['付款方式'] || '').slice(0, 20);
    const startLabel = detail.start_time
      ? new Date((Number(detail.start_time) < 1e12 ? Number(detail.start_time) * 1000 : Number(detail.start_time))).toISOString().slice(0, 10)
      : '';
    const row = {
      instanceCode: ic,
      serial: serial,
      approvalStatus: st || '',
      approved: !!approved,
      amount: amount,
      payee: payee,
      reason: reason,
      method: method,
      startDate: startLabel
    };

    let rec = byCode[String(ic).toUpperCase()] || null;
    let matchHow = rec ? 'instanceCode' : '';
    if (!rec) {
      for (let p = 0; p < pendingWithoutCode.length; p++) {
        const cand = pendingWithoutCode[p];
        if (usedBaseIds[cand.record_id]) continue;
        if (paymentMatchesApprovalDetail(cand.fields || {}, detail, widgets)) {
          rec = cand;
          matchHow = 'fuzzy';
          break;
        }
      }
    }
    if (!rec) {
      for (let r = 0; r < records.length; r++) {
        const cand = records[r];
        if (usedBaseIds[cand.record_id]) continue;
        if (paymentApprovalInstanceCode(cand.fields || {})) continue;
        if (paymentMatchesApprovalDetail(cand.fields || {}, detail, widgets)) {
          rec = cand;
          matchHow = 'fuzzy-any';
          break;
        }
      }
    }

    // 撤回／拒絕：仍要對上 Base，交給修復改成「封存」（舊邏輯直接 continue 會漏掉）
    if (canceled) {
      out.rejectedOrCanceled.push(row);
      if (rec && isPaymentPendingStatus(paymentRecordStatus(rec.fields || {}))) {
        usedBaseIds[rec.record_id] = 1;
        out.toArchive.push({
          recordId: rec.record_id,
          baseStatus: paymentRecordStatus(rec.fields || {}) || '審批中',
          matchHow: matchHow,
          instanceCode: ic,
          serial: serial,
          approvalStatus: st || 'CANCELED',
          amount: amount || paymentAmountNumber(rec.fields || {}),
          payee: payee || String((rec.fields || {})['支付對象'] || '').slice(0, 40),
          reason: reason || String((rec.fields || {})['事由'] || '').slice(0, 60),
          why: 'Lark 已撤回／拒絕／取消，Base 仍審批中'
        });
      }
      continue;
    }

    if (!rec) {
      out.orphanApprovals.push(Object.assign({}, row, {
        why: 'Lark 審批存在，付款 Base 找不到對應列（系統不會從審批自動建 Base）'
      }));
      continue;
    }

    usedBaseIds[rec.record_id] = 1;
    const fields = rec.fields || {};
    const baseStatus = paymentRecordStatus(fields) || '';
    const linked = {
      recordId: rec.record_id,
      baseStatus: baseStatus,
      matchHow: matchHow,
      instanceCode: ic,
      serial: serial,
      approvalStatus: st || '',
      amount: amount || paymentAmountNumber(fields),
      payee: payee || String(fields['支付對象'] || '').slice(0, 40),
      reason: reason || String(fields['事由'] || '').slice(0, 60)
    };
    out.linked.push(linked);
    if (approved && isPaymentPendingStatus(baseStatus)) {
      out.stuckStatus.push(Object.assign({}, linked, {
        why: 'Base 仍審批中，但 Lark 已通過；同步尚未把狀態改成已核銷'
      }));
    }
    if (!approved && !canceled) {
      out.pendingInLark.push(linked);
    }
  }

  out.summary = {
    approvalListed: out.approvalListed,
    approvalScanned: out.approvalScanned,
    slice: offset + '-' + end,
    nextOffset: end < instanceCodes.length ? end : null,
    linked: out.linked.length,
    orphanApprovals: out.orphanApprovals.length,
    stuckStatus: out.stuckStatus.length,
    toArchive: out.toArchive.length,
    pendingInLark: out.pendingInLark.length,
    rejectedOrCanceled: out.rejectedOrCanceled.length,
    notScannedYet: Math.max(0, out.approvalListed - end)
  };
  out.reasons = [
    '付款流程是「前台先寫 Base → 再建立 Lark 審批」；同步只更新已存在的 Base，不會從審批補建漏掉的列。',
    '例行同步每次最多抓約 40 筆審批詳情，且前台有節流；通過後可能暫時仍顯示審批中。',
    '缺審批編號時靠金額／對象／事由模糊比對，相似單（同金額同對象）可能對錯或對不到。',
    '若 API 配額超限會跳過同步，狀態更慢更新。'
  ];
  return out;
}

async function repairStuckPaymentApprovals(tenantToken, opts) {
  opts = opts || {};
  const limit = Math.max(1, parseInt(opts.limit, 10) || 3);
  const offset = Math.max(0, parseInt(opts.offset, 10) || 0);
  const maxScan = Math.max(limit, parseInt(opts.maxScan, 10) || 25);
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) return { repaired: 0, errors: ['no-payments-table'] };

  try {
    await ensurePaymentApprovalFields(tenantToken, frontCfg.appToken, tableId);
  } catch (e) {}

  const records = await getRecords(tenantToken, tableId, frontCfg.appToken);
  const pending = records.filter(function(rec) {
    return isPaymentPendingStatus(paymentRecordStatus(rec.fields || {}));
  });

  const out = {
    pending: pending.length,
    checkedInstances: 0,
    scannedDetails: 0,
    limit: limit,
    repaired: 0,
    details: [],
    errors: []
  };
  if (!pending.length) return out;

  const approvalCode = paymentApprovalCode();
  if (!approvalCode) {
    out.errors.push('未設定付款審批代碼');
    return out;
  }

  let widgets = [];
  try {
    const def = await getPaymentApprovalDefinition(tenantToken);
    widgets = parseApprovalFormWidgets(def.form || def.approval_form || (def.approval && def.approval.form));
  } catch (e) {
    out.errors.push('讀取審批定義：' + (e.message || String(e)));
  }

  let minTs = Date.now();
  let maxTs = 0;
  pending.forEach(function(rec) {
    const t = parsePaymentTs((rec.fields || {})['申請日期']);
    const ms = t ? t.getTime() : 0;
    if (ms && ms < minTs) minTs = ms;
    if (ms && ms > maxTs) maxTs = ms;
  });
  if (!maxTs) maxTs = Date.now();
  if (!minTs || minTs === Date.now()) minTs = maxTs - 45 * 86400000;

  let instanceCodes = [];
  try {
    instanceCodes = await listApprovalInstanceCodes(
      tenantToken,
      approvalCode,
      minTs - 2 * 86400000,
      Math.max(maxTs + 3 * 86400000, Date.now())
    );
  } catch (e) {
    out.errors.push('列出審批實例：' + (e.message || String(e)));
    return out;
  }
  out.checkedInstances = instanceCodes.length;
  out.offset = offset;
  out.maxScan = maxScan;

  let expenseCache = [];
  try { expenseCache = await loadExpenseRecords(tenantToken); } catch (e) { expenseCache = []; }

  const remaining = pending.slice();
  const usedCodes = {};
  // 邊掃邊核銷：找到 limit 筆已通過就停；可用 offset/maxScan 分段掃
  const end = Math.min(instanceCodes.length, offset + maxScan);
  for (let i = offset; i < end && out.repaired < limit; i++) {
    const ic = instanceCodes[i];
    if (usedCodes[ic]) continue;
    let detail;
    try {
      detail = await getApprovalInstanceDetail(tenantToken, ic);
      out.scannedDetails++;
    } catch (e) {
      continue;
    }
    const st = normalizeApprovalInstanceStatus(detail);
    const approved = isApprovalDetailEffectivelyApproved(detail)
      || isApprovalInstanceApprovedStatus(st)
      || isXimoStageCompleteForAccounting(st, '');
    if (!approved) continue;

    let hitIdx = -1;
    for (let p = 0; p < remaining.length; p++) {
      const fields = remaining[p].fields || {};
      const existing = paymentApprovalInstanceCode(fields);
      if (existing && existing !== ic) continue;
      if (existing === ic || paymentMatchesApprovalDetail(fields, detail, widgets)) {
        hitIdx = p;
        break;
      }
    }
    if (hitIdx < 0) continue;

    const rec = remaining.splice(hitIdx, 1)[0];
    usedCodes[ic] = rec.record_id;
    try {
      rec.fields = rec.fields || {};
      rec.fields['審批編號'] = ic;
      try { await writePaymentApprovalCode(tenantToken, null, rec.record_id, ic); } catch (e) {}
      const done = await finalizeApprovedPaymentRecord(tenantToken, rec, expenseCache, {
        approvalStatus: 'APPROVED'
      });
      out.repaired++;
      out.details.push({
        recordId: rec.record_id,
        instanceCode: ic,
        expenseId: done.expenseId || '',
        expenseError: done.expenseError || '',
        accPortal: done.accPortal || null,
        project: paymentProjectLabel(rec.fields).slice(0, 40),
        amount: paymentAmountNumber(rec.fields),
        payee: String((rec.fields || {})['支付對象'] || '').slice(0, 30)
      });
    } catch (err) {
      out.errors.push({ recordId: rec.record_id, error: err.message || String(err) });
    }
  }
  out.remainingPending = remaining.length;
  return out;
}

function buildPaymentFieldsFromApprovalForm(formValues, detail) {
  const fv = formValues || {};
  const amount = extractApprovalFormAmount(fv, detail);
  const startMs = paymentDetailStartMs(detail);
  const fields = {
    '支付對象': String(fv['支付對象'] || fv['收款人'] || '').trim(),
    '事由': String(fv['事由'] || fv['付款事由'] || '').trim(),
    '支付方式': String(fv['支付方式'] || fv['付款方式'] || '').trim(),
    '付款總金額': amount || 0,
    '廠商名稱': String(fv['廠商名稱'] || fv['廠商'] || '').trim(),
    '備註': String(fv['備註'] || '').trim(),
    '公司': String(fv['請款公司'] || fv['公司'] || fv['所屬公司'] || '').trim(),
    '請款公司': String(fv['請款公司'] || fv['公司'] || fv['所屬公司'] || '').trim(),
    '申請部門': String(fv['申請部門'] || '企劃部').trim() || '企劃部',
    '標案名稱': String(fv['所屬標案'] || fv['標案名稱'] || fv['所屬專案'] || fv['所屬個案'] || '').trim(),
    '工作項目名稱': String(fv['工作項目名稱'] || fv['所屬工作項目'] || fv['工作項目'] || '').trim(),
    '狀態': '審批中'
  };
  const nature = fv['支付性質'] || fv['付款性質'];
  if (nature) fields['支付性質'] = nature;
  if (startMs) fields['申請日期'] = startMs;
  Object.keys(fields).forEach(function(k) {
    if (fields[k] === '' || fields[k] == null) delete fields[k];
  });
  return fields;
}

async function resolvePaymentProjectLinks(tenantToken, fields) {
  fields = fields || {};
  const existing = getLinkIds(fields['所屬標案'] || fields['所數標案']);
  if (existing.length) return fields;
  const name = String(
    fields['標案名稱']
    || getLinkText(fields['所屬標案'] || fields['所數標案'] || [])
    || ''
  ).trim();
  if (!name) return fields;
  const cfg = getFrontBitableConfig();
  let projId = null;
  try {
    projId = await findProjectIdByName(tenantToken, cfg, name);
  } catch (e) {}
  if (projId) {
    fields['所屬標案'] = [projId];
    fields['所數標案'] = [projId];
    if (!fields['標案名稱']) fields['標案名稱'] = name;
  }
  return fields;
}

/** 付款列缺標案關聯時，用欄位文字或 Lark 表單「所屬標案」補上 */
async function ensurePaymentProjectLink(tenantToken, paymentRec, formValues) {
  const rec = paymentRec || {};
  const fields = Object.assign({}, rec.fields || {});
  if (getLinkIds(fields['所屬標案'] || fields['所數標案']).length) {
    return { recordId: rec.record_id, patched: false, projectId: getLinkIds(fields['所屬標案'] || fields['所數標案'])[0] };
  }
  const formName = formValues
    ? String(formValues['所屬標案'] || formValues['標案名稱'] || formValues['所屬專案'] || formValues['所屬個案'] || '').trim()
    : '';
  if (formName && !fields['標案名稱']) fields['標案名稱'] = formName;
  const linked = await resolvePaymentProjectLinks(tenantToken, fields);
  const projId = getLinkIds(linked['所屬標案'] || linked['所數標案'])[0] || '';
  if (!projId || !rec.record_id) {
    return { recordId: rec.record_id, patched: false, projectId: '', triedName: fields['標案名稱'] || formName || '' };
  }
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) return { recordId: rec.record_id, patched: false, projectId: projId };
  const patch = { '所屬標案': [projId], '所數標案': [projId] };
  if (linked['標案名稱']) patch['標案名稱'] = linked['標案名稱'];
  const body = await normalizeWriteFields(tenantToken, tableId, patch, frontCfg.appToken);
  if (body && Object.keys(body).length) {
    await updateRecord(tenantToken, tableId, rec.record_id, body, frontCfg.appToken, false);
  }
  rec.fields = Object.assign({}, fields, patch);
  return { recordId: rec.record_id, patched: true, projectId: projId };
}

/**
 * 依已知 stuck 清單（recordId + instanceCode）直接核銷，不必掃整批審批。
 */
async function repairStuckPaymentRecordsDirect(tenantToken, stuckList) {
  const list = Array.isArray(stuckList) ? stuckList : [];
  const out = { requested: list.length, repaired: 0, details: [], errors: [], skipped: [], archived: 0 };
  if (!list.length) return out;

  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) {
    out.errors.push('找不到付款資料表');
    return out;
  }
  try { await ensurePaymentApprovalFields(tenantToken, frontCfg.appToken, tableId); } catch (e) {}

  let expenseCache = [];
  try { expenseCache = await loadExpenseRecords(tenantToken); } catch (e) { expenseCache = []; }

  for (let i = 0; i < list.length; i++) {
    const item = list[i] || {};
    const recordId = String(item.recordId || item.record_id || '').trim();
    const instanceCode = String(item.instanceCode || item.instance_code || '').trim();
    // 已由 audit 確認 Lark 通過時可跳過再查；預設一律核對，避免誤把審批中核銷
    const trustApproved = item.trustApproved === true || item.approved === true;
    if (!recordId) {
      out.skipped.push({ item: item, why: 'missing recordId' });
      continue;
    }
    try {
      let rec = await getRecordById(tenantToken, tableId, recordId, frontCfg.appToken);
      if (!rec) {
        out.errors.push({ recordId: recordId, error: 'record not found' });
        continue;
      }
      const status = paymentRecordStatus(rec.fields || {});
      if (isPaymentApprovedStatus(status)) {
        out.skipped.push({ recordId: recordId, why: 'already approved', status: status });
        continue;
      }
      const code = instanceCode || paymentApprovalInstanceCode(rec.fields || {});
      if (!trustApproved) {
        if (!code) {
          out.skipped.push({ recordId: recordId, why: 'missing instanceCode' });
          continue;
        }
        let detail;
        try {
          detail = await getApprovalInstanceDetail(tenantToken, code);
        } catch (e) {
          out.errors.push({ recordId: recordId, instanceCode: code, error: '讀取審批：' + (e.message || String(e)) });
          continue;
        }
        const st = normalizeApprovalInstanceStatus(detail);
        const approved = isApprovalDetailEffectivelyApproved(detail)
          || isApprovalInstanceApprovedStatus(st)
          || isXimoStageCompleteForAccounting(st, '');
        if (isClosedApprovalStatus(st)) {
          try {
            await writePaymentStatus(tenantToken, recordId, '封存');
            out.archived++;
            out.skipped.push({ recordId: recordId, why: 'archived closed', status: st, instanceCode: code });
          } catch (e) {
            out.errors.push({ recordId: recordId, error: '封存失敗：' + (e.message || String(e)) });
          }
          continue;
        }
        if (!approved) {
          out.skipped.push({ recordId: recordId, why: 'still pending in Lark', status: st, instanceCode: code });
          continue;
        }
      }
      if (code) {
        rec.fields = Object.assign({}, rec.fields || {}, { '審批編號': code });
        try { await writePaymentApprovalCode(tenantToken, null, recordId, code); } catch (e) {}
      }
      const done = await finalizeApprovedPaymentRecord(tenantToken, rec, expenseCache, {
        approvalStatus: 'APPROVED'
      });
      out.repaired++;
      out.details.push({
        recordId: recordId,
        instanceCode: code || instanceCode,
        payee: String((rec.fields || {})['支付對象'] || '').slice(0, 30),
        amount: paymentAmountNumber(rec.fields || {}),
        expenseId: done.expenseId || '',
        expenseError: done.expenseError || ''
      });
    } catch (err) {
      out.errors.push({ recordId: recordId, error: err.message || String(err) });
    }
  }
  return out;
}

/**
 * 把 Lark 有、Base 沒有的已通過審批補建成付款列，並直接核銷。
 * 不會再送一次審批（沿用既有 instanceCode）。
 */
async function importOrphanPaymentApprovals(tenantToken, opts) {
  opts = opts || {};
  const instanceCodes = Array.isArray(opts.instanceCodes) ? opts.instanceCodes.filter(Boolean) : [];
  const out = {
    requested: instanceCodes.length,
    imported: 0,
    finalized: 0,
    details: [],
    errors: [],
    skipped: []
  };
  if (!instanceCodes.length) return out;

  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) {
    out.errors.push('找不到付款資料表');
    return out;
  }
  try { await ensurePaymentApprovalFields(tenantToken, frontCfg.appToken, tableId); } catch (e) {}

  let widgets = [];
  try {
    const def = await getPaymentApprovalDefinition(tenantToken);
    widgets = parseApprovalFormWidgets(def.form || def.approval_form || (def.approval && def.approval.form));
  } catch (e) {
    out.errors.push('讀取審批定義：' + (e.message || String(e)));
  }

  const existing = await getRecords(tenantToken, tableId, frontCfg.appToken);
  const byCode = {};
  existing.forEach(function(rec) {
    const code = paymentApprovalInstanceCode(rec.fields || {});
    if (code) byCode[String(code).toUpperCase()] = rec;
  });

  let expenseCache = [];
  try { expenseCache = await loadExpenseRecords(tenantToken); } catch (e) { expenseCache = []; }

  for (let i = 0; i < instanceCodes.length; i++) {
    const ic = String(instanceCodes[i] || '').trim();
    if (!ic) continue;
    if (byCode[ic.toUpperCase()]) {
      out.skipped.push({ instanceCode: ic, why: 'already in Base', recordId: byCode[ic.toUpperCase()].record_id });
      continue;
    }
    try {
      const detail = await getApprovalInstanceDetail(tenantToken, ic);
      const formValues = parseApprovalInstanceForm(detail, widgets);
      const st = normalizeApprovalInstanceStatus(detail);
      const approved = isApprovalDetailEffectivelyApproved(detail)
        || isApprovalInstanceApprovedStatus(st)
        || isXimoStageCompleteForAccounting(st, '');
      const canceled = /CANCEL|REJECT|DELETED|TERMINAT/i.test(st || '');
      if (canceled) {
        out.skipped.push({ instanceCode: ic, why: 'canceled/rejected', status: st });
        continue;
      }
      let fields = buildPaymentFieldsFromApprovalForm(formValues, detail);
      fields['審批編號'] = ic;
      fields['審批實例'] = ic;
      if (!fields['付款總金額']) {
        out.errors.push({ instanceCode: ic, error: 'approval form missing amount' });
        continue;
      }
      fields = await resolvePaymentProjectLinks(tenantToken, fields);
      const body = await normalizeWriteFields(tenantToken, tableId, fields, frontCfg.appToken);
      if (!body || !Object.keys(body).length) {
        out.errors.push({ instanceCode: ic, error: 'normalizeWriteFields empty' });
        continue;
      }
      const created = await createRecord(tenantToken, tableId, body, frontCfg.appToken, false);
      const recordId = extractRecordId(created);
      if (!recordId) {
        out.errors.push({ instanceCode: ic, error: 'createRecord returned no id' });
        continue;
      }
      out.imported++;
      byCode[ic.toUpperCase()] = { record_id: recordId, fields: fields };
      try { await writePaymentApprovalCode(tenantToken, null, recordId, ic); } catch (e) {}

      const serial = String(detail.serial_number || detail.serial_no || '').trim();
      const row = {
        instanceCode: ic,
        serial: serial,
        recordId: recordId,
        amount: fields['付款總金額'],
        payee: String(fields['支付對象'] || '').slice(0, 30),
        method: String(fields['支付方式'] || '').slice(0, 20),
        approved: !!approved,
        status: st || ''
      };

      if (approved) {
        const rec = { record_id: recordId, fields: Object.assign({}, fields, { '審批編號': ic }) };
        const done = await finalizeApprovedPaymentRecord(tenantToken, rec, expenseCache, {
          approvalStatus: 'APPROVED'
        });
        out.finalized++;
        row.expenseId = done.expenseId || '';
        row.expenseError = done.expenseError || '';
        row.finalStatus = '已核銷';
      } else {
        row.finalStatus = '審批中';
      }
      out.details.push(row);
    } catch (err) {
      out.errors.push({ instanceCode: ic, error: err.message || String(err) });
    }
  }
  return out;
}

function emptyPaymentRepairResult() {
  return { requested: 0, repaired: 0, details: [], errors: [], skipped: [] };
}

function emptyPaymentImportResult() {
  return { requested: 0, imported: 0, finalized: 0, details: [], errors: [], skipped: [] };
}

function normalizePendingStuck(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  raw.forEach(function(s) {
    const recordId = String((s && (s.recordId || s.record_id)) || '').trim();
    const instanceCode = String((s && (s.instanceCode || s.instance_code)) || '').trim();
    if (!recordId) return;
    out.push({ recordId: recordId, instanceCode: instanceCode });
  });
  return out.slice(0, 40);
}

function normalizePendingOrphans(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  raw.forEach(function(o) {
    const code = typeof o === 'string'
      ? o.trim()
      : String((o && o.instanceCode) || '').trim();
    if (code) out.push(code);
  });
  return out.slice(0, 40);
}

function parseResumeOffset(v) {
  if (v == null || v === '' || v === 'null') return null;
  const n = parseInt(v, 10);
  return isNaN(n) ? null : Math.max(0, n);
}

/**
 * 前台一鍵修復：掃一段 coverage，並立刻修 stuck、匯入 orphan（含核銷／支出／ACC）。
 * 每次最多核銷 1 筆、補建 1 筆，其餘放進 pending 由前台接續，避免單次打滿 300 秒被平台砍掉。
 */
async function fixPaymentApprovalGapsSlice(tenantToken, opts) {
  opts = opts || {};
  const days = Math.max(7, Math.min(180, parseInt(opts.days, 10) || 60));
  const maxDetail = Math.max(4, Math.min(12, parseInt(opts.maxDetail, 10) || 8));
  const offset = Math.max(0, parseInt(opts.offset, 10) || 0);
  const dryRun = !!opts.dryRun;
  const expectCarry = opts.expectCarry === true
    || opts.expectCarry === 1
    || String(opts.expectCarry || '') === '1';
  const startedAt = Date.now();
  const BUDGET_MS = 45000;
  const overBudget = function() { return (Date.now() - startedAt) > BUDGET_MS; };

  const incomingStuck = normalizePendingStuck(opts.pendingStuck);
  const incomingOrphans = normalizePendingOrphans(opts.pendingOrphans);
  const incomingArchive = normalizePendingStuck(opts.pendingArchive);
  const hasCarry = incomingStuck.length > 0 || incomingOrphans.length > 0 || incomingArchive.length > 0;

  let coverage = null;
  let stuckRows = incomingStuck.slice();
  let orphanCodes = incomingOrphans.slice();
  let archiveRows = incomingArchive.slice();
  let resumeOffset = parseResumeOffset(opts.resumeOffset);

  if (!hasCarry) {
    coverage = await auditPaymentApprovalCoverage(tenantToken, {
      days: days,
      maxDetail: maxDetail,
      offset: offset
    });
    const orphans = (coverage.orphanApprovals || []).filter(function(o) { return o && o.approved; });
    stuckRows = normalizePendingStuck(coverage.stuckStatus || []);
    orphanCodes = normalizePendingOrphans(orphans);
    archiveRows = normalizePendingStuck(coverage.toArchive || []);
    resumeOffset = coverage.summary && coverage.summary.nextOffset != null
      ? coverage.summary.nextOffset
      : null;
  }

  const out = {
    dryRun: dryRun,
    days: days,
    offset: offset,
    maxDetail: maxDetail,
    continued: hasCarry,
    summary: coverage ? (coverage.summary || null) : {
      approvalListed: parseInt(opts.approvalListed, 10) || 0,
      slice: String(offset),
      nextOffset: resumeOffset
    },
    found: coverage ? {
      orphanApprovals: orphanCodes.length,
      stuckStatus: stuckRows.length,
      toArchive: archiveRows.length,
      linked: (coverage.linked || []).length,
      pendingInLark: (coverage.pendingInLark || []).length,
      rejectedOrCanceled: (coverage.rejectedOrCanceled || []).length
    } : {
      orphanApprovals: 0,
      stuckStatus: 0,
      toArchive: 0,
      linked: 0,
      pendingInLark: 0,
      rejectedOrCanceled: 0
    },
    repair: null,
    import: null,
    archive: { requested: 0, archived: 0, details: [], errors: [] },
    pendingStuck: [],
    pendingOrphans: [],
    pendingArchive: [],
    resumeOffset: resumeOffset,
    nextOffset: resumeOffset
  };

  if (dryRun) {
    out.stuckPreview = stuckRows.slice(0, 20);
    out.orphanPreview = orphanCodes.slice(0, 20).map(function(code) { return { instanceCode: code }; });
    out.archivePreview = archiveRows.slice(0, 20);
    return out;
  }

  const stuckNow = [];
  const orphanNow = [];
  const archiveNow = [];
  if (stuckRows.length && !overBudget()) stuckNow.push(stuckRows.shift());
  if (orphanCodes.length && !overBudget()) orphanNow.push(orphanCodes.shift());
  if (archiveRows.length && !overBudget()) archiveNow.push(archiveRows.shift());

  if (stuckNow.length) {
    // coverage 已確認 Lark 通過；帶 trustApproved 避免重複打詳情 API
    out.repair = await repairStuckPaymentRecordsDirect(
      tenantToken,
      stuckNow.map(function(row) { return Object.assign({}, row, { trustApproved: true, approved: true }); })
    );
  } else {
    out.repair = emptyPaymentRepairResult();
  }

  if (orphanNow.length && !overBudget()) {
    out.import = await importOrphanPaymentApprovals(tenantToken, { instanceCodes: orphanNow });
  } else {
    if (orphanNow.length) orphanCodes = orphanNow.concat(orphanCodes);
    out.import = emptyPaymentImportResult();
  }

  // 撤回／拒絕／取消：Base 改封存
  out.archive.requested = archiveNow.length;
  for (let ai = 0; ai < archiveNow.length; ai++) {
    const row = archiveNow[ai];
    try {
      await writePaymentStatus(tenantToken, row.recordId, '封存');
      out.archive.archived++;
      out.archive.details.push({
        recordId: row.recordId,
        instanceCode: row.instanceCode || '',
        status: '封存'
      });
    } catch (e) {
      out.archive.errors.push({
        recordId: row.recordId,
        error: e.message || String(e)
      });
    }
  }

  const deferred = stuckRows.length + orphanCodes.length + archiveRows.length;
  out.pendingStuck = stuckRows;
  out.pendingOrphans = orphanCodes;
  out.pendingArchive = archiveRows;
  out.deferred = deferred;
  if (deferred && expectCarry) {
    out.nextOffset = offset;
  } else {
    out.pendingStuck = [];
    out.pendingOrphans = [];
    out.pendingArchive = [];
    out.nextOffset = resumeOffset;
  }
  return out;
}

async function syncPendingPaymentApprovalsInner(tenantToken) {
  const frontCfg = paymentsFrontConfig();
  const tableId = await resolvePaymentsTableId(tenantToken, frontCfg.appToken, frontCfg.tableId);
  if (!tableId) return { checked: 0, updated: 0, approverSynced: 0, removedDupes: 0, errors: [], approvalMeta: {} };

  try {
    await ensurePaymentApprovalFields(tenantToken, frontCfg.appToken, tableId);
  } catch (e) {}

  let records;
  try {
    records = await getRecords(tenantToken, tableId, frontCfg.appToken);
  } catch (err) {
    if (isLarkQuotaExceededError(err)) {
      markLarkQuotaExceeded();
      return { checked: 0, updated: 0, approverSynced: 0, removedDupes: 0, errors: [err.message], approvalMeta: {}, skipped: true };
    }
    throw err;
  }
  const targets = records.filter(function(rec) {
    const fields = rec.fields || {};
    const status = paymentRecordStatus(fields);
    if (isPaymentPendingStatus(status)) return true;
    if (isPaymentApprovedStatus(status) && !isAccountingDelivered(fields)) return true;
    return false;
  });

  let expenseCache = [];
  let removedDupes = 0;
  if (!isLarkQuotaCoolingDown()) {
    try { expenseCache = await loadExpenseRecords(tenantToken); } catch (e) { expenseCache = []; }
    removedDupes = await dedupePaymentExpenses(tenantToken, expenseCache);
    if (removedDupes) {
      try { expenseCache = await loadExpenseRecords(tenantToken); } catch (e) {}
    }
  }

  const results = {
    checked: targets.length,
    updated: 0,
    approverSynced: 0,
    linked: 0,
    removedDupes: removedDupes,
    errors: [],
    details: [],
    approvalMeta: {},
    backfilledCodes: 0
  };
  if (!targets.length) return results;

  let peopleLookup = {};
  try { peopleLookup = await buildMembersOpenIdLookup(tenantToken); } catch (e) {}

  const detailCache = {};
  const usedInstanceCodes = {};
  let syncApprovalWidgets = null;
  targets.forEach(function(rec) {
    const code = paymentApprovalInstanceCode(rec.fields || {});
    if (code) usedInstanceCodes[code] = rec.record_id;
  });

  const missingCode = targets.filter(function(rec) {
    return isPaymentPendingStatus(paymentRecordStatus(rec.fields || {}))
      && !paymentApprovalInstanceCode(rec.fields || {});
  });
  if (missingCode.length && !isLarkQuotaCoolingDown()) {
    try {
      const matched = await matchPendingPaymentsToApprovals(tenantToken, missingCode);
      Object.keys(matched.detailCache || {}).forEach(function(ic) {
        detailCache[ic] = matched.detailCache[ic];
      });
      for (let mi = 0; mi < missingCode.length; mi++) {
        const rec = missingCode[mi];
        const m = matched.matches[rec.record_id];
        if (!m || !m.instanceCode) continue;
        if (usedInstanceCodes[m.instanceCode] && usedInstanceCodes[m.instanceCode] !== rec.record_id) continue;
        rec.fields = rec.fields || {};
        rec.fields['審批編號'] = m.instanceCode;
        usedInstanceCodes[m.instanceCode] = rec.record_id;
        try {
          await writePaymentApprovalCode(tenantToken, null, rec.record_id, m.instanceCode);
          results.backfilledCodes++;
        } catch (e) {
          results.errors.push({ recordId: rec.record_id, error: '補寫審批編號：' + (e.message || String(e)) });
        }
      }
      if (matched.errors && matched.errors.length) {
        results.errors = results.errors.concat(matched.errors.slice(0, 5));
      }
    } catch (e) {
      results.errors.push({ error: '缺編號比對：' + (e.message || String(e)) });
      results.skippedMissingCodeMatch = missingCode.length;
    }
  } else if (missingCode.length) {
    results.skippedMissingCodeMatch = missingCode.length;
  }

  const MAX_APPROVAL_DETAIL_FETCHES = 40;
  let detailFetches = 0;

  for (let i = 0; i < targets.length; i++) {
    const rec = targets[i];
    const status = paymentRecordStatus(rec.fields || {});
    const pending = isPaymentPendingStatus(status);
    try {
      const existingCode = paymentApprovalInstanceCode(rec.fields || {});
      const instanceCode = existingCode || '';
      if (!instanceCode) {
        if (!pending && isPaymentApprovedStatus(status)) {
          const routed = await routeApprovedPaymentToAccounting(tenantToken, rec, { approvalStatus: 'APPROVED' });
          if (routed && !routed.skipped) results.updated++;
        }
        continue;
      }
      usedInstanceCodes[instanceCode] = rec.record_id;
      let detail = detailCache[instanceCode];
      if (!detail) {
        if (detailFetches >= MAX_APPROVAL_DETAIL_FETCHES) continue;
        detail = await getApprovalInstanceDetail(tenantToken, instanceCode);
        detailFetches++;
        detailCache[instanceCode] = detail;
      }
      const st = normalizeApprovalInstanceStatus(detail);
      const approvedNow = isApprovalDetailEffectivelyApproved(detail)
        || isApprovalInstanceApprovedStatus(st)
        || isXimoStageCompleteForAccounting(st, '');
      let approver = '';
      if (!approvedNow) {
        approver = await pendingApproverFromApprovalDetail(tenantToken, detail, peopleLookup);
      }
      const stageDone = approvedNow || isXimoStageCompleteForAccounting(st, approver);
      const commentText = await persistPaymentApprovalComments(tenantToken, rec, detail, peopleLookup);
      const serialNumber = await persistPaymentApprovalSerial(tenantToken, rec, detail);
      results.approvalMeta[rec.record_id] = {
        instanceCode: instanceCode,
        serialNumber: serialNumber,
        approvalStatus: approvedNow || stageDone ? 'APPROVED' : (st || 'PENDING'),
        pendingApprover: approver,
        commentText: commentText,
        url: paymentApprovalDetailUrl(instanceCode)
      };
      results.linked++;
      if (!paymentApprovalInstanceCode(rec.fields || {})) {
        rec.fields = rec.fields || {};
        rec.fields['審批編號'] = instanceCode;
      }

      let formValues = null;

      // 拒絕／取消：封存，不要留在審批中給會計看
      if (pending && isClosedApprovalStatus(st)) {
        results.approvalMeta[rec.record_id].approvalStatus = st || 'REJECTED';
        try {
          await writePaymentStatus(tenantToken, rec.record_id, '封存');
          rec.fields = Object.assign({}, rec.fields || {}, { '狀態': '封存' });
          results.archived = (results.archived || 0) + 1;
        } catch (e) {
          results.errors.push({ recordId: rec.record_id, error: '封存失敗：' + (e.message || String(e)) });
        }
        continue;
      }

      // 缺標案關聯時，用 Lark 表單標案文字補上（避免 ACC「未指定標案」）
      try {
        if (!getLinkIds((rec.fields || {})['所屬標案'] || (rec.fields || {})['所數標案']).length) {
          if (!syncApprovalWidgets) {
            try {
              const def = await getPaymentApprovalDefinition(tenantToken);
              syncApprovalWidgets = parseApprovalFormWidgets(def.form || def.approval_form || (def.approval && def.approval.form));
            } catch (e) { syncApprovalWidgets = []; }
          }
          formValues = parseApprovalInstanceForm(detail, syncApprovalWidgets || []);
          const linked = await ensurePaymentProjectLink(tenantToken, rec, formValues);
          if (linked && linked.patched) results.projectBackfilled = (results.projectBackfilled || 0) + 1;
        }
      } catch (e) {}

      if (pending && stageDone) {
        const out = await finalizeApprovedPaymentRecord(tenantToken, rec, expenseCache, {
          pendingApprover: approver,
          approvalStatus: 'APPROVED',
          formValues: formValues
        });
        results.updated++;
        results.details.push({
          recordId: rec.record_id,
          instanceCode: instanceCode,
          expenseId: out.expenseId,
          expenseError: out.expenseError || '',
          accounting: out.accounting || null
        });
        continue;
      }
      if (!pending && isPaymentApprovedStatus(status)) {
        const routed = await routeApprovedPaymentToAccounting(tenantToken, rec, {
          pendingApprover: approver,
          approvalStatus: st || 'APPROVED'
        });
        if (routed && !routed.skipped) results.updated++;
        continue;
      }
      if (pending && !stageDone) {
        const current = String((rec.fields || {})['待簽核人'] || '').trim();
        const nextLabel = approver || current;
        if (approver && approver !== current) {
          const wrote = await writePaymentPendingApprover(tenantToken, rec.record_id, approver);
          rec.fields = rec.fields || {};
          rec.fields['待簽核人'] = approver;
          if (wrote) results.approverSynced++;
        } else if (!approver && !current) {
          const fallback = '簽核中';
          await writePaymentPendingApprover(tenantToken, rec.record_id, fallback);
          rec.fields = rec.fields || {};
          rec.fields['待簽核人'] = fallback;
          results.approvalMeta[rec.record_id].pendingApprover = fallback;
        }
        if (nextLabel) results.approvalMeta[rec.record_id].pendingApprover = nextLabel;
      }
    } catch (err) {
      results.errors.push({
        recordId: rec.record_id,
        error: err.message || String(err)
      });
    }
  }
  return results;
}

function normalizePaymentDedupeText(raw) {
  return String(raw || '')
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function paymentApplicantDedupeKey(fields, openIdHint) {
  const openId = paymentApplicantOpenId(fields, openIdHint);
  if (openId) return 'oid:' + openId;
  const name = normalizePaymentDedupeText(
    personDisplayName(fields && fields['申請人']) || fieldTextValue(fields && fields['申請人']) || ''
  );
  return name ? ('name:' + name) : '';
}

function paymentDedupeFingerprint(fields, openIdHint) {
  const f = fields || {};
  const applicantKey = paymentApplicantDedupeKey(f, openIdHint);
  const reason = normalizePaymentDedupeText(f['事由'] || f['付款事由'] || '');
  const amount = paymentAmountNumber(f);
  if (!applicantKey || !reason || !(amount > 0)) return '';
  // 不含申請日期：隔日重送同一筆也要擋（ACC 常見重複態）
  const projIds = getLinkIds(f['所屬標案'] || f['所數標案'] || f['所屬專案']).slice().sort();
  return [
    applicantKey,
    reason,
    String(Math.round(amount * 100) / 100),
    normalizePaymentDedupeText(f['支付對象'] || f['收款人'] || ''),
    projIds.join(',')
  ].join('|');
}

function isPaymentHiddenOrClosedStatus(status) {
  const s = String(status || '').trim();
  return /^(封存|拒絕|已拒絕|駁回|取消|已取消)$/.test(s);
}

/** 同申請人＋事由＋金額＋對象＋標案，且未封存／未拒絕 → 視為重複送出（含已核銷） */
async function findDuplicatePendingPayment(tenantToken, fields, openIdHint, paymentTableId, appToken) {
  if (!paymentTableId) return null;
  const targetFp = paymentDedupeFingerprint(fields, openIdHint);
  if (!targetFp) return null;
  let records = [];
  try {
    records = await getRecords(tenantToken, paymentTableId, appToken);
  } catch (e) {
    return null;
  }
  for (let i = 0; i < records.length; i++) {
    const rec = records[i] || {};
    const f = rec.fields || {};
    const st = paymentRecordStatus(f);
    if (isPaymentHiddenOrClosedStatus(st)) continue;
    if (paymentDedupeFingerprint(f, '') !== targetFp) continue;
    return {
      recordId: rec.record_id || rec.id || '',
      instanceCode: paymentApprovalInstanceCode(f),
      reason: fieldTextValue(f['事由'] || f['付款事由']) || '',
      amount: paymentAmountNumber(f),
      status: st || '審批中'
    };
  }
  return null;
}

async function createPaymentInBothBases(tenantToken, userToken, rawFields, applicantOpenIdHint) {
  const results = { main: null, accounting: null };
  const errors = [];
  const fields = Object.assign({}, rawFields || {});
  const allowDuplicate = !!(fields.allowDuplicate || fields._allowDuplicate);
  delete fields.allowDuplicate;
  delete fields._allowDuplicate;
  fields['申請日期'] = taipeiMidnightMs(taipeiYmd(new Date()));
  if (fields['狀態'] === undefined) fields['狀態'] = '審批中';
  const originalAttach = fields['附件'] || fields['檔案'] || fields['上傳附件'];
  await enrichPaymentApplicant(tenantToken, userToken, fields, applicantOpenIdHint);

  const frontCfg = paymentsFrontConfig();
  const schemaCache = {};
  let paymentTableId = '';
  let attachFieldId = '';
  try {
    const mainTableId = await resolvePaymentsTableId(
      tenantToken,
      frontCfg.appToken,
      frontCfg.tableId
    );
    if (!mainTableId) throw new Error('找不到前台付款資料表');
    paymentTableId = mainTableId;
    if (!allowDuplicate) {
      const dup = await findDuplicatePendingPayment(
        tenantToken,
        fields,
        applicantOpenIdHint,
        mainTableId,
        frontCfg.appToken
      );
      if (dup && dup.recordId) {
        const stLabel = dup.status ? ('（狀態：' + dup.status + '）') : '';
        const err = new Error(
          '已有相同付款申請'
          + stLabel
          + '（金額 NT$'
          + Math.round(dup.amount || 0).toLocaleString('en-US')
          + '），請勿重複送出。若原單掛錯公司或需作廢，請先封存／駁回原單再送。'
        );
        err.code = 'duplicate-pending-payment';
        err.duplicateOf = dup.recordId;
        err.instanceCode = dup.instanceCode || '';
        throw err;
      }
    }
    try {
      await ensurePaymentApprovalFields(tenantToken, frontCfg.appToken, mainTableId);
    } catch (e) {}
    const mainSchemas = await getTableFieldSchemas(tenantToken, frontCfg.appToken, mainTableId, schemaCache);
    const attachMeta = mainSchemas.fieldMeta['附件'] || mainSchemas.fieldMeta['檔案'] || mainSchemas.fieldMeta['上傳附件'];
    attachFieldId = (attachMeta && attachMeta.field_id) || '';
    if (!fields['申請人'] && fields._applicantDisplayName) {
      applyApplicantTextFallback(fields, mainSchemas.allowedSet);
    }
    const mainBody = await normalizeWriteFields(tenantToken, mainTableId, fields, frontCfg.appToken);
    injectApplicantIntoBody(mainBody, fields, mainSchemas.allowedSet, mainSchemas.fieldMeta);
    const applicantKey = findApplicantFieldName(mainSchemas.allowedSet) || '申請人';
    if (fields._applicantDisplayName && !mainBody[applicantKey] && !hasApplicantTextFallback(mainBody, mainSchemas.allowedSet)) {
      errors.push('申請人未寫入：無法對應 Lark 人員（' + fields._applicantDisplayName + '），請確認人員資料表');
    }
    results.applicantDebug = {
      hint: applicantOpenIdHint || '',
      enriched: fields['申請人'],
      inBody: mainBody[applicantKey],
      fieldName: applicantKey
    };
    results.main = await writeWithUserFallback(tenantToken, userToken, function(tok, asUser) {
      return createRecord(tok, mainTableId, mainBody, frontCfg.appToken, asUser);
    });
  } catch (err) {
    errors.push('前台資料庫：' + (err.message || String(err)));
  }

  const accCfg = paymentsAccountingConfig();
  let accTableId = '';
  if (accCfg.appToken && (accCfg.appToken !== frontCfg.appToken || accCfg.tableId !== frontCfg.tableId)) {
    try {
      accTableId = await resolvePaymentsTableId(
        tenantToken,
        accCfg.appToken,
        accCfg.tableId
      );
      if (!accTableId) throw new Error('找不到會計付款資料表');
      const accSchemas = await getTableFieldSchemas(tenantToken, accCfg.appToken, accTableId, schemaCache);
      const accFields = Object.assign({}, fields);
      if (!accFields['申請人'] && accFields._applicantDisplayName) {
        applyApplicantTextFallback(accFields, accSchemas.allowedSet);
      }
      const accBody = await normalizeWriteFields(tenantToken, accTableId, accFields, accCfg.appToken);
      results.accounting = await writeWithUserFallback(tenantToken, userToken, function(tok, asUser) {
        return createRecord(tok, accTableId, accBody, accCfg.appToken, asUser);
      });
    } catch (err) {
      errors.push('會計資料庫：' + (err.message || String(err)));
    }
  }

  if (!results.main && !results.accounting) {
    throw new Error(errors.join('；') || '付款資料寫入失敗');
  }

  const createdRec = (results.main && results.main.data && results.main.data.record)
    || (results.accounting && results.accounting.data && results.accounting.data.record)
    || null;
  if (createdRec && createdRec.fields) {
    const fromRec = createdRec.fields['附件'] || createdRec.fields['檔案'] || createdRec.fields['上傳附件'];
    if (fromRec) fields['附件'] = mergePaymentAttachmentMeta(fromRec, originalAttach);
  }

  try {
    results.approval = await createPaymentApprovalInstance(tenantToken, fields, applicantOpenIdHint, {
      userToken: userToken,
      tableId: paymentTableId,
      recordId: extractRecordId(results.main) || extractRecordId(results.accounting) || '',
      fieldId: attachFieldId
    });
    const recId = extractRecordId(results.main) || extractRecordId(results.accounting);
    if (results.approval && results.approval.ok && results.approval.instanceCode && recId) {
      try {
        await writePaymentApprovalCode(tenantToken, userToken, recId, results.approval.instanceCode);
      } catch (writeErr) {
        errors.push('審批編號未寫回表格：' + (writeErr.message || String(writeErr)));
      }
    } else if (results.approval && !results.approval.ok && results.approval.error) {
      errors.push('Lark 審批：' + results.approval.error);
    }
  } catch (apprErr) {
    results.approval = { ok: false, error: apprErr.message || String(apprErr) };
    errors.push('Lark 審批：' + results.approval.error);
  }

  if (!results.approval || !results.approval.ok) {
    await rollbackCreatedPaymentRecords(tenantToken, userToken, [
      { recordId: extractRecordId(results.main), tableId: paymentTableId, appToken: frontCfg.appToken },
      { recordId: extractRecordId(results.accounting), tableId: accTableId, appToken: accCfg.appToken }
    ]);
    throw new Error((results.approval && results.approval.error) || '審批未送出，付款紀錄未列入已送出清單');
  }

  if (errors.length) results.partialErrors = errors;

  const primary = results.main || results.accounting;
  const primaryData = primary && primary.data ? primary.data : {};
  const outRecord = primaryData.record
    ? Object.assign({}, primaryData.record, {
        fields: Object.assign({}, (primaryData.record.fields || {}), {
          '審批編號': (results.approval && results.approval.instanceCode) || (primaryData.record.fields || {})['審批編號'] || '',
          '狀態': (primaryData.record.fields || {})['狀態'] || '審批中'
        })
      })
    : null;

  return {
    code: 0,
    data: outRecord ? Object.assign({}, primaryData, { record: outRecord }) : primaryData,
    main: results.main,
    accounting: results.accounting,
    partialErrors: results.partialErrors || [],
    enrichedFields: fields,
    applicantDebug: results.applicantDebug || null,
    approval: results.approval || null,
    rolledBack: !!results.rolledBack
  };
}

async function rollbackCreatedPaymentRecords(tenantToken, userToken, items) {
  let any = false;
  for (let i = 0; i < (items || []).length; i++) {
    const item = items[i] || {};
    if (!item.recordId || !item.tableId || !item.appToken) continue;
    try {
      await writeWithUserFallback(tenantToken, userToken, function(tok, asUser) {
        return deleteRecord(tok, item.tableId, item.recordId, item.appToken, asUser);
      });
      any = true;
    } catch (err) {
      try {
        await deleteRecord(tenantToken, item.tableId, item.recordId, item.appToken, false);
        any = true;
      } catch (err2) {}
    }
  }
  return any;
}

function hasApplicantTextFallback(body, allowedSet) {
  const fallbacks = ['申請人姓名', '申请人姓名', '申請人名稱', '申请人', '申請人文字'];
  return fallbacks.some(function(name) { return allowedSet[name] && body[name]; });
}

async function inspectWikiBitableTarget(accessToken, wikiUrl, projectName) {
  try {
    const appToken = await resolveBitableAppTokenFromUrl(accessToken, wikiUrl);
    await ensureBitableReady(accessToken, appToken);
    const tables = await listBitableTables(accessToken, appToken);
    const tableMap = await resolveArchiveTableMap(accessToken, appToken);
    const tableNames = {};
    Object.keys(tableMap).forEach(function(key) {
      const found = tables.find(function(t) { return t.table_id === tableMap[key]; });
      tableNames[key] = found ? found.name : tableMap[key];
    });
    return { mode: 'direct', appToken: appToken, tableNames: tableNames };
  } catch (err) {
    if (!isArchiveTemplateConfigured()) throw err;
    return {
      mode: 'template_copy',
      templateConfigured: true,
      note: '封存時將在知識庫內複製範本頁面並寫入資料'
    };
  }
}

function getLinkIds(linkField) {
  if (!linkField) return [];
  if (linkField.record_ids) return linkField.record_ids.slice();
  if (linkField.link_record_ids) return linkField.link_record_ids.slice();
  if (typeof linkField === 'string') return [linkField];
  if (Array.isArray(linkField)) {
    var ids = [];
    linkField.forEach(function(item) {
      if (!item) return;
      if (typeof item === 'string') ids.push(item);
      else if (item.record_ids) ids = ids.concat(item.record_ids);
      else if (item.link_record_ids) ids = ids.concat(item.link_record_ids);
      else if (item.record_id) ids.push(item.record_id);
      else if (item.id) ids.push(item.id);
    });
    return ids;
  }
  return [];
}

function getLinkText(linkField) {
  if (!linkField) return '';
  if (linkField.text_arr && linkField.text_arr[0]) return linkField.text_arr[0];
  if (Array.isArray(linkField) && linkField[0]) {
    if (linkField[0].text_arr && linkField[0].text_arr[0]) return linkField[0].text_arr[0];
    if (linkField[0].text) return linkField[0].text;
  }
  return '';
}

function getProjectWiIds(proj) {
  return getLinkIds((proj.fields || {})['工作項目']);
}

function getProjectNameFromWiFields(wiFields, projects) {
  if (!wiFields) return '';
  var text = getLinkText(wiFields['所屬標案']);
  if (text) return text;
  var ids = getLinkIds(wiFields['所屬標案']);
  if (ids[0]) {
    var proj = projects.find(function(p) { return p.record_id === ids[0]; });
    if (proj) return (proj.fields && proj.fields['標案名稱']) || '';
  }
  return '';
}

function gatherWorkitemsForProject(proj, allWorkitems, allProjects) {
  var f = proj.fields || {};
  var pname = f['標案名稱'] || '';
  var projId = proj.record_id;
  var result = [];
  var seen = {};
  getProjectWiIds(proj).forEach(function(id) {
    var wi = allWorkitems.find(function(w) { return w.record_id === id; });
    if (wi) { seen[wi.record_id] = 1; result.push(wi); }
  });
  allWorkitems.forEach(function(wi) {
    if (seen[wi.record_id]) return;
    var linkedIds = getLinkIds(wi.fields['所屬標案']);
    if (linkedIds.indexOf(projId) >= 0) {
      seen[wi.record_id] = 1;
      result.push(wi);
      return;
    }
    if (pname && getProjectNameFromWiFields(wi.fields, allProjects) === pname) {
      seen[wi.record_id] = 1;
      result.push(wi);
    }
  });
  return result;
}

function getExpenseProjIds(f) {
  return getLinkIds(f['所數標案'] || f['所屬標案']);
}

function cloneFields(fields) {
  return JSON.parse(JSON.stringify(fields || {}));
}

function makeWikiLink(url) {
  const text = url.replace(/^https?:\/\//, '');
  return { link: url, text: text.length > 48 ? text.slice(0, 48) + '…' : text };
}

async function gatherProjectRelatedFullScan(token, projectId, cfg, readOpts) {
  const appToken = cfg.appToken;
  const jobs = [
    getRecords(token, cfg.tables.projects, appToken, readOpts),
    getRecords(token, cfg.tables.workitems, appToken, readOpts),
    getRecords(token, cfg.tables.tasks, appToken, readOpts),
    getRecords(token, cfg.tables.expenses, appToken, readOpts),
    getRecords(token, cfg.tables.designs, appToken, readOpts),
    getRecords(token, cfg.tables.journal, appToken, readOpts)
  ];
  if (cfg.tables.milestones) {
    jobs.push(getRecords(token, cfg.tables.milestones, appToken, readOpts).catch(function() { return []; }));
  } else {
    jobs.push(Promise.resolve([]));
  }
  const [projects, workitems, tasks, expenses, designs, journalAll, milestonesAll] = await Promise.all(jobs);
  const proj = projects.find(function(p) { return p.record_id === projectId; });
  if (!proj) throw new Error('找不到標案');

  const workitemsRel = gatherWorkitemsForProject(proj, workitems, projects);
  const wiIdSet = {};
  workitemsRel.forEach(function(w) { wiIdSet[w.record_id] = 1; });

  const tasksRel = tasks.filter(function(t) {
    return getLinkIds(t.fields['所屬工作項目']).some(function(id) { return wiIdSet[id]; });
  });
  const expensesRel = expenses.filter(function(e) {
    var wiIds = getLinkIds(e.fields['所屬工作項目']);
    if (wiIds.some(function(id) { return wiIdSet[id]; })) return true;
    return getExpenseProjIds(e.fields).indexOf(projectId) >= 0;
  });
  const designsRel = designs.filter(function(d) {
    return getLinkIds(d.fields['所屬工作項目']).some(function(id) { return wiIdSet[id]; });
  });
  const journal = journalAll.filter(function(r) { return journalBelongsToProject(r, projectId); });
  const milestonesRel = (milestonesAll || []).filter(function(m) {
    return getLinkIds((m.fields || {})['所屬標案']).indexOf(projectId) >= 0;
  });

  return {
    project: proj,
    workitems: workitemsRel,
    tasks: tasksRel,
    expenses: expensesRel,
    designs: designsRel,
    journal: journal,
    milestones: milestonesRel
  };
}

async function gatherProjectRelatedScoped(token, projectId, cfg, readOpts, appToken) {
  const proj = await getRecordById(token, cfg.tables.projects, projectId, appToken, readOpts);
  if (!proj) throw new Error('找不到標案');

  const linkedWiIds = getProjectWiIds(proj);
  const [workitemsByProj, linkedWorkitems] = await Promise.all([
    searchRecordsByLinkFieldsAny(token, cfg.tables.workitems, '所屬標案', [projectId], appToken, readOpts),
    batchGetRecords(token, cfg.tables.workitems, linkedWiIds, appToken, readOpts)
  ]);
  let workitemsRel = gatherWorkitemsForProject(proj, mergeRecordsById(workitemsByProj, linkedWorkitems), [proj]);
  if (!workitemsRel.length) {
    const allWorkitems = await getRecords(token, cfg.tables.workitems, appToken, readOpts);
    workitemsRel = gatherWorkitemsForProject(proj, allWorkitems, [proj]);
  }

  const wiIds = workitemsRel.map(function(w) { return w.record_id; });
  const wiIdSet = {};
  wiIds.forEach(function(id) { wiIdSet[id] = 1; });

  const [tasksRel, expensesByWi, expensesByProjA, expensesByProjB, journalByA, journalByB, designsRel, milestonesRel] = await Promise.all([
    searchRecordsByLinkFieldsAny(token, cfg.tables.tasks, '所屬工作項目', wiIds, appToken, readOpts),
    searchRecordsByLinkFieldsAny(token, cfg.tables.expenses, '所屬工作項目', wiIds, appToken, readOpts),
    searchRecordsByLinkFieldsAny(token, cfg.tables.expenses, '所數標案', [projectId], appToken, readOpts),
    searchRecordsByLinkFieldsAny(token, cfg.tables.expenses, '所屬標案', [projectId], appToken, readOpts),
    searchRecordsByLinkFieldsAny(token, cfg.tables.journal, '所屬標案', [projectId], appToken, readOpts),
    searchRecordsByLinkFieldsAny(token, cfg.tables.journal, '所屬專案', [projectId], appToken, readOpts),
    searchRecordsByLinkFieldsAny(token, cfg.tables.designs, '所屬工作項目', wiIds, appToken, readOpts),
    cfg.tables.milestones
      ? searchRecordsByLinkFieldsAny(token, cfg.tables.milestones, '所屬標案', [projectId], appToken, readOpts).catch(function() { return []; })
      : Promise.resolve([])
  ]);
  const expensesRel = mergeRecordsById(expensesByWi, expensesByProjA, expensesByProjB).filter(function(e) {
    var ewiIds = getLinkIds(e.fields['所屬工作項目']);
    if (ewiIds.some(function(id) { return wiIdSet[id]; })) return true;
    return getExpenseProjIds(e.fields).indexOf(projectId) >= 0;
  });
  const journal = mergeRecordsById(journalByA, journalByB).filter(function(r) {
    return journalBelongsToProject(r, projectId);
  });

  return {
    project: proj,
    workitems: workitemsRel,
    tasks: tasksRel,
    expenses: expensesRel,
    designs: designsRel,
    journal: journal,
    milestones: milestonesRel || []
  };
}

async function gatherProjectRelated(token, projectId) {
  const cfg = getOperationalBitableConfig();
  const readOpts = { userIdType: 'open_id' };
  const appToken = cfg.appToken;
  try {
    return await gatherProjectRelatedScoped(token, projectId, cfg, readOpts, appToken);
  } catch (scopedErr) {
    console.warn('標案範圍查詢失敗，改為全表讀取', scopedErr.message || scopedErr);
    return gatherProjectRelatedFullScan(token, projectId, cfg, readOpts);
  }
}

// ══════════════════════════════════════════════════════
// AI 分析
// ══════════════════════════════════════════════════════

function summarizeTasksForPrompt(tasks) {
  return tasks.map(function(t) {
    const f = t.fields || {};
    const due = f['預計完成日'] ? new Date(f['預計完成日']).toISOString().slice(0, 10) : '無期限';
    const overdueDays = f['預計完成日'] ? Math.floor((Date.now() - f['預計完成日']) / 86400000) : null;
    const progress = f['進度數值'] || 0;
    const isOverdue = overdueDays !== null && overdueDays > 0 && progress < 100;
    return {
      name: f['任務名稱'] || '未命名任務',
      status: f['進度狀態'] || '未開始',
      progress: progress,
      due: due,
      overdueDays: isOverdue ? overdueDays : 0
    };
  });
}

function summarizeExpensesForPrompt(expenses) {
  let total = 0;
  expenses.forEach(function(e) {
    total += parseFloat((e.fields || {})['實際金額']) || 0;
  });
  return { count: expenses.length, totalSpent: total };
}

function summarizeWorkitemsForPrompt(workitems) {
  return workitems.map(function(w) {
    const f = w.fields || {};
    return {
      name: f['工作項目名稱'] || '未命名',
      assignee: personDisplayName(f['負責夥伴']) || '未指定',
      weight: f['權重'] || 0
    };
  });
}

function buildAnalysisPromptText(bundle) {
  const proj = bundle.project.fields || {};
  const budget = parseFloat(proj['合約金額']) || 0;
  const available = parseFloat(proj['可用成本']) || 0;

  const data = {
    專案名稱: proj['標案名稱'] || '未命名標案',
    合約金額: budget,
    可用成本: available,
    工作項目: summarizeWorkitemsForPrompt(bundle.workitems),
    任務清單: summarizeTasksForPrompt(bundle.tasks),
    支出彙總: summarizeExpensesForPrompt(bundle.expenses)
  };

  return '你是專案管理分析助理。根據以下 JSON 格式的專案資料，進行分析。\n\n'
    + '專案資料：\n' + JSON.stringify(data, null, 2) + '\n\n'
    + '請只回傳 JSON，不要有任何其他文字、不要用 markdown 標記（不要加 ```json），格式如下：\n'
    + '{\n'
    + '  "progress_summary": "1-2句話說明目前處於哪個階段，是否符合預定時程",\n'
    + '  "risk_alert": "列出逾期或有風險的任務，包含逾期天數與可能影響；若無逾期則寫「目前無逾期風險」",\n'
    + '  "cost_analysis": "目前花費是否符合預算、有無超支風險，1-2句話",\n'
    + '  "team_allocation": "根據工作項目的負責夥伴，說明分工現況，2-3句話",\n'
    + '  "next_actions": "2-3條具體、可執行的下一步建議，用「、」分隔"\n'
    + '}\n\n'
    + '每個欄位請簡潔，整份 JSON 控制在 800 字以內；risk_alert 若有多項請用「1.」「2.」編號且每項換行；編號標題用【高風險】【中風險】等標記。\n'
    + '語氣專業、直接，不要客套話，不要編造資料中沒有的內容。';
}

// ── 呼叫 Claude API ──
async function callClaudeApi(messages, options) {
  const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim();
  if (!apiKey) throw new Error('缺少 ANTHROPIC_API_KEY 環境變數');
  const body = {
    model: (options && options.model) || 'claude-sonnet-4-6',
    max_tokens: (options && options.maxTokens) || 1024,
    messages: messages
  };
  if (options && options.tools) body.tools = options.tools;
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (data.type === 'error') {
    throw new Error('Claude API error: ' + (data.error && data.error.message || JSON.stringify(data)));
  }
  return data;
}

function extractClaudeText(data) {
  const blocks = (data.content || []).filter(function(b) { return b.type === 'text'; });
  return blocks.map(function(b) { return b.text; }).join('\n').trim();
}

function parseClaudeJson(text) {
  let cleaned = String(text || '').trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    throw new Error('Claude 回傳非合法 JSON：' + cleaned.slice(0, 200));
  }
}

function calcTaskCompletionPct(tasks) {
  const list = tasks || [];
  if (!list.length) return 0;
  let sum = 0;
  list.forEach(function(t) {
    const f = t.fields || {};
    const p = parseFloat(f['進度數值']) || 0;
    const status = f['進度狀態'] || '';
    if (status === '已完成' || p >= 100) sum += 100;
    else sum += Math.min(100, Math.max(0, p));
  });
  return Math.round(sum / list.length);
}

function countOverdueTasks(tasks) {
  return summarizeTasksForPrompt(tasks || []).filter(function(t) { return t.overdueDays > 0; }).length;
}

function getLatestJournalDayMerge(journalRecords, taskMap) {
  const byDay = {};
  (journalRecords || []).forEach(function(r) {
    const ts = journalRecordTs(r);
    if (!ts) return;
    const d = new Date(ts);
    const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    if (!byDay[key]) byDay[key] = [];
    byDay[key].push(r);
  });
  const keys = Object.keys(byDay).sort().reverse();
  if (!keys.length) return { recs: [], merge: null, dateKey: '' };
  const recs = byDay[keys[0]];
  return { recs: recs, merge: mergeJournalSummaries(recs, taskMap), dateKey: keys[0] };
}

function categorizeTasksByStatus(tasks) {
  const result = { done: [], doing: [], block: [], notStarted: [] };
  (tasks || []).forEach(function(t) {
    const f = t.fields || {};
    const name = f['任務名稱'] || '未命名';
    const status = f['進度狀態'] || '';
    const p = parseFloat(f['進度數值']) || 0;
    if (status === '已完成' || p >= 100) result.done.push(name);
    else if (/卡關|阻塞/.test(status)) result.block.push(name);
    else if (p > 0 || /進行|持續/.test(status)) result.doing.push(name);
    else result.notStarted.push(name);
  });
  return result;
}

function formatJournalSummaryText(text) {
  let s = String(text || '').replace(/\s+/g, ' ').trim();
  s = s.replace(/^【.+?】\s*/g, '');
  const slash = s.match(/：(.+)$/);
  if (slash && slash[1]) s = slash[1].trim();
  return s.slice(0, 30);
}

function buildOverallSummaryFromJournal(latestRecs, merged, cats) {
  if (merged && merged.notes && merged.notes.length) {
    const excerpt = formatJournalSummaryText(merged.notes.join(' '));
    if (excerpt) return excerpt;
  }
  const parts = [];
  if (cats.done.length) parts.push('已完成' + cats.done.length + '項');
  if (cats.doing.length) parts.push('進行' + cats.doing.length + '項');
  if (cats.block.length) parts.push('卡關' + cats.block.length + '項');
  if (cats.notStarted.length) parts.push('未開始' + cats.notStarted.length + '項');
  let fallback = parts.join('，');
  if (!fallback) fallback = latestRecs && latestRecs.length ? '已取最近日報' : '本月尚無日報紀錄';
  return fallback.slice(0, 30);
}

function buildJournalSnapshot(journalRecords, tasks, taskMap) {
  const d = new Date();
  const monthLabel = (d.getMonth() + 1) + '月';
  const hasJournal = !!(journalRecords && journalRecords.length);
  const latest = getLatestJournalDayMerge(journalRecords, taskMap);
  let cats = { done: [], doing: [], block: [], notStarted: [] };
  const allTaskNames = (tasks || []).map(function(t) {
    return (t.fields && t.fields['任務名稱']) || '未命名';
  });

  if (latest.merge) {
    cats.done = latest.merge.done.slice();
    cats.doing = latest.merge.doing.slice();
    cats.block = latest.merge.block.slice();
    const listed = {};
    function mark(arr) { arr.forEach(function(n) { listed[n] = 1; }); }
    mark(cats.done);
    mark(cats.doing);
    mark(cats.block);
    latest.merge.tomorrow.forEach(function(n) {
      if (!listed[n]) { cats.doing.push(n); listed[n] = 1; }
    });
    allTaskNames.forEach(function(name) {
      if (!listed[name]) cats.notStarted.push(name);
    });
  }

  const noJournalMsg = '此標案尚無墨日誌日報紀錄，請至墨日誌填寫今日回報。';
  return {
    monthLabel: monthLabel,
    hasJournal: hasJournal && !!latest.merge,
    done: cats.done,
    doing: cats.doing,
    block: cats.block,
    notStarted: cats.notStarted,
    counts: {
      done: cats.done.length,
      doing: cats.doing.length,
      block: cats.block.length,
      notStarted: cats.notStarted.length
    },
    overallSummary: (hasJournal && latest.merge)
      ? buildOverallSummaryFromJournal(latest.recs, latest.merge, cats)
      : noJournalMsg,
    snapshotDate: latest.dateKey || ''
  };
}

function buildTaskAnalysis(bundle, snapshot) {
  const tasks = summarizeTasksForPrompt(bundle.tasks || []);
  const overdue = tasks.filter(function(t) { return t.overdueDays > 0; })
    .sort(function(a, b) { return b.overdueDays - a.overdueDays; });
  const blocked = (snapshot && snapshot.block) ? snapshot.block.slice() : [];
  const parts = [];
  if (blocked.length) {
    parts.push('【卡關】' + blocked.join('、') + '。建議今日確認卡關原因、責任分工與預計解除日。');
  }
  overdue.forEach(function(t) {
    parts.push('【逾期】' + t.name + '（逾期 ' + t.overdueDays + ' 天）：建議立即追蹤進度或調整完成日，避免影響後續時程。');
  });
  if (!parts.length) {
    return '目前無卡關或逾期任務，可維持現有進度；建議持續更新墨日誌以便追蹤。';
  }
  return parts.join('\n\n');
}

function computeProjectMetrics(bundle, journalRecords) {
  const taskMap = buildTaskNameMap(bundle.tasks);
  const completionPct = calcTaskCompletionPct(bundle.tasks);
  const overdueCount = countOverdueTasks(bundle.tasks);
  const weekRecs = journalRecordsOnDay(journalRecords, 7);
  let weekAgoCompletionPct = null;
  let weekAgoOverdueCount = null;
  if (weekRecs.length) {
    const merged = mergeJournalSummaries(weekRecs, taskMap);
    const total = merged.doing.length + merged.done.length + merged.block.length + merged.tomorrow.length;
    if (total) weekAgoCompletionPct = Math.round((merged.done.length / total) * 100);
    weekAgoOverdueCount = merged.block.length;
  }
  let weekDeltaPct = null;
  if (weekAgoCompletionPct != null) weekDeltaPct = completionPct - weekAgoCompletionPct;
  const d = new Date();
  const journalSnapshot = buildJournalSnapshot(journalRecords, bundle.tasks, taskMap);
  return {
    completionPct: completionPct,
    overdueCount: overdueCount,
    weekDeltaPct: weekDeltaPct,
    weekAgoCompletionPct: weekAgoCompletionPct,
    weekAgoOverdueCount: weekAgoOverdueCount,
    analysisDate: d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'),
    journalSnapshot: journalSnapshot,
    taskAnalysis: buildTaskAnalysis(bundle, journalSnapshot)
  };
}

async function runProjectAnalysis(projectId, larkToken) {
  const bundle = await gatherProjectRelatedWithJournal(larkToken, projectId);
  const metrics = computeProjectMetrics(bundle, bundle.journal || []);
  const promptText = buildAnalysisPromptText(bundle);
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const maxTokens = attempt === 0 ? 2048 : 4096;
    const claudeRes = await callClaudeApi([
      { role: 'user', content: promptText }
    ], { maxTokens });
    const text = extractClaudeText(claudeRes);
    try {
      const analysis = parseClaudeJson(text);
      return { bundle: bundle, analysis: analysis, metrics: metrics };
    } catch (err) {
      lastError = err;
      if (claudeRes.stop_reason === 'max_tokens' || attempt === 0) continue;
      throw err;
    }
  }
  throw lastError || new Error('Claude 分析失敗');
}

function notifyTrim(text, maxLen) {
  maxLen = maxLen || 300;
  const s = String(text || '').replace(/\r/g, '').trim();
  if (!s) return '';
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1) + '…';
}

function formatAnalysisNotifyMessage(projectName, analysis, metrics) {
  metrics = metrics || {};
  analysis = analysis || {};
  const lines = [];
  lines.push('【AI 分析完成】');
  lines.push('----------------');
  lines.push('專案：' + (projectName || '專案') + (metrics.analysisDate ? '（' + metrics.analysisDate + '）' : ''));
  lines.push('');
  if (metrics.completionPct != null) {
    let kpi = '完成度 ' + metrics.completionPct + '%｜逾期 ' + (metrics.overdueCount != null ? metrics.overdueCount : '—') + ' 件';
    if (metrics.weekDeltaPct != null) {
      kpi += '｜較上週 ' + (metrics.weekDeltaPct >= 0 ? '+' : '') + metrics.weekDeltaPct + '%';
    }
    lines.push(kpi);
    lines.push('');
  }
  function section(num, title, body) {
    const t = notifyTrim(body, 280);
    if (!t) return;
    lines.push('■ ' + num + '. ' + title);
    lines.push(t);
    lines.push('');
  }
  section('1', '進度概況', analysis.progress_summary);
  section('2', '風險與逾期', analysis.risk_alert);
  section('3', '成本分析', analysis.cost_analysis);
  section('4', '人力分工', analysis.team_allocation);
  section('5', '下一步建議', analysis.next_actions);
  lines.push('-- 璽墨專案管理 --');
  return lines.join('\n');
}

function formatLatestFollowupNotify(question, reply) {
  const ts = new Date().toLocaleString('zh-TW', { hour12: false });
  return [
    '【AI 追問回覆】' + ts,
    '----------------',
    'Q：' + notifyTrim(question, 200),
    '',
    'A：' + notifyTrim(reply, 500),
    '',
    '-- 璽墨專案管理 --'
  ].join('\n');
}

async function saveAnalysisRecord(larkToken, userToken, projectId, analysis, triggeredByOpenId, extras) {
  extras = extras || {};
  const tableId = tableIdFor('ai_analysis');
  if (!tableId) throw new Error('未設定 AI 分析表（LARK_TABLE_AI_ANALYSIS）');
  const appToken = appTokenForTable('ai_analysis');
  const fields = {
    '專案': [projectId],
    '日期': Date.now(),
    '進度概況': analysis.progress_summary || '',
    '風險與逾期': analysis.risk_alert || '',
    '成本分析': analysis.cost_analysis || '',
    '人力分工': analysis.team_allocation || '',
    '下一步建議': analysis.next_actions || '',
    '通知摘要': formatAnalysisNotifyMessage(extras.projectName, analysis, extras.metrics)
    // 「分析時間」為 Lark 自動建立時間欄位，不需手動寫入
  };
  if (triggeredByOpenId) fields['觸發人'] = [{ id: triggeredByOpenId }];
  const normalized = await normalizeWriteFields(larkToken, tableId, fields, appToken);
  const notifyDropped = fields['通知摘要'] && !normalized['通知摘要'];
  const triggerDropped = triggeredByOpenId && !normalized['觸發人'];
  const writeFn = userToken ? writePreferUserFirst : writeWithUserFallback;
  const result = await writeFn(larkToken, userToken, function(tok, asUser) {
    return createRecord(tok, tableId, normalized, appToken, asUser);
  });
  if (notifyDropped) result._notifyFieldMissing = '通知摘要';
  if (triggerDropped) result._triggerFieldMissing = true;
  return result;
}

// 把追問對話存回同一筆分析紀錄（累加寫入「追問紀錄」欄位）
async function appendFollowupToRecord(larkToken, userToken, analysisRecordId, question, reply) {
  const tableId = tableIdFor('ai_analysis');
  if (!tableId) throw new Error('未設定 AI 分析表（LARK_TABLE_AI_ANALYSIS）');
  const appToken = appTokenForTable('ai_analysis');
  const existing = await getRecords(larkToken, tableId, appToken);
  const rec = existing.find(function(r) { return r.record_id === analysisRecordId; });
  const prevText = (rec && rec.fields && rec.fields['追問紀錄']) || '';
  const timestamp = new Date().toLocaleString('zh-TW', { hour12: false });
  const newLine = '[' + timestamp + ']\nQ: ' + question + '\nA: ' + reply;
  const merged = prevText ? (prevText + '\n\n' + newLine) : newLine;
  const latestNotify = formatLatestFollowupNotify(question, reply);
  const normalized = await normalizeWriteFields(larkToken, tableId, {
    '追問紀錄': merged,
    '最新追問': latestNotify
  }, appToken);
  const followDropped = latestNotify && !normalized['最新追問'];
  const writeFn = userToken ? writePreferUserFirst : writeWithUserFallback;
  const result = await writeFn(larkToken, userToken, function(tok, asUser) {
    return updateRecord(tok, tableId, analysisRecordId, normalized, appToken, asUser);
  });
  if (followDropped) result._notifyFieldMissing = '最新追問';
  return result;
}

// ── 追問：從資料庫查詢（日報／任務／支出），不依賴對話歷史 ──
const DESIGN_CAT_MARKER = '__XIMA_DSG__';

function parseFieldTs(val) {
  if (val == null || val === '') return null;
  if (typeof val === 'number') return val;
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d.getTime();
}

function journalRecordTs(rec) {
  const f = (rec && rec.fields) || {};
  const keys = ['日期', '日報日期', '日誌日期'];
  for (let i = 0; i < keys.length; i++) {
    const ts = parseFieldTs(f[keys[i]]);
    if (ts) return ts;
  }
  return null;
}

function journalBelongsToProject(rec, projectId) {
  const f = (rec && rec.fields) || {};
  return getLinkIds(f['所屬標案'] || f['所屬專案']).indexOf(projectId) >= 0;
}

function stripDesignMarkerFromNote(text) {
  const idx = String(text || '').indexOf(DESIGN_CAT_MARKER);
  if (idx < 0) return String(text || '').trim();
  return String(text).slice(0, idx).trim();
}

function dayStartMs(daysAgo) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (daysAgo || 0));
  return d.getTime();
}

function formatDayLabel(daysAgo) {
  const d = new Date(dayStartMs(daysAgo));
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
    + (daysAgo === 0 ? '（今天）' : ('（' + daysAgo + '天前）'));
}

function buildTaskNameMap(tasks) {
  const map = {};
  (tasks || []).forEach(function(t) {
    map[t.record_id] = (t.fields && t.fields['任務名稱']) || '未命名任務';
  });
  return map;
}

function journalRecordsOnDay(journalRecords, daysAgo) {
  const start = dayStartMs(daysAgo);
  const end = start + 86400000;
  return (journalRecords || []).filter(function(r) {
    const ts = journalRecordTs(r);
    return ts != null && ts >= start && ts < end;
  });
}

function summarizeJournalRecord(rec, taskMap) {
  const f = (rec && rec.fields) || {};
  function names(key) {
    return getLinkIds(f[key]).map(function(id) { return taskMap[id] || id; });
  }
  const note = stripDesignMarkerFromNote(f['備註'] || f['日誌內容'] || f['內容'] || '');
  return {
    doing: names('進行中任務'),
    done: names('已完成今日任務'),
    block: names('卡關任務'),
    tomorrow: names('明日預計任務'),
    note: note ? note.slice(0, 400) : ''
  };
}

function mergeJournalSummaries(recs, taskMap) {
  const merged = { doing: [], done: [], block: [], tomorrow: [], notes: [] };
  (recs || []).forEach(function(r) {
    const s = summarizeJournalRecord(r, taskMap);
    ['doing', 'done', 'block', 'tomorrow'].forEach(function(k) {
      s[k].forEach(function(name) {
        if (merged[k].indexOf(name) < 0) merged[k].push(name);
      });
    });
    if (s.note && merged.notes.indexOf(s.note) < 0) merged.notes.push(s.note);
  });
  return merged;
}

function summarizeJournalDayPoint(journalRecords, taskMap, daysAgo) {
  const recs = journalRecordsOnDay(journalRecords, daysAgo);
  const label = formatDayLabel(daysAgo);
  if (!recs.length) {
    return { 日期: label, 有日報: false, 說明: '此日無日報紀錄' };
  }
  const merged = mergeJournalSummaries(recs, taskMap);
  return {
    日期: label,
    有日報: true,
    進行中: merged.doing,
    今日完成: merged.done,
    卡關: merged.block,
    明日預計: merged.tomorrow,
    備註摘要: merged.notes.join(' / ').slice(0, 500)
  };
}

function buildCompactProjectSnapshot(bundle) {
  const tasks = summarizeTasksForPrompt(bundle.tasks || []);
  const overdue = tasks.filter(function(t) { return t.overdueDays > 0; });
  const done = tasks.filter(function(t) { return t.progress >= 100 || t.status === '已完成'; });
  const inProgress = tasks.filter(function(t) { return t.progress > 0 && t.progress < 100 && t.status !== '已完成'; });
  return {
    任務總數: tasks.length,
    已完成: done.length,
    進行中: inProgress.length,
    逾期中: overdue.length,
    逾期任務: overdue.slice(0, 10).map(function(t) { return t.name + '（逾期' + t.overdueDays + '天）'; }),
    支出合計: summarizeExpensesForPrompt(bundle.expenses || []).totalSpent
  };
}

function buildSpendingInRange(expenses, daysAgoStart, daysAgoEnd) {
  const from = dayStartMs(daysAgoEnd);
  const to = dayStartMs(daysAgoStart) + 86400000;
  let total = 0;
  let count = 0;
  (expenses || []).forEach(function(e) {
    const ts = parseFieldTs((e.fields || {})['日期']);
    if (ts == null || ts < from || ts >= to) return;
    total += parseFloat((e.fields || {})['實際金額']) || 0;
    count++;
  });
  return {
    區間: formatDayLabel(daysAgoEnd) + ' ~ ' + formatDayLabel(daysAgoStart),
    筆數: count,
    合計: total
  };
}

function parseDaysAgoFromQuestion(question) {
  const text = String(question || '');
  const days = [];
  if (/今天|目前|現在|今日/.test(text)) days.push(0);
  if (/昨天/.test(text)) days.push(1);
  if (/前天/.test(text)) days.push(2);
  if (/三天前|3天前/.test(text)) days.push(3);
  if (/上週|上星期|一週前|1週前|7天前|七天前/.test(text)) days.push(7);
  if (/兩週前|二週前|14天前|兩星期前/.test(text)) days.push(14);
  if (/上個月|30天前/.test(text)) days.push(30);
  const unique = [];
  days.forEach(function(d) { if (unique.indexOf(d) < 0) unique.push(d); });
  if (/差|比較|對比|變化|進展|跟上週|跟上次/.test(text)) {
    if (unique.indexOf(0) < 0) unique.unshift(0);
    if (unique.length < 2) unique.push(7);
  }
  if (!unique.length) unique.push(0);
  return unique.sort(function(a, b) { return a - b; });
}

function journalCompletionPct(point) {
  if (!point || !point.有日報) return null;
  const total = (point.進行中 || []).length + (point.今日完成 || []).length + (point.卡關 || []).length + (point.明日預計 || []).length;
  if (!total) return null;
  return Math.round(((point.今日完成 || []).length / total) * 100);
}

function buildFollowupAnswerHints(bundle, taskMap, userQuestion) {
  const daysPoints = parseDaysAgoFromQuestion(userQuestion);
  const journalRecords = bundle.journal || [];
  const hints = [];
  const taskPct = calcTaskCompletionPct(bundle.tasks || []);
  hints.push('目前任務整體完成度約 ' + taskPct + '%');
  daysPoints.forEach(function(d) {
    const pt = summarizeJournalDayPoint(journalRecords, taskMap, d);
    const dayLabel = formatDayLabel(d).replace(/（.+）$/, '');
    if (pt.有日報) {
      const pct = journalCompletionPct(pt);
      hints.push(dayLabel + '日報：完成 ' + (pt.今日完成 || []).length + ' 項、進行中 ' + (pt.進行中 || []).length + ' 項、卡關 ' + (pt.卡關 || []).length + ' 項'
        + (pct != null ? '（日報完成度約 ' + pct + '%）' : ''));
    } else {
      hints.push(dayLabel + '：無日報紀錄');
    }
  });
  const overdue = countOverdueTasks(bundle.tasks || []);
  if (overdue) hints.push('目前逾期任務 ' + overdue + ' 件');
  const snap = buildCompactProjectSnapshot(bundle);
  if (snap.逾期任務 && snap.逾期任務.length) {
    hints.push('逾期項目：' + snap.逾期任務.slice(0, 3).join('、'));
  }
  return hints;
}

function buildFollowupDbContext(bundle, taskMap, userQuestion) {
  const daysPoints = parseDaysAgoFromQuestion(userQuestion);
  const journalRecords = bundle.journal || [];
  const timePoints = daysPoints.map(function(d) {
    return summarizeJournalDayPoint(journalRecords, taskMap, d);
  });
  const spending = [];
  if (daysPoints.length >= 2) {
    const maxDay = Math.max.apply(null, daysPoints);
    spending.push(buildSpendingInRange(bundle.expenses, 0, maxDay));
  } else {
    spending.push(buildSpendingInRange(bundle.expenses, 0, 7));
  }
  return {
    專案名稱: (bundle.project.fields || {})['標案名稱'] || '未命名',
    回答參考摘要: buildFollowupAnswerHints(bundle, taskMap, userQuestion),
    查詢時間點: timePoints,
    任務現況: buildCompactProjectSnapshot(bundle),
    支出區間: spending
  };
}

function buildFollowupSystemPrompt(context, question) {
  return '你是專案管理分析助理。下方「內部資料」僅供你閱讀，禁止原樣貼給使用者。\n\n'
    + '【回答規則】\n'
    + '1. 用繁體中文、口語化，像 PM 向主管口頭匯報\n'
    + '2. 第一句直接回答問題（比較、升降、好壞）\n'
    + '3. 再用 2～4 個簡短要點補充關鍵數字與風險，每點一行，以「·」開頭\n'
    + '4. 禁止：JSON、欄位名、Markdown（##、---、| 表格、**）、「資料來源」「查詢時間點」等系統用語\n'
    + '5. 數字融入句子（例：「目前完成約 16%，較上週…」），不要列報表或表格\n'
    + '6. 優先參考「回答參考摘要」，需要細節時再查內部其他欄位\n'
    + '7. 全篇 300 字以內\n\n'
    + '【內部資料】\n' + JSON.stringify(context, null, 2) + '\n\n'
    + '【使用者問題】\n' + question;
}

function humanizeFollowupReply(text) {
  let s = String(text || '').trim();
  s = s.replace(/^#{1,6}\s+/gm, '');
  s = s.replace(/^-{3,}\s*$/gm, '');
  s = s.replace(/^\|.+\|\s*$/gm, '');
  s = s.replace(/\*\*/g, '');
  s = s.replace(/^.*(?:資料來源|查詢時間點|資料庫即時查詢|Lark 資料庫).*$/gm, '');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

async function gatherProjectRelatedWithJournal(token, projectId) {
  return gatherProjectRelated(token, projectId);
}

const AI_FOLLOWUP_TOOLS = [
  {
    name: 'get_journal_summary',
    description: '查詢此專案在指定天數前的日報摘要。days_ago=0 表示今天，7 表示一週前。',
    input_schema: {
      type: 'object',
      properties: {
        days_ago: { type: 'number', description: '幾天前（0=今天）' }
      },
      required: ['days_ago']
    }
  },
  {
    name: 'compare_periods',
    description: '比較兩個時間點的日報與任務現況差異。',
    input_schema: {
      type: 'object',
      properties: {
        days_ago_a: { type: 'number', description: '較近時間點（0=今天）' },
        days_ago_b: { type: 'number', description: '較早時間點（如 7=一週前）' }
      },
      required: ['days_ago_a', 'days_ago_b']
    }
  },
  {
    name: 'get_design_status',
    description: '查詢此專案的設計任務：進度、設計師、預算與實際花費。',
    input_schema: {
      type: 'object',
      properties: {},
      required: []
    }
  }
];

function summarizeDesignsForTool(designs) {
  return (designs || []).map(function(d) {
    const f = d.fields || {};
    return {
      name: f['主類別'] || f['設計項目名稱'] || '未命名',
      status: f['進度狀態'] || '未開始',
      designer: personDisplayName(f['設計師']) || '未指定',
      budget: f['預算金費'] || f['預算'] || 0,
      spent: f['實際花費'] || 0
    };
  });
}

function executeFollowupTool(name, input, bundle, taskMap) {
  if (name === 'get_design_status') {
    return JSON.stringify(summarizeDesignsForTool(bundle.designs || []));
  }
  if (name === 'get_journal_summary') {
    const daysAgo = Number(input && input.days_ago) || 0;
    return JSON.stringify(summarizeJournalDayPoint(bundle.journal || [], taskMap, daysAgo));
  }
  if (name === 'compare_periods') {
    const a = Number(input && input.days_ago_a) || 0;
    const b = Number(input && input.days_ago_b) || 7;
    return JSON.stringify({
      較近: summarizeJournalDayPoint(bundle.journal || [], taskMap, a),
      較早: summarizeJournalDayPoint(bundle.journal || [], taskMap, b),
      任務現況: buildCompactProjectSnapshot(bundle)
    });
  }
  return JSON.stringify({ error: 'unknown tool: ' + name });
}

async function runFollowupWithTools(messages, bundle, taskMap) {
  let currentMessages = messages.slice();
  for (let round = 0; round < 4; round++) {
    const claudeRes = await callClaudeApi(currentMessages, {
      maxTokens: 800,
      tools: AI_FOLLOWUP_TOOLS
    });
    const toolUses = (claudeRes.content || []).filter(function(b) { return b.type === 'tool_use'; });
    if (!toolUses.length) {
      const text = humanizeFollowupReply(extractClaudeText(claudeRes));
      if (text) return text;
      throw new Error('Claude 未回傳有效內容');
    }
    const toolResults = toolUses.map(function(tu) {
      return {
        type: 'tool_result',
        tool_use_id: tu.id,
        content: executeFollowupTool(tu.name, tu.input || {}, bundle, taskMap)
      };
    });
    currentMessages = currentMessages.concat([
      { role: 'assistant', content: claudeRes.content },
      { role: 'user', content: toolResults }
    ]);
  }
  throw new Error('追問查詢次數過多，請簡化問題後再試');
}

async function runProjectFollowup(projectId, larkToken, userQuestion) {
  const bundle = await gatherProjectRelatedWithJournal(larkToken, projectId);
  const taskMap = buildTaskNameMap(bundle.tasks);
  const ctx = buildFollowupDbContext(bundle, taskMap, userQuestion);
  const messages = [{
    role: 'user',
    content: buildFollowupSystemPrompt(ctx, userQuestion)
  }];
  return runFollowupWithTools(messages, bundle, taskMap);
}

async function batchCreateRecords(token, appToken, tableId, fieldsList, tableLabel) {
  if (!fieldsList.length) return [];
  const created = [];
  const chunkSize = 100;
  const label = tableLabel || tableId;
  for (let i = 0; i < fieldsList.length; i += chunkSize) {
    const chunk = fieldsList.slice(i, i + chunkSize);
    const url = BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables/' + encodeURIComponent(tableId) + '/records/batch_create?user_id_type=open_id';
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ records: chunk.map(function(fields) { return { fields: fields }; }) })
    });
    const data = await res.json();
    if (data.code !== 0) throw new Error(label + '：' + (data.msg || 'batch_create failed'));
    if (data.data && data.data.records) created.push.apply(created, data.data.records);
  }
  return created;
}

function stripArchiveFieldsByTypes(fields, fieldMeta, typeMap) {
  const out = Object.assign({}, fields || {});
  Object.keys(out).forEach(function(name) {
    const meta = fieldMeta[name];
    if (meta && typeMap[meta.type]) delete out[name];
  });
  return out;
}

function softenArchiveFieldsList(fieldsList, fieldMeta, level) {
  return fieldsList.map(function(fields) {
    if (level === 1) {
      return stripArchiveFieldsByTypes(fields, fieldMeta, { 3: 1, 4: 1 });
    }
    if (level === 2) {
      return stripArchiveFieldsByTypes(fields, fieldMeta, { 3: 1, 4: 1, 11: 1, 15: 1 });
    }
    const out = {};
    const keepKeys = ['標案名稱', '工作項目名稱', '任務名稱', '支出細項', '主類別', '設計項目名稱', '里程碑名稱', '標題', '名稱'];
    keepKeys.forEach(function(k) {
      if (fields[k] !== undefined && fields[k] !== null && fields[k] !== '') out[k] = fields[k];
    });
    Object.keys(fields).forEach(function(name) {
      const meta = fieldMeta[name];
      if (meta && BITABLE_LINK_FIELD_TYPES[meta.type] && fields[name]) out[name] = fields[name];
    });
    return out;
  });
}

async function batchCreateArchiveRecords(token, appToken, tableId, fieldsList, tableLabel, fieldMeta) {
  const attempts = [
    { fieldsList: fieldsList, note: '' },
    { fieldsList: softenArchiveFieldsList(fieldsList, fieldMeta, 1), note: '略過選項欄位' },
    { fieldsList: softenArchiveFieldsList(fieldsList, fieldMeta, 2), note: '略過人員/連結欄位' },
    { fieldsList: softenArchiveFieldsList(fieldsList, fieldMeta, 3), note: '僅保留名稱與關聯' }
  ];
  const errors = [];
  for (let i = 0; i < attempts.length; i++) {
    const att = attempts[i];
    if (!att.fieldsList.length) continue;
    const hasPayload = att.fieldsList.some(function(f) { return f && Object.keys(f).length; });
    if (!hasPayload) continue;
    try {
      return await batchCreateRecords(token, appToken, tableId, att.fieldsList, tableLabel);
    } catch (err) {
      if (!isRetryableWriteError(err)) throw err;
      errors.push((att.note || '重試') + '：' + (err.message || String(err)));
    }
  }
  throw new Error(errors.join('；') || (tableLabel || tableId) + '：寫入失敗');
}

async function copyProjectBundleToWikiBase(token, bundle, wikiUrl, wikiToken) {
  const projectName = bundle.project.fields['標案名稱'] || '封存標案';
  const target = await resolveOrCreateWikiBitableTarget(token, wikiUrl, projectName, wikiToken);
  const targetApp = target.appToken;
  const tableMap = target.tableMap;
  const finalWikiUrl = target.wikiUrl || wikiUrl;
  const fieldCache = {};

  const projSchemas = await getTableFieldSchemas(wikiToken, targetApp, tableMap.projects, fieldCache);
  const projAllowed = projSchemas.allowedSet;
  const projMeta = projSchemas.fieldMeta;
  const projOverrides = {};
  if (projAllowed['狀態']) {
    const stMeta = projMeta['狀態'];
    if (stMeta && (stMeta.type === 1 || stMeta.type === 13)) projOverrides['狀態'] = '封存';
  }
  if (finalWikiUrl) applyWikiUrlOverrides(projOverrides, projAllowed, projMeta, finalWikiUrl);
  const projBuilt = await buildEnrichedArchiveFields(token, bundle.project.fields, projAllowed, projMeta, projOverrides);
  const projCreated = await batchCreateArchiveRecords(wikiToken, targetApp, tableMap.projects, [projBuilt.fields], '標案', projMeta);
  const newProjId = projCreated[0] && projCreated[0].record_id;
  if (!newProjId) throw new Error('複製標案至知識庫失敗');
  await patchArchivePersonFields(wikiToken, targetApp, tableMap.projects, newProjId, projBuilt.personPatch);

  const wiSchemas = await getTableFieldSchemas(wikiToken, targetApp, tableMap.workitems, fieldCache);
  const wiAllowed = wiSchemas.allowedSet;
  const wiMeta = wiSchemas.fieldMeta;
  const wiLinkField = pickProjectLinkFieldName(wiAllowed) || '所屬標案';
  const wiMap = {};
  const wiBuiltList = [];
  const wiFieldsList = [];
  for (let wiIdx = 0; wiIdx < bundle.workitems.length; wiIdx++) {
    const wi = bundle.workitems[wiIdx];
    const overrides = {};
    if (wiAllowed[wiLinkField]) overrides[wiLinkField] = [newProjId];
    const built = await buildEnrichedArchiveFields(token, wi.fields, wiAllowed, wiMeta, overrides);
    wiBuiltList.push(built);
    wiFieldsList.push(built.fields);
  }
  const wiCreated = await batchCreateArchiveRecords(wikiToken, targetApp, tableMap.workitems, wiFieldsList, '工作項目', wiMeta);
  bundle.workitems.forEach(function(wi, i) {
    if (wiCreated[i]) wiMap[wi.record_id] = wiCreated[i].record_id;
  });
  for (let wiPatchIdx = 0; wiPatchIdx < wiCreated.length; wiPatchIdx++) {
    if (wiCreated[wiPatchIdx] && wiBuiltList[wiPatchIdx]) {
      await patchArchivePersonFields(wikiToken, targetApp, tableMap.workitems, wiCreated[wiPatchIdx].record_id, wiBuiltList[wiPatchIdx].personPatch);
    }
  }

  if (projAllowed['工作項目'] && wiCreated.length) {
    const newWiIds = wiCreated.map(function(r) { return r.record_id; }).filter(Boolean);
    if (newWiIds.length) {
      await updateBitableRecord(wikiToken, targetApp, tableMap.projects, newProjId, {
        '工作項目': newWiIds.map(String)
      });
    }
  }

  const taskSchemas = await getTableFieldSchemas(wikiToken, targetApp, tableMap.tasks, fieldCache);
  const taskAllowed = taskSchemas.allowedSet;
  const taskMeta = taskSchemas.fieldMeta;
  const taskBuiltList = [];
  const taskFieldsList = [];
  for (let ti = 0; ti < bundle.tasks.length; ti++) {
    const t = bundle.tasks[ti];
    const overrides = {};
    const oldWi = getLinkIds(t.fields['所屬工作項目'])[0];
    if (oldWi && wiMap[oldWi] && taskAllowed['所屬工作項目']) overrides['所屬工作項目'] = [wiMap[oldWi]];
    const built = await buildEnrichedArchiveFields(token, t.fields, taskAllowed, taskMeta, overrides);
    taskBuiltList.push(built);
    taskFieldsList.push(built.fields);
  }
  const taskCreated = await batchCreateArchiveRecords(wikiToken, targetApp, tableMap.tasks, taskFieldsList, '任務', taskMeta);
  for (let tpi = 0; tpi < taskCreated.length; tpi++) {
    if (taskCreated[tpi] && taskBuiltList[tpi]) {
      await patchArchivePersonFields(wikiToken, targetApp, tableMap.tasks, taskCreated[tpi].record_id, taskBuiltList[tpi].personPatch);
    }
  }

  const expSchemas = await getTableFieldSchemas(wikiToken, targetApp, tableMap.expenses, fieldCache);
  const expAllowed = expSchemas.allowedSet;
  const expMeta = expSchemas.fieldMeta;
  const expProjField = pickProjectLinkFieldName(expAllowed);
  const expBuiltList = [];
  const expFieldsList = [];
  for (let ei = 0; ei < bundle.expenses.length; ei++) {
    const e = bundle.expenses[ei];
    const overrides = {};
    const oldWi = getLinkIds(e.fields['所屬工作項目'])[0];
    if (oldWi && wiMap[oldWi] && expAllowed['所屬工作項目']) overrides['所屬工作項目'] = [wiMap[oldWi]];
    if (expProjField) overrides[expProjField] = [newProjId];
    const built = await buildEnrichedArchiveFields(token, e.fields, expAllowed, expMeta, overrides);
    expBuiltList.push(built);
    expFieldsList.push(built.fields);
  }
  const expCreated = await batchCreateArchiveRecords(wikiToken, targetApp, tableMap.expenses, expFieldsList, '支出', expMeta);
  for (let epi = 0; epi < expCreated.length; epi++) {
    if (expCreated[epi] && expBuiltList[epi]) {
      await patchArchivePersonFields(wikiToken, targetApp, tableMap.expenses, expCreated[epi].record_id, expBuiltList[epi].personPatch);
    }
  }

  const desSchemas = await getTableFieldSchemas(wikiToken, targetApp, tableMap.designs, fieldCache);
  const desAllowed = desSchemas.allowedSet;
  const desMeta = desSchemas.fieldMeta;
  const desBuiltList = [];
  const desFieldsList = [];
  for (let di = 0; di < bundle.designs.length; di++) {
    const d = bundle.designs[di];
    const overrides = {};
    const oldWi = getLinkIds(d.fields['所屬工作項目'])[0];
    if (oldWi && wiMap[oldWi] && desAllowed['所屬工作項目']) overrides['所屬工作項目'] = [wiMap[oldWi]];
    const built = await buildEnrichedArchiveFields(token, d.fields, desAllowed, desMeta, overrides);
    desBuiltList.push(built);
    desFieldsList.push(built.fields);
  }
  const desCreated = await batchCreateArchiveRecords(wikiToken, targetApp, tableMap.designs, desFieldsList, '設計', desMeta);
  for (let dpi = 0; dpi < desCreated.length; dpi++) {
    if (desCreated[dpi] && desBuiltList[dpi]) {
      await patchArchivePersonFields(wikiToken, targetApp, tableMap.designs, desCreated[dpi].record_id, desBuiltList[dpi].personPatch);
    }
  }

  if (tableMap.milestones && bundle.milestones && bundle.milestones.length) {
    const msSchemas = await getTableFieldSchemas(wikiToken, targetApp, tableMap.milestones, fieldCache);
    const msAllowed = msSchemas.allowedSet;
    const msMeta = msSchemas.fieldMeta;
    const msFieldsList = [];
    for (let mi = 0; mi < bundle.milestones.length; mi++) {
      const m = bundle.milestones[mi];
      const overrides = {};
      if (msAllowed['所屬標案']) overrides['所屬標案'] = [newProjId];
      const oldWi = getLinkIds((m.fields || {})['展開工作項目'])[0];
      if (oldWi && wiMap[oldWi] && msAllowed['展開工作項目']) overrides['展開工作項目'] = [wiMap[oldWi]];
      const built = await buildEnrichedArchiveFields(token, m.fields, msAllowed, msMeta, overrides);
      if (built.fields['已產生任務']) delete built.fields['已產生任務'];
      msFieldsList.push(built.fields);
    }
    await batchCreateArchiveRecords(wikiToken, targetApp, tableMap.milestones, msFieldsList, '履約里程碑', msMeta);
  }

  return { copied: true, newProjectId: newProjId, targetAppToken: targetApp, wikiUrl: finalWikiUrl, wikiFolderUrl: target.wikiFolderUrl || wikiUrl };
}

function countMilestonesInBundle(bundle) {
  if (bundle && bundle.milestones && bundle.milestones.length) return bundle.milestones.length;
  return countMilestonesInProjectField(bundle && bundle.project);
}

function countMilestonesInProjectField(proj) {
  if (!proj || !proj.fields) return 0;
  const raw = proj.fields['履約里程碑'] || proj.fields['里程碑'] || '';
  if (!raw) return 0;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (Array.isArray(parsed)) return parsed.length;
    if (parsed && Array.isArray(parsed.items)) return parsed.items.length;
  } catch (e) {}
  return 0;
}

async function archiveProject(token, projectId, wikiUrl, userAccessToken) {
  const bundle = await gatherProjectRelated(token, projectId);
  const name = bundle.project.fields['標案名稱'] || '';
  const milestoneCount = countMilestonesInBundle(bundle);
  const summary = '工作項目 ' + bundle.workitems.length + ' 筆、任務 ' + bundle.tasks.length
    + ' 筆、支出 ' + bundle.expenses.length + ' 筆、設計 ' + bundle.designs.length
    + ' 筆、履約里程碑 ' + milestoneCount + ' 筆';

  if (!String(userAccessToken || '').trim()) {
    return {
      ok: false,
      projectName: name,
      summary: summary,
      counts: {
        workitems: bundle.workitems.length,
        tasks: bundle.tasks.length,
        expenses: bundle.expenses.length,
        designs: bundle.designs.length,
        milestones: milestoneCount
      },
      copiedToWikiBase: false,
      wikiUrl: wikiUrl,
      copyError: '封存至知識庫必須先 Lark 登入（wiki + 多維表格授權）。',
      needsUserLogin: true
    };
  }

  let finalWikiUrl = wikiUrl;
  let copyError = '';
  let copiedToWiki = false;
  try {
    const copyResult = await copyProjectBundleToWikiBase(token, bundle, wikiUrl, userAccessToken);
    finalWikiUrl = copyResult.wikiUrl || wikiUrl;
    copiedToWiki = true;
  } catch (err) {
    copyError = formatArchiveCopyError(err.message || String(err));
    return {
      ok: false,
      projectName: name,
      summary: summary,
      counts: {
        workitems: bundle.workitems.length,
        tasks: bundle.tasks.length,
        expenses: bundle.expenses.length,
        designs: bundle.designs.length,
        milestones: milestoneCount
      },
      copiedToWikiBase: false,
      wikiUrl: wikiUrl,
      copyError: copyError
    };
  }

  let statusWarning = '';
  let statusUpdated = false;
  let srcAllowed = null;
  const cfg = getOperationalBitableConfig();
  const userTok = String(userAccessToken || '').trim();

  async function tryUpdateProjectFields(fields) {
    const normalized = await normalizeWriteFields(token, cfg.tables.projects, fields, cfg.appToken);
    const body = normalized && Object.keys(normalized).length ? normalized : fields;
    if (!body || !Object.keys(body).length) return false;
    await writeWithUserFallback(token, userTok, function(tok, asUser) {
      return updateRecord(tok, cfg.tables.projects, projectId, body, cfg.appToken, asUser);
    });
    return true;
  }

  try {
    const srcFieldCache = {};
    const srcSchemas = await getTableFieldSchemas(token, cfg.appToken, cfg.tables.projects, srcFieldCache);
    srcAllowed = srcSchemas.allowedSet;
    const srcMeta = srcSchemas.fieldMeta;
    const safeUpdate = { '狀態': '封存', '封存摘要': summary };
    if (finalWikiUrl) {
      applyWikiUrlOverrides(safeUpdate, srcAllowed, srcMeta, finalWikiUrl, ['知識庫連結', '封存連結', 'Wiki連結']);
    }
    if (wikiUrl) {
      applyWikiUrlOverrides(safeUpdate, srcAllowed, srcMeta, normalizeWikiInputUrl(wikiUrl), ['Wiki存放位置']);
    }
    statusUpdated = await tryUpdateProjectFields(safeUpdate);
  } catch (err) {
    statusWarning = formatArchiveCopyError(err.message || String(err));
    if (srcAllowed && srcAllowed['狀態']) {
      try {
        statusUpdated = await tryUpdateProjectFields({ '狀態': '封存' });
        if (statusUpdated) statusWarning = '';
      } catch (retryErr) {
        statusWarning = formatArchiveCopyError(retryErr.message || String(retryErr));
      }
    }
  }

  return {
    ok: true,
    projectName: name,
    summary: summary,
    statusUpdated: statusUpdated,
    statusWarning: statusWarning,
    counts: {
      workitems: bundle.workitems.length,
      tasks: bundle.tasks.length,
      expenses: bundle.expenses.length,
      designs: bundle.designs.length,
      milestones: milestoneCount
    },
    copiedToWikiBase: copiedToWiki,
    wikiUrl: finalWikiUrl,
    wikiNote: statusWarning
      ? '資料已寫入知識庫，但 PM 後台狀態未能自動更新'
      : '已封存至知識庫'
  };
}
 
function parseWebhookUrls(raw) {
  return String(raw || '')
    .split(/[\n,]+/)
    .map(function(u) { return u.trim(); })
    .filter(Boolean);
}

function getWebhookUrls() {
  const urls = [];
  const add = function(list) {
    list.forEach(function(u) {
      if (urls.indexOf(u) < 0) urls.push(u);
    });
  };
  add(parseWebhookUrls(process.env.LARK_WEBHOOK_URL));
  add(parseWebhookUrls(process.env.LARK_WEBHOOK_URL_EXTRA));
  return urls;
}

async function sendWebhookToUrl(url, text, keyword) {
  let bodyText = String(text || '');
  if (keyword && bodyText.indexOf(keyword) < 0) bodyText = keyword + '\n' + bodyText;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msg_type: 'text', content: { text: bodyText } })
  });
  const data = await res.json();
  if (data.StatusCode !== 0 && data.code !== 0) {
    const errMsg = data.msg || data.StatusMessage || 'webhook failed';
    const hint = errMsg.indexOf('Key Words') >= 0
      ? errMsg + '（請在 Vercel 設定 LARK_WEBHOOK_KEYWORD 為機器人關鍵字，或關閉機器人關鍵字驗證）'
      : errMsg;
    return { ok: false, error: hint, raw: data, url: url };
  }
  return { ok: true, raw: data, url: url };
}

async function sendWebhook(text) {
  const urls = getWebhookUrls();
  if (!urls.length) return { ok: false, skipped: true, reason: 'LARK_WEBHOOK_URL not set' };
  const keyword = (process.env.LARK_WEBHOOK_KEYWORD || '').trim();
  const results = await Promise.all(urls.map(function(url) {
    return sendWebhookToUrl(url, text, keyword);
  }));
  const failed = results.filter(function(r) { return !r.ok; });
  if (!failed.length) {
    return { ok: true, count: results.length, results: results };
  }
  if (failed.length === results.length) {
    return Object.assign({ ok: false, count: results.length, results: results }, failed[0]);
  }
  return {
    ok: true,
    partial: true,
    count: results.length,
    failedCount: failed.length,
    results: results,
    error: failed.map(function(r) { return r.error; }).filter(Boolean).join('；')
  };
}

function aiAnalysisDmNotifyEnabled() {
  const raw = (process.env.AI_ANALYSIS_DM_NOTIFY || 'on').trim().toLowerCase();
  return raw !== 'off' && raw !== 'false' && raw !== 'skip' && raw !== '0';
}

async function sendImTextToOpenId(tenantToken, openId, text) {
  const receiveId = String(openId || '').trim();
  if (!receiveId || !isValidPersonOpenId(receiveId)) {
    return { ok: false, skipped: true, reason: 'invalid open_id' };
  }
  const bodyText = String(text || '').trim();
  if (!bodyText) return { ok: false, skipped: true, reason: 'empty text' };
  const url = BASE_URL + '/im/v1/messages?receive_id_type=open_id';
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + tenantToken,
      'Content-Type': 'application/json; charset=utf-8'
    },
    body: JSON.stringify({
      receive_id: receiveId,
      msg_type: 'text',
      content: JSON.stringify({ text: bodyText.slice(0, 4000) })
    })
  });
  const data = await res.json();
  if (data.code !== 0) {
    let hint = data.msg || 'im send failed';
    if (/permission|scope|90208|99991672/i.test(hint)) {
      hint += '（請在 Lark 開發者後台開啟 im:message、im:message:send_as_bot 並重新發布）';
    }
    return { ok: false, error: hint, code: data.code };
  }
  return { ok: true, messageId: data.data && data.data.message_id };
}

async function findProjectNameById(larkToken, projectId) {
  try {
    const cfg = getOperationalBitableConfig();
    const records = await getRecords(larkToken, tableIdFor('projects'), cfg.appToken);
    const rec = records.find(function(r) { return r.record_id === projectId; });
    return (rec && rec.fields && rec.fields['標案名稱']) || '';
  } catch (e) {
    return '';
  }
}

async function sendAiAnalysisDm(larkToken, openId, projectName, notifyText) {
  const title = 'AI分析｜' + (projectName || '專案');
  const text = title + '\n----------------\n' + String(notifyText || '').trim();
  return sendImTextToOpenId(larkToken, openId, text);
}

async function sendAiFollowupDm(larkToken, openId, projectName, question, reply) {
  const title = 'AI追問｜' + (projectName || '專案');
  const text = title + '\n----------------\n' + formatLatestFollowupNotify(question, reply);
  return sendImTextToOpenId(larkToken, openId, text);
}

function paymentApplicantText(fields) {
  if (!fields) return '';
  if (fields._applicantDisplayName) return String(fields._applicantDisplayName).trim();
  const a = fields['申請人'];
  if (!a) return '';
  if (typeof a === 'string') return a.trim();
  if (Array.isArray(a) && a[0]) {
    if (a[0].name) return String(a[0].name).trim();
    if (a[0].en_name) return String(a[0].en_name).trim();
    if (a[0].id && !/^ou_/i.test(String(a[0].id))) return String(a[0].id).trim();
  }
  return '';
}

function findApplicantFieldName(allowedSet) {
  const names = ['申請人', '申請人員', 'Applicant', '申请人'];
  for (let i = 0; i < names.length; i++) {
    if (allowedSet[names[i]]) return names[i];
  }
  return '';
}

function applyApplicantTextFallback(fields, allowedSet) {
  const displayName = paymentApplicantText(fields);
  if (!displayName) return;
  const fallbacks = ['申請人姓名', '申请人姓名', '申請人名稱', '申请人', '申請人文字'];
  fallbacks.forEach(function(name) {
    if (allowedSet[name] && !fields[name]) fields[name] = displayName;
  });
}

async function resolveApplicantOpenId(tenantToken, userToken, rawName, hintOpenId) {
  let openId = String(hintOpenId || '').trim();
  if (openId && !/^ou_/i.test(openId) && !/^on_/i.test(openId)) openId = '';
  if (openId) return openId;

  let loginUser = null;
  if (userToken) {
    try { loginUser = await getUserInfoFromToken(userToken); } catch (e) {}
  }
  if (loginUser) {
    const tokenOpenId = String(loginUser.open_id || '').trim();
    const tokenNames = [loginUser.name, loginUser.en_name].map(function(s) { return String(s || '').trim(); }).filter(Boolean);
    if (tokenOpenId) {
      if (!rawName) return tokenOpenId;
      for (let i = 0; i < tokenNames.length; i++) {
        if (namesMatch(rawName, tokenNames[i])) return tokenOpenId;
      }
    }
  }
  if (rawName) {
    const members = await getRecords(tenantToken, tableIdFor('members'), appTokenForTable('members'));
    for (let i = 0; i < members.length; i++) {
      const mf = members[i].fields || {};
      const mn = getMemberName(mf);
      if (mn && namesMatch(mn, rawName)) {
        openId = getMemberPersonOpenId(mf);
        if (openId) break;
      }
    }
  }
  return openId;
}

function injectApplicantIntoBody(body, fields, allowedSet, fieldMeta) {
  const key = findApplicantFieldName(allowedSet);
  if (!key || body[key]) return body;
  const src = fields['申請人'];
  if (!src) return body;
  const meta = fieldMeta[key];
  if (!meta || meta.type !== 11) return body;
  const norm = normalizePersonFieldValue(src);
  if (norm) body[key] = norm;
  return body;
}

function buildPaymentPrintPath(fields) {
  const params = new URLSearchParams();
  function set(k, v) {
    if (v !== undefined && v !== null && String(v).trim()) params.set(k, String(v).trim());
  }
  set('dept', fields['申請部門']);
  const dateVal = fields['申請日期'];
  if (typeof dateVal === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dateVal.trim())) {
    set('date', dateVal.trim().slice(0, 10));
  } else if (dateVal) {
    const d = new Date(typeof dateVal === 'number' && dateVal < 1e12 ? dateVal * 1000 : dateVal);
    if (!isNaN(d.getTime())) set('date', taipeiYmd(d));
  }
  set('payee', fields['支付對象']);
  set('vendor', fields['廠商名稱']);
  set('method', fields['支付方式']);
  set('reason', fields['事由']);
  set('remark', fields['備註']);
  const total = fields['付款總金額'];
  if (total !== undefined && total !== null && String(total).trim()) {
    set('total', String(total).replace(/[^0-9.]/g, ''));
  }
  const nature = fields['支付性質'];
  if (Array.isArray(nature) && nature.length) set('nature', nature.join(','));
  else if (nature) set('nature', String(nature).replace(/、/g, ','));
  const applicant = paymentApplicantText(fields);
  if (applicant) set('applicant', applicant);
  const q = params.toString();
  return q ? 'payment-print.html?' + q : 'payment-print.html';
}

function siteOrigin() {
  return (process.env.SITE_URL || 'https://ximo-pm.vercel.app').replace(/\/$/, '');
}

function paymentAttachmentItems(fields) {
  const raw = (fields && (fields['附件'] || fields['檔案'] || fields['上傳附件'])) || [];
  if (!Array.isArray(raw)) return [];
  const out = [];
  raw.forEach(function(item, idx) {
    if (!item) return;
    if (typeof item === 'string' && item.trim()) {
      out.push({ file_token: item.trim(), name: '' });
      return;
    }
    const token = String(item.file_token || item.token || '').trim();
    if (!token) return;
    out.push({
      file_token: token,
      name: String(item.name || item.file_name || item.fileName || '').trim(),
      url: item.url || '',
      tmp_url: item.tmp_url || item.tmp_download_url || ''
    });
  });
  return out;
}

function buildPaymentPrintUrl(fields) {
  return siteOrigin() + '/' + buildPaymentPrintPath(fields || {});
}

function buildAttachmentFileUrl(fileToken) {
  return siteOrigin() + '/api/lark?action=download-attachment-file&fileToken=' + encodeURIComponent(fileToken);
}

function buildIrisaPrintNotifyExtra(fields) {
  const lines = [
    '請列印以下兩項：',
    '1. 付款申請單：',
    buildPaymentPrintUrl(fields)
  ];
  const files = paymentAttachmentItems(fields);
  if (!files.length) {
    lines.push('2. 附件：本筆沒有附件');
    return lines.join('\n');
  }
  lines.push('2. 既有附件：');
  files.forEach(function(file, idx) {
    lines.push((idx + 1) + '. ' + file.name);
    lines.push(buildAttachmentFileUrl(file.file_token));
  });
  return lines.join('\n');
}

async function sendPaymentNotify(fields) {
  const site = (process.env.SITE_URL || 'https://ximo-pm.vercel.app').replace(/\/$/, '');
  const printPath = buildPaymentPrintPath(fields || {});
  const printUrl = site + '/' + printPath;
  const amount = fields && fields['付款總金額'];
  const amountStr = amount ? 'NT$' + Number(amount).toLocaleString() : '';
  const notifyTo = process.env.PAYMENT_NOTIFY_TARGET || '會計';
  const text = [
    '【標案·付款申請待處理】',
    '通知對象：' + notifyTo,
    '申請人：' + paymentApplicantText(fields),
    '申請部門：' + (fields['申請部門'] || ''),
    '支付對象：' + (fields['支付對象'] || ''),
    '事由：' + (fields['事由'] || ''),
    '金額：' + formatNtAmount(amount),
    printUrl,
    '已送出審批，請依流程線上簽核 👇'
  ].join('\n');
  const result = await sendWebhook(text);
  return Object.assign({ notifyTo: notifyTo, printUrl: printUrl }, result);
}

function paymentNotifyMode() {
  const raw = (process.env.PAYMENT_NOTIFY_MODE || '').trim().toLowerCase();
  if (raw === 'automation' || raw === 'lark' || raw === 'skip' || raw === 'off' || raw === 'false') return 'automation';
  if (raw === 'both') return 'both';
  return 'app';
}

async function maybeSendPaymentNotify(fields) {
  const mode = paymentNotifyMode();
  if (mode === 'automation') {
    return {
      ok: true,
      skipped: true,
      mode: 'automation',
      reason: '已略過 App 通知，改由 Lark 多維表格自動化發送'
    };
  }
  const result = await sendPaymentNotify(fields);
  result.mode = mode;
  return result;
}

let jsapiTicketCache = { ticket: '', expiresAt: 0 };

async function getJsapiTicket(token) {
  const now = Date.now();
  if (jsapiTicketCache.ticket && jsapiTicketCache.expiresAt > now) {
    return jsapiTicketCache.ticket;
  }
  const res = await fetch(BASE_URL + '/jssdk/ticket/get', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({})
  });
  const data = await res.json();
  if (data.code !== 0 || !data.data || !data.data.ticket) {
    throw new Error(data.msg || '無法取得 jsapi_ticket');
  }
  jsapiTicketCache.ticket = data.data.ticket;
  jsapiTicketCache.expiresAt = now + ((data.data.expire_in || 7000) * 1000) - 60000;
  return jsapiTicketCache.ticket;
}

async function buildJssdkConfig(token, pageUrl) {
  const ticket = await getJsapiTicket(token);
  const nonceStr = Math.random().toString(36).slice(2, 14);
  const timestamp = Math.floor(Date.now() / 1000);
  const url = String(pageUrl || '').split('#')[0];
  const raw = 'jsapi_ticket=' + ticket + '&noncestr=' + nonceStr + '&timestamp=' + timestamp + '&url=' + url;
  const signature = createHash('sha1').update(raw).digest('hex');
  return { ok: true, appId: APP_ID, timestamp: timestamp, nonceStr: nonceStr, signature: signature };
}

async function getAppAccessToken() {
  const res = await fetch(BASE_URL + '/auth/v3/app_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET })
  });
  const data = await res.json();
  const token = data.app_access_token || (data.data && data.data.app_access_token);
  if (!token) throw new Error(data.msg || '無法取得 app_access_token');
  return token;
}

async function loginWithOAuthCode(code, redirectUri, opts) {
  opts = opts || {};
  let accessToken = null;
  let expiresIn = 7200;
  let refreshToken = '';
  let refreshExpiresIn = 0;
  let lastErr = '';

  async function exchangeOnce(useRedirect, useRedirectUri) {
    const appToken = await getAppAccessToken();
    const v1Body = { grant_type: 'authorization_code', code: code };
    if (useRedirect && useRedirectUri) v1Body.redirect_uri = useRedirectUri;
    const v1Res = await fetch(BASE_URL + '/authen/v1/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + appToken
      },
      body: JSON.stringify(v1Body)
    });
    const tokenData = await v1Res.json();
    if (tokenData.code === 0 && tokenData.data && tokenData.data.access_token) {
      return {
        accessToken: tokenData.data.access_token,
        expiresIn: Number(tokenData.data.expires_in) || 7200,
        refreshToken: tokenData.data.refresh_token || '',
        refreshExpiresIn: Number(tokenData.data.refresh_expires_in) || 0
      };
    }
    throw new Error(tokenData.msg || tokenData.message || JSON.stringify(tokenData));
  }

  const attempts = [];
  if (opts.fromLarkJsapi) {
    attempts.push({ useRedirect: false, redirect: '' });
  } else {
    const redirects = redirectUri ? redirectUriVariants(redirectUri) : [''];
    redirects.forEach(function(r) {
      attempts.push({ useRedirect: !!r, redirect: r });
    });
    attempts.push({ useRedirect: false, redirect: '' });
  }

  for (let i = 0; i < attempts.length; i++) {
    try {
      const hit = await exchangeOnce(attempts[i].useRedirect, attempts[i].redirect);
      accessToken = hit.accessToken;
      expiresIn = hit.expiresIn;
      refreshToken = hit.refreshToken || '';
      refreshExpiresIn = hit.refreshExpiresIn || 0;
      break;
    } catch (e) {
      lastErr = e.message || lastErr;
    }
  }

  if (!accessToken) {
    throw new Error(lastErr || '無法取得 user_access_token');
  }

  const infoRes = await fetch(BASE_URL + '/authen/v1/user_info', {
    headers: { 'Authorization': 'Bearer ' + accessToken }
  });
  const info = await infoRes.json();
  if (info.code !== 0) throw new Error(info.msg || '無法取得使用者資訊');

  const u = info.data || {};
  return {
    name: u.name || u.en_name || '',
    enName: u.en_name || '',
    openId: u.open_id || '',
    userId: u.user_id || '',
    accessToken: accessToken,
    expiresIn: expiresIn,
    refreshToken: refreshToken,
    refreshExpiresIn: refreshExpiresIn
  };
}

async function refreshUserAccessToken(refreshToken) {
  const token = String(refreshToken || '').trim();
  if (!token) throw new Error('缺少 refresh_token');
  const appToken = await getAppAccessToken();
  const res = await fetch(BASE_URL + '/authen/v1/refresh_access_token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + appToken
    },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: token
    })
  });
  const data = await res.json();
  if (data.code !== 0 || !data.data || !data.data.access_token) {
    throw new Error(data.msg || data.message || '無法刷新登入狀態');
  }
  const d = data.data;
  return {
    accessToken: d.access_token,
    expiresIn: Number(d.expires_in) || 7200,
    refreshToken: d.refresh_token || token,
    refreshExpiresIn: Number(d.refresh_expires_in) || 0
  };
}

function buildAuthUrl(redirectUri) {
  const q = new URLSearchParams({
    app_id: APP_ID,
    redirect_uri: redirectUri,
    state: 'ximo_pm',
    scope: 'offline_access'
  });
  return BASE_URL + '/authen/v1/index?' + q.toString();
}

function getOAuthSetupHint(redirectUri) {
  const variants = redirectUriVariants(redirectUri);
  return [
    '1. 请用国际版开发者后台：https://open.larksuite.com/app（不是 open.feishu.cn 飞书）',
    '2. 打开 App ID 为 ' + (APP_ID || '（未设定）') + ' 的应用 → 凭证与基础信息核对',
    '3. 开发配置 → 安全设置 → 重定向 URL 须包含（建议两条都加）：' + variants.join(' 或 '),
    '4. 版本管理与发布 → 创建版本并发布（仅保存 URL 不会生效）',
    '5. 群机器人 webhook 与 OAuth 是不同设置；webhook 不影响登入'
  ].join('\n');
}

function fieldTextValue(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number') return String(raw);
  if (Array.isArray(raw) && raw.length) return fieldTextValue(raw[0]);
  if (raw && typeof raw === 'object') {
    if (raw.text) return String(raw.text).trim();
    if (raw.name) return String(raw.name).trim();
    if (raw.text_arr && raw.text_arr[0]) return String(raw.text_arr[0]).trim();
  }
  return String(raw).trim();
}

function normalizePersonNameKey(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[_＿\-－]+/g, '');
}

/** 去掉常見員工代碼後綴，例如 吳詩涵__YDXM25 → 吳詩涵 */
function personNameCore(s) {
  return String(s || '')
    .trim()
    .replace(/[_\s＿]*[A-Za-z]{0,8}\d{2,}[A-Za-z0-9]*$/u, '')
    .replace(/[_\s＿]+$/g, '')
    .trim();
}

function namesMatch(a, b) {
  if (!a || !b) return false;
  a = String(a).trim();
  b = String(b).trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const na = normalizePersonNameKey(a);
  const nb = normalizePersonNameKey(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.indexOf(nb) >= 0 || nb.indexOf(na) >= 0) return true;
  const ca = normalizePersonNameKey(personNameCore(a));
  const cb = normalizePersonNameKey(personNameCore(b));
  if (ca && cb && (ca === cb || ca.indexOf(cb) >= 0 || cb.indexOf(ca) >= 0)) return true;
  return false;
}

function collectPersonFromValue(val, ids, names) {
  if (!val) return;
  if (typeof val === 'string' && val.trim()) {
    names.push(val.trim());
    return;
  }
  const items = Array.isArray(val) ? val : [val];
  items.forEach(function(x) {
    if (!x) return;
    if (typeof x === 'string' && x.trim()) names.push(x.trim());
    if (x.id) ids.push(String(x.id).trim());
    if (x.open_id) ids.push(String(x.open_id).trim());
    if (x.user_id) ids.push(String(x.user_id).trim());
    if (x.union_id) ids.push(String(x.union_id).trim());
    if (x.name) names.push(String(x.name).trim());
    if (x.en_name) names.push(String(x.en_name).trim());
    if (x.enName) names.push(String(x.enName).trim());
  });
}

function listMemberPersonIds(fields) {
  const ids = [];
  const names = [];
  const priorityKeys = ['帳號', '成員', '姓名', '名稱', '人員', 'Member', 'Account', '英文名', 'English Name', 'Name'];
  priorityKeys.forEach(function(k) { collectPersonFromValue(fields[k], ids, names); });
  Object.keys(fields || {}).forEach(function(k) {
    const v = fields[k];
    if (!v) return;
    if (Array.isArray(v) && v[0] && (v[0].id || v[0].open_id || v[0].name)) {
      collectPersonFromValue(v, ids, names);
    } else if (v && typeof v === 'object' && !Array.isArray(v) && (v.id || v.open_id || v.name)) {
      collectPersonFromValue(v, ids, names);
    }
  });
  const extra = fieldTextValue(fields['open_id'] || fields['Open ID'] || fields['user_id'] || fields['User ID'] || fields['userid']);
  if (extra) ids.push(extra);
  return ids.filter(Boolean);
}

function listMemberPersonNames(fields) {
  const names = [];
  const ids = [];
  const priorityKeys = ['帳號', '成員', '姓名', '名稱', '人員', 'Member', 'Account', '顯示名稱', '英文名', 'English Name', 'Name'];
  priorityKeys.forEach(function(k) { collectPersonFromValue(fields[k], ids, names); });
  Object.keys(fields || {}).forEach(function(k) {
    const v = fields[k];
    if (!v) return;
    if (typeof v === 'string' && v.trim() && /名|Name|Account|帳號|人員|成員/i.test(k)) {
      names.push(v.trim());
      return;
    }
    if (Array.isArray(v) && v[0] && (v[0].id || v[0].name || v[0].en_name || v[0].enName)) collectPersonFromValue(v, ids, names);
    else if (v && typeof v === 'object' && !Array.isArray(v) && (v.id || v.name || v.en_name || v.enName)) collectPersonFromValue(v, ids, names);
  });
  return names.filter(Boolean);
}

function getMemberPersonOpenId(fields) {
  const ids = listMemberPersonIds(fields);
  for (let i = 0; i < ids.length; i++) {
    if (isValidPersonOpenId(ids[i])) return ids[i];
  }
  return '';
}

function getMemberName(fields) {
  const names = listMemberPersonNames(fields);
  return names[0] || '';
}

function collectMemberRoleTokens(fields) {
  const tokens = [];
  function pushOne(s) {
    s = String(s || '').trim();
    if (!s) return;
    // 多選偶發以「設計師,免日報」整段字串存在
    if (/[,，、;/｜|]/.test(s)) {
      s.split(/[,，、;/｜|]+/).forEach(pushOne);
      return;
    }
    tokens.push(s);
  }
  function pushRaw(raw) {
    if (raw == null || raw === '') return;
    if (Array.isArray(raw)) {
      raw.forEach(pushRaw);
      return;
    }
    if (typeof raw === 'object') {
      if (raw.text != null) pushOne(raw.text);
      if (raw.name != null) pushOne(raw.name);
      if (raw.value != null && typeof raw.value !== 'object') pushOne(raw.value);
      if (Array.isArray(raw.text_arr)) {
        raw.text_arr.forEach(function(t) { pushOne(t); });
      }
      if (Array.isArray(raw.options)) raw.options.forEach(pushRaw);
      return;
    }
    pushOne(raw);
  }
  const f = fields || {};
  pushRaw(f['角色']);
  pushRaw(f['Role']);
  pushRaw(f['標籤']);
  pushRaw(f['Tag']);
  pushRaw(f['Tags']);
  Object.keys(f).forEach(function(k) {
    if (/角色|標籤|tag|role/i.test(k)) pushRaw(f[k]);
  });
  return tokens.filter(Boolean);
}

function isDesignLeadRoleToken(raw) {
  const r = String(raw || '').trim();
  if (!r) return false;
  if (r === '設計主管' || r === '设计主管') return true;
  if (r.indexOf('設計主管') >= 0 || r.indexOf('设计主管') >= 0) return true;
  const lower = r.toLowerCase();
  return lower === 'design_lead' || lower === 'design-lead' || lower === 'design lead' || lower === 'design supervisor';
}

function isDesignerRoleToken(raw) {
  const r = String(raw || '').trim();
  if (!r) return false;
  if (isDesignLeadRoleToken(r)) return false;
  if (r === '設計師' || r === '设计师' || r === '設計' || r === '设计') return true;
  if (r.indexOf('設計師') >= 0 || r.indexOf('设计师') >= 0) return true;
  return r.toLowerCase() === 'designer';
}

function isAdminRoleToken(raw) {
  const r = String(raw || '').trim();
  if (!r) return false;
  if (r === '管理員' || r === '管理员') return true;
  if (r.indexOf('管理員') >= 0 || r.indexOf('管理员') >= 0) return true;
  const lower = r.toLowerCase();
  return lower === 'admin' || lower === 'administrator';
}

function isAccountantRoleToken(raw) {
  const r = String(raw || '').trim();
  if (!r) return false;
  if (r === '會計' || r === '会计') return true;
  if (r.indexOf('會計') >= 0 || r.indexOf('会计') >= 0) return true;
  const lower = r.toLowerCase();
  return lower === 'accounting' || lower === 'accountant' || lower === 'finance';
}

function isAccountantMemberName(name) {
  return !!(accountingPersonKeyFromName(name));
}

function getMemberRole(fields) {
  // 「免日報」不影響登入權限；管理員全頁；PM 限時程／履約／費用／支出／付款／設計／日誌；設計主管／設計師限縮設計頁；會計可看費用管理與支出明細
  const tokens = collectMemberRoleTokens(fields);
  for (let i = 0; i < tokens.length; i++) {
    if (isAdminRoleToken(tokens[i])) return '管理員';
  }
  for (let i = 0; i < tokens.length; i++) {
    if (isAccountantRoleToken(tokens[i])) return '會計';
  }
  for (let i = 0; i < tokens.length; i++) {
    if (isDesignLeadRoleToken(tokens[i])) return '設計主管';
  }
  for (let i = 0; i < tokens.length; i++) {
    if (isDesignerRoleToken(tokens[i])) return '設計師';
  }
  const memberName = getMemberName(fields);
  if (isAccountantMemberName(memberName)) return '會計';
  return 'PM';
}

function memberRoleRank(rec) {
  const role = getMemberRole((rec && rec.fields) || {});
  if (isAdminRoleToken(role)) return 0;
  if (role === '會計') return 1;
  if (role === '設計主管') return 2;
  if (role === '設計師') return 3;
  return 4;
}

function classifyMemberHits(members, user) {
  const openId = String((user && user.openId) || '').trim();
  const unionId = String((user && user.unionId) || '').trim();
  const userId = String((user && user.userId) || '').trim();
  const userNames = [user && user.name, user && user.enName].map(function(s) { return String(s || '').trim(); }).filter(Boolean);
  const idHits = [];
  const exactNameHits = [];
  const looseHits = [];
  (members || []).forEach(function(rec) {
    const f = rec.fields || {};
    const personIds = listMemberPersonIds(f);
    const idHit = (openId && personIds.indexOf(openId) >= 0)
      || (unionId && personIds.indexOf(unionId) >= 0)
      || (userId && fieldTextValue(f['user_id'] || f['User ID'] || f['userid']) === userId);
    if (idHit) {
      idHits.push(rec);
      return;
    }
    const mNames = listMemberPersonNames(f);
    let exact = false;
    let loose = false;
    for (let u = 0; u < userNames.length; u++) {
      for (let n = 0; n < mNames.length; n++) {
        const mn = String(mNames[n] || '').trim();
        if (!mn) continue;
        if (mn === userNames[u]) exact = true;
        else if (namesMatch(mn, userNames[u])) loose = true;
      }
    }
    if (exact) exactNameHits.push(rec);
    else if (loose) looseHits.push(rec);
  });
  return { idHits: idHits, exactNameHits: exactNameHits, looseHits: looseHits };
}

function bestMemberByPrivilege(list) {
  if (!list || !list.length) return null;
  let pick = list[0];
  for (let i = 1; i < list.length; i++) {
    if (memberRoleRank(list[i]) < memberRoleRank(pick)) pick = list[i];
  }
  return pick;
}

function findMemberForUser(members, user) {
  const grouped = classifyMemberHits(members, user);
  // 同一人可能有多筆人員列。open_id／完全同名時以管理員為準，避免先對到 PM 列就被拒絕審核。
  return bestMemberByPrivilege(grouped.idHits) || bestMemberByPrivilege(grouped.exactNameHits) || grouped.looseHits[0] || null;
}

function findPMMemberForUser(members, user) {
  const grouped = classifyMemberHits(members, user);
  function pmRow(list) {
    for (let i = 0; i < (list || []).length; i++) {
      if (getMemberRole((list[i] && list[i].fields) || {}) === 'PM') return list[i];
    }
    return null;
  }
  // 申請刪除要認 PM 那一列。同一人另有管理員列時，不能因此被擋下。
  const fromId = pmRow(grouped.idHits);
  if (fromId) return fromId;
  const fromExact = pmRow(grouped.exactNameHits);
  if (fromExact) return fromExact;
  const loose = grouped.looseHits[0];
  if (loose && getMemberRole(loose.fields || {}) === 'PM') return loose;
  return null;
}

async function resolveTriggeredByOpenId(larkToken, userAccessToken, hintOpenId) {
  const hint = String(hintOpenId || '').trim();
  if (hint && isValidPersonOpenId(hint)) return hint;
  if (!userAccessToken) return '';
  try {
    const loginUser = await getUserInfoFromToken(userAccessToken);
    const oid = String(loginUser.openId || '').trim();
    if (oid && isValidPersonOpenId(oid)) return oid;
    const members = await getMembersRecords(larkToken);
    const memberRec = findMemberForUser(members, loginUser);
    if (memberRec) {
      const ids = listMemberPersonIds(memberRec.fields || {});
      for (let i = 0; i < ids.length; i++) {
        if (isValidPersonOpenId(ids[i])) return ids[i];
      }
    }
  } catch (e) {}
  return '';
}

function extractUserAccessToken(req) {
  const body = req.body || {};
  const fromBody = String(body.userAccessToken || body.user_access_token || '').trim();
  if (fromBody) return fromBody;
  const fromQuery = String(req.query.userAccessToken || '').trim();
  if (fromQuery) return fromQuery;
  const hdr = req.headers['x-user-access-token'] || req.headers['X-User-Access-Token'];
  return String(hdr || '').trim();
}

function stripAuthFromBody(body) {
  const out = Object.assign({}, body || {});
  delete out.userAccessToken;
  delete out.user_access_token;
  delete out.applicantOpenId;
  return out;
}

function extractApplicantOpenIdHint(body) {
  const b = body || {};
  return String(b.applicantOpenId || b.applicant_open_id || '').trim();
}

async function requireProjectCreator(req) {
  const gate = await requireSignedInMember(req);
  if (!gate.ok) return gate;
  const role = gate.auth && gate.auth.role;
  if (isAdminRoleToken(role) || role === 'PM') return gate;
  return { ok: false, status: 403, error: '僅 PM 或管理員可新增服務建議書與工作項目' };
}

async function requireAdminUser(req, deniedMessage) {
  const userAccessToken = extractUserAccessToken(req);
  const auth = await checkMemberAuthorization(userAccessToken);
  if (!auth.authorized) {
    return { ok: false, status: auth.needLogin ? 401 : 403, error: auth.needLogin ? '請先登入' : '沒有權限' };
  }
  if (!isAdminRoleToken(auth.role)) {
    return { ok: false, status: 403, error: deniedMessage || '僅管理員可使用此功能' };
  }
  return { ok: true, auth: auth };
}

const DESIGN_DELETE_FIELD_NAMES = ['刪除申請狀態', '刪除原因', '刪除申請人', '刪除申請人OpenId', '刪除申請時間', '刪除駁回說明', '刪除紀錄ID'];
let _designDeleteFieldsReady = false;

async function ensureDesignDeleteFields(token) {
  if (_designDeleteFieldsReady) return;
  const tableId = tableIdFor('designs');
  const appToken = appTokenForTable('designs');
  if (!tableId || !appToken) throw new Error('找不到設計任務資料表');
  const existing = await listBitableFields(token, appToken, tableId);
  const names = {};
  (existing || []).forEach(function(f) {
    if (f && f.field_name) names[f.field_name] = true;
  });
  for (let i = 0; i < DESIGN_DELETE_FIELD_NAMES.length; i++) {
    const name = DESIGN_DELETE_FIELD_NAMES[i];
    if (names[name]) continue;
    const created = await fetch(
      BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(appToken)
        + '/tables/' + encodeURIComponent(tableId) + '/fields',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ field_name: name, type: 1 })
      }
    ).then(function(r) { return r.json(); });
    if (created.code !== 0 && !/exist|duplicate|已存在|1254014/i.test(String(created.msg || ''))) {
      throw new Error('無法新增欄位「' + name + '」：' + (created.msg || created.code));
    }
  }
  _designDeleteFieldsReady = true;
}

const DESIGN_DELETE_LOG_TABLE_NAME = '設計刪除紀錄';
const DESIGN_DELETE_LOG_FIELDS = ['任務名稱', '設計任務ID', '申請人', '申請人OpenId', '年', '月', '日', '申請時間', '原因', '結果', '已看過', '駁回說明', '處理時間', '類別', '紀錄ID', '所屬標案'];
let _designDeleteLogTableId = '';
let _designDeleteLogBackfilled = false;

function taipeiDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  function pick(type) {
    const hit = parts.find(function(p) { return p.type === type; });
    return hit ? hit.value : '';
  }
  return { year: pick('year'), month: pick('month'), day: pick('day') };
}

function taipeiPartsFromStamp(stamp) {
  const m = String(stamp || '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  if (!m) return taipeiDateParts(new Date());
  return {
    year: m[1],
    month: ('0' + m[2]).slice(-2),
    day: ('0' + m[3]).slice(-2)
  };
}

async function ensureDesignDeleteLogTable(token) {
  if (_designDeleteLogTableId) return _designDeleteLogTableId;
  const appToken = appTokenForTable('designs');
  if (!appToken) throw new Error('找不到 Base');
  const tables = await listBitableTables(token, appToken);
  const found = (tables || []).find(function(t) {
    return t && (t.name === DESIGN_DELETE_LOG_TABLE_NAME || t.table_name === DESIGN_DELETE_LOG_TABLE_NAME);
  });
  let tableId = found && (found.table_id || found.tableId);
  if (!tableId) {
    const url = BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables';
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    let created = await fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify({
        table: {
          name: DESIGN_DELETE_LOG_TABLE_NAME,
          default_view_name: '全部紀錄',
          fields: [{ field_name: '任務名稱', type: 1 }]
        }
      })
    }).then(function(r) { return r.json(); });
    if (created.code !== 0) {
      created = await fetch(url, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify({ table: { name: DESIGN_DELETE_LOG_TABLE_NAME } })
      }).then(function(r) { return r.json(); });
    }
    if (created.code !== 0) {
      throw new Error('無法建立設計刪除紀錄表：' + (created.msg || created.code));
    }
    tableId = created.data && (created.data.table_id || created.data.tableId);
    if (!tableId) throw new Error('無法建立設計刪除紀錄表');
  }
  const existing = await listBitableFields(token, appToken, tableId);
  const names = {};
  (existing || []).forEach(function(f) {
    if (f && f.field_name) names[f.field_name] = true;
  });
  for (let i = 0; i < DESIGN_DELETE_LOG_FIELDS.length; i++) {
    const name = DESIGN_DELETE_LOG_FIELDS[i];
    if (names[name]) continue;
    const created = await fetch(
      BASE_URL + '/bitable/v1/apps/' + encodeURIComponent(appToken)
        + '/tables/' + encodeURIComponent(tableId) + '/fields',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ field_name: name, type: 1 })
      }
    ).then(function(r) { return r.json(); });
    if (created.code !== 0 && !/exist|duplicate|已存在|1254014/i.test(String(created.msg || ''))) {
      throw new Error('無法新增欄位「' + name + '」：' + (created.msg || created.code));
    }
  }
  _designDeleteLogTableId = tableId;
  return tableId;
}

async function resolveDesignDeleteLogTableId(token) {
  if (_designDeleteLogTableId) return _designDeleteLogTableId;
  const appToken = appTokenForTable('designs');
  if (!appToken) throw new Error('找不到 Base');
  const tables = await listBitableTables(token, appToken);
  const found = (tables || []).find(function(t) {
    return t && (t.name === DESIGN_DELETE_LOG_TABLE_NAME || t.table_name === DESIGN_DELETE_LOG_TABLE_NAME);
  });
  const tableId = found && (found.table_id || found.tableId);
  if (tableId) {
    _designDeleteLogTableId = tableId;
    return tableId;
  }
  return ensureDesignDeleteLogTable(token);
}

async function saveDesignDeleteLog(token, payload, onlyCreate) {
  const appToken = appTokenForTable('designs');
  const tableId = await ensureDesignDeleteLogTable(token);
  const parts = taipeiPartsFromStamp(payload.when);
  const fields = {
    '任務名稱': payload.taskName || '設計任務',
    '設計任務ID': payload.designId || '',
    '申請人': payload.applicant || '',
    '申請人OpenId': payload.openId || '',
    '年': parts.year,
    '月': parts.month,
    '日': parts.day,
    '申請時間': payload.when || '',
    '原因': payload.reason || '',
    '結果': payload.result || '待審核',
    '已看過': payload.seen || '否',
    '駁回說明': payload.rejectNote || '',
    '處理時間': payload.handledAt || '',
    '類別': payload.kind || (payload.designId ? '設計任務' : ''),
    '紀錄ID': payload.recordId || payload.designId || '',
    '所屬標案': payload.projectName || ''
  };
  let logId = String(payload.logId || '').trim();
  if (!logId && payload.designId && !payload.skipLookup) {
    const rows = await getRecords(token, tableId, appToken);
    const hit = (rows || []).find(function(r) {
      return fieldTextValue((r.fields || {})['設計任務ID']) === payload.designId;
    });
    if (hit) logId = hit.record_id;
  }
  if (logId) {
    if (!onlyCreate) await updateRecord(token, tableId, logId, fields, appToken, false);
    return logId;
  }
  const created = await createRecord(token, tableId, fields, appToken, false);
  const createdRec = created && created.data && created.data.record;
  return (createdRec && (createdRec.record_id || createdRec.id)) || '';
}

function designDeleteLogFromDesign(rec) {
  const f = (rec && rec.fields) || {};
  const st = fieldTextValue(f['刪除申請狀態']);
  let result = '';
  let seen = '否';
  if (st === '待審核') result = '待審核';
  else if (st === '已駁回') result = '已駁回';
  else if (st === '已讀') {
    result = '已駁回';
    seen = '是';
  } else return null;
  return {
    designId: rec.record_id,
    logId: fieldTextValue(f['刪除紀錄ID']),
    taskName: fieldTextValue(f['主類別']) || fieldTextValue(f['設計項目名稱']) || '設計任務',
    applicant: fieldTextValue(f['刪除申請人']),
    openId: fieldTextValue(f['刪除申請人OpenId']),
    when: fieldTextValue(f['刪除申請時間']),
    reason: fieldTextValue(f['刪除原因']),
    result: result,
    seen: seen,
    rejectNote: fieldTextValue(f['刪除駁回說明']),
    handledAt: ''
  };
}

async function backfillDesignDeleteLogs(token) {
  if (_designDeleteLogBackfilled) return;
  await ensureDesignDeleteFields(token);
  const appToken = appTokenForTable('designs');
  const designTable = tableIdFor('designs');
  const logTable = await ensureDesignDeleteLogTable(token);
  const designs = await getRecords(token, designTable, appToken);
  const logs = await getRecords(token, logTable, appToken);
  const byDesign = {};
  (logs || []).forEach(function(row) {
    const id = fieldTextValue((row.fields || {})['設計任務ID']);
    if (id && !byDesign[id]) byDesign[id] = row.record_id;
  });
  for (let i = 0; i < (designs || []).length; i++) {
    const payload = designDeleteLogFromDesign(designs[i]);
    if (!payload) continue;
    const knownId = payload.logId || byDesign[payload.designId] || '';
    if (knownId) {
      if (payload.logId !== knownId) {
        try {
          await updateRecord(token, designTable, payload.designId, { '刪除紀錄ID': knownId }, appToken, false);
        } catch (e) {}
      }
      continue;
    }
    payload.skipLookup = true;
    const logId = await saveDesignDeleteLog(token, payload, false);
    if (logId) {
      byDesign[payload.designId] = logId;
      try {
        await updateRecord(token, designTable, payload.designId, { '刪除紀錄ID': logId }, appToken, false);
      } catch (e) {}
    }
  }
  _designDeleteLogBackfilled = true;
}

function designDeleteActorIsUser(auth, openId, name) {
  const user = (auth && auth.user) || {};
  const myOpenId = String(user.openId || '').trim();
  const applicantOpenId = String(openId || '').trim();
  if (applicantOpenId && myOpenId && applicantOpenId === myOpenId) return true;
  const applicantName = String(name || '').trim();
  const names = [auth && auth.memberName, user.name, user.enName]
    .map(function(s) { return String(s || '').trim(); })
    .filter(Boolean);
  return names.some(function(n) { return namesMatch(applicantName, n); });
}

async function markDesignDeleteLogSeen(token, auth, match) {
  const appToken = appTokenForTable('designs');
  const tableId = await ensureDesignDeleteLogTable(token);
  const rows = await getRecords(token, tableId, appToken);
  const designId = String((match && match.designId) || '').trim();
  const logId = String((match && match.logId) || '').trim();
  const wantResult = String((match && match.result) || '').trim();
  const hit = (rows || []).find(function(row) {
    if (logId && row.record_id === logId) return true;
    if (!designId) return false;
    return fieldTextValue((row.fields || {})['設計任務ID']) === designId;
  });
  if (!hit) return false;
  const fields = hit.fields || {};
  const result = fieldTextValue(fields['結果']);
  if (wantResult && result !== wantResult) return false;
  if (!designDeleteActorIsUser(auth, fieldTextValue(fields['申請人OpenId']), fieldTextValue(fields['申請人']))) return false;
  await updateRecord(token, tableId, hit.record_id, {
    '已看過': '是',
    '處理時間': formatTaipeiStamp(new Date())
  }, appToken, false);
  return true;
}

function designDeleteLogRow(rec) {
  const f = (rec && rec.fields) || {};
  const designId = fieldTextValue(f['設計任務ID']);
  const recordId = fieldTextValue(f['紀錄ID']) || designId;
  return {
    id: rec.record_id,
    taskName: fieldTextValue(f['任務名稱']),
    designId: designId,
    recordId: recordId,
    kind: fieldTextValue(f['類別']) || (designId ? '設計任務' : ''),
    projectName: fieldTextValue(f['所屬標案']),
    applicant: fieldTextValue(f['申請人']),
    openId: fieldTextValue(f['申請人OpenId']),
    year: fieldTextValue(f['年']),
    month: fieldTextValue(f['月']),
    day: fieldTextValue(f['日']),
    when: fieldTextValue(f['申請時間']),
    reason: fieldTextValue(f['原因']),
    result: fieldTextValue(f['結果']),
    seen: fieldTextValue(f['已看過']),
    rejectNote: fieldTextValue(f['駁回說明']),
    handledAt: fieldTextValue(f['處理時間'])
  };
}

function deleteLogKindLabel(table) {
  const map = {
    projects: '標案',
    workitems: '工作項目',
    tasks: '任務',
    expenses: '支出明細',
    payments: '付款申請',
    designs: '設計任務',
    design_versions: '設計版本',
    journal: '日誌',
    members: '人員',
    milestones: '履約里程碑',
    ai_analysis: 'AI分析'
  };
  return map[table] || String(table || '紀錄');
}

function deleteLogRecordTitle(table, fields) {
  const f = fields || {};
  if (table === 'projects') return fieldTextValue(f['標案名稱']) || '標案';
  if (table === 'workitems') return fieldTextValue(f['工作項目名稱']) || '工作項目';
  if (table === 'tasks') return fieldTextValue(f['任務名稱']) || '任務';
  if (table === 'expenses') return fieldTextValue(f['支出細項']) || fieldTextValue(f['摘要']) || '支出明細';
  if (table === 'payments') {
    return fieldTextValue(f['事由']) || fieldTextValue(f['審批流水號']) || fieldTextValue(f['審批單號']) || '付款申請';
  }
  if (table === 'designs') return fieldTextValue(f['主類別']) || fieldTextValue(f['設計項目名稱']) || '設計任務';
  if (table === 'design_versions') {
    const ver = fieldTextValue(f['版本']);
    const parent = getLinkText(f['所屬設計項目'] || f['所屬設計']);
    return ((parent ? parent + ' ' : '') + (ver || '設計版本')).trim();
  }
  if (table === 'journal') {
    const who = fieldPersonName(f['回報人']) || fieldTextValue(f['回報人']);
    return (who ? who + ' ' : '') + '日報';
  }
  if (table === 'milestones') return fieldTextValue(f['里程碑名稱']) || fieldTextValue(f['名稱']) || '里程碑';
  if (table === 'members') return fieldTextValue(f['姓名']) || fieldTextValue(f['名稱']) || '人員';
  return fieldTextValue(f['名稱']) || fieldTextValue(f['標題']) || fieldTextValue(f['主類別']) || '紀錄';
}

function deleteLogProjectName(table, fields) {
  const f = fields || {};
  if (table === 'projects') return fieldTextValue(f['標案名稱']);
  return fieldTextValue(f['標案名稱'])
    || getLinkText(f['所屬標案'] || f['所數標案'] || f['所屬專案'])
    || '';
}

async function deleteLogActor(req) {
  try {
    const gate = await requireSignedInMember(req);
    if (!gate.ok) return { name: '', openId: '' };
    const user = gate.auth.user || {};
    return {
      name: String(gate.auth.memberName || user.name || user.enName || '').trim(),
      openId: String(user.openId || '').trim()
    };
  } catch (e) {
    return { name: '', openId: '' };
  }
}

async function saveUserDeleteLog(token, payload) {
  const when = payload.when || formatTaipeiStamp(new Date());
  return saveDesignDeleteLog(token, {
    designId: payload.designId || '',
    recordId: payload.recordId || '',
    kind: payload.kind || '',
    taskName: payload.taskName || '紀錄',
    projectName: payload.projectName || '',
    applicant: payload.applicant || '',
    openId: payload.openId || '',
    when: when,
    reason: payload.reason || '',
    result: payload.result || '已刪除',
    seen: '是',
    rejectNote: '',
    handledAt: when,
    skipLookup: true
  }, true);
}

async function logDeletedRecord(req, table, recordId, snapshot, extra) {
  extra = extra || {};
  const token = await getToken();
  const fields = (snapshot && snapshot.fields) || {};
  const actor = extra.applicant
    ? { name: extra.applicant, openId: extra.openId || '' }
    : await deleteLogActor(req);
  await saveUserDeleteLog(token, {
    recordId: recordId,
    designId: table === 'designs' ? recordId : '',
    kind: extra.kind || deleteLogKindLabel(table),
    taskName: extra.taskName || deleteLogRecordTitle(table, fields),
    projectName: extra.projectName || deleteLogProjectName(table, fields),
    applicant: actor.name || extra.fallbackApplicant || '',
    openId: actor.openId || '',
    when: formatTaipeiStamp(new Date()),
    reason: extra.reason || String((req && req.query && req.query.reason) || '').slice(0, 500)
  });
}

function memberAccountOpenIds(fields) {
  const ids = [];
  const names = [];
  ['帳號', '成員', 'Account', 'Member'].forEach(function(key) {
    collectPersonFromValue((fields || {})[key], ids, names);
  });
  const extra = fieldTextValue((fields || {})['open_id'] || (fields || {})['Open ID'] || (fields || {})['OpenId']);
  if (extra) ids.push(String(extra).trim());
  const out = [];
  ids.forEach(function(id) {
    const s = String(id || '').trim();
    if (isValidPersonOpenId(s) && out.indexOf(s) < 0) out.push(s);
  });
  return out;
}

function rowMatchesNotifyRole(fields, roleName) {
  const want = String(roleName || '').trim();
  if (!want) return false;
  const tokens = collectMemberRoleTokens(fields);
  if (want === '管理員') {
    return tokens.some(function(token) {
      const r = String(token || '').trim();
      if (!r || r.length > 16) return false;
      return isAdminRoleToken(r);
    });
  }
  // 標籤直接比對（例如「系統測試」），不經主角色優先序（管理員會蓋掉標籤）
  if (tokens.some(function(token) {
    const r = String(token || '').trim();
    return r === want || r.indexOf(want) >= 0;
  })) return true;
  return getMemberRole(fields) === want;
}

async function listOpenIdsForMemberRole(token, roleName) {
  const members = await getMembersRecords(token);
  const ids = [];
  (members || []).forEach(function(rec) {
    const fields = rec.fields || {};
    if (!rowMatchesNotifyRole(fields, roleName)) return;
    memberAccountOpenIds(fields).forEach(function(id) {
      if (ids.indexOf(id) < 0) ids.push(id);
    });
  });
  return ids;
}

function formatTaipeiStamp(date) {
  try {
    return new Intl.DateTimeFormat('zh-TW', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(date).replace(/\u200e/g, '');
  } catch (e) {
    return new Date(date).toISOString();
  }
}

async function notifyOpenIds(token, openIds, text) {
  const ids = openIds || [];
  const results = [];
  for (let i = 0; i < ids.length; i++) {
    try {
      results.push(await sendImTextToOpenId(token, ids[i], text));
    } catch (err) {
      results.push({ ok: false, error: err.message || String(err) });
    }
  }
  const sent = results.filter(function(r) { return r && r.ok; }).length;
  const failed = results.filter(function(r) { return r && !r.ok && !r.skipped; });
  return {
    sent: sent,
    targeted: ids.length,
    error: failed.length ? (failed[0].error || '訊息未送出') : ''
  };
}

async function requireSignedInMember(req) {
  const auth = await checkMemberAuthorization(extractUserAccessToken(req));
  if (!auth.authorized) {
    return { ok: false, status: auth.needLogin ? 401 : 403, error: auth.needLogin ? '請先登入' : '沒有權限' };
  }
  if (!auth.role) {
    return { ok: false, status: 403, error: '目前無法確認你的角色，請稍後再試' };
  }
  return { ok: true, auth: auth };
}

function fieldOpenId(field) {
  if (!field) return '';
  if (Array.isArray(field) && field[0]) return String(field[0].id || field[0].open_id || '');
  return '';
}
function fieldPersonName(field) {
  if (!field) return '';
  if (typeof field === 'string') return field.trim();
  if (Array.isArray(field) && field[0]) return String(field[0].name || field[0].en_name || '').trim();
  if (field.name) return String(field.name).trim();
  return '';
}
function userMatchesPersonField(user, field) {
  if (!user || !field) return false;
  const oid = fieldOpenId(field);
  if (user.openId && oid && user.openId === oid) return true;
  const name = fieldPersonName(field);
  if (!name) return false;
  return namesMatch(user.name, name) || namesMatch(user.enName, name);
}

let projectScopeCache = { ts: 0, projects: null, workitems: null };
async function loadProjectScope(token) {
  if (projectScopeCache.projects && Date.now() - projectScopeCache.ts < 20000) return projectScopeCache;
  const [projects, workitems] = await Promise.all([
    fetchTableRecordsSafe(token, 'projects'),
    fetchTableRecordsSafe(token, 'workitems')
  ]);
  projectScopeCache = {
    ts: Date.now(),
    projects: projects.records || [],
    workitems: workitems.records || []
  };
  return projectScopeCache;
}
function mineProjectIdSet(user, projects, workitems) {
  const mine = {};
  (projects || []).forEach(function(p) {
    if (p && userMatchesPersonField(user, p.fields && p.fields['主PM'])) mine[p.record_id] = 1;
  });
  (workitems || []).forEach(function(w) {
    const f = (w && w.fields) || {};
    if (!userMatchesPersonField(user, f['負責夥伴']) && !userMatchesPersonField(user, f['執行夥伴'])) return;
    getLinkIds(f['所屬標案']).forEach(function(id) { if (id) mine[id] = 1; });
  });
  return mine;
}
function projectIdsFromFields(table, fields) {
  const f = fields || {};
  if (table === 'projects') return [];
  const ids = []
    .concat(getLinkIds(f['所屬標案']))
    .concat(getLinkIds(f['所數標案']))
    .concat(getLinkIds(f['標案']));
  return ids.filter(function(id, i) { return id && ids.indexOf(id) === i; });
}
async function projectIdsForWrite(token, table, recordId, body) {
  const fromBody = projectIdsFromFields(table, body);
  if (table === 'tasks' || (table === 'designs' && !fromBody.length)) {
    const wiIds = getLinkIds((body && body['所屬工作項目']) || []);
    if (wiIds.length) {
      const scope = await loadProjectScope(token);
      const wi = (scope.workitems || []).find(function(w) { return w.record_id === wiIds[0]; });
      if (wi) return projectIdsFromFields('workitems', wi.fields);
    }
  }
  if (fromBody.length) return fromBody;
  if (!recordId) return [];
  try {
    const rec = await getRecordById(token, tableIdFor(table), recordId, appTokenForTable(table));
    const ids = projectIdsFromFields(table, rec && rec.fields);
    if (ids.length) return ids;
    if (table === 'tasks' || table === 'designs') {
      const wiIds = getLinkIds(rec && rec.fields && rec.fields['所屬工作項目']);
      if (wiIds.length) {
        const scope = await loadProjectScope(token);
        const wi = (scope.workitems || []).find(function(w) { return w.record_id === wiIds[0]; });
        if (wi) return projectIdsFromFields('workitems', wi.fields);
      }
    }
  } catch (e) {}
  return [];
}
async function assertPmCanWrite(req, table, recordId, body, action) {
  const scoped = { tasks: 1, expenses: 1, milestones: 1, designs: 1, journal: 1, payments: 1 };
  if (!scoped[table]) return { ok: true };
  const gate = await requireSignedInMember(req);
  if (!gate.ok) return gate;
  const role = gate.auth.role;
  if (isAdminRoleToken(role)) return { ok: true };
  if (role !== 'PM') return { ok: true };
  // 任務的新增與修改不限自己的標案（含把照片附上）；刪除仍要是負責人或該標案的人
  if (table === 'tasks' && action !== 'delete') return { ok: true };
  // 付款申請不限主 PM；改別人已送出的單、刪除仍要是該標案的人
  if (table === 'payments' && !recordId && action !== 'delete') return { ok: true };
  // 設計任務：任何 PM 都能在進行中的工作項目新增；改與刪仍看標案
  if (table === 'designs' && !recordId && action !== 'delete') return { ok: true };
  const user = gate.auth.user;
  const token = await getToken();
  // 日誌：回報人是自己就可以寫（任務常在別人的標案上）；不能改寫別人的日誌
  if (table === 'journal') {
    if (recordId) {
      try {
        const rec = await getRecordById(token, tableIdFor('journal'), recordId, appTokenForTable('journal'));
        const owner = rec && rec.fields ? rec.fields['回報人'] : null;
        if (userMatchesPersonField(user, owner)) return { ok: true };
        if (!fieldOpenId(owner) && !fieldPersonName(owner) && userMatchesPersonField(user, body && body['回報人'])) {
          return { ok: true };
        }
      } catch (e) {}
    } else if (userMatchesPersonField(user, body && body['回報人'])) {
      return { ok: true };
    }
  }
  const ids = await projectIdsForWrite(token, table, recordId, body || {});
  if (!ids.length) return { ok: false, status: 403, error: '這是其他 PM 的標案，無法修改' };
  const scope = await loadProjectScope(token);
  const mine = mineProjectIdSet(user, scope.projects, scope.workitems);
  if (table === 'expenses' || table === 'milestones') {
    const onlyPm = {};
    (scope.projects || []).forEach(function(p) {
      if (userMatchesPersonField(user, p.fields && p.fields['主PM'])) onlyPm[p.record_id] = 1;
    });
    if (ids.some(function(id) { return onlyPm[id]; })) return { ok: true };
    return { ok: false, status: 403, error: '這是其他 PM 的標案，無法修改' };
  }
  if (table === 'tasks' && recordId) {
    try {
      const rec = await getRecordById(token, tableIdFor('tasks'), recordId, appTokenForTable('tasks'));
      const assignee = rec && rec.fields ? rec.fields['負責人'] : null;
      if (userMatchesPersonField(user, assignee)) return { ok: true };
    } catch (e) {}
  }
  if (ids.some(function(id) { return mine[id]; })) return { ok: true };
  return { ok: false, status: 403, error: '這是其他 PM 的標案，無法修改' };
}
async function filterPayloadForPm(req, payload) {
  const gate = await requireSignedInMember(req);
  if (!gate.ok || !gate.auth || gate.auth.role !== 'PM') return payload;
  const user = gate.auth.user;
  const token = await getToken();
  const projects = (payload.projects && payload.projects.records) || (await fetchTableRecordsSafe(token, 'projects')).records || [];
  const workitems = (payload.workitems && payload.workitems.records) || (await fetchTableRecordsSafe(token, 'workitems')).records || [];
  const mine = mineProjectIdSet(user, projects, workitems);
  ['payments', 'expenses', 'milestones', 'journal'].forEach(function(key) {
    if (!payload[key] || !Array.isArray(payload[key].records)) return;
    payload[key].records = payload[key].records.filter(function(rec) {
      if (key === 'journal' && userMatchesPersonField(user, rec.fields && rec.fields['回報人'])) return true;
      if (key === 'payments' && userMatchesPersonField(user, rec.fields && rec.fields['申請人'])) return true;
      const ids = projectIdsFromFields(key, rec.fields);
      if (!ids.length) return false;
      return ids.some(function(id) { return mine[id]; });
    });
  });
  return payload;
}

function isProjectStructureTable(table) {
  return table === 'projects' || table === 'workitems';
}

async function assertStructureManager(req, table, recordId, body) {
  const gate = await requireSignedInMember(req);
  if (!gate.ok) return gate;
  if (isAdminRoleToken(gate.auth.role)) return { ok: true };
  const user = gate.auth.user;
  const token = await getToken();
  let projectIds = table === 'projects' && recordId ? [recordId] : getLinkIds(body && body['所屬標案']);
  if (!projectIds.length && recordId && table === 'workitems') {
    try {
      const rec = await getRecordById(token, tableIdFor('workitems'), recordId, appTokenForTable('workitems'));
      projectIds = getLinkIds(rec && rec.fields && rec.fields['所屬標案']);
    } catch (e) {}
  }
  if (!projectIds.length) return { ok: false, status: 403, error: '尚未指定主PM，只有管理員可以管理' };
  for (let i = 0; i < projectIds.length; i++) {
    let proj = null;
    try {
      proj = await getRecordById(token, tableIdFor('projects'), projectIds[i], appTokenForTable('projects'));
    } catch (e) {}
    const pm = proj && proj.fields && proj.fields['主PM'];
    if (!fieldPersonName(pm) && !fieldOpenId(pm)) {
      return { ok: false, status: 403, error: '尚未指定主PM，只有管理員可以管理' };
    }
    if (!userMatchesPersonField(user, pm)) {
      return { ok: false, status: 403, error: '這是其他 PM 的標案，無法修改' };
    }
  }
  return { ok: true };
}

function isTaskFieldsCompleted(fields) {
  const f = fields || {};
  const status = String(f['進度狀態'] || '').trim();
  if (status === '已完成' || status === '完成') return true;
  const num = f['進度數值'];
  if (typeof num === 'number' && (num >= 100 || num === 1)) return true;
  const m = status.match(/(\d+)/);
  return !!(m && parseInt(m[1], 10) >= 100);
}

function getTaipeiYmd(date) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(date || new Date());
  } catch (e) {
    return new Date(date || Date.now()).toISOString().slice(0, 10);
  }
}

/** 到期日相對台北今天的天數差：負＝已逾期 */
function dueDayDiffTaipei(dueTs) {
  if (dueTs == null || dueTs === '') return null;
  const due = new Date(typeof dueTs === 'number' ? dueTs : dueTs);
  if (isNaN(due.getTime())) return null;
  const dueDay = Date.parse(getTaipeiYmd(due) + 'T00:00:00Z');
  const todayDay = Date.parse(getTaipeiYmd(new Date()) + 'T00:00:00Z');
  if (isNaN(dueDay) || isNaN(todayDay)) return null;
  return Math.round((dueDay - todayDay) / 86400000);
}

function formatDueYmdSlash(dueTs) {
  const ymd = getTaipeiYmd(new Date(typeof dueTs === 'number' ? dueTs : dueTs));
  const p = String(ymd || '').split('-');
  if (p.length !== 3) return ymd || '';
  return p[0] + '/' + p[1] + '/' + p[2];
}

/**
 * 收集逾期通知資料：
 * - newItems：昨天到期、今天起算逾期 1 天、仍未完成（【新逾期】主體）
 * - totalOverdue：目前所有未完成逾期筆數（文末總覽）
 */
async function collectOverdueTasksBeyond(tenantToken, opts) {
  opts = opts || {};
  const newLimit = Math.max(1, parseInt(opts.limit != null ? opts.limit : 80, 10) || 80);
  const cfg = getOperationalBitableConfig();
  const [tasks, workitems, projects] = await Promise.all([
    getRecords(tenantToken, tableIdFor('tasks'), appTokenForTable('tasks') || cfg.appToken),
    getRecords(tenantToken, tableIdFor('workitems'), appTokenForTable('workitems') || cfg.appToken).catch(function() { return []; }),
    getRecords(tenantToken, tableIdFor('projects'), appTokenForTable('projects') || cfg.appToken).catch(function() { return []; })
  ]);
  const archivedProjIds = {};
  const archivedProjNames = {};
  (projects || []).forEach(function(p) {
    if (!p || !p.record_id) return;
    const pf = p.fields || {};
    const st = String(pf['狀態'] || '').trim();
    const archived = st === '封存' || st === '已封存' || !!String(pf['封存摘要'] || '').trim();
    if (!archived) return;
    archivedProjIds[p.record_id] = 1;
    const pname = String(pf['標案名稱'] || '').trim();
    if (pname) archivedProjNames[pname] = 1;
  });
  const wiMap = {};
  (workitems || []).forEach(function(wi) {
    if (!wi || !wi.record_id) return;
    const wf = wi.fields || {};
    const projName = getProjectNameFromWiFields(wf, projects || []);
    const projIds = getLinkIds(wf['所屬標案']);
    const archived = !!(projIds[0] && archivedProjIds[projIds[0]]) || !!(projName && archivedProjNames[projName]);
    wiMap[wi.record_id] = {
      name: wf['工作項目名稱'] || '',
      project: projName,
      archived: archived
    };
  });
  const allOverdue = [];
  const newlyOverdue = [];
  (tasks || []).forEach(function(rec) {
    const f = (rec && rec.fields) || {};
    if (isTaskFieldsCompleted(f)) return;
    const dueTs = f['預計完成日'];
    const diff = dueDayDiffTaipei(dueTs);
    if (diff == null || diff >= 0) return;
    const overdueDays = Math.abs(diff);
    const wiIds = getLinkIds(f['所屬工作項目']);
    const wi = wiIds[0] ? wiMap[wiIds[0]] : null;
    if (wi && wi.archived) return;
    const row = {
      id: rec.record_id,
      name: String(f['任務名稱'] || '未命名').trim() || '未命名',
      assignee: personDisplayName(f['負責人']) || getLinkText(f['負責人']) || '未指定',
      project: (wi && wi.project) || '其他',
      dueTs: dueTs,
      dueLabel: formatDueYmdSlash(dueTs),
      overdueDays: overdueDays,
      status: String(f['進度狀態'] || '').trim() || '未開始'
    };
    allOverdue.push(row);
    // 昨天到期 → 今天逾期剛好 1 天
    if (overdueDays === 1) newlyOverdue.push(row);
  });
  function sortRows(rows) {
    return rows.slice().sort(function(a, b) {
      const ac = String(a.assignee || '').localeCompare(String(b.assignee || ''), 'zh-Hant');
      if (ac) return ac;
      const pc = String(a.project || '').localeCompare(String(b.project || ''), 'zh-Hant');
      if (pc) return pc;
      if ((a.dueTs || 0) !== (b.dueTs || 0)) return (a.dueTs || 0) - (b.dueTs || 0);
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hant');
    });
  }
  const newSorted = sortRows(newlyOverdue);
  return {
    today: getTaipeiYmd(new Date()),
    totalOverdue: allOverdue.length,
    newOverdue: newlyOverdue.length,
    newItems: newSorted.slice(0, newLimit),
    newTruncated: newlyOverdue.length > newLimit,
    // 相容舊欄位
    total: allOverdue.length,
    items: newSorted.slice(0, newLimit),
    truncated: newlyOverdue.length > newLimit
  };
}

function buildOverdueAdminNotifyText(scan) {
  const today = (scan && scan.today) || getTaipeiYmd(new Date());
  const newItems = (scan && (scan.newItems || scan.items)) || [];
  const newCount = scan && scan.newOverdue != null ? scan.newOverdue : newItems.length;
  const totalOverdue = scan && scan.totalOverdue != null ? scan.totalOverdue : ((scan && scan.total) || 0);

  let text = '【新逾期】' + today + '\n昨天有 ' + newCount + ' 筆任務到期未完成';

  if (newCount > 0) {
    const byAsg = {};
    const asgOrder = [];
    newItems.forEach(function(it) {
      const a = it.assignee || '未指定';
      if (!byAsg[a]) {
        byAsg[a] = [];
        asgOrder.push(a);
      }
      byAsg[a].push(it);
    });
    asgOrder.sort(function(a, b) {
      if (byAsg[b].length !== byAsg[a].length) return byAsg[b].length - byAsg[a].length;
      return a.localeCompare(b, 'zh-Hant');
    });
    asgOrder.forEach(function(asg) {
      const list = byAsg[asg];
      text += '\n\n' + asg + '（' + list.length + ' 筆）';
      const byProj = {};
      const pOrder = [];
      list.forEach(function(it) {
        const p = it.project || '其他';
        if (!byProj[p]) {
          byProj[p] = [];
          pOrder.push(p);
        }
        byProj[p].push(it);
      });
      pOrder.forEach(function(proj) {
        text += '\n' + proj;
        byProj[proj].forEach(function(it) {
          text += '\n・' + (it.name || '未命名')
            + '｜到期 ' + (it.dueLabel || '—')
            + '｜' + (it.status || '未開始');
        });
      });
    });
    if (scan && scan.newTruncated) {
      text += '\n…另有 ' + (newCount - newItems.length) + ' 筆新逾期未列出';
    }
  }

  text += '\n\n────────────\n目前尚未處理的逾期任務：' + totalOverdue + ' 筆\n完整清單請至璽墨專案的任務頁面';
  return text;
}

async function notifyAdminsOverdueTasks(tenantToken, opts) {
  opts = opts || {};
  const dryRun = !!opts.dryRun;
  const audienceRole = String(opts.audienceRole || '管理員').trim() || '管理員';
  const testLabel = !!opts.testLabel;
  const scan = await collectOverdueTasksBeyond(tenantToken, opts);
  let text = buildOverdueAdminNotifyText(scan);
  if (testLabel) {
    text = '【試發｜僅「' + audienceRole + '」】\n' + text;
  }
  const targets = await listOpenIdsForMemberRole(tenantToken, audienceRole);
  const hasSomething = (scan.totalOverdue > 0) || (scan.newOverdue > 0);
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      skippedNotify: true,
      audience: audienceRole,
      targets: targets.length,
      scan: scan,
      preview: text,
      notify: { sent: 0, targeted: targets.length, audience: audienceRole }
    };
  }
  if (!hasSomething) {
    return {
      ok: true,
      dryRun: false,
      skippedNotify: true,
      audience: audienceRole,
      targets: targets.length,
      scan: scan,
      preview: text,
      notify: { sent: 0, targeted: targets.length, audience: audienceRole }
    };
  }
  if (!targets.length) {
    return {
      ok: false,
      dryRun: false,
      skippedNotify: true,
      audience: audienceRole,
      targets: 0,
      scan: scan,
      preview: text,
      notify: { sent: 0, targeted: 0, audience: audienceRole },
      error: '找不到角色／標籤「' + audienceRole + '」的可通知人員'
    };
  }
  const notify = await notifyOpenIds(tenantToken, targets, text);
  notify.audience = audienceRole;
  return {
    ok: !notify.error,
    dryRun: false,
    audience: audienceRole,
    targets: targets.length,
    scan: scan,
    preview: text,
    notify: notify,
    error: notify.error || ''
  };
}

async function getUserInfoFromToken(userAccessToken) {
  const infoRes = await fetch(BASE_URL + '/authen/v1/user_info', {
    headers: { 'Authorization': 'Bearer ' + userAccessToken }
  });
  const info = await infoRes.json();
  if (info.code !== 0) throw new Error(info.msg || '無法取得使用者資訊');
  const u = info.data || {};
  return {
    name: u.name || u.en_name || '',
    enName: u.en_name || '',
    openId: u.open_id || '',
    userId: u.user_id || '',
    unionId: u.union_id || ''
  };
}

function isTableConfigError(err) {
  const msg = (err && err.message) || String(err || '');
  return msg.indexOf('TableIdNotFound') >= 0 || msg.indexOf('1254041') >= 0;
}

function tableConfigErrorMessage() {
  const backend = (process.env.LARK_APP_TOKEN_BACKEND || '').trim();
  if (backend) {
    return 'LARK_APP_TOKEN_BACKEND 與程式設定的表格 ID 不符（TableIdNotFound）。請確認 LARK_TABLE_PROFILE_BACKEND 或 LARK_TABLE_PROFILE 與該 Base 的表格 ID 一致，或開啟 /api/lark?action=tables-check 查看診斷。';
  }
  return 'LARK_APP_TOKEN 與程式設定的表格 ID 不符（TableIdNotFound）。請在 Vercel 將 LARK_APP_TOKEN 改成與正式多維表格相同的 Base app_token，或開啟 /api/lark?action=tables-check 查看診斷。';
}

async function buildTablesCheckReportForCfg(token, cfg, label) {
  if (!cfg || !cfg.appToken) {
    return { label: label, ok: false, error: '缺少 app_token' };
  }
  try {
    const resolved = await resolveBitableConfig(token, cfg);
    const listed = await listBitableTables(token, cfg.appToken);
    const ids = listed.map(function(t) { return t.table_id || t.id || ''; });
    const report = Object.keys(resolved.tables).map(function(key) {
      const resolvedId = resolved.tables[key];
      return {
        key: key,
        configuredId: cfg.tables[key],
        resolvedId: resolvedId,
        found: ids.indexOf(resolvedId) >= 0
      };
    });
    const missing = report.filter(function(r) { return !r.found; });
    return {
      label: label,
      ok: missing.length === 0,
      appTokenSuffix: cfg.appToken.slice(-6),
      tableCount: listed.length,
      tables: listed.map(function(t) {
        return { id: t.table_id || t.id, name: t.name || '' };
      }),
      report: report,
      missingKeys: missing.map(function(m) { return m.key; })
    };
  } catch (err) {
    return {
      label: label,
      ok: false,
      appTokenSuffix: cfg.appToken.slice(-6),
      error: err.message || String(err)
    };
  }
}

async function buildTablesCheckReport() {
  const token = await getToken();
  const front = getFrontBitableConfig();
  const backend = getBackendBitableConfig();
  const bases = [];
  if (front.appToken) bases.push(buildTablesCheckReportForCfg(token, front, 'front'));
  if (backend && backend.appToken && backend.appToken !== front.appToken) {
    bases.push(buildTablesCheckReportForCfg(token, backend, 'backend'));
  }
  if (!bases.length) {
    return { ok: false, error: '缺少 LARK_APP_TOKEN 環境變數' };
  }
  const results = await Promise.all(bases);
  return {
    ok: results.every(function(r) { return r.ok; }),
    tableProfile: resolveTableProfileKey(),
    tableProfileBackend: (process.env.LARK_TABLE_PROFILE_BACKEND || resolveTableProfileKey()).trim(),
    bases: results
  };
}

async function getMembersRecords(token, opts) {
  opts = opts || {};
  const now = Date.now();
  if (!opts.bypassCache && _membersRecordsCache && _membersRecordsCache.expiresAt > now) {
    return _membersRecordsCache.records;
  }
  // 額度冷卻中：有舊快取就先用，確保還能登入
  if (isLarkQuotaCoolingDown() && _membersRecordsCache && _membersRecordsCache.records) {
    return _membersRecordsCache.records;
  }
  const cfg = getOperationalBitableConfig();
  try {
    const members = await getRecords(token, tableIdFor('members'), cfg.appToken, { userIdType: 'open_id' });
    _membersRecordsCache = {
      records: members,
      expiresAt: now + MEMBERS_CACHE_TTL_MS
    };
    return members;
  } catch (err) {
    if (isLarkQuotaExceededError(err)) {
      markLarkQuotaExceeded();
      if (_membersRecordsCache && _membersRecordsCache.records) {
        return _membersRecordsCache.records;
      }
    }
    throw err;
  }
}

async function checkMemberAuthorization(userAccessToken) {
  if (!userAccessToken) return { ok: true, needLogin: true, authorized: false };
  let user;
  try {
    user = await getUserInfoFromToken(userAccessToken);
  } catch (err) {
    return { ok: true, needLogin: true, authorized: false, error: err.message };
  }
  const tenantToken = await getToken();
  let members;
  try {
    // 優先用快取，避免每次登入都打滿 bitable 額度
    members = await getMembersRecords(tenantToken, { bypassCache: false });
  } catch (err) {
    if (isTableConfigError(err)) {
      return {
        ok: false,
        needLogin: false,
        authorized: false,
        user,
        configError: tableConfigErrorMessage(),
        memberCount: 0
      };
    }
    if (isLarkQuotaExceededError(err)) {
      // 無人員表快取時仍允許已 OAuth 的公司帳號暫入，但不可硬編碼成 PM
      // （否則設計師會看到 PM 全頁且設計欄位被鎖）。角色交給前端用快取／人員資料還原。
      return {
        ok: true,
        needLogin: false,
        authorized: true,
        role: null,
        roleUnknown: true,
        memberName: (user && (user.name || user.enName)) || '',
        user,
        quotaExceeded: true,
        warning: '本月 Lark API 額度已用完（99991403）。已啟用緊急登入；資料讀寫可能失敗。請管理員升級 Lark 方案或等到下月 1 日重置。'
      };
    }
    throw err;
  }
  const memberRec = findMemberForUser(members, user);
  if (!memberRec) {
    return {
      ok: true,
      needLogin: false,
      authorized: false,
      user,
      memberCount: members.length,
      hint: '登入身分「' + ([user.name, user.enName].filter(Boolean).join(' / ') || '未知')
        + '」未對上人員表。請在「帳號」欄位用 Lark 人員選擇器選入本人（不要只打文字）。'
    };
  }
  const role = getMemberRole(memberRec.fields || {});
  return {
    ok: true,
    needLogin: false,
    authorized: true,
    role,
    memberName: getMemberName(memberRec.fields || {}),
    user
  };
}

const BOOTSTRAP_TABLE_KEYS = ['projects', 'workitems', 'tasks', 'expenses', 'designs', 'design_versions', 'journal', 'members', 'milestones', 'payments'];

async function fetchTableRecordsSafe(token, tableKey) {
  if (tableKey === 'payments') {
    const cfg = paymentsFrontConfig();
    if (!cfg.appToken) return { records: [], error: 'payments app token missing' };
    try {
      const tableId = await resolvePaymentsTableId(token, cfg.appToken, cfg.tableId);
      if (!tableId) return { records: [], error: 'Invalid table: payments' };
      const records = await getRecords(token, tableId, cfg.appToken);
      return { records: records };
    } catch (err) {
      console.error('bootstrap payments', err);
      return { records: [], error: err.message || String(err) };
    }
  }
  const tableId = tableIdFor(tableKey);
  if (!tableId) return { records: [], error: 'Invalid table: ' + tableKey };
  try {
    const tableAppToken = appTokenForTable(tableKey);
    // 人員表必須帶 open_id，否則前端無法用 openId 對上管理員，會被誤判成 PM
    const readOpts = tableKey === 'members' ? { userIdType: 'open_id' } : undefined;
    const records = await getRecords(token, tableId, tableAppToken, readOpts);
    return { records: records };
  } catch (err) {
    console.error('bootstrap ' + tableKey, err);
    return { records: [], error: err.message || String(err) };
  }
}

async function fetchBootstrapPayload() {
  const token = await getToken();
  const parts = await Promise.all(BOOTSTRAP_TABLE_KEYS.map(function(key) {
    return fetchTableRecordsSafe(token, key);
  }));
  const payload = { ok: true, ts: Date.now() };
  BOOTSTRAP_TABLE_KEYS.forEach(function(key, i) {
    payload[key] = parts[i];
  });
  return payload;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-User-Access-Token');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { table, recordId, action } = req.query;

  try {
    if (req.method === 'POST' && req.body && (req.body.type === 'url_verification' || (req.body.header && req.body.header.event_type))) {
      if (req.body.type === 'url_verification') {
        return res.status(200).json({ challenge: req.body.challenge });
      }
      if (req.body.header.event_type === 'drive.file.bitable_record_changed_v1') {
        const sync = await syncAccFromBitableEvent(req.body);
        return res.status(200).json({ ok: true, sync: sync });
      }
      return res.status(200).json({ ok: true, ignored: true });
    }

    if (action === 'appid' && req.method === 'GET') {
      const redirectUri = getRedirectUriForRequest(req);
      return res.status(200).json({
        appId: APP_ID,
        redirectUri: redirectUri,
        redirectAllowlist: getRedirectAllowlist(),
        developerConsole: 'https://open.larksuite.com/app',
        oauthSetupHint: getOAuthSetupHint(redirectUri)
      });
    }

    if (action === 'jssdk-config' && req.method === 'GET') {
      const pageUrl = (req.query.url || '').trim();
      if (!pageUrl) return res.status(400).json({ error: 'missing url' });
      const token = await getToken();
      const cfg = await buildJssdkConfig(token, pageUrl);
      return res.status(200).json(cfg);
    }

    if (action === 'auth-url' && req.method === 'GET') {
      const redirect = getRedirectUriForRequest(req);
      return res.status(200).json({
        url: buildAuthUrl(redirect),
        appId: APP_ID,
        redirectUri: redirect,
        redirectUriAlternatives: redirectUriVariants(redirect),
        developerConsole: 'https://open.larksuite.com/app',
        oauthSetupHint: getOAuthSetupHint(redirect)
      });
    }

    if (action === 'login' && req.method === 'POST') {
      const code = req.body && req.body.code;
      if (!code) return res.status(400).json({ ok: false, error: 'missing code' });
      const fromLarkJsapi = !!(req.body && req.body.from_lark_jsapi);
      const redirectUri = fromLarkJsapi ? '' : (req.body.redirect_uri || '').trim();
      try {
        const user = await loginWithOAuthCode(code, redirectUri, { fromLarkJsapi: fromLarkJsapi });
        return res.status(200).json({ ok: true, user });
      } catch (loginErr) {
        return res.status(400).json({ ok: false, error: loginErr.message || '登入失敗' });
      }
    }

    if (action === 'auth-check' && req.method === 'GET') {
      const userAccessToken = extractUserAccessToken(req);
      const result = await checkMemberAuthorization(userAccessToken);
      return res.status(200).json(result);
    }

    if (action === 'bootstrap' && req.method === 'GET') {
      const raw = String(req.query.tables || '').trim();
      if (raw) {
        const keys = raw.split(',').map(function(s) { return s.trim(); }).filter(function(k) {
          return BOOTSTRAP_TABLE_KEYS.indexOf(k) >= 0;
        });
        const uniq = keys.filter(function(k, i) { return keys.indexOf(k) === i; });
        if (uniq.length) {
          const token = await getToken();
          const parts = await Promise.all(uniq.map(function(key) {
            return fetchTableRecordsSafe(token, key);
          }));
          const payload = { ok: true, ts: Date.now() };
          uniq.forEach(function(key, i) { payload[key] = parts[i]; });
          await filterPayloadForPm(req, payload);
          return res.status(200).json(payload);
        }
      }
      const payload = await fetchBootstrapPayload();
      await filterPayloadForPm(req, payload);
      return res.status(200).json(payload);
    }

    if (action === 'sync' && req.method === 'GET') {
      const raw = String(req.query.tables || '').trim();
      const keys = raw
        ? raw.split(',').map(function(s) { return s.trim(); }).filter(function(k) { return BOOTSTRAP_TABLE_KEYS.indexOf(k) >= 0; })
        : BOOTSTRAP_TABLE_KEYS.slice();
      const uniq = keys.filter(function(k, i) { return keys.indexOf(k) === i; });
      const token = await getToken();
      const parts = await Promise.all(uniq.map(function(key) {
        return fetchTableRecordsSafe(token, key);
      }));
      const payload = { ok: true, ts: Date.now() };
      uniq.forEach(function(key, i) { payload[key] = parts[i]; });
      await filterPayloadForPm(req, payload);
      return res.status(200).json(payload);
    }

    if (action === 'auth-refresh' && req.method === 'POST') {
      const refreshToken = String((req.body && req.body.refreshToken) || '').trim();
      if (!refreshToken) return res.status(400).json({ ok: false, error: 'missing refreshToken' });
      try {
        const tokens = await refreshUserAccessToken(refreshToken);
        return res.status(200).json({ ok: true, ...tokens });
      } catch (refreshErr) {
        return res.status(400).json({ ok: false, error: refreshErr.message || '刷新失敗' });
      }
    }

    if (action === 'tables-check' && req.method === 'GET') {
      const report = await buildTablesCheckReport();
      return res.status(200).json(report);
    }

    if (action === 'upload-attachment' && req.method === 'POST') {
      const b = stripAuthFromBody(req.body || {});
      const fileName = String(b.fileName || b.file_name || 'file').trim() || 'file';
      const contentBase64 = String(b.contentBase64 || b.data || '').trim();
      const tableKey = String(b.table || 'tasks').trim();
      if (!contentBase64) return res.status(400).json({ error: 'missing file data' });
      const buffer = Buffer.from(contentBase64, 'base64');
      if (!buffer.length) return res.status(400).json({ error: 'empty file' });
      if (buffer.length > 20 * 1024 * 1024) return res.status(400).json({ error: 'file too large (max 20MB)' });
      const token = await getToken();
      let appToken = appTokenForTable(tableKey);
      if (tableKey === 'payments') {
        appToken = paymentsFrontConfig().appToken || appToken;
      }
      if (!appToken) return res.status(400).json({ error: 'missing app token for table' });
      const uploaded = await uploadBitableMedia(token, appToken, fileName, buffer);
      return res.status(200).json(uploaded);
    }

    if (action === 'record' && req.method === 'GET') {
      const gate = await requireSignedInMember(req);
      if (!gate.ok) return res.status(gate.status).json({ error: gate.error });
      const tableKey = String(table || '').trim();
      const rid = String(recordId || '').trim();
      if (!tableIdFor(tableKey) || !rid) return res.status(400).json({ error: 'Invalid params' });
      const token = await getToken();
      const rec = await getRecordById(token, tableIdFor(tableKey), rid, appTokenForTable(tableKey));
      return res.status(200).json({ ok: true, record: rec });
    }

    if ((action === 'download-attachment' || action === 'download-attachment-file') && req.method === 'GET') {
      const fileToken = String(req.query.fileToken || '').trim();
      if (!fileToken) return res.status(400).json({ error: 'missing fileToken' });
      const token = await getToken();
      const tableKey = String(req.query.table || '').trim();
      let extraOpts = null;
      try {
        if (tableKey === 'payments') {
          const cfg = paymentsFrontConfig();
          extraOpts = { tableId: await resolvePaymentsTableId(token, cfg.appToken, cfg.tableId) };
        } else if (tableKey) {
          extraOpts = { tableId: tableIdFor(tableKey) };
        }
      } catch (e) {}
      const url = await getMediaDownloadUrl(token, fileToken, extraOpts);
      if (!url) return res.status(404).json({ error: 'download url not found' });
      if (action === 'download-attachment-file') {
        res.writeHead(302, { Location: url });
        return res.end();
      }
      return res.status(200).json({ ok: true, url: url });
    }

    if (action === 'sync-payment-approvals' && req.method === 'GET') {
      const token = await getToken();
      const sync = await syncPendingPaymentApprovals(token);
      // 不在此等待整庫 ACC 同步，避免拖垮審批狀態更新
      const cfg = paymentsFrontConfig();
      const tableId = await resolvePaymentsTableId(token, cfg.appToken, cfg.tableId);
      const records = tableId ? await getRecords(token, tableId, cfg.appToken) : [];
      const merged = mergePaymentApprovalMeta(records, sync.approvalMeta || {});
      return res.status(200).json({ ok: true, sync: sync, payments: { records: merged } });
    }

    if (action === 'update-payment-company' && req.method === 'POST') {
      try {
        const b = req.body || {};
        const paymentId = String(b.paymentId || b.recordId || '').trim();
        const company = normalizeAccCompany(b.company);
        if (!paymentId) return res.status(400).json({ ok: false, error: '缺少付款記錄 ID' });
        if (company !== '身土' && company !== '璽墨') {
          return res.status(400).json({ ok: false, error: '公司別僅可為身土或璽墨' });
        }
        const token = await getToken();
        const userAccessToken = extractUserAccessToken(req);
        const cfg = paymentsFrontConfig();
        const tableId = await resolvePaymentsTableId(token, cfg.appToken, cfg.tableId);
        if (!tableId) return res.status(400).json({ ok: false, error: '找不到付款資料表' });
        const patch = { '請款公司': company, '公司': company, '所屬公司': company };
        const body = await normalizeWriteFields(token, tableId, patch, cfg.appToken);
        await writeWithUserFallback(token, userAccessToken, function(tok, asUser) {
          return updateRecord(tok, tableId, paymentId, body, cfg.appToken, asUser);
        });
        return res.status(200).json({ ok: true, paymentId: paymentId, company: company });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    // 補付款列所屬標案（Lark 有標案文字、Base 關聯卻空白時）
    if (action === 'update-payment-project' && req.method === 'POST') {
      try {
        const b = req.body || {};
        const paymentId = String(b.paymentId || b.recordId || '').trim();
        let projectId = String(b.projectId || '').trim();
        const projectName = String(b.projectName || b.標案名稱 || '').trim();
        if (!paymentId) return res.status(400).json({ ok: false, error: '缺少付款記錄 ID' });
        const token = await getToken();
        const userAccessToken = extractUserAccessToken(req);
        const cfg = paymentsFrontConfig();
        const tableId = await resolvePaymentsTableId(token, cfg.appToken, cfg.tableId);
        if (!tableId) return res.status(400).json({ ok: false, error: '找不到付款資料表' });
        if (!projectId && projectName) {
          try {
            projectId = await findProjectIdByName(token, getFrontBitableConfig(), projectName) || '';
          } catch (e) {}
          if (!projectId) {
            const linked = await resolvePaymentProjectLinks(token, { '標案名稱': projectName });
            projectId = getLinkIds(linked['所屬標案'] || linked['所數標案'])[0] || '';
          }
        }
        if (!projectId) return res.status(400).json({ ok: false, error: '找不到標案（請傳 projectId 或可辨識的 projectName）' });
        const patch = { '所屬標案': [projectId], '所數標案': [projectId] };
        if (projectName) patch['標案名稱'] = projectName;
        const body = await normalizeWriteFields(token, tableId, patch, cfg.appToken);
        await writeWithUserFallback(token, userAccessToken, function(tok, asUser) {
          return updateRecord(tok, tableId, paymentId, body, cfg.appToken, asUser);
        });
        // 同步已建立的付款核銷支出標案
        let expensePatched = 0;
        try {
          const expenseTable = cfg.tables && cfg.tables.expenses;
          if (expenseTable) {
            const expenses = await getRecords(token, expenseTable, cfg.appToken);
            for (let i = 0; i < expenses.length; i++) {
              const ef = expenses[i].fields || {};
              const note = String(ef['備註'] || '');
              const srcPay = String(ef['來源付款ID'] || '').trim();
              if (srcPay !== paymentId && note.indexOf('payment:' + paymentId) < 0) continue;
              const hasProj = getLinkIds(ef['所屬標案'] || ef['所數標案']).length > 0;
              if (hasProj) continue;
              const expBody = await normalizeWriteFields(token, expenseTable, {
                '所屬標案': [projectId],
                '所數標案': [projectId]
              }, cfg.appToken);
              await updateRecord(token, expenseTable, expenses[i].record_id, expBody, cfg.appToken, false);
              expensePatched++;
            }
          }
        } catch (e) {}
        return res.status(200).json({
          ok: true,
          paymentId: paymentId,
          projectId: projectId,
          projectName: projectName || '',
          expensePatched: expensePatched
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'request-design-delete' && req.method === 'POST') {
      try {
        const gate = await requireSignedInMember(req);
        if (!gate.ok) return res.status(gate.status).json({ ok: false, error: gate.error });
        let requestRole = gate.auth.role;
        let pmRec = null;
        if (requestRole !== 'PM' && gate.auth.user) {
          try {
            const freshToken = await getToken();
            const freshMembers = await getMembersRecords(freshToken, { bypassCache: true });
            pmRec = findPMMemberForUser(freshMembers, gate.auth.user);
            if (pmRec) requestRole = 'PM';
          } catch (e) {}
        }
        if (requestRole !== 'PM') {
          return res.status(403).json({ ok: false, error: '只有一般 PM 可以申請刪除設計任務' });
        }
        const b = req.body || {};
        const designId = String(b.designId || '').trim();
        const reason = String(b.reason || '').trim().slice(0, 500);
        if (!designId) return res.status(400).json({ ok: false, error: '找不到設計任務' });
        if (!reason) return res.status(400).json({ ok: false, error: '請填寫刪除原因' });
        const token = await getToken();
        await ensureDesignDeleteFields(token);
        const tableId = tableIdFor('designs');
        const appToken = appTokenForTable('designs');
        const rec = await getRecordById(token, tableId, designId, appToken);
        if (!rec) return res.status(404).json({ ok: false, error: '找不到這筆設計任務' });
        const applicant = String((pmRec && getMemberName(pmRec.fields || {})) || gate.auth.memberName || (gate.auth.user && gate.auth.user.name) || '').trim() || 'PM';
        const openId = String((gate.auth.user && gate.auth.user.openId) || '').trim();
        const when = formatTaipeiStamp(new Date());
        const fields = {
          '刪除申請狀態': '待審核',
          '刪除原因': reason,
          '刪除申請人': applicant,
          '刪除申請人OpenId': openId,
          '刪除申請時間': when,
          '刪除駁回說明': ''
        };
        await updateRecord(token, tableId, designId, fields, appToken, false);
        const title = String((rec.fields && (rec.fields['主類別'] || rec.fields['設計項目名稱'])) || '設計任務').trim();
        try {
          const logId = await saveDesignDeleteLog(token, {
            designId: designId,
            logId: fieldTextValue((rec.fields || {})['刪除紀錄ID']),
            taskName: title,
            applicant: applicant,
            openId: openId,
            when: when,
            reason: reason,
            result: '待審核',
            seen: '否',
            rejectNote: '',
            handledAt: ''
          }, false);
          if (logId) {
            fields['刪除紀錄ID'] = logId;
            await updateRecord(token, tableId, designId, { '刪除紀錄ID': logId }, appToken, false);
          }
        } catch (logErr) {
          console.error('design delete log', logErr);
        }
        const text = '設計任務刪除申請\n----------------\n任務：' + title
          + '\n申請人：' + applicant
          + '\n原因：' + reason
          + '\n時間：' + when
          + '\n請到待辦提醒或設計任務單審核。核准後才會刪除，駁回則保留。';
        const targets = await listOpenIdsForMemberRole(token, '管理員');
        if (openId && isValidPersonOpenId(openId) && targets.indexOf(openId) < 0) targets.push(openId);
        const notify = await notifyOpenIds(token, targets, text);
        notify.audience = '管理員';
        return res.status(200).json({ ok: true, fields: fields, notify: notify });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'review-design-delete' && req.method === 'POST') {
      try {
        const gate = await requireSignedInMember(req);
        if (!gate.ok) return res.status(gate.status).json({ ok: false, error: gate.error });
        let reviewRole = gate.auth.role;
        if (!isAdminRoleToken(reviewRole) && gate.auth.user) {
          try {
            const freshToken = await getToken();
            const freshMembers = await getMembersRecords(freshToken, { bypassCache: true });
            const freshRec = findMemberForUser(freshMembers, gate.auth.user);
            if (freshRec) reviewRole = getMemberRole(freshRec.fields || {});
          } catch (e) {}
        }
        if (!isAdminRoleToken(reviewRole)) {
          return res.status(403).json({ ok: false, error: '只有管理員可以審核刪除' });
        }
        const b = req.body || {};
        const designId = String(b.designId || '').trim();
        const decision = String(b.decision || '').trim();
        const note = String(b.note || '').trim().slice(0, 500);
        if (!designId) return res.status(400).json({ ok: false, error: '找不到設計任務' });
        if (decision !== 'approve' && decision !== 'reject') {
          return res.status(400).json({ ok: false, error: '請選擇核准或駁回' });
        }
        const token = await getToken();
        await ensureDesignDeleteFields(token);
        const tableId = tableIdFor('designs');
        const appToken = appTokenForTable('designs');
        const rec = await getRecordById(token, tableId, designId, appToken);
        if (!rec) return res.status(404).json({ ok: false, error: '找不到這筆設計任務' });
        const status = String((rec.fields && rec.fields['刪除申請狀態']) || '').trim();
        if (status !== '待審核') {
          return res.status(400).json({ ok: false, error: '這筆設計任務目前沒有待審核的刪除申請' });
        }
        const title = String((rec.fields && (rec.fields['主類別'] || rec.fields['設計項目名稱'])) || '設計任務').trim();
        const applicantOpenId = String((rec.fields && rec.fields['刪除申請人OpenId']) || '').trim();
        const logPayload = {
          designId: designId,
          logId: fieldTextValue((rec.fields || {})['刪除紀錄ID']),
          taskName: title,
          applicant: fieldTextValue((rec.fields || {})['刪除申請人']),
          openId: applicantOpenId,
          when: fieldTextValue((rec.fields || {})['刪除申請時間']),
          reason: fieldTextValue((rec.fields || {})['刪除原因']),
          result: decision === 'approve' ? '已核准刪除' : '已駁回',
          seen: '否',
          rejectNote: decision === 'reject' ? note : '',
          handledAt: formatTaipeiStamp(new Date())
        };
        await saveDesignDeleteLog(token, logPayload, false);
        if (decision === 'approve') {
          const approvedFields = { '刪除申請狀態': '已核准' };
          await updateRecord(token, tableId, designId, approvedFields, appToken, false);
          if (applicantOpenId) {
            await notifyOpenIds(token, [applicantOpenId], '設計任務已核准刪除\n----------------\n任務：' + title + '\n請到設計任務單按「已看過」，這張任務才會移除。');
          }
          return res.status(200).json({ ok: true, deleted: false, fields: approvedFields });
        }
        const fields = {
          '刪除申請狀態': '已駁回',
          '刪除駁回說明': note
        };
        await updateRecord(token, tableId, designId, fields, appToken, false);
        if (applicantOpenId) {
          const rejectText = '設計任務刪除未通過\n----------------\n任務：' + title
            + '\n管理員已駁回，這張單會保留。'
            + (note ? ('\n說明：' + note) : '');
          await notifyOpenIds(token, [applicantOpenId], rejectText);
        }
        return res.status(200).json({ ok: true, deleted: false, fields: fields });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'ack-design-delete' && req.method === 'POST') {
      try {
        const gate = await requireSignedInMember(req);
        if (!gate.ok) return res.status(gate.status).json({ ok: false, error: gate.error });
        if (isAdminRoleToken(gate.auth.role)) {
          return res.status(403).json({ ok: false, error: '已看過只能由申請的 PM 確認' });
        }
        const designId = String((req.body || {}).designId || '').trim();
        const logIdHint = String((req.body || {}).logId || '').trim();
        if (!designId && !logIdHint) return res.status(400).json({ ok: false, error: '找不到設計任務' });
        const token = await getToken();
        const tableId = tableIdFor('designs');
        const appToken = appTokenForTable('designs');
        let rec = null;
        if (designId) {
          try { rec = await getRecordById(token, tableId, designId, appToken); } catch (e) { rec = null; }
        }
        if (!rec) {
          const marked = await markDesignDeleteLogSeen(token, gate.auth, { designId: designId, logId: logIdHint, result: '已核准刪除' });
          if (!marked) return res.status(404).json({ ok: false, error: '找不到這筆設計任務' });
          return res.status(200).json({ ok: true, deleted: true });
        }
        const fieldsNow = rec.fields || {};
        const status = String(fieldsNow['刪除申請狀態'] || '').trim();
        if (status === '已讀') {
          return res.status(200).json({ ok: true, fields: { '刪除申請狀態': '已讀' } });
        }
        if (status !== '已駁回' && status !== '已核准') {
          return res.status(400).json({ ok: false, error: '這筆刪除結果已經不在頁面上' });
        }
        const applicantOpenId = String(fieldsNow['刪除申請人OpenId'] || '').trim();
        const user = gate.auth.user || {};
        const myOpenId = String(user.openId || '').trim();
        let mine = !!(applicantOpenId && myOpenId && applicantOpenId === myOpenId);
        if (!mine) {
          const applicantName = String(fieldsNow['刪除申請人'] || '').trim();
          const names = [gate.auth.memberName, user.name, user.enName]
            .map(function(s) { return String(s || '').trim(); })
            .filter(Boolean);
          mine = names.some(function(n) { return namesMatch(applicantName, n); });
        }
        if (!mine) return res.status(403).json({ ok: false, error: '只有申請人可以標成已看過' });
        const approved = status === '已核准';
        try {
          await saveDesignDeleteLog(token, {
            designId: designId,
            logId: logIdHint || fieldTextValue(fieldsNow['刪除紀錄ID']),
            taskName: fieldTextValue(fieldsNow['主類別']) || fieldTextValue(fieldsNow['設計項目名稱']) || '設計任務',
            applicant: fieldTextValue(fieldsNow['刪除申請人']),
            openId: applicantOpenId,
            when: fieldTextValue(fieldsNow['刪除申請時間']),
            reason: fieldTextValue(fieldsNow['刪除原因']),
            result: approved ? '已核准刪除' : '已駁回',
            seen: '是',
            rejectNote: approved ? '' : fieldTextValue(fieldsNow['刪除駁回說明']),
            handledAt: formatTaipeiStamp(new Date())
          }, false);
        } catch (logErr) {
          console.error('design delete log', logErr);
        }
        if (approved) {
          await deleteRecord(token, tableId, designId, appToken, false);
          return res.status(200).json({ ok: true, deleted: true });
        }
        const fields = { '刪除申請狀態': '已讀' };
        await updateRecord(token, tableId, designId, fields, appToken, false);
        return res.status(200).json({ ok: true, fields: fields });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'my-design-delete-notices' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const gate = await requireSignedInMember(req);
        if (!gate.ok) return res.status(gate.status).json({ ok: false, error: gate.error });
        const token = await getToken();
        const appToken = appTokenForTable('designs');
        const tableId = await ensureDesignDeleteLogTable(token);
        const rows = await getRecords(token, tableId, appToken);
        const records = (rows || []).map(designDeleteLogRow).filter(function(row) {
          if (row.result !== '已核准刪除') return false;
          if (row.seen === '是') return false;
          return designDeleteActorIsUser(gate.auth, row.openId, row.applicant);
        });
        return res.status(200).json({ ok: true, records: records });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'list-design-delete-logs' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const gate = await requireSignedInMember(req);
        if (!gate.ok) return res.status(gate.status).json({ ok: false, error: gate.error });
        let listRole = gate.auth.role;
        if (!isAdminRoleToken(listRole) && gate.auth.user) {
          try {
            const freshToken = await getToken();
            const freshMembers = await getMembersRecords(freshToken, { bypassCache: true });
            const freshRec = findMemberForUser(freshMembers, gate.auth.user);
            if (freshRec) listRole = getMemberRole(freshRec.fields || {});
          } catch (e) {}
        }
        if (!isAdminRoleToken(listRole)) {
          return res.status(403).json({ ok: false, error: '只有管理員可以查看刪除紀錄' });
        }
        const token = await getToken();
        const appToken = appTokenForTable('designs');
        const tableId = await ensureDesignDeleteLogTable(token);
        let rows = await getRecords(token, tableId, appToken);
        if (rows && rows.length) {
          _designDeleteLogBackfilled = true;
        } else if (!_designDeleteLogBackfilled) {
          await backfillDesignDeleteLogs(token);
          rows = await getRecords(token, tableId, appToken);
        }
        const mapped = (rows || []).map(designDeleteLogRow);
        const collapsed = [];
        mapped.forEach(function(row) {
          const dup = collapsed.some(function(prev) {
            if (row.designId && prev.designId && row.designId === prev.designId) return true;
            if (!row.designId && !prev.designId && row.id && prev.id && row.id === prev.id) return true;
            if (!row.designId && !prev.designId) return false;
            return (row.taskName || '') === (prev.taskName || '')
              && (row.applicant || '') === (prev.applicant || '')
              && (row.when || '') === (prev.when || '')
              && (row.reason || '') === (prev.reason || '')
              && (row.result || '') === (prev.result || '');
          });
          if (!dup) collapsed.push(row);
        });
        return res.status(200).json({
          ok: true,
          records: collapsed
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'audit-stuck-payment-approvals' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const result = await auditStuckPaymentApprovals(token);
        return res.status(200).json({ ok: true, audit: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    // 核對指定付款的 Lark 審批狀態；revert=1 時若 Lark 仍 PENDING／已取消則把誤核銷改回審批中／封存
    if (action === 'check-payment-approval-status' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const b = req.body || {};
        const q = req.query || {};
        const revert = String(q.revert || b.revert || '') === '1'
          || String(q.revert || b.revert || '').toLowerCase() === 'true';
        let items = Array.isArray(b.items) ? b.items : (Array.isArray(b.records) ? b.records : []);
        if (!items.length && (b.recordId || q.recordId)) {
          items = [{ recordId: b.recordId || q.recordId, instanceCode: b.instanceCode || q.instanceCode }];
        }
        const frontCfg = paymentsFrontConfig();
        const tableId = await resolvePaymentsTableId(token, frontCfg.appToken, frontCfg.tableId);
        const out = { checked: 0, details: [], reverted: 0, archived: 0, errors: [] };
        for (let i = 0; i < items.length; i++) {
          const item = items[i] || {};
          const recordId = String(item.recordId || item.record_id || '').trim();
          let instanceCode = String(item.instanceCode || item.instance_code || '').trim();
          const row = { recordId: recordId, instanceCode: instanceCode };
          try {
            if (recordId && tableId) {
              const rec = await getRecordById(token, tableId, recordId, frontCfg.appToken);
              if (rec) {
                row.baseStatus = paymentRecordStatus(rec.fields || {}) || '';
                if (!instanceCode) instanceCode = paymentApprovalInstanceCode(rec.fields || {});
                row.instanceCode = instanceCode;
                row.amount = paymentAmountNumber(rec.fields || {});
                row.reason = String((rec.fields || {})['事由'] || '').slice(0, 40);
              }
            }
            if (!instanceCode) {
              row.error = 'missing instanceCode';
              out.errors.push(row);
              continue;
            }
            const detail = await getApprovalInstanceDetail(token, instanceCode);
            const st = normalizeApprovalInstanceStatus(detail);
            row.approvalStatus = st || '';
            row.approved = !!(isApprovalDetailEffectivelyApproved(detail)
              || isApprovalInstanceApprovedStatus(st)
              || isXimoStageCompleteForAccounting(st, ''));
            row.closed = isClosedApprovalStatus(st);
            out.checked++;
            if (revert && recordId && isPaymentApprovedStatus(row.baseStatus)) {
              if (row.closed) {
                await writePaymentStatus(token, recordId, '封存');
                row.action = 'archived';
                out.archived++;
              } else if (!row.approved) {
                await writePaymentStatus(token, recordId, '審批中');
                row.action = 'reverted';
                out.reverted++;
              }
            }
            out.details.push(row);
          } catch (e) {
            row.error = e.message || String(e);
            out.errors.push(row);
          }
        }
        return res.status(200).json({ ok: true, check: out });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'archive-closed-payment-approvals' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const result = await archiveClosedPaymentApprovals(token);
        return res.status(200).json({ ok: true, archive: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'audit-payment-approval-coverage' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        const days = parseInt(q.days || b.days || '60', 10);
        const maxDetail = parseInt(q.maxDetail || b.maxDetail || '30', 10);
        const offset = parseInt(q.offset || b.offset || '0', 10);
        const result = await auditPaymentApprovalCoverage(token, {
          days: days,
          maxDetail: maxDetail,
          offset: offset
        });
        return res.status(200).json({ ok: true, coverage: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'repair-stuck-payment-approvals' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        // 若帶 stuck 清單（recordId+instanceCode），走直接核銷，避免掃整批逾時
        const stuckList = Array.isArray(b.stuck) ? b.stuck
          : (Array.isArray(b.records) ? b.records : null);
        if (stuckList && stuckList.length) {
          const result = await repairStuckPaymentRecordsDirect(token, stuckList);
          return res.status(200).json({ ok: true, repair: result, mode: 'direct' });
        }
        const limit = parseInt(q.limit || b.limit || '3', 10);
        const offset = parseInt(q.offset || b.offset || '0', 10);
        const maxScan = parseInt(q.maxScan || b.maxScan || '25', 10);
        const result = await repairStuckPaymentApprovals(token, { limit: limit, offset: offset, maxScan: maxScan });
        return res.status(200).json({ ok: true, repair: result, mode: 'scan' });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'import-orphan-payment-approvals' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        let codes = Array.isArray(b.instanceCodes) ? b.instanceCodes : [];
        if (!codes.length && (q.instanceCode || b.instanceCode)) {
          codes = String(q.instanceCode || b.instanceCode).split(',').map(function(s) { return s.trim(); }).filter(Boolean);
        }
        if (!codes.length) {
          return res.status(400).json({ ok: false, error: '需要 instanceCodes' });
        }
        // 避免單次逾時：預設最多 4 筆
        const limit = Math.max(1, Math.min(8, parseInt(q.limit || b.limit || '4', 10) || 4));
        const offset = Math.max(0, parseInt(q.offset || b.offset || '0', 10) || 0);
        const slice = codes.slice(offset, offset + limit);
        const result = await importOrphanPaymentApprovals(token, { instanceCodes: slice });
        result.totalRequested = codes.length;
        result.nextOffset = (offset + limit) < codes.length ? (offset + limit) : null;
        return res.status(200).json({ ok: true, import: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'fix-payment-approval-gaps' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        const result = await fixPaymentApprovalGapsSlice(token, {
          days: parseInt(q.days || b.days || '60', 10),
          maxDetail: parseInt(q.maxDetail || b.maxDetail || '20', 10),
          offset: parseInt(q.offset || b.offset || '0', 10),
          dryRun: String(q.dryRun || b.dryRun || '') === '1'
            || String(q.dryRun || b.dryRun || '').toLowerCase() === 'true',
          // 前台分段修復會帶這些欄位；漏傳會把待修清單清掉，看起來像「沒反應」
          expectCarry: b.expectCarry === true || b.expectCarry === 1 || String(b.expectCarry || q.expectCarry || '') === '1',
          pendingStuck: Array.isArray(b.pendingStuck) ? b.pendingStuck : undefined,
          pendingOrphans: Array.isArray(b.pendingOrphans) ? b.pendingOrphans : undefined,
          pendingArchive: Array.isArray(b.pendingArchive) ? b.pendingArchive : undefined,
          resumeOffset: b.resumeOffset != null ? b.resumeOffset : q.resumeOffset,
          approvalListed: b.approvalListed != null ? b.approvalListed : q.approvalListed
        });
        return res.status(200).json({ ok: true, fix: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    // 管理員：把指定付款列改為「封存」（ACC／PM 列表會隱藏；用於清重複送審殘留）
    if (action === 'archive-payment-records' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        let ids = Array.isArray(b.recordIds) ? b.recordIds : [];
        if (!ids.length && (q.recordIds || b.recordId || q.recordId)) {
          ids = String(q.recordIds || b.recordId || q.recordId || '')
            .split(',')
            .map(function(s) { return String(s || '').trim(); })
            .filter(Boolean);
        }
        ids = Array.from(new Set(ids));
        if (!ids.length) return res.status(400).json({ ok: false, error: '需要 recordIds' });
        const out = { requested: ids.length, archived: 0, details: [], errors: [] };
        for (let i = 0; i < ids.length; i++) {
          const rid = ids[i];
          try {
            await writePaymentStatus(token, rid, '封存');
            out.archived++;
            out.details.push({ recordId: rid, status: '封存' });
          } catch (e) {
            out.errors.push({ recordId: rid, error: e.message || String(e) });
          }
        }
        return res.status(200).json({ ok: true, archive: out });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'sync-ximo-to-acc' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const result = await syncXimoCatalogToAcc(token);
        return res.status(200).json({ ok: true, sync: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    // 修正標案合約金額並強制同步 ACC（依來源 Ximo ID，不靠模糊案名）
    if (action === 'repair-project-contracts' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        let items = Array.isArray(b.records) ? b.records : null;
        if (!items || !items.length) {
          // 預設：修正高雄農村社區莊園 114／115 併案與金額
          items = [
            {
              recordId: 'recvuStg4ZNAs0',
              合約金額: 8340000,
              合約未稅金額: Math.round(8340000 / 1.05)
            },
            {
              recordId: 'recvnVh30a56ZH',
              合約金額: 5470000,
              合約未稅金額: Math.round(5470000 / 1.05)
            }
          ];
        }
        const onlyIds = [];
        const details = [];
        const errors = [];
        const tableId = tableIdFor('projects');
        const appToken = appTokenForTable('projects');
        for (let i = 0; i < items.length; i++) {
          const it = items[i] || {};
          const recordId = String(it.recordId || it.id || '').trim();
          if (!recordId) continue;
          try {
            const fields = {};
            if (it['合約金額'] != null || it.contractTaxed != null) {
              fields['合約金額'] = Number(it['合約金額'] != null ? it['合約金額'] : it.contractTaxed);
            }
            if (it['合約未稅金額'] != null || it.contractUntaxed != null) {
              fields['合約未稅金額'] = Number(
                it['合約未稅金額'] != null ? it['合約未稅金額'] : it.contractUntaxed
              );
            }
            if (it['含稅金額'] != null) fields['含稅金額'] = Number(it['含稅金額']);
            if (!Object.keys(fields).length) {
              errors.push({ recordId: recordId, error: 'no-fields' });
              continue;
            }
            const body = await normalizeWriteFields(token, tableId, fields, appToken);
            await updateRecord(token, tableId, recordId, body && Object.keys(body).length ? body : fields, appToken, false);
            onlyIds.push(recordId);
            details.push({ recordId: recordId, fields: fields });
          } catch (err) {
            errors.push({ recordId: recordId, error: err.message || String(err) });
          }
        }
        let sync = null;
        if (onlyIds.length) {
          sync = await syncXimoCatalogToAcc(token, {
            onlyProjectIds: onlyIds,
            skipPrune: true,
            skipExpenseRematch: true
          });
        }
        return res.status(200).json({
          ok: errors.length === 0,
          updated: details.length,
          details: details,
          errors: errors,
          sync: sync,
          note: q.note || b.note || ''
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'sync-missing-projects-to-acc' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        const dryRun = String(q.dryRun || b.dryRun || '') === '1'
          || String(q.dryRun || b.dryRun || '').toLowerCase() === 'true';
        const result = await syncMissingXimoProjectsToAcc(token, { dryRun: dryRun });
        return res.status(200).json(result);
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    // 每日：逾期超過 1 天的未完成任務 → 彙總通知管理員（也可手動 dryRun=1 預覽；role=系統測試 可試發）
    if (action === 'notify-overdue-tasks' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        const dryRun = String(q.dryRun || b.dryRun || '') === '1'
          || String(q.dryRun || b.dryRun || '').toLowerCase() === 'true';
        const minOverdueDays = parseInt(q.minOverdueDays || b.minOverdueDays || '2', 10);
        const limit = parseInt(q.limit || b.limit || '40', 10);
        const audienceRole = String(q.role || b.role || '管理員').trim() || '管理員';
        const testLabel = audienceRole !== '管理員'
          || String(q.test || b.test || '') === '1'
          || String(q.test || b.test || '').toLowerCase() === 'true';
        const result = await notifyAdminsOverdueTasks(token, {
          dryRun: dryRun,
          minOverdueDays: isNaN(minOverdueDays) ? 2 : minOverdueDays,
          limit: isNaN(limit) ? 40 : limit,
          audienceRole: audienceRole,
          testLabel: testLabel
        });
        return res.status(result.ok ? 200 : 500).json(result);
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'rematch-acc-expenses' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const accToken = await getAccTenantToken();
        const result = await rematchAccExpensesFromSourceLabels(accToken);
        return res.status(200).json({ ok: true, rematch: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    // 依 Ximo 標案 ID 重掛 ACC 支出「所屬案件」（用於年度併案拆開後補支出）
    if (action === 'relink-acc-expenses-by-ximo-project' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        let projectIds = Array.isArray(b.projectIds) ? b.projectIds : [];
        if (!projectIds.length && (q.projectId || b.projectId)) {
          projectIds = String(q.projectId || b.projectId).split(',').map(function(s) { return s.trim(); }).filter(Boolean);
        }
        if (!projectIds.length) {
          // 預設：高雄農村社區莊園 114／115
          projectIds = ['recvuStg4ZNAs0', 'recvnVh30a56ZH'];
        }
        const createMissing = String(q.createMissing || b.createMissing || '1') !== '0'
          && String(q.createMissing || b.createMissing || '').toLowerCase() !== 'false';
        const result = await relinkAccExpensesByXimoProjectIds(token, {
          projectIds: projectIds,
          createMissing: createMissing
        });
        return res.status(200).json({ ok: true, relink: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'sync-expenses-to-acc' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        const dryRun = String(q.dryRun || b.dryRun || '') === '1'
          || String(q.dryRun || b.dryRun || '').toLowerCase() === 'true';
        const limit = parseInt(q.limit || b.limit || '40', 10);
        const alsoPrune = String(q.prune || b.prune || '') === '1'
          || String(q.prune || b.prune || '').toLowerCase() === 'true';
        const result = await syncXimoExpensesToAccPortal(token, {
          dryRun: dryRun,
          limit: dryRun ? 0 : (isNaN(limit) ? 40 : limit)
        });
        let prune = null;
        if (alsoPrune) {
          prune = await pruneAccOrphanExpenses(token, { dryRun: dryRun });
        }
        return res.status(200).json({ ok: true, sync: result, prune: prune });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'sync-payments-to-acc' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        const dryRun = String(q.dryRun || b.dryRun || '') === '1'
          || String(q.dryRun || b.dryRun || '').toLowerCase() === 'true';
        const limit = parseInt(q.limit || b.limit || '0', 10);
        const result = await syncPaymentsMetaToAccPortal(token, {
          dryRun: dryRun,
          limit: isNaN(limit) ? 0 : limit
        });
        return res.status(200).json({ ok: true, sync: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'prune-acc-expense-orphans' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        const dryRun = String(q.dryRun || b.dryRun || '') === '1'
          || String(q.dryRun || b.dryRun || '').toLowerCase() === 'true';
        const limit = parseInt(q.limit || b.limit || '40', 10);
        const result = await pruneAccOrphanExpenses(token, {
          dryRun: dryRun,
          limit: dryRun ? 0 : (isNaN(limit) ? 40 : limit)
        });
        return res.status(200).json({ ok: true, prune: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'backfill-acc-company' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        const dryRun = String(q.dryRun || b.dryRun || '') === '1'
          || String(q.dryRun || b.dryRun || '').toLowerCase() === 'true';
        const limit = parseInt(q.limit || b.limit || '200', 10);
        const result = await backfillAccCompanyFromPayments(token, {
          dryRun: dryRun,
          limit: dryRun ? 0 : (isNaN(limit) ? 200 : limit)
        });
        return res.status(200).json({ ok: true, backfill: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'reconcile-acc-expenses-to-ximo' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const token = await getToken();
        const q = req.query || {};
        const b = req.body || {};
        const dryRun = String(q.dryRun || b.dryRun || '') === '1'
          || String(q.dryRun || b.dryRun || '').toLowerCase() === 'true';
        const limit = parseInt(q.limit || b.limit || '80', 10);
        const result = await reconcileAccExpensesToXimo(token, {
          dryRun: dryRun,
          limit: dryRun ? 0 : (isNaN(limit) ? 80 : limit)
        });
        return res.status(200).json({ ok: true, reconcile: result });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'upsert-acc-expense' && req.method === 'POST') {
      try {
        const token = await getToken();
        const b = req.body || {};
        const result = await upsertXimoExpenseFromAcc(token, b);
        if (!result || !result.ok) {
          return res.status(400).json({ ok: false, error: (result && result.error) || 'upsert-failed' });
        }
        return res.status(200).json(result);
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'delete-acc-expense' && (req.method === 'POST' || req.method === 'DELETE')) {
      try {
        const token = await getToken();
        const b = req.body || {};
        const q = req.query || {};
        const result = await deleteXimoExpenseLinkedToAcc(
          token,
          b.accExpenseId || q.accExpenseId || '',
          b.ximoExpenseId || q.ximoExpenseId || '',
          b.fingerprint || null
        );
        return res.status(200).json(result);
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    // 只讀：列出近幾天付款審批的申請部門與簽核進度（不修改任何單）
    if (action === 'audit-approval-dept' && req.method === 'GET') {
      try {
        const token = await getToken();
        const days = Math.max(1, Math.min(30, parseInt((req.query || {}).days || '10', 10) || 10));
        const code = paymentApprovalCode();
        const def = await getPaymentApprovalDefinition(token);
        const widgets = parseApprovalFormWidgets(def.form || def.approval_form || '');
        const endMs = Date.now();
        const codes = await listApprovalInstanceCodes(token, code, endMs - days * 86400000, endMs);
        const rows = [];
        for (let i = 0; i < codes.length; i++) {
          try {
            const detail = await getApprovalInstanceDetail(token, codes[i]);
            const fv = parseApprovalInstanceForm(detail, widgets);
            const timeline = detail.timeline || [];
            let passed = 0;
            let comments = 0;
            timeline.forEach(function(t) {
              const typ = String((t && t.type) || '').toUpperCase();
              if (typ === 'PASS') passed++;
              if (t && (t.comment || t.comment_text) && typ !== 'START') comments++;
            });
            rows.push({
              serial: String(detail.serial_number || detail.serial_no || ''),
              status: normalizeApprovalInstanceStatus(detail),
              dept: String(fv['申請部門'] || ''),
              applicant: String(fv['申請人'] || ''),
              amount: String(fv['付款總金額'] || ''),
              reason: String(fv['事由'] || '').slice(0, 30),
              passed: passed,
              comments: comments
            });
          } catch (e) {
            rows.push({ instanceCode: codes[i], error: e.message || String(e) });
          }
        }
        return res.status(200).json({ ok: true, total: codes.length, rows: rows });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'approval-form-debug' && req.method === 'GET') {
      const token = await getToken();
      const def = await getPaymentApprovalDefinition(token);
      const raw = def.form || def.approval_form || '';
      const widgets = parseApprovalFormWidgets(raw);
      const attach = findApprovalAttachmentWidget(widgets);
      const nodes = (def.node_list || []).map(function(n, i) {
        return {
          i: i,
          name: n.name || '',
          node_type: n.node_type || '',
          need_approver: !!n.need_approver,
          require_signature: !!n.require_signature,
          range_count: (n.approver_chosen_range || []).reduce(function(s, r) {
            return s + ((r.approver_range_ids || []).length);
          }, 0)
        };
      });
      return res.status(200).json({
        ok: true,
        approval_name: def.approval_name || '',
        status: def.status || '',
        widgetCount: widgets.length,
        widgets: widgets.map(function(w) {
          return { id: w.id, custom_id: w.custom_id || '', type: w.type, name: w.name };
        }),
        attachWidget: attach,
        nodeCount: nodes.length,
        nodes: nodes,
        formPreview: (typeof raw === 'string' ? raw : JSON.stringify(raw || '')).slice(0, 2500)
      });
    }

    // ACC portal 讀表備援：當 ACC 自身 Lark token 失效時，改由璽墨端（ACC_LARK_*）代讀
    if (action === 'acc-portal-bitable' && req.method === 'GET') {
      try {
        const tableKey = String((req.query && req.query.table) || '').trim().toLowerCase();
        const tableMap = {
          projects: ACC_TABLE_PROJECTS,
          workitems: ACC_TABLE_WORKITEMS,
          expenses: ACC_TABLE_EXPENSES
        };
        const tableId = tableMap[tableKey] || '';
        if (!tableId) {
          return res.status(400).json({ ok: false, error: 'table 須為 projects|workitems|expenses' });
        }
        if (!ACC_APP_SECRET || !ACC_APP_TOKEN) {
          return res.status(500).json({ ok: false, error: 'ACC env missing' });
        }
        const accToken = await getAccTenantToken();
        const records = await getRecords(accToken, tableId, ACC_APP_TOKEN);
        return res.status(200).json({
          ok: true,
          table: tableKey,
          records: (records || []).map(function(rec) {
            return { record_id: rec.record_id, fields: rec.fields || {} };
          })
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'ping' && req.method === 'GET') {
      let lark = null;
      let tokenOk = false;
      try {
        await getToken();
        tokenOk = true;
      } catch (e) {
        lark = e.message;
      }
      return res.status(200).json({
        ok: tokenOk,
        baseUrl: BASE_URL,
        deploy: {
          commit: (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 12),
          ref: process.env.VERCEL_GIT_COMMIT_REF || process.env.VERCEL_GIT_REF || '',
          url: process.env.VERCEL_URL || ''
        },
        env: {
          tableProfile: resolveTableProfileKey(),
          operationalDataSource: (process.env.LARK_APP_TOKEN_BACKEND || '').trim() ? 'backend' : 'front',
          operationalAppTokenSuffix: getOperationalBitableConfig().appToken.slice(-6),
          writeMirrorCount: getBitableWriteTargets().mirrors.length,
          hasAppId: !!APP_ID,
          hasAppSecret: !!APP_SECRET,
          hasAppToken: !!APP_TOKEN,
          hasAppTokenBackend: !!(process.env.LARK_APP_TOKEN_BACKEND || '').trim(),
          hasAppTokenPayments: !!APP_TOKEN_PAYMENTS,
          hasWebhook: getWebhookUrls().length > 0,
          webhookCount: getWebhookUrls().length,
          hasWebhookKeyword: !!process.env.LARK_WEBHOOK_KEYWORD,
          paymentNotifyMode: paymentNotifyMode(),
          paymentApprovalCode: paymentApprovalCode(),
          paymentCashApprovalCodeSet: !!paymentCashApprovalCode(),
          paymentsTableMain: paymentsFrontConfig().tableId,
          paymentsTableAccounting: paymentsAccountingConfig().tableId,
          paymentsFrontUrlSet: !!(process.env.LARK_PAYMENTS_FRONTEND_URL || '').trim(),
          siteUrl: (process.env.SITE_URL || '').trim(),
          appIdLen: APP_ID ? APP_ID.length : 0,
          appSecretLen: APP_SECRET ? APP_SECRET.length : 0,
          appTokenLen: APP_TOKEN ? APP_TOKEN.length : 0,
          appTokenPaymentsLen: APP_TOKEN_PAYMENTS ? APP_TOKEN_PAYMENTS.length : 0,
          tables: TABLES
        },
        tokenError: lark
      });
    }

    if (action === 'project-bundle' && req.method === 'GET') {
      const pid = req.query.projectId;
      if (!pid) return res.status(400).json({ error: 'missing projectId' });
      const token = await getToken();
      const bundle = await gatherProjectRelated(token, pid);
      const wikiUrl = (req.query.wikiUrl || '').trim();
      let wikiTarget = null;
      let wikiTargetError = '';
      if (wikiUrl) {
        try {
          wikiTarget = await inspectWikiBitableTarget(token, wikiUrl, bundle.project.fields['標案名稱'] || '');
        } catch (err) {
          wikiTargetError = err.message || String(err);
        }
      }
      return res.status(200).json({
        projectName: bundle.project.fields['標案名稱'] || '',
        counts: {
          workitems: bundle.workitems.length,
          tasks: bundle.tasks.length,
          expenses: bundle.expenses.length,
          designs: bundle.designs.length
        },
        wikiTarget: wikiTarget,
        wikiTargetError: wikiTargetError,
        archiveTemplateConfigured: isArchiveTemplateConfigured()
      });
    }

    if (action === 'write-test' && req.method === 'GET') {
      const tenantToken = await getToken();
      const cfg = await resolveBitableConfig(tenantToken, getOperationalBitableConfig());
      const tableId = cfg.tables.projects;
      const testName = '寫入測試' + Date.now();
      const out = {
        appTokenSuffix: cfg.appToken.slice(-6),
        tableId: tableId,
        tests: []
      };
      async function tryCreate(label, authToken, asUser) {
        const body = await normalizeWriteFields(tenantToken, tableId, { '標案名稱': testName }, cfg.appToken);
        const url = buildMainRecordUrl(tableId, null, cfg.appToken, asUser);
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + authToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: body })
        });
        const data = await res.json();
        const entry = { label: label, httpStatus: res.status, code: data.code, msg: data.msg || '' };
        if (data.code === 0) {
          const rid = extractRecordId(data);
          entry.recordId = rid;
          if (rid) {
            try {
              await deleteRecord(tenantToken, tableId, rid, cfg.appToken, asUser);
              entry.cleaned = true;
            } catch (delErr) {
              entry.cleaned = false;
              entry.cleanError = delErr.message || String(delErr);
            }
          }
        }
        out.tests.push(entry);
        return data.code === 0;
      }
      try {
        await tryCreate('tenant_app', tenantToken, false);
      } catch (e) {
        out.tests.push({ label: 'tenant_app', error: e.message || String(e) });
      }
      const userTok = extractUserAccessToken(req);
      if (userTok) {
        try {
          await tryCreate('user_token', userTok, true);
        } catch (e) {
          out.tests.push({ label: 'user_token', error: e.message || String(e) });
        }
      } else {
        out.note = '加上 ?userAccessToken=… 或登入後帶 X-User-Access-Token 可測使用者寫入';
      }
      out.ok = out.tests.some(function(t) { return t.code === 0; });
      return res.status(200).json(out);
    }

    if (action === 'project-import' && req.method === 'POST') {
      const projGate = await requireProjectCreator(req);
      if (!projGate.ok) return res.status(projGate.status).json({ error: projGate.error });
      const tenantToken = await getToken();
      const userAccessToken = extractUserAccessToken(req);
      const b = stripAuthFromBody(req.body || {});
      const projectFields = b.project || {};
      const workitems = Array.isArray(b.workitems) ? b.workitems : [];
      const result = await createProjectImportBundle(tenantToken, userAccessToken, projectFields, workitems);
      try {
        // 開案只同步本標案到 ACC，避免整庫同步拖到逾時
        result.accSync = await syncXimoCatalogToAcc(tenantToken, {
          onlyProjectIds: result.projectId ? [result.projectId] : [],
          skipPrune: true,
          skipExpenseRematch: true
        });
      } catch (accErr) {
        result.accSync = { ok: false, error: accErr.message || String(accErr) };
      }
      return res.status(200).json(result);
    }

    if (action === 'workitems-import' && req.method === 'POST') {
      const wiGate = await requireProjectCreator(req);
      if (!wiGate.ok) return res.status(wiGate.status).json({ error: wiGate.error });
      const tenantToken = await getToken();
      const userAccessToken = extractUserAccessToken(req);
      const b = stripAuthFromBody(req.body || {});
      const projectId = String(b.projectId || '').trim();
      const workitems = Array.isArray(b.workitems) ? b.workitems : [];
      if (!projectId) return res.status(400).json({ error: 'missing projectId' });
      const result = await createWorkItemsBundle(tenantToken, userAccessToken, projectId, workitems);
      try {
        result.accSync = await syncXimoCatalogToAcc(tenantToken, {
          onlyProjectIds: [projectId],
          skipPrune: true,
          skipExpenseRematch: true
        });
      } catch (accErr) {
        result.accSync = { ok: false, error: accErr.message || String(accErr) };
      }
      return res.status(200).json(result);
    }

    if (action === 'archive-project' && req.method === 'POST') {
      const projectId = req.body && req.body.projectId;
      const wikiUrl = (req.body && req.body.wikiUrl || '').trim();
      const userAccessToken = (req.body && req.body.userAccessToken || '').trim();
      if (!projectId) return res.status(400).json({ error: 'missing projectId' });
      if (!wikiUrl) return res.status(400).json({ error: 'missing wikiUrl' });
      const token = await getToken();
      const result = await archiveProject(token, projectId, wikiUrl, userAccessToken);
      return res.status(200).json(result);
    }

    if (action === 'ai-analysis' && req.method === 'POST') {
      const adminGate = await requireAdminUser(req, '僅管理員可使用 AI 分析');
      if (!adminGate.ok) return res.status(adminGate.status).json({ ok: false, error: adminGate.error });
      const projectId = req.body && req.body.projectId;
      if (!projectId) return res.status(400).json({ error: 'missing projectId' });
      const larkToken = await getToken();
      const userAccessTokenForAi = extractUserAccessToken(req);
      const hintOpenId = (req.body && req.body.triggeredByOpenId) || '';
      let triggeredByOpenId = '';
      try {
        triggeredByOpenId = await resolveTriggeredByOpenId(larkToken, userAccessTokenForAi, hintOpenId);
      } catch (e) { /* 觸發人可略過，不影響分析主流程 */ }
      try {
        const { analysis, metrics, bundle } = await runProjectAnalysis(projectId, larkToken);
        let saveWarning = '';
        let analysisRecordId = '';
        try {
          const projectName = (bundle.project && bundle.project.fields && bundle.project.fields['標案名稱']) || '未命名標案';
          const saved = await saveAnalysisRecord(larkToken, userAccessTokenForAi, projectId, analysis, triggeredByOpenId, {
            projectName: projectName,
            metrics: metrics
          });
          analysisRecordId = extractRecordId(saved) || '';
          if (saved && saved._notifyFieldMissing) {
            saveWarning = (saveWarning ? saveWarning + '\n' : '') + '請在「AI分析」表新增「' + saved._notifyFieldMissing + '」多行文字欄位，自動化通知才會有內容。';
          }
          if (saved && saved._triggerFieldMissing) {
            saveWarning = (saveWarning ? saveWarning + '\n' : '') + '「觸發人」欄位寫入失敗，請確認表內有「觸發人」人員欄位。';
          }
          if (!triggeredByOpenId) {
            saveWarning = (saveWarning ? saveWarning + '\n' : '') + '未寫入「觸發人」，紀錄會顯示為應用機器人，自動化也無法寄給您（請重新 Lark 登入後再分析）。';
          }
          if (triggeredByOpenId && aiAnalysisDmNotifyEnabled()) {
            try {
              const notifyText = formatAnalysisNotifyMessage(projectName, analysis, metrics);
              const dm = await sendAiAnalysisDm(larkToken, triggeredByOpenId, projectName, notifyText);
              if (!dm.ok && !dm.skipped) {
                saveWarning = (saveWarning ? saveWarning + '\n' : '') + 'Lark 私訊通知失敗：' + (dm.error || '未知錯誤');
              }
            } catch (dmErr) {
              saveWarning = (saveWarning ? saveWarning + '\n' : '') + 'Lark 私訊通知失敗：' + (dmErr.message || String(dmErr));
            }
          }
        } catch (saveErr) {
          saveWarning = '分析成功，但寫入「AI分析」表失敗：' + (saveErr.message || String(saveErr));
        }
        return res.status(200).json({
          ok: true,
          analysis: analysis,
          metrics: metrics,
          analysisRecordId: analysisRecordId,
          saveWarning: saveWarning
        });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (action === 'ai-followup' && req.method === 'POST') {
      const followGate = await requireAdminUser(req, '僅管理員可使用 AI 分析');
      if (!followGate.ok) return res.status(followGate.status).json({ ok: false, error: followGate.error });
      const b = req.body || {};
      const projectId = b.projectId;
      const userQuestion = b.question;
      const analysisRecordId = b.analysisRecordId || '';
      if (!projectId || !userQuestion) {
        return res.status(400).json({ error: 'missing projectId or question' });
      }
      const larkToken = await getToken();
      const userAccessTokenForFollowup = extractUserAccessToken(req);
      const hintOpenId = b.triggeredByOpenId || '';
      let followOpenId = '';
      try {
        followOpenId = await resolveTriggeredByOpenId(larkToken, userAccessTokenForFollowup, hintOpenId);
      } catch (e) {}
      try {
        const reply = await runProjectFollowup(projectId, larkToken, userQuestion);
        if (analysisRecordId) {
          try {
            await appendFollowupToRecord(larkToken, userAccessTokenForFollowup, analysisRecordId, userQuestion, reply);
          } catch (appendErr) {
            console.warn('追問紀錄寫入失敗', appendErr.message || appendErr);
          }
        }
        let followWarning = '';
        if (followOpenId && aiAnalysisDmNotifyEnabled()) {
          try {
            const projectName = await findProjectNameById(larkToken, projectId);
            const dm = await sendAiFollowupDm(larkToken, followOpenId, projectName, userQuestion, reply);
            if (!dm.ok && !dm.skipped) {
              followWarning = 'Lark 私訊通知失敗：' + (dm.error || '未知錯誤');
            }
          } catch (dmErr) {
            followWarning = 'Lark 私訊通知失敗：' + (dmErr.message || String(dmErr));
          }
        }
        return res.status(200).json({ ok: true, reply: reply, notifyWarning: followWarning || undefined });
      } catch (err) {
        return res.status(500).json({ ok: false, error: err.message || String(err) });
      }
    }

    if (req.method === 'GET') {
      if (table === 'payments') {
        try {
          const token = await getToken();
          const cfg = paymentsFrontConfig();
          const tableId = await resolvePaymentsTableId(token, cfg.appToken, cfg.tableId);
          if (!tableId) return res.status(400).json({ error: 'Invalid table: payments' });
          const records = await getRecords(token, tableId, cfg.appToken);
          return res.status(200).json({ records: records });
        } catch (err) {
          console.error('GET payments', err);
          return res.status(200).json({ records: [], error: err.message });
        }
      }
      if (!tableIdFor(table)) return res.status(400).json({ error: 'Invalid table: ' + table });
      try {
        const token = await getToken();
        if (table === 'projects') await ensureXimoProjectAdjustFields(token);
        const tableAppToken = appTokenForTable(table);
        const records = await getRecords(token, tableIdFor(table), tableAppToken);
        return res.status(200).json({ records: records });
      } catch (err) {
        console.error('GET ' + table, err);
        // 讀取失敗時回空陣列，前台照常顯示（與舊版行為一致）
        return res.status(200).json({ records: [], error: err.message });
      }
    }

    const tenantToken = await getToken();
    const userAccessToken = extractUserAccessToken(req);

    if (action === 'notify' && req.method === 'POST') {
      const b = req.body || {};
      const fields = {
        '申請人': b.applicant || '',
        '申請部門': b.dept || '',
        '支付對象': b.payee || '',
        '事由': b.reason || '',
        '付款總金額': (b.amount || '').replace(/[^0-9.]/g, '')
      };
      const result = await maybeSendPaymentNotify(fields);
      return res.status(200).json({ ok: true, notify: result, notifyTo: result.notifyTo });
    }

    if (req.method === 'POST') {
      if (!tableIdFor(table)) return res.status(400).json({ error: 'Invalid table' });
      if (isProjectStructureTable(table)) {
        const structGate = await requireProjectCreator(req);
        if (!structGate.ok) return res.status(structGate.status).json({ error: structGate.error });
      }
      const applicantHint = extractApplicantOpenIdHint(req.body);
      const cleanBody = stripAuthFromBody(req.body || {});
      const writeGate = await assertPmCanWrite(req, table, '', cleanBody);
      if (!writeGate.ok) return res.status(writeGate.status).json({ error: writeGate.error });
      if (table === 'workitems') {
        const wiGate = await assertStructureManager(req, 'workitems', '', cleanBody);
        if (!wiGate.ok) return res.status(wiGate.status).json({ error: wiGate.error });
      }
      if (table === 'payments') {
        try {
          const result = await createPaymentInBothBases(tenantToken, userAccessToken, cleanBody, applicantHint);
          try {
            if (result.approval && result.approval.ok) {
              result.notify = await maybeSendPaymentNotify(result.enrichedFields || cleanBody);
            }
          } catch (notifyErr) {
            result.notify = { ok: false, error: notifyErr.message || String(notifyErr) };
          }
          delete result.enrichedFields;
          return res.status(200).json(result);
        } catch (payErr) {
          if (payErr && payErr.code === 'duplicate-pending-payment') {
            return res.status(409).json({
              ok: false,
              error: payErr.message || '已有相同付款申請在審批中',
              code: 'duplicate-pending-payment',
              duplicateOf: payErr.duplicateOf || '',
              instanceCode: payErr.instanceCode || ''
            });
          }
          throw payErr;
        }
      }
      const tableAppToken = appTokenForTable(table);
      const tid = tableIdFor(table);
      if (table === 'milestones') await ensureMilestoneTableFields(tenantToken);
      if (table === 'expenses') await ensureXimoExpenseAccSourceFields(tenantToken);
      if (table === 'projects') await ensureXimoProjectAdjustFields(tenantToken);
      const body = await normalizeWriteFields(tenantToken, tid, cleanBody, tableAppToken);
      // 璽墨手動／API 新增支出：預設建立來源
      if (table === 'expenses' && !body['建立來源'] && !cleanBody['建立來源']) {
        body['建立來源'] = expenseLinkedAccId(cleanBody) ? '會計' : '璽墨';
      }
      const result = await writeWithUserFallback(tenantToken, userAccessToken, function(tok, asUser) {
        return createRecord(tok, tid, body, tableAppToken, asUser);
      });
      if (table === 'expenses') {
        try {
          const newId = extractRecordId(result);
          if (newId) {
            const snap = { record_id: newId, fields: Object.assign({}, body) };
            result.accSync = await upsertAccExpenseFromXimoRecord(tenantToken, snap, {});
          }
        } catch (accErr) {
          result.accSync = { ok: false, error: accErr.message || String(accErr) };
        }
      }
      return res.status(200).json(result);
    }

    if (req.method === 'PUT') {
      if (!tableIdFor(table) || !recordId) return res.status(400).json({ error: 'Invalid params' });
      const cleanBody = stripAuthFromBody(req.body || {});
      if (isProjectStructureTable(table)) {
        const structGate = await assertStructureManager(req, table, recordId, cleanBody);
        if (!structGate.ok) return res.status(structGate.status).json({ error: structGate.error });
      }
      const tableAppToken = appTokenForTable(table);
      const tid = tableIdFor(table);
      const writeGate = await assertPmCanWrite(req, table, recordId, cleanBody);
      if (!writeGate.ok) return res.status(writeGate.status).json({ error: writeGate.error });
      if (table === 'payments') delete cleanBody['申請日期'];
      if (table === 'milestones') await ensureMilestoneTableFields(tenantToken);
      if (table === 'expenses') await ensureXimoExpenseAccSourceFields(tenantToken);
      if (table === 'projects') await ensureXimoProjectAdjustFields(tenantToken);
      const body = await normalizeWriteFields(tenantToken, tid, cleanBody, tableAppToken);
      const result = await writeWithUserFallback(tenantToken, userAccessToken, function(tok, asUser) {
        return updateRecord(tok, tid, recordId, body, tableAppToken, asUser);
      });
      // 標案／工項變更後同步到 ACC（合約金額、執行進度）
      if (table === 'projects' || table === 'workitems') {
        try {
          let onlyIds = [];
          if (table === 'projects') {
            onlyIds = [recordId];
          } else {
            onlyIds = getLinkIds(cleanBody['所屬標案'] || cleanBody['所數標案']);
            if (!onlyIds.length) {
              try {
                const existingWi = await getRecordById(tenantToken, tid, recordId, tableAppToken);
                onlyIds = getLinkIds(
                  (existingWi && existingWi.fields && (existingWi.fields['所屬標案'] || existingWi.fields['所數標案'])) || []
                );
              } catch (e) {}
            }
          }
          result.accSync = await syncXimoCatalogToAcc(tenantToken, {
            onlyProjectIds: onlyIds.length ? onlyIds : null,
            skipPrune: true,
            skipExpenseRematch: true
          });
        } catch (accErr) {
          result.accSync = { ok: false, error: accErr.message || String(accErr) };
        }
      }
      if (table === 'expenses') {
        try {
          let snap = null;
          try {
            snap = await getRecordById(tenantToken, tid, recordId, tableAppToken);
          } catch (e) {
            snap = { record_id: recordId, fields: body };
          }
          result.accSync = await upsertAccExpenseFromXimoRecord(tenantToken, snap, {});
        } catch (accErr) {
          result.accSync = { ok: false, error: accErr.message || String(accErr) };
        }
      }
      return res.status(200).json(result);
    }

    if (req.method === 'DELETE') {
      if (!tableIdFor(table) || !recordId) return res.status(400).json({ error: 'Invalid params' });
      if (isProjectStructureTable(table)) {
        const structGate = await assertStructureManager(req, table, recordId, {});
        if (!structGate.ok) return res.status(structGate.status).json({ error: structGate.error });
      }
      if (table === 'projects') {
        const delUser = await requireSignedInMember(req);
        if (delUser.ok && !isAdminRoleToken(delUser.auth.role)) {
          const token = await getToken();
          const expenses = await fetchTableRecordsSafe(token, 'expenses');
          const payments = await fetchTableRecordsSafe(token, 'payments');
          const settled = (expenses.records || []).some(function(rec) {
            const ids = getLinkIds(rec.fields && (rec.fields['所屬標案'] || rec.fields['所數標案']));
            if (ids.indexOf(recordId) < 0) return false;
            const s = String((rec.fields && rec.fields['狀態']) || '');
            return s === '已合銷' || s === '已核銷';
          });
          const sent = (payments.records || []).some(function(rec) {
            const ids = getLinkIds(rec.fields && rec.fields['所屬標案']);
            if (ids.indexOf(recordId) < 0) return false;
            const s = String((rec.fields && rec.fields['狀態']) || '');
            return s && s !== '草稿';
          });
          if (settled || sent) {
            return res.status(403).json({ error: '這個標案已有已核銷支出或已送出的付款，只有管理員可以刪除' });
          }
        }
      }
      let designSnapshot = null;
      let designDeleteAllowed = false;
      if (table === 'designs') {
        const designUser = await requireSignedInMember(req);
        if (!designUser.ok) return res.status(designUser.status).json({ error: designUser.error });
        const token = await getToken();
        try {
          designSnapshot = await getRecordById(token, tableIdFor('designs'), recordId, appTokenForTable('designs'));
        } catch (e) {}
        if (isAdminRoleToken(designUser.auth.role)) {
          designDeleteAllowed = true;
        } else {
          const f = (designSnapshot && designSnapshot.fields) || {};
          const pmOk = userMatchesPersonField(designUser.auth.user, f['負責PM']);
          let projOk = false;
          const wiIds = getLinkIds(f['所屬工作項目']);
          if (wiIds[0]) {
            try {
              const wi = await getRecordById(token, tableIdFor('workitems'), wiIds[0], appTokenForTable('workitems'));
              const projIds = getLinkIds(wi && wi.fields && wi.fields['所屬標案']);
              if (projIds[0]) {
                const proj = await getRecordById(token, tableIdFor('projects'), projIds[0], appTokenForTable('projects'));
                projOk = userMatchesPersonField(designUser.auth.user, proj && proj.fields && proj.fields['主PM']);
              }
            } catch (e) {}
          }
          if (!pmOk && !projOk) {
            return res.status(403).json({ error: '這是其他 PM 的標案，無法修改' });
          }
          designDeleteAllowed = true;
        }
      }
      if (!designDeleteAllowed) {
        const delGate = await assertPmCanWrite(req, table, recordId, {}, 'delete');
        if (!delGate.ok) return res.status(delGate.status).json({ error: delGate.error });
      }
      const tableAppToken = appTokenForTable(table);
      if (table === 'tasks') {
        try {
          const existing = await getRecordById(tenantToken, tableIdFor('tasks'), recordId, tableAppToken);
          if (isTaskFieldsCompleted(existing && existing.fields)) {
            return res.status(403).json({ error: '已完成的任務不能刪除' });
          }
        } catch (readErr) {
          console.warn('task delete precheck', readErr.message || readErr);
        }
      }
      let expenseSnapshot = null;
      if (table === 'expenses') {
        try {
          expenseSnapshot = await getRecordById(tenantToken, tableIdFor('expenses'), recordId, tableAppToken);
        } catch (readErr) {
          console.warn('expense delete precheck', readErr.message || readErr);
        }
      }
      let deleteSnapshot = designSnapshot || expenseSnapshot;
      if (!deleteSnapshot) {
        try {
          deleteSnapshot = await getRecordById(tenantToken, tableIdFor(table), recordId, tableAppToken);
        } catch (readErr) {
          console.warn('delete snapshot', table, readErr.message || readErr);
        }
      }
      const result = await writeWithUserFallback(tenantToken, userAccessToken, function(tok, asUser) {
        return deleteRecord(tok, tableIdFor(table), recordId, tableAppToken, asUser);
      });
      if (table === 'expenses') {
        try {
          const paymentId = expenseLinkedPaymentId((expenseSnapshot && expenseSnapshot.fields) || {});
          result.accSync = await deleteAccExpensesLinkedToXimoExpense(recordId, paymentId);
        } catch (accErr) {
          result.accSync = { ok: false, error: accErr.message || String(accErr) };
        }
      }
      try {
        if (table === 'designs' && designSnapshot) {
          const logToken = await getToken();
          const who = await requireSignedInMember(req);
          const user = who.ok ? who.auth.user : {};
          const title = String((designSnapshot.fields && (designSnapshot.fields['主類別'] || designSnapshot.fields['設計項目名稱'])) || '設計任務');
          await saveDesignDeleteLog(logToken, {
            designId: recordId,
            recordId: recordId,
            kind: '設計任務',
            taskName: title,
            projectName: deleteLogProjectName('designs', designSnapshot.fields || {}),
            applicant: (who.ok && who.auth.memberName) || (user && (user.name || user.enName)) || 'PM',
            openId: (user && user.openId) || '',
            when: formatTaipeiStamp(new Date()),
            reason: String(req.query.reason || '').slice(0, 500),
            result: '已刪除',
            seen: '是',
            rejectNote: '',
            handledAt: formatTaipeiStamp(new Date())
          }, false);
        } else {
          await logDeletedRecord(req, table, recordId, deleteSnapshot);
        }
      } catch (logErr) {
        console.error('delete log', table, logErr);
      }
      return res.status(200).json(result);
    }

    return res.status(405).json({ error: 'Method not allowed' });
 
  } catch (err) {
    console.error(err);
    const msg = err.message || String(err);
    const status = /forbidden/i.test(msg) ? 403 : 500;
    return res.status(status).json({ error: msg });
  }
}
