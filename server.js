require('dotenv').config();
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const express = require('express'), session = require('express-session'), PgStore = require('connect-pg-simple')(session);
const { Pool } = require('pg'), bcrypt = require('bcryptjs'), multer = require('multer');

// ---------- RESILIENT DATABASE + LOCAL JSON FALLBACK ENGINE (v8.4) ----------
const LOCAL_DB_FILE = path.join(__dirname, 'sikkoo_local_data.json');
const DEFAULT_MEM_DB = {
  site_settings: [
    { key: 'election_portal_on', val: '1' },
    { key: 'pay_cbe_account', val: '1000123456789 (Siikkoo-Mandoo MWU)' },
    { key: 'pay_telebirr', val: '0916529382' },
    { key: 'pay_other', val: '' }
  ],
  files: [], members: [], posts: [], event_rsvps: [], polls: [], poll_votes: [],
  certificates: [], forum_posts: [], forum_replies: [], staff: [], leaders: [],
  meetings: [], support_requests: [], transactions: [], finance_reports: [],
  audit_logs: [], password_resets: [], member_payments: [], lost_found: [],
  mentor_requests: [], attendance_sessions: [], attendance_logs: [],
  alumni: [], anonymous_suggestions: [], media_hub: [], targeted_broadcasts: []
};

let memDB = JSON.parse(JSON.stringify(DEFAULT_MEM_DB));
let nextMemId = 100;
function cleanDbUrl(raw) {
  let u = String(raw || '').trim();
  u = u.replace(/^psql\s+/i, '').trim();
  if ((u.startsWith("'") && u.endsWith("'")) || (u.startsWith('"') && u.endsWith('"'))) {
    u = u.slice(1, -1).trim();
  }
  try {
    if (/^postgres(ql)?:\/\//i.test(u)) {
      const parsed = new URL(u);
      parsed.searchParams.delete('channel_binding');
      parsed.searchParams.delete('sslmode');
      u = parsed.toString();
    }
  } catch (e) {}
  return u;
}
const CLEAN_DB_URL = cleanDbUrl(process.env.DATABASE_URL);
const hasDbUrl = /^postgres(ql)?:\/\//i.test(CLEAN_DB_URL);
let dbOffline = !hasDbUrl;
let dbRetryAt = 0;
let dbLastError = dbOffline ? (process.env.DATABASE_URL ? 'Invalid DATABASE_URL format' : 'DATABASE_URL is not set') : '';

// Load persisted local fallback data if present
try {
  if (fs.existsSync(LOCAL_DB_FILE)) {
    const raw = JSON.parse(fs.readFileSync(LOCAL_DB_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const k of Object.keys(DEFAULT_MEM_DB)) {
        if (Array.isArray(raw[k])) {
          if (k === 'files') {
            memDB.files = raw.files.map(f => ({
              id: f.id, mime: f.mime, name: f.name,
              data_b64: f.data_b64 || '',
              data: f.data_b64 ? Buffer.from(f.data_b64, 'base64') : Buffer.alloc(0)
            }));
          } else {
            memDB[k] = raw[k];
          }
        }
      }
      if (raw.__nextMemId) nextMemId = Number(raw.__nextMemId) || 100;
    }
  }
} catch (e) { console.error('Local fallback load warning:', e.message); }

let saveTimer = null;
function persistMemDB() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const snap = { __nextMemId: nextMemId };
      for (const k of Object.keys(memDB)) {
        if (k === 'files') {
          snap.files = memDB.files.map(f => ({
            id: f.id, mime: f.mime, name: f.name,
            data_b64: Buffer.isBuffer(f.data) ? f.data.toString('base64') : (f.data_b64 || '')
          }));
        } else {
          snap[k] = memDB[k];
        }
      }
      fs.writeFileSync(LOCAL_DB_FILE, JSON.stringify(snap));
    } catch (e) {}
  }, 250);
}

function isConnErr(err) {
  if (!err) return false;
  const msg = String(err.message || '') + ' ' + String(err.code || '');
  return /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|getaddrinfo|ECONNRESET|EPIPE|termination|timeout|no pg_hba|password authentication|does not exist|SSL/i.test(msg);
}

function markOffline(err) {
  dbOffline = true;
  dbRetryAt = Date.now() + 5000;
  dbLastError = (err && err.message) ? String(err.message).slice(0, 180) : 'Database unreachable';
}

function memQuery(sql, params) {
  const s = String(sql || '').trim();
  const p = params || [];
  const up = s.toUpperCase();

  if (up.startsWith('CREATE ') || up.startsWith('ALTER ') || up.startsWith('DROP ')) return [];

  // SITE_SETTINGS
  if (up.startsWith('INSERT INTO SITE_SETTINGS')) {
    let k = p[0], v = p[1];
    const lit = s.match(/VALUES\s*\(\s*'([^']+)'\s*,\s*('([^']*)'|\$1)\s*\)/i);
    if (lit) { k = lit[1]; v = lit[2] === '$1' ? p[0] : lit[3]; }
    const existing = memDB.site_settings.find(r => r.key === k);
    if (existing) {
      if (!up.includes('DO NOTHING')) existing.val = v;
    } else {
      memDB.site_settings.push({ key: k, val: v });
    }
    persistMemDB();
    return [];
  }
  if (up.includes('FROM SITE_SETTINGS')) {
    const m = s.match(/key='([^']+)'/i);
    if (m) return memDB.site_settings.filter(r => r.key === m[1]);
    return memDB.site_settings.slice();
  }

  // STAFF
  if (up.startsWith('INSERT INTO STAFF')) {
    let username, name, role, campus, password;
    if (p.length === 2) {
      username = p[0]; name = 'Central Admin'; role = 'central_admin'; campus = null; password = p[1];
    } else {
      [username, name, role, campus, password] = p;
    }
    const idx = memDB.staff.findIndex(r => String(r.username).toLowerCase() === String(username).toLowerCase());
    const row = { id: idx >= 0 ? memDB.staff[idx].id : (nextMemId++), username, name, role, campus, password, active: 1, created_at: new Date().toISOString() };
    if (idx >= 0) memDB.staff[idx] = row; else memDB.staff.push(row);
    persistMemDB();
    return [row];
  }
  if (up.includes('FROM STAFF WHERE LOWER(USERNAME)')) {
    const u = String(p[0] || '').toLowerCase();
    return memDB.staff.filter(r => String(r.username).toLowerCase() === u && r.active === 1);
  }
  if (up.startsWith('UPDATE STAFF SET ACTIVE=1-ACTIVE')) {
    const row = memDB.staff.find(r => r.id === Number(p[0]));
    if (row) { row.active = row.active ? 0 : 1; persistMemDB(); }
    return [];
  }

  // FILES
  if (up.startsWith('INSERT INTO FILES')) {
    const row = { id: nextMemId++, mime: p[0], data: p[1], name: p[2] || 'file' };
    memDB.files.push(row);
    persistMemDB();
    return [row];
  }
  if (up.includes('FROM FILES WHERE ID=$1')) {
    const row = memDB.files.find(r => r.id === Number(p[0]));
    if (!row) return [];
    const dataBuf = Buffer.isBuffer(row.data) ? row.data : (row.data_b64 ? Buffer.from(row.data_b64, 'base64') : Buffer.alloc(0));
    return [{ mime: row.mime, data: dataBuf, name: row.name }];
  }

  // MEMBERS
  if (up.startsWith('INSERT INTO MEMBERS')) {
    const [member_no, name, gender, phone, email, campus, college, department, year, block_no, room_no, zone_woreda, telegram_handle, student_id, photo_id, password, status] = p;
    if (memDB.members.some(r => String(r.student_id).toUpperCase() === String(student_id).toUpperCase())) {
      throw new Error('duplicate key value violates unique constraint "members_student_id_key"');
    }
    const row = {
      id: nextMemId++, member_no, name, gender, phone, email, campus, college, department,
      year, block_no, room_no, zone_woreda, telegram_handle, student_id, photo_id, password,
      status: status || 'registered', role: 'student', renewal_date: new Date().toISOString(), created_at: new Date().toISOString()
    };
    memDB.members.push(row);
    persistMemDB();
    return [row];
  }
  if (up.startsWith('UPDATE MEMBERS SET')) {
    if (up.includes("STATUS='PENDING'")) {
      const r = memDB.members.find(x => x.member_no === p[0] && x.status === 'registered');
      if (r) r.status = 'pending';
    } else if (up.includes('RENEWAL_DATE=NOW()')) {
      const r = memDB.members.find(x => x.member_no === p[0]);
      if (r) r.renewal_date = new Date().toISOString();
    } else if (up.includes('SET PASSWORD=$1 WHERE ID=$2')) {
      const r = memDB.members.find(x => x.id === Number(p[1]));
      if (r) r.password = p[0];
    } else if (up.includes('SET PASSWORD=$1 WHERE MEMBER_NO=$2')) {
      const r = memDB.members.find(x => x.member_no === p[1]);
      if (r) r.password = p[0];
    } else if (up.includes('SET STATUS=$1 WHERE ID=$2')) {
      const r = memDB.members.find(x => x.id === Number(p[1]));
      if (r) r.status = p[0];
    } else if (up.includes('WHERE MEMBER_NO=$9')) {
      const r = memDB.members.find(x => x.member_no === p[8]);
      if (r) Object.assign(r, { phone: p[0], email: p[1], telegram_handle: p[2], year: p[3], block_no: p[4], room_no: p[5], zone_woreda: p[6], photo_id: p[7] || r.photo_id });
    } else if (up.includes('WHERE ID=$11') && up.includes('PHOTO_ID')) {
      const r = memDB.members.find(x => x.id === Number(p[10]));
      if (r) Object.assign(r, { name: p[0], student_id: p[1], phone: p[2], campus: p[3], department: p[4], year: p[5], block_no: p[6], room_no: p[7], status: p[8], photo_id: p[9] || r.photo_id });
    } else if (up.includes('WHERE ID=$15')) {
      const r = memDB.members.find(x => x.id === Number(p[14]));
      if (r) Object.assign(r, {
        name: p[0], gender: p[1], student_id: p[2], campus: p[3], college: p[4],
        department: p[5], year: p[6], block_no: p[7], room_no: p[8], zone_woreda: p[9],
        phone: p[10], telegram_handle: p[11], email: p[12], status: p[13]
      });
    } else if (up.includes('WHERE ID=$10')) {
      const r = memDB.members.find(x => x.id === Number(p[9]));
      if (r) Object.assign(r, { name: p[0], student_id: p[1], phone: p[2], campus: p[3], department: p[4], year: p[5], block_no: p[6], room_no: p[7], status: p[8] });
    }
    persistMemDB();
    return [];
  }
  if (up.includes('FROM MEMBERS')) {
    if (up.includes('GROUP BY CAMPUS')) {
      const map = {};
      memDB.members.forEach(m => {
        if (!map[m.campus]) map[m.campus] = { campus: m.campus, total: 0, official: 0 };
        map[m.campus].total++;
        if (m.status === 'official') map[m.campus].official++;
      });
      return Object.values(map);
    }
    if (up.includes('COUNT(*)::INT N')) {
      const list = p[0] ? memDB.members.filter(x => x.campus === p[0]) : memDB.members;
      return [{
        n: list.length,
        p: list.filter(x => x.status === 'pending').length,
        o: list.filter(x => x.status === 'official').length,
        r: list.filter(x => x.status === 'rejected').length,
        robe: list.filter(x => x.campus === 'robe').length,
        goba: list.filter(x => x.campus === 'goba').length,
        sha: list.filter(x => x.campus === 'shashamane').length
      }];
    }
    if (up.includes('COUNT(*)::INT AS N')) {
      return [{ n: memDB.members.filter(x => x.campus === p[0]).length }];
    }
    if (up.includes('UPPER(MEMBER_NO)=UPPER($1) OR UPPER(STUDENT_ID)=UPPER($1)')) {
      const u = String(p[0] || '').toUpperCase();
      return memDB.members.filter(r => String(r.member_no || '').toUpperCase() === u || String(r.student_id || '').toUpperCase() === u);
    }
    if (up.includes('UPPER(MEMBER_NO)=UPPER($1)')) {
      const u = String(p[0] || '').toUpperCase();
      return memDB.members.filter(r => String(r.member_no || '').toUpperCase() === u);
    }
    if (up.includes('UPPER(STUDENT_ID)=UPPER($1) AND LOWER')) {
      const sid = String(p[0] || '').toUpperCase(), zn = String(p[1] || '').replace(/%/g, '').toLowerCase();
      return memDB.members.filter(r => String(r.student_id || '').toUpperCase() === sid && String(r.zone_woreda || '').toLowerCase().includes(zn));
    }
    if (up.includes('UPPER(STUDENT_ID)=UPPER($1)')) {
      const sid = String(p[0] || '').toUpperCase();
      return memDB.members.filter(r => String(r.student_id || '').toUpperCase() === sid);
    }
    if (up.includes('WHERE MEMBER_NO=$1')) return memDB.members.filter(r => r.member_no === p[0]);
    if (up.includes('WHERE ID=$1')) return memDB.members.filter(r => r.id === Number(p[0]));
    if (up.includes('MEMBER_NO = ANY($1)')) {
      const set = new Set(Array.isArray(p[0]) ? p[0] : []);
      return memDB.members.filter(r => set.has(r.member_no));
    }
    let list = memDB.members.slice().reverse();
    if (up.includes('WHERE ')) {
      p.forEach(val => {
        const sv = String(val || '');
        if (sv.startsWith('%') && sv.endsWith('%')) {
          const term = sv.slice(1, -1).toLowerCase();
          list = list.filter(m => [m.name, m.member_no, m.student_id, m.phone].some(v => String(v || '').toLowerCase().includes(term)));
        } else if (['robe', 'goba', 'shashamane'].includes(sv)) {
          list = list.filter(m => m.campus === sv);
        } else if (['official', 'pending', 'registered', 'rejected'].includes(sv)) {
          list = list.filter(m => m.status === sv);
        }
      });
    }
    if (up.includes('ORDER BY ID ASC')) list.sort((a, b) => (a.id || 0) - (b.id || 0));
    else if (up.includes('ORDER BY LOWER(NAME) ASC')) list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    else if (up.includes('ORDER BY CAMPUS ASC')) list.sort((a, b) => String(a.campus || '').localeCompare(String(b.campus || '')) || String(a.name || '').localeCompare(String(b.name || '')));
    else if (up.includes('ORDER BY LOWER(DEPARTMENT) ASC')) list.sort((a, b) => String(a.department || '').localeCompare(String(b.department || '')) || String(a.name || '').localeCompare(String(b.name || '')));
    else if (up.includes('ORDER BY YEAR ASC')) list.sort((a, b) => Number(a.year || 0) - Number(b.year || 0) || String(a.name || '').localeCompare(String(b.name || '')));
    return list;
  }

  // GENERIC INSERT
  const insMatch = s.match(/^INSERT INTO\s+([a-z0-9_]+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/i);
  if (insMatch) {
    const tbl = insMatch[1].toLowerCase();
    const cols = insMatch[2].split(',').map(c => c.trim());
    if (!memDB[tbl]) memDB[tbl] = [];
    const row = { id: nextMemId++, created_at: new Date().toISOString() };
    cols.forEach((c, i) => { row[c] = p[i]; });
    if (tbl === 'polls' && !row.status) row.status = 'open';
    if (tbl === 'support_requests' && !row.status) row.status = 'open';
    if (tbl === 'member_payments' && !row.status) row.status = 'pending';
    if (tbl === 'lost_found' && !row.status) row.status = 'open';
    if (tbl === 'mentor_requests' && !row.status) row.status = 'pending';
    if (tbl === 'anonymous_suggestions' && !row.status) row.status = 'open';
    if (tbl === 'finance_reports' && row.approved === undefined) row.approved = 0;
    if (tbl === 'event_rsvps' && memDB[tbl].some(x => x.post_id === row.post_id && x.member_no === row.member_no)) return [];
    if (tbl === 'poll_votes' && memDB[tbl].some(x => x.poll_id === row.poll_id && x.member_no === row.member_no && x.choice === row.choice)) return [];
    if (tbl === 'attendance_logs' && memDB[tbl].some(x => x.session_id === row.session_id && x.member_no === row.member_no)) return [];
    memDB[tbl].push(row);
    persistMemDB();
    return [row];
  }

  // GENERIC UPDATE
  const updMatch = s.match(/^UPDATE\s+([a-z0-9_]+)\s+SET\s+([\s\S]+?)\s+WHERE\s+([\s\S]+)$/i);
  if (updMatch) {
    const tbl = updMatch[1].toLowerCase();
    if (!memDB[tbl]) return [];
    if (tbl === 'polls' && up.includes('CASE WHEN')) {
      const r = memDB.polls.find(x => x.id === Number(p[0]));
      if (r) r.status = String(r.status || 'open').toLowerCase() === 'open' ? 'closed' : 'open';
    } else if (tbl === 'posts' && up.includes('WHERE ID=$9')) {
      const r = memDB.posts.find(x => x.id === Number(p[8]));
      if (r) Object.assign(r, { title_om: p[0], title_am: p[1], title_en: p[2], body_om: p[3], body_am: p[4], body_en: p[5], image_id: p[6] || r.image_id, file_id: p[7] || r.file_id });
    } else if (tbl === 'posts' && up.includes('WHERE ID=$7')) {
      const r = memDB.posts.find(x => x.id === Number(p[6]));
      if (r) Object.assign(r, { title_om: p[0], title_am: p[1], title_en: p[2], body_om: p[3], body_am: p[4], body_en: p[5] });
    } else if (tbl === 'finance_reports' && up.includes('SET APPROVED=$1')) {
      const r = memDB.finance_reports.find(x => x.id === Number(p[1]));
      if (r) r.approved = p[0];
    } else if (tbl === 'support_requests' && up.includes('SET REPLY=$1')) {
      const r = memDB.support_requests.find(x => x.id === Number(p[1]));
      if (r) { r.reply = p[0]; r.status = 'closed'; }
    } else if (tbl === 'anonymous_suggestions' && up.includes('SET REPLY=$1')) {
      const r = memDB.anonymous_suggestions.find(x => x.id === Number(p[1]));
      if (r) r.reply = p[0];
    } else if (tbl === 'member_payments' && up.includes('SET STATUS=$1')) {
      const r = memDB.member_payments.find(x => x.id === Number(p[1]));
      if (r) r.status = p[0];
    }
    persistMemDB();
    return [];
  }

  // GENERIC DELETE
  const delMatch = s.match(/^DELETE FROM\s+([a-z0-9_]+)\s+WHERE\s+ID=\$1/i);
  if (delMatch) {
    const tbl = delMatch[1].toLowerCase();
    if (memDB[tbl]) {
      memDB[tbl] = memDB[tbl].filter(x => x.id !== Number(p[0]));
      persistMemDB();
    }
    return [];
  }

  // GENERIC SELECT
  const selMatch = s.match(/FROM\s+([a-z0-9_]+)/i);
  if (selMatch) {
    const tbl = selMatch[1].toLowerCase();
    let list = (memDB[tbl] || []).slice().reverse();

    if (tbl === 'transactions' && up.includes('GROUP BY KIND')) {
      const pre = String(p[0] || '').replace(/%/g, '');
      const cmp = p[1];
      const map = {};
      memDB.transactions.filter(t => String(t.tdate || '').startsWith(pre) && (!cmp || t.campus === cmp)).forEach(t => {
        map[t.kind] = (map[t.kind] || 0) + Number(t.amount || 0);
      });
      return Object.keys(map).map(k => ({ kind: k, a: map[k] }));
    }
    if (tbl === 'poll_votes' && up.includes('GROUP BY POLL_ID, CHOICE')) {
      const map = {};
      memDB.poll_votes.forEach(v => {
        const k = v.poll_id + '::' + v.choice;
        if (!map[k]) map[k] = { poll_id: v.poll_id, choice: v.choice, c: 0 };
        map[k].c++;
      });
      return Object.values(map);
    }
    if (tbl === 'event_rsvps' && up.includes('GROUP BY POST_ID')) {
      const map = {};
      memDB.event_rsvps.forEach(r => { map[r.post_id] = (map[r.post_id] || 0) + 1; });
      return Object.keys(map).map(k => ({ post_id: Number(k), c: map[k] }));
    }

    // Apply common WHERE filters
    if (up.includes("TYPE='ANNOUNCEMENT'") && up.includes('IS_EMERGENCY=1')) {
      list = list.filter(x => x.type === 'announcement' && Number(x.is_emergency) === 1 && (!p[0] || x.campus === 'all' || x.campus === p[0]));
    } else if (up.includes("TYPE='ANNOUNCEMENT'")) {
      list = list.filter(x => x.type === 'announcement');
    } else if (up.includes("TYPE='EVENT'")) {
      list = list.filter(x => x.type === 'event' && (!p[0] || x.campus === 'all' || x.campus === p[0]));
    } else if (up.includes('WHERE TYPE=$1')) {
      list = list.filter(x => x.type === p[0] && (!p[1] || x.campus === 'all' || x.campus === p[1]));
    } else if (up.includes('WHERE ID=$1 AND STATUS=')) {
      list = list.filter(x => x.id === Number(p[0]) && x.status === 'open');
    } else if (up.includes('WHERE ID=$1')) {
      list = list.filter(x => x.id === Number(p[0]));
    } else if (up.includes('WHERE POST_ID=$1 AND MEMBER_NO=$2')) {
      list = list.filter(x => x.post_id === Number(p[0]) && x.member_no === p[1]);
    } else if (up.includes('WHERE POLL_ID=$1 AND MEMBER_NO=$2')) {
      list = list.filter(x => x.poll_id === Number(p[0]) && x.member_no === p[1]);
    } else if (up.includes('WHERE POST_ID=$1')) {
      list = list.filter(x => x.post_id === Number(p[0]));
    } else if (up.includes('WHERE MEMBER_NO=$1')) {
      list = list.filter(x => x.member_no === p[0]);
    } else if (up.includes('WHERE FRESHMAN_NO=$1')) {
      list = list.filter(x => x.freshman_no === p[0]);
    } else if (up.includes('UPPER(CERT_CODE)=UPPER($1)')) {
      list = list.filter(x => String(x.cert_code || '').toUpperCase() === String(p[0] || '').toUpperCase());
    } else if (up.includes('UPPER(CODE)=UPPER($1)')) {
      list = list.filter(x => String(x.code || '').toUpperCase() === String(p[0] || '').toUpperCase());
    } else if (up.includes('WHERE APPROVED=1')) {
      list = list.filter(x => Number(x.approved) === 1);
    } else if (up.includes("STATUS='OPEN'") && up.includes("CAMPUS='ALL'")) {
      list = list.filter(x => x.status === 'open' && (!p[0] || x.campus === 'all' || x.campus === p[0]));
    } else if (up.includes("CAMPUS='ALL' OR CAMPUS=$1")) {
      list = list.filter(x => !p[0] || x.campus === 'all' || x.campus === p[0]);
    } else if (up.includes('WHERE CAMPUS=$1')) {
      list = list.filter(x => x.campus === p[0]);
    } else if (up.includes('ILIKE $1')) {
      const term = String(p[0] || '').replace(/%/g, '').toLowerCase();
      list = list.filter(x => Object.values(x).some(v => String(v || '').toLowerCase().includes(term)));
    }

    if (up.includes('COUNT(*)::INT')) return [{ c: list.length }];
    return list;
  }
  return [];
}

const pool = hasDbUrl ? new Pool({
  connectionString: CLEAN_DB_URL,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 20000,
  idleTimeoutMillis: 30000,
  max: 10
}) : null;

if (pool) {
  pool.on('error', err => {
    console.error('PG Pool error:', err.message);
  });
}

const q = async (s, p) => {
  if (!pool) return memQuery(s, p);
  if (dbOffline && Date.now() < dbRetryAt) return memQuery(s, p);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await pool.query(s, p || []);
      if (dbOffline) {
        dbOffline = false;
        dbLastError = '';
      }
      return res.rows;
    } catch (err) {
      if (isConnErr(err) && attempt === 0) {
        await new Promise(r => setTimeout(r, 700));
        continue;
      }
      if (isConnErr(err)) {
        markOffline(err);
        return memQuery(s, p);
      }
      throw err;
    }
  }
  return memQuery(s, p);
};

// ---------- HYBRID RESILIENT SESSION STORE (NEVER CRASHES ON DB ENOTFOUND!) ----------
class HybridSessionStore extends session.Store {
  constructor(pgPool) {
    super();
    this.mem = new Map();
    this.pgStore = pgPool ? new PgStore({ pool: pgPool, createTableIfMissing: true, pruneSessionInterval: false }) : null;
    if (this.pgStore) {
      this.pgStore.on('error', err => {
        if (isConnErr(err)) markOffline(err);
      });
    }
  }
  _clone(obj) {
    if (!obj) return null;
    try { return JSON.parse(JSON.stringify(obj)); } catch (e) { return obj; }
  }
  get(sid, cb) {
    if (dbOffline || !this.pgStore) {
      return cb(null, this._clone(this.mem.get(sid)));
    }
    try {
      this.pgStore.get(sid, (err, sess) => {
        if (err) {
          if (isConnErr(err)) markOffline(err);
          return cb(null, this._clone(this.mem.get(sid)));
        }
        if (sess) this.mem.set(sid, this._clone(sess));
        return cb(null, sess || this._clone(this.mem.get(sid)));
      });
    } catch (e) {
      markOffline(e);
      return cb(null, this._clone(this.mem.get(sid)));
    }
  }
  set(sid, sess, cb) {
    this.mem.set(sid, this._clone(sess));
    if (dbOffline || !this.pgStore) return cb && cb(null);
    try {
      this.pgStore.set(sid, sess, err => {
        if (err && isConnErr(err)) markOffline(err);
        return cb && cb(null);
      });
    } catch (e) {
      markOffline(e);
      return cb && cb(null);
    }
  }
  destroy(sid, cb) {
    this.mem.delete(sid);
    if (dbOffline || !this.pgStore) return cb && cb(null);
    try {
      this.pgStore.destroy(sid, err => {
        if (err && isConnErr(err)) markOffline(err);
        return cb && cb(null);
      });
    } catch (e) {
      markOffline(e);
      return cb && cb(null);
    }
  }
  touch(sid, sess, cb) {
    this.mem.set(sid, this._clone(sess));
    if (dbOffline || !this.pgStore) return cb && cb(null);
    try {
      this.pgStore.touch(sid, sess, err => {
        if (err && isConnErr(err)) markOffline(err);
        return cb && cb(null);
      });
    } catch (e) {
      markOffline(e);
      return cb && cb(null);
    }
  }
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const app = express();
const origGet = app.get.bind(app);
const origPost = app.post.bind(app);
const wrapAsync = fn => (typeof fn === 'function' && fn.length < 4)
  ? (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)
  : fn;
app.get = (path, ...handlers) => origGet(path, ...handlers.map(wrapAsync));
app.post = (path, ...handlers) => origPost(path, ...handlers.map(wrapAsync));
app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: true, limit: '35mb' }));
app.use(express.json({ limit: '35mb' }));
app.use(session({
  store: new HybridSessionStore(pool),
  secret: process.env.SESSION_SECRET || 'sikkoo-mandoo-ultra-secure-key-2026',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 864e5, sameSite: 'lax', secure: 'auto' }
}));

// CSRF Guard (handles mobile in-app browsers sending Origin: null)
app.use((req, res, next) => {
  if (req.method !== 'POST') return next();
  const o = req.headers.origin || req.headers.referer;
  if (!o || o === 'null') return next();
  try {
    if (new URL(o).host !== req.headers.host) return res.status(403).send('Forbidden');
  } catch (e) {}
  next();
});

// ---------- ETHIOPIAN CALENDAR CONVERTER ----------
const ETH_MONTHS_EN = ['Meskerem','Tikimt','Hidar','Tahsas','Tir','Yekatit','Megabit','Miazia','Ginbot','Sene','Hamle','Nehase','Pagume'];
const ETH_MONTHS_AM = ['መስከረም','ጥቅምት','ኅዳር','ታኅሣሥ','ጥር','የካቲት','መጋቢት','ሚያዝያ','ግንቦት','ሰኔ','ሐምሌ','ነሐሴ','ጳጉሜ'];
function toEthiopianDate(input, lang = 'en') {
  const d = input ? new Date(input) : new Date();
  if (isNaN(d.getTime())) return '';
  const y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate();
  const a = Math.floor((14 - m) / 12);
  const yy = y + 4800 - a;
  const mm = m + 12 * a - 3;
  const jdn = day + Math.floor((153 * mm + 2) / 5) + 365 * yy + Math.floor(yy / 4) - Math.floor(yy / 100) + Math.floor(yy / 400) - 32045;
  const r = (jdn - 1723856) % 1461;
  const n = (r % 365) + 365 * Math.floor(r / 1460);
  const ethYear = 4 * Math.floor((jdn - 1723856) / 1461) + Math.floor(r / 365) - Math.floor(r / 1460);
  const ethMonth = Math.floor(n / 30) + 1;
  const ethDay = (n % 30) + 1;
  const months = lang === 'am' ? ETH_MONTHS_AM : ETH_MONTHS_EN;
  return `${months[ethMonth - 1] || ''} ${ethDay}, ${ethYear} E.C.`;
}

// ---------- TELEGRAM AUTO-POST HELPER ----------
async function postToTelegram(title, body, type, isEmergency) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  try {
    const icon = isEmergency ? '🚨 EMERGENCY' : (type === 'event' ? '📅 EVENT' : '📢 ' + type.toUpperCase());
    const text = `${icon}\n\n*${String(title || '').slice(0, 200)}*\n\n${String(body || '').slice(0, 800)}\n\n🌳 Siikkoo-Mandoo MWU`;
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'Markdown' })
    });
  } catch (e) { console.error('Telegram post err:', e.message); }
}

// ---------- OFFICIAL ODAA LOGO & PWA MANIFEST ----------
const ODAA_LOGO_BUF = Buffer.from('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', 'base64');
app.get('/logo.png', (req, res) => {
  res.set('Content-Type', 'image/png').set('Cache-Control', 'public, max-age=2592000').send(ODAA_LOGO_BUF);
});

app.get('/manifest.json', (req, res) => {
  res.json({
    name: 'Siikkoo-Mandoo Students Association · MWU',
    short_name: 'Siikkoo-Mandoo',
    start_url: '/',
    display: 'standalone',
    background_color: '#4f46e5',
    theme_color: '#4f46e5',
    icons: [
      { src: '/logo.png', sizes: '256x256', type: 'image/png', purpose: 'any maskable' },
      { src: '/logo.png', sizes: '512x512', type: 'image/png', purpose: 'any' }
    ]
  });
});

app.get('/sw.js', (req, res) => {
  res.set('Content-Type', 'application/javascript');
  res.send(`
    self.addEventListener('install', e => self.skipWaiting());
    self.addEventListener('activate', e => self.clients.claim());
    self.addEventListener('fetch', e => {
      if (e.request.method !== 'GET') return;
      e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
    });
  `);
});

// ---------- CAMPUS & ROLES CONFIGURATION ----------
const CAMPUS = {
  robe: { n: 'Robe Main Campus', c: 'ROB', am: 'ሮቤ ዋናው ካምፓስ', om: 'Kaampasii Guddaa Roobee', loc: 'Bale Robe, Oromia', colleges: 'CNCS, Business & Economics, Social Sciences, Law, Computing' },
  goba: { n: 'Goba Health Campus', c: 'GOB', am: 'ጎባ ጤና ሳይንስ ካምፓስ', om: 'Kaampasii Fayyaa Gooobaa', loc: 'Goba Town, Bale, Oromia', colleges: 'College of Health and Medical Sciences' },
  shashamane: { n: 'Shashamane Campus', c: 'SHA', am: 'ሻሸመኔ ካምፓስ', om: 'Kaampasii Shaashamannee', loc: 'Shashamane, West Arsi, Oromia', colleges: 'Agro-Forestry, Natural Resources, Business' }
};

const TYPES = ['announcement', 'news', 'event', 'education', 'document', 'project', 'gallery', 'heritage'];
const SLUG = { announcement: 'announcements', news: 'news', event: 'events', education: 'education', document: 'documents', project: 'projects', gallery: 'gallery', heritage: 'heritage' };
const CENTRAL = ['central_admin', 'president', 'vice_president', 'general_secretary', 'finance_secretary', 'communication_secretary', 'info_secretary'];
const ROLES = [
  'president', 'vice_president', 'general_secretary', 'finance_secretary',
  'academic_secretary', 'social_secretary', 'communication_secretary',
  'media_secretary', 'info_secretary', 'dev_secretary',
  'campus_rep', 'campus_coordinator', 'committee_member'
];

const PERMS = {
  central_admin: '*', president: '*',
  vice_president: ['members', 'content', 'finance', 'support', 'leaders', 'meetings', 'approve', 'audit', 'polls', 'certificates'],
  general_secretary: ['members', 'content', 'meetings', 'support', 'leaders', 'polls', 'certificates'],
  finance_secretary: ['finance'], academic_secretary: ['content', 'support'],
  social_secretary: ['content', 'support', 'meetings'], communication_secretary: ['content', 'leaders', 'polls'],
  media_secretary: ['content', 'gallery'], info_secretary: ['content', 'support', 'staff', 'audit', 'backup', 'polls', 'certificates'],
  dev_secretary: ['content', 'finance'], campus_rep: ['members', 'content', 'support', 'finance', 'meetings', 'polls'],
  campus_coordinator: ['members', 'content', 'support', 'meetings'], committee_member: ['support']
};

const can = (req, x) => { const sr = req && req.session && req.session.sr; const a = PERMS[sr]; return a === '*' || (Array.isArray(a) && a.includes(x)); };
const guard = x => (req, res, next) => (req && req.session && req.session.sr && can(req, x)) ? next() : res.redirect('/login');
const needMember = (req, res, next) => (req && req.session && req.session.mid) ? next() : res.redirect('/login');
const needStaff = (req, res, next) => (req && req.session && req.session.sr) ? next() : res.redirect('/login');

async function logAudit(req, action, target, details) {
  try {
    const actor = req.session.sname || req.session.mid || 'Anonymous';
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    await q(`INSERT INTO audit_logs (actor, action, target, details, ip) VALUES ($1,$2,$3,$4,$5)`,
      [actor, action, target, String(details || '').slice(0, 500), String(ip).slice(0, 50)]);
  } catch (e) {}
}

// ---------- TRANSLATIONS (100% PURE SINGLE-LANGUAGE: EN / AM / OM) ----------
const T = {
  "en": {
    "site": "Siikkoo-Mandoo Students Association",
    "uni": "Madda Walabu University",
    "portal_pill": "Official Digital Portal",
    "home": "Home",
    "hub": "Hub",
    "reg": "Register",
    "login": "Sign In",
    "logout": "Logout",
    "dash": "Dashboard",
    "admin": "Admin",
    "announcement": "Announcements",
    "news": "News",
    "event": "Events",
    "campus": "Campus",
    "campuses": "MWU Campuses",
    "members": "Members",
    "official": "Official Member",
    "registered": "Registered",
    "pending": "Pending",
    "rejected": "Rejected",
    "none": "Nothing here yet",
    "name": "Full Name",
    "gender": "Gender",
    "male": "Male",
    "female": "Female",
    "phone": "Phone",
    "email": "Email",
    "college": "College",
    "dept": "Department",
    "year": "Academic Year",
    "sid": "Student ID",
    "block_no": "Dorm Block No.",
    "room_no": "Dorm Room No.",
    "zone_woreda": "Zone & Woreda",
    "telegram": "Telegram Username",
    "pass": "Password",
    "photo": "Photo",
    "want": "Apply for Official Membership?",
    "send": "Submit Registration",
    "card": "Digital Membership Card",
    "no": "Membership No.",
    "verify": "Verify Card",
    "valid": "This membership card is valid ✔",
    "invalid": "Membership card not found ✘",
    "upgrade": "Request Official Status",
    "renew": "Renew Membership",
    "print": "Print",
    "leadership": "Leadership",
    "education": "Education",
    "document": "Documents",
    "project": "Projects",
    "gallery": "Gallery",
    "finance": "Finance",
    "support": "Support",
    "meetings": "Meetings",
    "heritage": "Heritage",
    "about": "About Us",
    "privacy": "Privacy Policy",
    "terms": "Terms & Conditions",
    "bad": "Please fill all required fields properly.",
    "exists": "This Student ID is already registered.",
    "choose_role": "CHOOSE YOUR ROLE",
    "role_student": "Student",
    "role_campus_rep": "Campus Rep",
    "role_committee": "Committee",
    "role_admin": "Admin",
    "id_or_user": "ID / USERNAME",
    "pass_or_pin": "PASSWORD / PIN",
    "sign_in_btn": "Sign In to Portal",
    "new_student_reg": "New Student Registration",
    "forgot_pass": "Forgot Password?",
    "ph_student_id": "SM-ROB-2026-0001 or Student ID",
    "ph_staff_user": "Staff / Admin Username",
    "ph_pass": "Enter your password",
    "err_login": "Invalid ID / Username or Password. Please check your Role and try again.",
    "err_db_login": "Account not found. Please check your ID or register a new student account below.",
    "back_to_hub": "Back to Hub",
    "back_to_admin": "Back to Admin Hub",
    "search_btn": "Search",
    "search_ph": "Search announcements, events, forum...",
    "nav_home": "Home",
    "nav_news": "News",
    "nav_polls": "Polls",
    "nav_leaders": "Leaders",
    "nav_events": "Events",
    "nav_profile": "Profile",
    "nav_members": "Members",
    "nav_posts": "Posts",
    "nav_finance": "Finance",
    "greeting": "Welcome back",
    "student_hub_title": "Student Services Hub",
    "id_tap_flip": "Tap card to flip Front & Back",
    "flip_card": "Flip Card",
    "dl_both": "Both Sides (Front & Back)",
    "dl_front": "Front Side Only",
    "dl_back": "Back Side Only",
    "dl_id_btn": "Download ID Only",
    "t_ann": "Announcements",
    "s_ann": "Campus updates",
    "t_pay": "Pay & Receipt",
    "s_pay": "Contributions",
    "t_lf": "Lost & Found",
    "s_lf": "Campus items",
    "t_fresh": "Freshman Guide",
    "s_fresh": "New students",
    "t_att": "QR Attendance",
    "s_att": "Event check-in",
    "t_alum": "Alumni Network",
    "s_alum": "Graduates",
    "t_sugg": "Suggestion Box",
    "s_sugg": "Anonymous box",
    "t_lead": "Leadership",
    "s_lead": "Union leaders",
    "t_ev": "Events",
    "s_ev": "Programs & RSVP",
    "t_poll": "Elections & Polls",
    "s_poll": "Cast your vote",
    "t_cert": "Certificates",
    "s_cert": "Digital awards",
    "t_forum": "Q&A Forum",
    "s_forum": "Discussions",
    "going_btn": "Going",
    "attend_btn": "I will attend",
    "admin_hub_title": "Executive Control Hub",
    "role_badge_lbl": "OFFICIAL PORTAL ROLE",
    "cat_core": "Core Management",
    "cat_comm": "Content & Communication",
    "cat_ops": "Finance & Operations",
    "cat_sys": "Community & System",
    "a_overview": "Overview",
    "as_overview": "Live analytics",
    "a_members": "Members Sheet",
    "as_members": "Editable Excel",
    "a_polls": "Elections",
    "as_polls": "Polls & voting",
    "a_certs": "Certificates",
    "as_certs": "Issue awards",
    "a_ann": "Announcements",
    "as_ann": "Alerts & notices",
    "a_news": "News",
    "as_news": "Union stories",
    "a_events": "Events",
    "as_events": "Programs & RSVP",
    "a_meetings": "Meetings",
    "as_meetings": "Minutes & files",
    "a_edu": "Education",
    "as_edu": "Study resources",
    "a_gallery": "Gallery",
    "as_gallery": "Campus photos",
    "a_leaders": "Leaders",
    "as_leaders": "Executive team",
    "a_finance": "Finance",
    "as_finance": "Budget & reports",
    "a_support": "Support Desk",
    "as_support": "Student tickets",
    "a_staff": "Staff Accounts",
    "as_staff": "Role access",
    "a_audit": "Audit Logs",
    "as_audit": "Activity trail",
    "a_payments": "Payments",
    "as_payments": "Verify receipts",
    "a_sugg": "Suggestions",
    "as_sugg": "Anonymous inbox",
    "a_att": "Attendance",
    "as_att": "Session codes",
    "a_bcast": "Broadcast",
    "as_bcast": "Targeted alerts",
    "a_backup": "Backup",
    "as_backup": "Export JSON",
    "elec_status": "Election Portal Status",
    "elec_on_lbl": "ON (Students Can Vote)",
    "elec_off_lbl": "OFF (Hidden from Students)",
    "elec_hint": "Turn ON during election day, and turn OFF when voting ends.",
    "elec_turn_off": "Turn Election OFF",
    "elec_turn_on": "Turn Election ON",
    "manage_elec": "Manage Elections",
    "stat_total": "Total",
    "stat_official": "Official",
    "stat_pending": "Pending",
    "stat_rejected": "Rejected",
    "stat_reg": "Registered",
    "chart_campus": "Members by Campus",
    "chart_status": "Membership Status",
    "excel_title": "Editable Members Spreadsheet",
    "excel_hint": "Tap any cell to edit directly, then click Save All Changes.",
    "save_all": "Save All Changes",
    "quick_add": "Quick Add New Student Row",
    "add_row_btn": "Add Row to Sheet",
    "apply_btn": "Apply",
    "save_btn": "Save",
    "delete_btn": "Delete",
    "cancel_btn": "Cancel",
    "all_campuses": "All Campuses",
    "all_status": "All Status",
    "sort_order": "Order: #1, #2, #3 (Registration)",
    "sort_name": "Order: Name A-Z",
    "sort_newest": "Order: Newest First",
    "sort_campus": "Order: By Campus",
    "sort_dept": "Order: By Department",
    "sort_year": "Order: By Year",
    "pay_portal_title": "Membership Contribution & Payments",
    "pay_settings_title": "Payment Account & Telebirr Settings",
    "pay_save_btn": "Save Payment Accounts",
    "sugg_portal_title": "Anonymous Suggestion & Feedback Box",
    "toast_ok": "Action completed successfully!",
    "toast_saved": "Saved successfully!",
    "toast_rsvp": "RSVP confirmed!",
    "toast_voted": "Your vote has been recorded!",
    "theme_bg": "Theme Style",
    "roles": {
      "central_admin": "Central Admin",
      "president": "President",
      "vice_president": "Vice President",
      "general_secretary": "General Secretary",
      "finance_secretary": "Finance Secretary",
      "academic_secretary": "Academic Secretary",
      "social_secretary": "Social Secretary",
      "communication_secretary": "Communication Secretary",
      "media_secretary": "Media Secretary",
      "info_secretary": "Info Secretary",
      "dev_secretary": "Development Secretary",
      "campus_rep": "Campus Representative",
      "campus_coordinator": "Campus Coordinator",
      "committee_member": "Committee Member",
      "member": "Member"
    },
    "a_idcards": "Digital ID Studio",
    "as_idcards": "Leaders & Members ID",
    "id_admin_only_note": "Official ID card download & printing is issued exclusively by Association Admins. You can view and flip your Digital ID here.",
    "cert_studio_title": "5-Style Editable Certificate Studio",
    "id_studio_title": "VIP Leaders & Official Members ID Studio",
    "tab_leader_id": "Leaders VIP ID (Distinct Styles)",
    "tab_member_id": "Members Official ID (Uniform Style)",
    "dl_pdf_1page": "Direct Download 1-Page Landscape PDF (No Cutoff!)",
    "dl_id_pdf": "Download Front & Back ID PDF (Print Ready)",
    "dl_png_hq": "Download High-Res PNG",
    "issue_save_cert": "Save & Issue to Member Portal",
    "id_view_only": "View Only · Admin Issued"
  },
  "am": {
    "site": "የሲቆ-ማንዶ ተማሪዎች ማህበር",
    "uni": "መደ ወላቡ ዩኒቨርሲቲ",
    "portal_pill": "ይፋዊ ዲጂታል ፖርታል",
    "home": "ዋና ገጽ",
    "hub": "ማዕከል",
    "reg": "ይመዝገቡ",
    "login": "ይግቡ",
    "logout": "ውጣ",
    "dash": "ዳሽቦርድ",
    "admin": "አድሚን",
    "announcement": "ማስታወቂያዎች",
    "news": "ዜና",
    "event": "ፕሮግራሞች",
    "campus": "ካምፓስ",
    "campuses": "የመደወላቡ ካምፓሶች",
    "members": "አባላት",
    "official": "ቋሚ አባል",
    "registered": "የተመዘገበ",
    "pending": "በመጠባበቅ ላይ",
    "rejected": "ውድቅ የተደረገ",
    "none": "እስካሁን ምንም መረጃ የለም",
    "name": "ሙሉ ስም",
    "gender": "ጾታ",
    "male": "ወንድ",
    "female": "ሴት",
    "phone": "ስልክ ቁጥር",
    "email": "ኢሜይል",
    "college": "ኮሌጅ",
    "dept": "ትምህርት ክፍል",
    "year": "የትምህርት ዓመት",
    "sid": "የተማሪ መታወቂያ",
    "block_no": "ብሎክ ቁጥር",
    "room_no": "ክፍል ቁጥር",
    "zone_woreda": "ዞን እና ወረዳ",
    "telegram": "የቴሌግራም መለያ",
    "pass": "የይለፍ ቃል",
    "photo": "ፎቶ",
    "want": "ቋሚ አባል መሆን ይፈልጋሉ?",
    "send": "ምዝገባ ላክ",
    "card": "ዲጂታል የአባልነት ካርድ",
    "no": "የአባልነት ቁጥር",
    "verify": "ካርድ አረጋግጥ",
    "valid": "ይህ የአባልነት ካርድ ትክክለኛ ነው ✔",
    "invalid": "የአባልነት ካርዱ አልተገኘም ✘",
    "upgrade": "የቋሚ አባልነት ጥያቄ ላክ",
    "renew": "አባልነት አድስ",
    "print": "አትም",
    "leadership": "አመራሮች",
    "education": "ትምህርት",
    "document": "ሰነዶች",
    "project": "ፕሮጀክቶች",
    "gallery": "ፎቶዎች",
    "finance": "ፋይናንስ",
    "support": "እገዛ",
    "meetings": "ስብሰባዎች",
    "heritage": "ባህል እና ታሪክ",
    "about": "ስለ ማህበሩ",
    "privacy": "የግላዊነት ፖሊሲ",
    "terms": "ውሎች እና ሁኔታዎች",
    "bad": "እባክዎ አስፈላጊ መረጃዎችን በትክክል ይሙሉ።",
    "exists": "ይህ የተማሪ መታወቂያ ቀደም ብሎ ተመዝግቧል።",
    "choose_role": "የኃላፊነት ድርሻዎን ይምረጡ",
    "role_student": "ተማሪ",
    "role_campus_rep": "የካምፓስ ተወካይ",
    "role_committee": "ኮሚቴ",
    "role_admin": "አድሚን",
    "id_or_user": "መታወቂያ / የተጠቃሚ ስም",
    "pass_or_pin": "የይለፍ ቃል / ፒን",
    "sign_in_btn": "ወደ ፖርታል ግባ",
    "new_student_reg": "አዲስ ተማሪ ምዝገባ",
    "forgot_pass": "የይለፍ ቃል ረሱ?",
    "ph_student_id": "SM-ROB-2026-0001 ወይም የተማሪ ID",
    "ph_staff_user": "የአስተዳደር የተጠቃሚ ስም",
    "ph_pass": "የይለፍ ቃል ያስገቡ",
    "err_login": "የተጠቃሚ ስም ወይም የይለፍ ቃል ተሳስቷል። እባክዎ ድርሻዎን አረጋግጠው ይሞክሩ።",
    "err_db_login": "መለያው አልተገኘም። እባክዎ መታወቂያዎን ያረጋግጡ ወይም ከታች አዲስ ይመዝገቡ።",
    "back_to_hub": "ወደ ዋናው ማዕከል",
    "back_to_admin": "ወደ አስተዳደር ማዕከል",
    "search_btn": "ፈልግ",
    "search_ph": "ማስታወቂያ፣ ፕሮግራም፣ ውይይት ፈልግ...",
    "nav_home": "ዋና ገጽ",
    "nav_news": "ዜና",
    "nav_polls": "ምርጫ",
    "nav_leaders": "አመራር",
    "nav_events": "ፕሮግራም",
    "nav_profile": "መገለጫ",
    "nav_members": "አባላት",
    "nav_posts": "ልጥፎች",
    "nav_finance": "ፋይናንስ",
    "greeting": "እንኳን በደህና መጡ",
    "student_hub_title": "የተማሪዎች አገልግሎት ማዕከል",
    "id_tap_flip": "ፊትና ጀርባውን ለማየት ካርዱን ይንኩ",
    "flip_card": "ካርዱን ገልብጥ",
    "dl_both": "ሁለቱም ጎኖች (ፊት እና ጀርባ)",
    "dl_front": "የፊት ጎን ብቻ",
    "dl_back": "የጀርባ ጎን ብቻ",
    "dl_id_btn": "መታወቂያውን ብቻ አውርድ",
    "t_ann": "ማስታወቂያዎች",
    "s_ann": "አዳዲስ መረጃዎች",
    "t_pay": "ክፍያ እና ደረሰኝ",
    "s_pay": "የአባልነት መዋጮ",
    "t_lf": "የጠፉ እና የተገኙ",
    "s_lf": "የካምፓስ ዕቃዎች",
    "t_fresh": "የአዲስ ገቢ መመሪያ",
    "s_fresh": "ለ1ኛ ዓመት ተማሪዎች",
    "t_att": "የስብሰባ ቅኝት",
    "s_att": "በኮድ መፈረሚያ",
    "t_alum": "የምሩቃን መረብ",
    "s_alum": "የተመረቁ አባላት",
    "t_sugg": "ምስጢር ሳጥን",
    "s_sugg": "የአስተያየት መስጫ",
    "t_lead": "አመራሮች",
    "s_lead": "የማህበሩ አመራር",
    "t_ev": "ፕሮግራሞች",
    "s_ev": "ዝግጅቶች እና ምዝገባ",
    "t_poll": "ምርጫ እና ድምጽ",
    "s_poll": "ድምጽዎን ይስጡ",
    "t_cert": "ሰርተፍኬቶች",
    "s_cert": "ዲጂታል ሽልማት",
    "t_forum": "የውይይት መድረክ",
    "s_forum": "ጥያቄ እና መልስ",
    "going_btn": "እገኛለሁ ✔",
    "attend_btn": "እሳተፋለሁ",
    "admin_hub_title": "የአስተዳደር መቆጣጠሪያ ማዕከል",
    "role_badge_lbl": "ይፋዊ የኃላፊነት ድርሻ",
    "cat_core": "ዋና አስተዳደር",
    "cat_comm": "መረጃ እና ይዘት",
    "cat_ops": "ፋይናንስ እና ሥራዎች",
    "cat_sys": "ማህበረሰብ እና ሲስተም",
    "a_overview": "ማጠቃለያ",
    "as_overview": "ቀጥታ ስታቲስቲክስ",
    "a_members": "የአባላት ኤክሴል",
    "as_members": "የሚስተካከል ዝርዝር",
    "a_polls": "ምርጫዎች",
    "as_polls": "ምርጫ ማስተዳደሪያ",
    "a_certs": "ሰርተፍኬት",
    "as_certs": "ሽልማት መስጫ",
    "a_ann": "ማስታወቂያ",
    "as_ann": "አስቸኳይ መረጃ",
    "a_news": "ዜና",
    "as_news": "የማህበሩ ዜናዎች",
    "a_events": "ፕሮግራሞች",
    "as_events": "ዝግጅቶች",
    "a_meetings": "ስብሰባዎች",
    "as_meetings": "ቃለ ጉባኤ",
    "a_edu": "ትምህርት",
    "as_edu": "የጥናት ፋይሎች",
    "a_gallery": "ፎቶዎች",
    "as_gallery": "የካምፓስ ምስሎች",
    "a_leaders": "አመራሮች",
    "as_leaders": "የስራ አስፈጻሚዎች",
    "a_finance": "ፋይናንስ",
    "as_finance": "በጀት እና ሪፖርት",
    "a_support": "የእገዛ ዴስክ",
    "as_support": "የተማሪ ጥያቄዎች",
    "a_staff": "ሰራተኞች",
    "as_staff": "የአስተዳደር መለያ",
    "a_audit": "የድርጊት ታሪክ",
    "as_audit": "የሲስተም መዝገብ",
    "a_payments": "ክፍያዎች",
    "as_payments": "ደረሰኝ ማረጋገጫ",
    "a_sugg": "ምስጢር ሳጥን",
    "as_sugg": "የተማሪ አስተያየት",
    "a_att": "የስብሰባ ቅኝት",
    "as_att": "የመገኘት ኮድ",
    "a_bcast": "ፈጣን መልዕክት",
    "as_bcast": "ለተመረጡ ቡድኖች",
    "a_backup": "ባክአፕ",
    "as_backup": "መረጃ ማውረጃ",
    "elec_status": "የምርጫ ፖርታል ሁኔታ",
    "elec_on_lbl": "ክፍት ነው (ተማሪዎች መምረጥ ይችላሉ)",
    "elec_off_lbl": "ተዘግቷል (ከተማሪዎች ተደብቋል)",
    "elec_hint": "ምርጫ በሚኖርበት ቀን ክፍት ያድርጉ፤ ሲያልቅ ይዝጉ።",
    "elec_turn_off": "የምርጫ ፖርታሉን ዝጋ",
    "elec_turn_on": "የምርጫ ፖርታሉን ክፈት",
    "manage_elec": "ምርጫዎችን አስተዳድር",
    "stat_total": "ጠቅላላ",
    "stat_official": "ቋሚ አባል",
    "stat_pending": "በመጠባበቅ ላይ",
    "stat_rejected": "ውድቅ",
    "stat_reg": "የተመዘገበ",
    "chart_campus": "አባላት በካምፓስ",
    "chart_status": "የአባልነት ሁኔታ",
    "excel_title": "የሚስተካከል የአባላት ኤክሴል ሠንጠረዥ",
    "excel_hint": "ማንኛውንም ሳጥን ነክተው ቀጥታ ያስተካክሉና ሁሉንም አስቀምጥ ይጫኑ።",
    "save_all": "ሁሉንም ለውጦች አስቀምጥ",
    "quick_add": "አዲስ ተማሪ በቀጥታ ጨምር",
    "add_row_btn": "ወደ ሠንጠረዡ ጨምር",
    "apply_btn": "አጣራ",
    "save_btn": "አስቀምጥ",
    "delete_btn": "ሰርዝ",
    "cancel_btn": "ተወው",
    "all_campuses": "ሁሉም ካምፓሶች",
    "all_status": "ሁሉም ሁኔታ",
    "sort_order": "ቅደም ተከተል፡ #1, #2, #3 (ምዝገባ)",
    "sort_name": "ቅደም ተከተል፡ በስም",
    "sort_newest": "ቅደም ተከተል፡ አዲስ በቅድሚያ",
    "sort_campus": "ቅደም ተከተል፡ በካምፓስ",
    "sort_dept": "ቅደም ተከተል፡ በዲፓርትመንት",
    "sort_year": "ቅደም ተከተል፡ በዓመት",
    "pay_portal_title": "የአባልነት መዋጮ እና ክፍያ ፖርታል",
    "pay_settings_title": "የመክፈያ አካውንት እና ቴሌብር ማስተካከያ",
    "pay_save_btn": "የመክፈያ አካውንቶችን አስቀምጥ",
    "sugg_portal_title": "ሚስጥራዊ የአስተያየት መስጫ ሳጥን",
    "toast_ok": "ተግባሩ በተሳካ ሁኔታ ተጠናቋል!",
    "toast_saved": "በተሳካ ሁኔታ ተቀምጧል!",
    "toast_rsvp": "ተሳትፎዎ ተረጋግጧል!",
    "toast_voted": "ድምጽዎ በትክክል ተመዝግቧል!",
    "theme_bg": "የገጽ ቀለም",
    "roles": {
      "central_admin": "ዋና አስተዳዳሪ",
      "president": "ፕሬዚዳንት",
      "vice_president": "ምክትል ፕሬዚዳንት",
      "general_secretary": "ዋና ጸሐፊ",
      "finance_secretary": "የፋይናንስ ጸሐፊ",
      "academic_secretary": "የትምህርት ጸሐፊ",
      "social_secretary": "የማህበራዊ ጉዳይ ጸሐፊ",
      "communication_secretary": "የግንኙነት ጸሐፊ",
      "media_secretary": "የሚዲያ ጸሐፊ",
      "info_secretary": "የመረጃ ጸሐፊ",
      "dev_secretary": "የልማት ጸሐፊ",
      "campus_rep": "የካምፓስ ተወካይ",
      "campus_coordinator": "የካምፓስ አስተባባሪ",
      "committee_member": "የኮሚቴ አባል",
      "member": "አባል"
    },
    "a_idcards": "ዲጂታል መታወቂያ ስቱዲዮ",
    "as_idcards": "የአመራር እና አባላት ID",
    "id_admin_only_note": "ይፋዊ የዲጂታል መታወቂያ ካርድ አውርዶ መስጠት የሚችሉት አድሚኖች ብቻ ናቸው። ተማሪዎች መታወቂያቸውን እዚህ ማየት እና መገልበጥ ይችላሉ።",
    "cert_studio_title": "ባለ 5 ዓይነት የሚስተካከል የሰርተፍኬት ስቱዲዮ",
    "id_studio_title": "የአመራሮች እና የአባላት ዲጂታል መታወቂያ ስቱዲዮ",
    "tab_leader_id": "የአመራሮች ID (የተለያዩ ቀለሞች እና ስታይል)",
    "tab_member_id": "የአባላት ID (ተመሳሳይ ቀለም እና ስታይል)",
    "dl_pdf_1page": "1 ገጽ Landscape PDF በቀጥታ አውርድ",
    "dl_id_pdf": "ፊት እና ጀርባ መታወቂያ PDF አውርድ",
    "dl_png_hq": "ጥራት ያለው PNG አውርድ",
    "issue_save_cert": "አስቀምጥ እና ለአባሉ ፖርታል ላክ",
    "id_view_only": "ለእይታ ብቻ · በአድሚን የሚሰጥ"
  },
  "om": {
    "site": "Gamtaa Barattoota Siikkoo-Mandoo",
    "uni": "Yuunivarsiitii Madda Walaabuu",
    "portal_pill": "Poortaalii Dijitaalaa Idilee",
    "home": "Fuula Jalqabaa",
    "hub": "Giddugala",
    "reg": "Galmaa'i",
    "login": "Seeni",
    "logout": "Ba'i",
    "dash": "Daashboordii",
    "admin": "Bulchiinsa",
    "announcement": "Beeksisa",
    "news": "Oduu",
    "event": "Taateewwan",
    "campus": "Kaampasii",
    "campuses": "Kaampasoota MWU",
    "members": "Miseensota",
    "official": "Miseensa Idilee",
    "registered": "Galmaa'e",
    "pending": "Eeggataa",
    "rejected": "Kufame",
    "none": "Ammaaf odeeffannoon hin jiru",
    "name": "Maqaa Guutuu",
    "gender": "Saala",
    "male": "Dhiira",
    "female": "Dubartii",
    "phone": "Bilbila",
    "email": "Imeelii",
    "college": "Koolleejjii",
    "dept": "Muummee",
    "year": "Waggaa Barnootaa",
    "sid": "ID Barattootaa",
    "block_no": "Lakk. Bilookii",
    "room_no": "Lakk. Kutaa",
    "zone_woreda": "Godina fi Aanaa",
    "telegram": "Maqaa Telegram",
    "pass": "Jecha Darbii",
    "photo": "Suuraa",
    "want": "Miseensa idilee ta'uu barbaaddaa?",
    "send": "Galmee Ergi",
    "card": "Kaardii Miseensummaa Dijitaalaa",
    "no": "Lakk. Miseensaa",
    "verify": "Kaardii Mirkaneessi",
    "valid": "Kaardiin miseensummaa kun dhugaa dha ✔",
    "invalid": "Kaardiin kun hin argamne ✘",
    "upgrade": "Gaaffii miseensa idilee ergi",
    "renew": "Miseensummaa Haaressi",
    "print": "Maxxansi",
    "leadership": "Geggeessitoota",
    "education": "Barnoota",
    "document": "Sanadoota",
    "project": "Pirojektoota",
    "gallery": "Suuraawwan",
    "finance": "Maallaqa",
    "support": "Deeggarsa",
    "meetings": "Walgahii",
    "heritage": "Aadaa fi Seenaa",
    "about": "Waa'ee Gamtaa",
    "privacy": "Iccitii",
    "terms": "Waliigaltee",
    "bad": "Maaloo odeeffannoo barbaachisaa sirriitti guutaa.",
    "exists": "ID kun duraan galmaa'eera.",
    "choose_role": "GAHEE KEE FILADHU",
    "role_student": "Barataa",
    "role_campus_rep": "Bakka Bu'aa",
    "role_committee": "Koree",
    "role_admin": "Bulchiinsa",
    "id_or_user": "ID / MAQAA FAYYADAMAA",
    "pass_or_pin": "JECHA DARBII / PIN",
    "sign_in_btn": "Poortaalitti Seeni",
    "new_student_reg": "Galmee Barataa Haaraa",
    "forgot_pass": "Jecha Darbii Dagattee?",
    "ph_student_id": "SM-ROB-2026-0001 ykn ID Barataa",
    "ph_staff_user": "Maqaa Fayyadamaa Bulchiinsaa",
    "ph_pass": "Jecha darbii galchi",
    "err_login": "ID ykn Jechi Darbii dogoggora. Maaloo gahee kee mirkaneessii yaali.",
    "err_db_login": "Eenyummaan hin argamne. Maaloo ID kee mirkaneessi ykn gadiin galmaa'i.",
    "back_to_hub": "Gara Giddugalaatti",
    "back_to_admin": "Gara Bulchiinsaatti",
    "search_btn": "Barbaadi",
    "search_ph": "Beeksisa, taatee, marii barbaadi...",
    "nav_home": "Jalqaba",
    "nav_news": "Oduu",
    "nav_polls": "Filannoo",
    "nav_leaders": "Hoggansa",
    "nav_events": "Taatee",
    "nav_profile": "Eenyummaa",
    "nav_members": "Miseensa",
    "nav_posts": "Maxxansa",
    "nav_finance": "Maallaqa",
    "greeting": "Baga nagaan dhuftan",
    "student_hub_title": "Giddugala Tajaajila Barattootaa",
    "id_tap_flip": "Fuulduraafi duuba ilaaluuf kaardii tuqi",
    "flip_card": "Kaardii Garagalchi",
    "dl_both": "Gama Lamaaniin (Fuuldura & Duuba)",
    "dl_front": "Fuuldura Qofa",
    "dl_back": "Duuba Qofa",
    "dl_id_btn": "Kaardii Qofa Buufadhu",
    "t_ann": "Beeksisa",
    "s_ann": "Odeeffannoo haaraa",
    "t_pay": "Kaffaltii & Nagahee",
    "s_pay": "Buusii miseensummaa",
    "t_lf": "Kan Bade & Argame",
    "s_lf": "Meeshaalee kaampasii",
    "t_fresh": "Qajeelfama Haaraa",
    "s_fresh": "Barattoota waggaa 1ffaa",
    "t_att": "Hirmaannaa QR",
    "s_att": "Koodii walgahii",
    "t_alum": "Neetworkii Eebbifamtootaa",
    "s_alum": "Miseensota duraanii",
    "t_sugg": "Sanduuqa Yaadaa",
    "s_sugg": "Yaada iccitii",
    "t_lead": "Geggeessitoota",
    "s_lead": "Hoggansa gamtaa",
    "t_ev": "Taateewwan",
    "s_ev": "Sagantaalee",
    "t_poll": "Filannoo & Sagalee",
    "s_poll": "Sagalee kee kenni",
    "t_cert": "Waraqaa Ragaa",
    "s_cert": "Badhaasa dijitaalaa",
    "t_forum": "Waltajjii Marii",
    "s_forum": "Gaaffii fi deebii",
    "going_btn": "Nan hirmaadha ✔",
    "attend_btn": "Hirmaachuuf",
    "admin_hub_title": "Giddugala To'annoo Bulchiinsaa",
    "role_badge_lbl": "GAHEE HOJII IDILEE",
    "cat_core": "Bulchiinsa Ijoo",
    "cat_comm": "Odeeffannoo fi Quunnamtii",
    "cat_ops": "Maallaqaa fi Hojiiwwan",
    "cat_sys": "Hawaasaa fi Siistamaa",
    "a_overview": "Cuunfaa",
    "as_overview": "Istaatistiiksii",
    "a_members": "Ekseelii Miseensotaa",
    "as_members": "Tarree gulaalamu",
    "a_polls": "Filannoo",
    "as_polls": "Bulchiinsa sagalee",
    "a_certs": "Waraqaa Ragaa",
    "as_certs": "Badhaasa kenni",
    "a_ann": "Beeksisa",
    "as_ann": "Oduu ariifachiisaa",
    "a_news": "Oduu",
    "as_news": "Oduu gamtaa",
    "a_events": "Taateewwan",
    "as_events": "Sagantaalee",
    "a_meetings": "Walgahii",
    "as_meetings": "Qaboo yaa'ii",
    "a_edu": "Barnoota",
    "as_edu": "Qabiyyee barnootaa",
    "a_gallery": "Suuraawwan",
    "as_gallery": "Suuraa kaampasii",
    "a_leaders": "Geggeessitoota",
    "as_leaders": "Koree hojii raawwachiiftuu",
    "a_finance": "Maallaqa",
    "as_finance": "Baajataafi gabaasa",
    "a_support": "Deeggarsa",
    "as_support": "Gaaffii barattootaa",
    "a_staff": "Hojjettoota",
    "as_staff": "Eenyummaa hojii",
    "a_audit": "Galmee Gochaa",
    "as_audit": "Seenaa siistamaa",
    "a_payments": "Kaffaltii",
    "as_payments": "Nagahee mirkaneessi",
    "a_sugg": "Sanduuqa Yaadaa",
    "as_sugg": "Yaada dhokataa",
    "a_att": "Hirmaannaa",
    "as_att": "Koodii walgahii",
    "a_bcast": "Ergaa Ariifataa",
    "as_bcast": "Gareewwaniif ergi",
    "a_backup": "Kuusaa (Backup)",
    "as_backup": "JSON buufadhu",
    "elec_status": "Haala Poortaalii Filannoo",
    "elec_on_lbl": "BANAADHA (Barattoonni filuu danda'u)",
    "elec_off_lbl": "CUFAADHA (Barattootarraa dhokfame)",
    "elec_hint": "Guyyaa filannoo banaa godhi; yeroo xumuramu cufi.",
    "elec_turn_off": "Filannoo Cufi (OFF)",
    "elec_turn_on": "Filannoo Bani (ON)",
    "manage_elec": "Filannoo Bulchi",
    "stat_total": "Waliigala",
    "stat_official": "Idilee",
    "stat_pending": "Eeggataa",
    "stat_rejected": "Kufame",
    "stat_reg": "Galmaa'e",
    "chart_campus": "Miseensota Kaampasiin",
    "chart_status": "Haala Miseensummaa",
    "excel_title": "Tarree Miseensotaa Ekseelii Gulaalamu",
    "excel_hint": "Saanduqa kamiyyuu tuquun gulaaliitii Hundaa Olkaa'i cuqaasi.",
    "save_all": "Jijjiirama Hundaa Olkaa'i",
    "quick_add": "Barataa Haaraa Kallattiin Dabali",
    "add_row_btn": "Gara Tarreetti Dabali",
    "apply_btn": "Calaqqisi",
    "save_btn": "Olkaa'i",
    "delete_btn": "Haqi",
    "cancel_btn": "Dhiisi",
    "all_campuses": "Kaampasoota Hundaa",
    "all_status": "Haala Hundaa",
    "sort_order": "Tartiiba: #1, #2, #3 (Galmee)",
    "sort_name": "Tartiiba: Maqaa A-Z",
    "sort_newest": "Tartiiba: Haaraa Dura",
    "sort_campus": "Tartiiba: Kaampasiin",
    "sort_dept": "Tartiiba: Muummeen",
    "sort_year": "Tartiiba: Waggaan",
    "pay_portal_title": "Poortaalii Buusii fi Kaffaltii",
    "pay_settings_title": "Qindaa'ina Herrega Baankii fi Telebirr",
    "pay_save_btn": "Herrega Kaffaltii Olkaa'i",
    "sugg_portal_title": "Sanduuqa Yaada Iccitii Barattootaa",
    "toast_ok": "Hojiin milkaa'inaan xumurameera!",
    "toast_saved": "Milkaa'inaan olkaa'ameera!",
    "toast_rsvp": "Hirmaannaan kee mirkanaa'eera!",
    "toast_voted": "Sagaleen kee galmaa'eera!",
    "theme_bg": "Bifa Fuulaa",
    "roles": {
      "central_admin": "Bulchaa Giddugaleessaa",
      "president": "Pireezidaantii",
      "vice_president": "Itti Aanaa Pireezidaantii",
      "general_secretary": "Barreessaa Waliigalaa",
      "finance_secretary": "Barreessaa Maallaqaa",
      "academic_secretary": "Barreessaa Barnootaa",
      "social_secretary": "Barreessaa Hawaasummaa",
      "communication_secretary": "Barreessaa Quunnamtii",
      "media_secretary": "Barreessaa Miidiyaa",
      "info_secretary": "Barreessaa Odeeffannoo",
      "dev_secretary": "Barreessaa Misoomaa",
      "campus_rep": "Bakka Bu'aa Kaampasii",
      "campus_coordinator": "Qindeessaa Kaampasii",
      "committee_member": "Miseensa Koree",
      "member": "Miseensa"
    },
    "a_idcards": "Istuudiyoo ID Dijitaalaa",
    "as_idcards": "ID Hoggansaa fi Miseensaa",
    "id_admin_only_note": "Kaardii ID dijitaalaa buusuufi maxxansuun Bulchiinsa (Admin) qofaan kennama. Barattoonni ID isaanii asitti ilaaluufi garagalchuu danda'u.",
    "cert_studio_title": "Istuudiyoo Waraqaa Ragaa Filannoo 5 Qabu",
    "id_studio_title": "Istuudiyoo ID Hoggantootaa fi Miseensotaa",
    "tab_leader_id": "ID Hoggantootaa (Halluu fi Bifa Addaa)",
    "tab_member_id": "ID Miseensotaa (Halluu fi Bifa Walfakkaataa)",
    "dl_pdf_1page": "PDF Fuula 1 Landscape Kallattiin Buufadhu",
    "dl_id_pdf": "PDF ID Fuulduraa fi Duubaa Buufadhu",
    "dl_png_hq": "PNG Qulqullina Olaanaa Buufadhu",
    "issue_save_cert": "Olkaa'i & Poortaalii Miseensaatti Ergi",
    "id_view_only": "Ilaalcha Qofa · Adminiin Kennama"
  }
};

const h = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const csvEsc = v => { const s = String(v == null ? '' : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const L = req => (req && req.session && ['en', 'am', 'om'].includes(req.session.lang) ? req.session.lang : 'en');
const tr = (req, k) => (T[L(req)] && T[L(req)][k]) || (T.en[k] || k);
const campusName = (req, cKey) => { const c = CAMPUS[cKey]; if (!c) return cKey; return c[L(req)] || c.n; };

// ---------- MODERN EXECUTIVE UI CSS (v9.0: Aurora Mesh Backgrounds + Best Fonts + Sleek Bento Hub + Top-Left 3-Lang Switcher) ----------
const CSS = `
:root {
  --primary: #4f46e5;
  --primary-2: #7c3aed;
  --accent: #ec4899;
  --gold: #f59e0b;
  --emerald: #059669;
  --sky: #0284c7;
  --text: #0f172a;
  --text-2: #334155;
  --text-muted: #64748b;
  --border: rgba(148, 163, 184, 0.28);
  --glass-border: rgba(255, 255, 255, 0.58);
  --surface: rgba(255, 255, 255, 0.90);
  --surface-solid: #ffffff;
  --surface-soft: rgba(248, 250, 252, 0.88);
  --pink-soft: #fdf2f8;
  --card-dash: rgba(99, 102, 241, 0.30);
  --radius: 26px;
  --shadow: 0 18px 40px -14px rgba(15, 23, 42, 0.22), 0 4px 14px -4px rgba(79, 70, 229, 0.12);
  --shadow-xl: 0 28px 60px -16px rgba(15, 23, 42, 0.34);
  --font-display: 'Outfit', 'Noto Sans Ethiopic', system-ui, sans-serif;
  --font-body: 'Plus Jakarta Sans', 'Noto Sans Ethiopic', system-ui, sans-serif;
}
[data-theme="dark"] {
  --text: #f8fafc;
  --text-2: #cbd5e1;
  --text-muted: #94a3b8;
  --border: rgba(148, 163, 184, 0.22);
  --glass-border: rgba(255, 255, 255, 0.14);
  --surface: rgba(15, 23, 42, 0.84);
  --surface-solid: #1e293b;
  --surface-soft: rgba(30, 41, 59, 0.82);
  --pink-soft: rgba(236, 72, 153, 0.18);
  --card-dash: rgba(129, 140, 248, 0.30);
  --shadow: 0 18px 44px -12px rgba(0, 0, 0, 0.55);
}
* { box-sizing: border-box; margin: 0; padding: 0; }

/* 4 Curated Modern Non-Black Mesh Gradient Backgrounds */
body {
  font-family: var(--font-body);
  background-color: #312e81;
  background-image:
    radial-gradient(at 8% 12%, rgba(56, 189, 248, 0.55) 0px, transparent 52%),
    radial-gradient(at 92% 14%, rgba(236, 72, 153, 0.48) 0px, transparent 50%),
    radial-gradient(at 78% 88%, rgba(16, 185, 129, 0.42) 0px, transparent 52%),
    radial-gradient(at 14% 86%, rgba(245, 158, 11, 0.35) 0px, transparent 48%),
    linear-gradient(145deg, #1e3a8a 0%, #4338ca 42%, #6d28d9 76%, #9d174d 100%);
  background-attachment: fixed;
  color: var(--text);
  line-height: 1.6;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  -webkit-font-smoothing: antialiased;
}
[data-bg="emerald"] body {
  background-color: #064e3b;
  background-image:
    radial-gradient(at 10% 15%, rgba(52, 211, 153, 0.52) 0px, transparent 50%),
    radial-gradient(at 90% 18%, rgba(251, 191, 36, 0.48) 0px, transparent 48%),
    radial-gradient(at 75% 90%, rgba(14, 165, 233, 0.40) 0px, transparent 50%),
    linear-gradient(145deg, #065f46 0%, #0f766e 48%, #1d4ed8 100%);
}
[data-bg="ocean"] body {
  background-color: #0c4a6e;
  background-image:
    radial-gradient(at 15% 15%, rgba(56, 189, 248, 0.62) 0px, transparent 50%),
    radial-gradient(at 88% 22%, rgba(99, 102, 241, 0.55) 0px, transparent 48%),
    radial-gradient(at 60% 90%, rgba(20, 184, 166, 0.46) 0px, transparent 52%),
    linear-gradient(145deg, #0369a1 0%, #1d4ed8 52%, #4338ca 100%);
}
[data-bg="sunset"] body {
  background-color: #581c87;
  background-image:
    radial-gradient(at 12% 16%, rgba(251, 146, 60, 0.56) 0px, transparent 50%),
    radial-gradient(at 88% 18%, rgba(236, 72, 153, 0.58) 0px, transparent 50%),
    radial-gradient(at 50% 92%, rgba(139, 92, 246, 0.52) 0px, transparent 54%),
    linear-gradient(145deg, #6d28d9 0%, #be185d 56%, #ea580c 100%);
}
[data-theme="dark"] body {
  background-image:
    radial-gradient(at 12% 14%, rgba(79, 70, 229, 0.42) 0px, transparent 50%),
    radial-gradient(at 88% 18%, rgba(190, 24, 93, 0.34) 0px, transparent 50%),
    radial-gradient(at 60% 88%, rgba(13, 148, 136, 0.28) 0px, transparent 52%),
    linear-gradient(150deg, #0f172a 0%, #1e1b4b 55%, #172554 100%);
}
body.auth-bg {
  background-image:
    radial-gradient(at 12% 18%, rgba(56, 189, 248, 0.55) 0px, transparent 45%),
    radial-gradient(at 88% 82%, rgba(236, 72, 153, 0.48) 0px, transparent 48%),
    linear-gradient(150deg, #1d4ed8 0%, #4338ca 50%, #6d28d9 100%);
}

h1, h2, h3, h4 { font-family: var(--font-display); letter-spacing: -0.01em; }
a { color: var(--primary); text-decoration: none; transition: all 0.2s ease; }
a:hover { opacity: 0.94; }

/* Sleek Frosted Header with Top-Left 3-Language Switcher */
header {
  background: var(--surface);
  backdrop-filter: blur(22px);
  -webkit-backdrop-filter: blur(22px);
  border-bottom: 1px solid var(--glass-border);
  position: sticky; top: 0; z-index: 120;
  padding: 8px 0 10px;
  box-shadow: 0 10px 30px -10px rgba(15, 23, 42, 0.18);
}
.in { max-width: 1140px; margin: 0 auto; padding: 0 14px; width: 100%; }

/* Top-Left Dedicated 3-Language Bar */
.header-lang-row {
  display: flex; justify-content: space-between; align-items: center;
  gap: 8px; flex-wrap: wrap; padding-bottom: 8px; margin-bottom: 8px;
  border-bottom: 1px solid var(--border);
}
.lang-box {
  display: inline-flex; align-items: center; gap: 4px;
  background: var(--surface-soft); padding: 4px;
  border-radius: 14px; border: 1px solid var(--border);
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.05);
}
.lang-btn {
  padding: 5px 11px; font-size: 11.5px; font-weight: 800;
  border-radius: 10px; color: var(--text-2); letter-spacing: 0.1px;
  white-space: nowrap; transition: all 0.2s ease;
}
.lang-btn:hover { background: rgba(79, 70, 229, 0.10); color: var(--primary); }
.lang-btn.active {
  background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 55%, #ec4899 100%);
  color: #ffffff; box-shadow: 0 4px 12px rgba(79, 70, 229, 0.35);
}

.header-tools { display: flex; align-items: center; gap: 6px; }
.theme-btn {
  height: 33px; min-width: 33px; padding: 0 9px; border-radius: 11px;
  border: 1px solid var(--border); background: var(--surface-solid);
  color: var(--text); cursor: pointer; display: inline-flex;
  align-items: center; justify-content: center; gap: 4px;
  font-size: 14px; font-weight: 700; transition: 0.18s;
}
.theme-btn:hover { transform: translateY(-1px); border-color: var(--primary); }

.header-main { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
.logo-area { display: flex; align-items: center; gap: 11px; }
.logo-icon {
  width: 44px; height: 44px; border-radius: 15px;
  background: linear-gradient(135deg, #f59e0b 0%, #ec4899 48%, #4f46e5 100%);
  padding: 2.5px; display: grid; place-items: center;
  box-shadow: 0 8px 18px rgba(79, 70, 229, 0.28); flex-shrink: 0;
}
.logo-icon-inner { width: 100%; height: 100%; border-radius: 12.5px; background: #fff; display: grid; place-items: center; font-size: 20px; }
.logo-text h1 { font-size: 14.5px; font-weight: 850; color: var(--text); line-height: 1.2; }
.logo-text p { font-size: 11px; color: var(--text-muted); font-weight: 650; margin-top: 1px; }

.ext-nav { display: flex; gap: 6px; align-items: center; }
.ext-btn {
  padding: 7px 14px; font-size: 12px; font-weight: 750; border-radius: 12px;
  background: var(--surface-solid); color: var(--text); border: 1px solid var(--border);
}
.ext-btn.login-btn {
  background: linear-gradient(135deg, #4f46e5 0%, #ec4899 100%);
  color: #fff; border: none; box-shadow: 0 6px 16px rgba(79, 70, 229, 0.28);
}

/* Modern Frosted Glass Executive Card */
.glass-card, .card {
  background: var(--surface);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  border-radius: var(--radius);
  padding: 22px 18px;
  margin: 14px 0;
  box-shadow: var(--shadow);
  border: 1.5px solid var(--glass-border);
}

/* Highlight Top Banner */
.top-pill-banner {
  display: flex; align-items: center; justify-content: center; gap: 10px;
  background: linear-gradient(120deg, rgba(79,70,229,0.95) 0%, rgba(124,58,237,0.95) 55%, rgba(236,72,153,0.95) 100%);
  color: #ffffff; text-align: center; font-weight: 800; font-size: 14px;
  padding: 14px 20px; border-radius: 20px; margin: 4px 0 16px;
  border: 1.5px solid rgba(255, 255, 255, 0.45);
  box-shadow: 0 14px 30px -8px rgba(79, 70, 229, 0.45);
}
.top-pill-banner.emergency {
  background: linear-gradient(120deg, #dc2626 0%, #ef4444 50%, #f97316 100%);
  animation: pulseGlow 2s infinite;
}
@keyframes pulseGlow { 0%,100% { box-shadow: 0 0 0 0 rgba(239,68,68,0.55); } 50% { box-shadow: 0 0 0 10px rgba(239,68,68,0); } }

/* Personal Welcome Hero Banner */
.welcome-hero {
  background: linear-gradient(130deg, #1e3a8a 0%, #4f46e5 48%, #9333ea 100%);
  color: #ffffff; border-radius: 28px; padding: 22px 20px;
  margin-bottom: 16px; display: flex; align-items: center; gap: 16px;
  flex-wrap: wrap; border: 1.5px solid rgba(255, 255, 255, 0.35);
  box-shadow: 0 20px 40px -12px rgba(30, 58, 138, 0.48);
  position: relative; overflow: hidden;
}
.welcome-hero::after {
  content: ''; position: absolute; right: -40px; top: -40px; width: 160px; height: 160px;
  border-radius: 50%; background: radial-gradient(circle, rgba(255,255,255,0.22) 0%, transparent 70%);
  pointer-events: none;
}
.welcome-avatar {
  width: 68px; height: 68px; border-radius: 22px; object-fit: cover;
  border: 3px solid rgba(254, 240, 138, 0.9); background: #fff; flex-shrink: 0;
  box-shadow: 0 10px 22px rgba(0, 0, 0, 0.22);
}
.welcome-info h2 { font-size: 1.32rem; font-weight: 850; line-height: 1.25; }
.welcome-info p { font-size: 12.5px; opacity: 0.92; margin-top: 3px; }
.welcome-pills { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
.w-pill { background: rgba(255, 255, 255, 0.18); backdrop-filter: blur(8px); padding: 4px 11px; border-radius: 999px; font-size: 11px; font-weight: 700; color: #fff; border: 1px solid rgba(255,255,255,0.25); }

/* Executive Hub Section Headers & Category Labels */
.hub-header {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  font-size: 1.12rem; font-weight: 850; color: var(--text);
  padding-bottom: 12px; margin-bottom: 14px;
  border-bottom: 1.5px solid var(--border);
}
.hub-cat-title {
  display: flex; align-items: center; gap: 8px;
  font-size: 11.5px; font-weight: 850; text-transform: uppercase; letter-spacing: 0.9px;
  color: var(--primary); margin: 18px 0 10px;
}
.hub-cat-title::after {
  content: ''; flex: 1; height: 1px; background: var(--border);
}
.hub-cat-title:first-of-type { margin-top: 4px; }

/* Modern Executive Squircle Bento Tiles */
.hub-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 13px;
}
.hub-tile {
  position: relative; border-radius: 24px; padding: 18px 14px 16px;
  text-align: left; color: #ffffff;
  display: flex; flex-direction: column; align-items: flex-start; justify-content: space-between;
  gap: 10px; min-height: 132px; overflow: hidden;
  border: 1.5px solid rgba(255, 255, 255, 0.36);
  transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.22s ease;
}
.hub-tile::before {
  content: ''; position: absolute; inset: 0;
  background: linear-gradient(180deg, rgba(255,255,255,0.22) 0%, rgba(255,255,255,0) 58%);
  pointer-events: none;
}
.hub-tile::after {
  content: '↗'; position: absolute; top: 14px; right: 15px;
  font-size: 13px; font-weight: 800; opacity: 0.72;
  transition: transform 0.2s ease, opacity 0.2s ease;
}
.hub-tile:hover { transform: translateY(-4px) scale(1.01); color: #ffffff; }
.hub-tile:hover::after { transform: translate(2px, -2px); opacity: 1; }
.hub-tile:active { transform: translateY(0px) scale(0.985); }

.hub-ico-circle {
  width: 46px; height: 46px; border-radius: 16px;
  background: rgba(255, 255, 255, 0.94);
  display: grid; place-items: center; font-size: 22px;
  box-shadow: 0 8px 18px rgba(15, 23, 42, 0.16);
  position: relative; z-index: 1;
}
.hub-tile-text { position: relative; z-index: 1; width: 100%; }
.hub-tile .t-main { font-family: var(--font-display); font-size: 14.5px; font-weight: 800; line-height: 1.2; text-shadow: 0 1px 2px rgba(0,0,0,0.14); }
.hub-tile .t-sub { font-size: 11px; font-weight: 600; opacity: 0.90; line-height: 1.25; margin-top: 3px; }
.notif-badge {
  position: absolute; top: 10px; right: 10px; z-index: 3;
  background: #ef4444; color: #fff; font-size: 11px; font-weight: 850;
  min-width: 23px; height: 23px; border-radius: 999px; padding: 0 6px;
  display: grid; place-items: center; border: 2px solid #fff;
  box-shadow: 0 4px 10px rgba(239, 68, 68, 0.5);
}

/* Refined Luxury Gradient Palettes for Tiles */
.hub-tile.purple { background: linear-gradient(145deg, #6366f1 0%, #7c3aed 55%, #5b21b6 100%); box-shadow: 0 12px 24px -8px rgba(109, 40, 217, 0.48); }
.hub-tile.sky    { background: linear-gradient(145deg, #0ea5e9 0%, #0284c7 55%, #0369a1 100%); box-shadow: 0 12px 24px -8px rgba(2, 132, 199, 0.45); }
.hub-tile.orange { background: linear-gradient(145deg, #fb923c 0%, #ea580c 58%, #c2410c 100%); box-shadow: 0 12px 24px -8px rgba(234, 88, 12, 0.45); }
.hub-tile.pink   { background: linear-gradient(145deg, #f472b6 0%, #db2777 58%, #9d174d 100%); box-shadow: 0 12px 24px -8px rgba(219, 39, 119, 0.45); }
.hub-tile.green  { background: linear-gradient(145deg, #10b981 0%, #059669 58%, #047857 100%); box-shadow: 0 12px 24px -8px rgba(5, 150, 105, 0.45); }
.hub-tile.blue   { background: linear-gradient(145deg, #3b82f6 0%, #2563eb 58%, #1d4ed8 100%); box-shadow: 0 12px 24px -8px rgba(37, 99, 235, 0.45); }
.hub-tile.teal   { background: linear-gradient(145deg, #14b8a6 0%, #0d9488 58%, #0f766e 100%); box-shadow: 0 12px 24px -8px rgba(13, 148, 136, 0.45); }
.hub-tile.yellow { background: linear-gradient(145deg, #f59e0b 0%, #d97706 58%, #b45309 100%); box-shadow: 0 12px 24px -8px rgba(217, 119, 6, 0.45); }
.hub-tile.indigo { background: linear-gradient(145deg, #818cf8 0%, #4f46e5 58%, #3730a3 100%); box-shadow: 0 12px 24px -8px rgba(79, 70, 229, 0.45); }
.hub-tile.red    { background: linear-gradient(145deg, #f87171 0%, #dc2626 58%, #991b1b 100%); box-shadow: 0 12px 24px -8px rgba(220, 38, 38, 0.45); }
.hub-tile.gray   { background: linear-gradient(145deg, #64748b 0%, #475569 58%, #334155 100%); box-shadow: 0 12px 24px -8px rgba(51, 65, 85, 0.45); }

/* 3D Flip Digital ID Card */
.flip-wrap { perspective: 1100px; max-width: 430px; margin: 14px auto; cursor: pointer; }
.flip-inner { position: relative; width: 100%; min-height: 248px; transition: transform 0.65s cubic-bezier(0.4, 0.2, 0.2, 1); transform-style: preserve-3d; }
.flip-wrap.flipped .flip-inner { transform: rotateY(180deg); }
.flip-face { position: relative; width: 100%; backface-visibility: hidden; -webkit-backface-visibility: hidden; border-radius: 22px; background: #ffffff; color: #1e293b; box-shadow: var(--shadow-xl); overflow: hidden; border: 2px solid rgba(99, 102, 241, 0.35); }
.flip-back { position: absolute; top: 0; left: 0; height: 100%; transform: rotateY(180deg); display: flex; flex-direction: column; justify-content: space-between; background: linear-gradient(150deg, #ffffff 0%, #eef2ff 55%, #fdf2f8 100%); }
.id-hd { background: linear-gradient(120deg, #1e3a8a 0%, #4f46e5 55%, #ec4899 100%); color: #fff; padding: 13px 16px; font-weight: 800; font-size: 12.5px; display: flex; justify-content: space-between; align-items: center; }
.id-bd { display: flex; gap: 14px; padding: 16px; align-items: center; position: relative; }
.id-bd img { width: 88px; height: 110px; border-radius: 14px; object-fit: cover; border: 2.5px solid #818cf8; }
.id-seal { position: absolute; right: 12px; bottom: 6px; opacity: 0.22; pointer-events: none; }

/* Next Event Highlight Card */
.event-highlight {
  background: linear-gradient(135deg, rgba(255,247,237,0.95) 0%, rgba(253,242,248,0.95) 100%);
  border: 1.5px solid rgba(251, 146, 60, 0.45); border-radius: 20px; padding: 16px;
  margin-top: 16px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px;
}
[data-theme="dark"] .event-highlight { background: rgba(234, 88, 12, 0.16); }

/* Floating Modern Glass Bottom Dock */
.floating-nav-wrap {
  position: fixed; bottom: 12px; left: 0; right: 0; z-index: 999;
  display: flex; justify-content: center; pointer-events: none; padding: 0 12px;
}
.floating-nav {
  pointer-events: auto; width: 100%; max-width: 530px;
  background: rgba(15, 23, 42, 0.88);
  backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
  border-radius: 24px; padding: 6px 8px;
  display: flex; justify-content: space-around; align-items: center;
  box-shadow: 0 18px 36px rgba(15, 23, 42, 0.45);
  border: 1px solid rgba(255, 255, 255, 0.16);
}
.floating-nav a {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 2px; color: #cbd5e1; font-size: 10.5px; font-weight: 750;
  padding: 6px 11px; border-radius: 16px; transition: 0.2s; min-width: 56px;
}
.floating-nav a .ico { font-size: 17px; line-height: 1; }
.floating-nav a.active {
  background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 55%, #ec4899 100%);
  color: #ffffff; box-shadow: 0 6px 16px rgba(124, 58, 237, 0.55);
}

/* ALLS Login Card Styles */
.alls-login-wrap { min-height: 92vh; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 14px 4px; gap: 12px; }
.login-top-lang {
  width: 100%; max-width: 440px; display: flex; justify-content: space-between; align-items: center;
}
.alls-card { width: 100%; max-width: 440px; background: var(--surface); backdrop-filter: blur(22px); border: 1.5px solid var(--glass-border); border-radius: 30px; padding: 28px 24px 26px; box-shadow: var(--shadow-xl); position: relative; overflow: hidden; }
.alls-top-bar { position: absolute; top: 0; left: 50%; transform: translateX(-50%); width: 120px; height: 5px; border-radius: 0 0 8px 8px; background: linear-gradient(90deg, #38bdf8, #818cf8, #ec4899); }
.alls-logo-ring { width: 84px; height: 84px; margin: 4px auto 14px; border-radius: 26px; background: linear-gradient(135deg, #f59e0b 0%, #ec4899 50%, #4f46e5 100%); padding: 3.5px; box-shadow: 0 12px 28px rgba(79, 70, 229, 0.28); }
.alls-logo-core { width: 100%; height: 100%; border-radius: 22.5px; background: #ffffff; display: grid; place-items: center; font-size: 38px; }
.alls-title { text-align: center; font-size: 1.24rem; font-weight: 850; color: var(--text); line-height: 1.3; }
.alls-pill { display: inline-flex; align-items: center; gap: 6px; background: rgba(79, 70, 229, 0.10); color: var(--primary); border: 1px solid rgba(79, 70, 229, 0.28); border-radius: 9999px; padding: 5px 16px; font-size: 12px; font-weight: 800; margin: 10px auto 18px; }
.alls-label { display: block; font-size: 11px; font-weight: 800; letter-spacing: 0.7px; color: var(--text-muted); text-transform: uppercase; margin: 14px 0 7px; }
.alls-role-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 14px; }
.alls-role-card { position: relative; background: var(--surface-soft); border: 1.5px solid var(--border); border-radius: 18px; padding: 15px 10px; text-align: center; cursor: pointer; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 5px; min-height: 78px; transition: 0.18s; }
.alls-role-card .r-ico { font-size: 22px; }
.alls-role-card .r-txt { font-size: 13px; font-weight: 750; color: var(--text); }
.alls-role-card .r-check { display: none; position: absolute; top: 8px; right: 8px; width: 21px; height: 21px; border-radius: 50%; background: linear-gradient(135deg, #4f46e5, #ec4899); color: white; font-size: 11px; font-weight: 800; place-items: center; }
.alls-role-card.active { background: linear-gradient(180deg, rgba(79,70,229,0.10) 0%, rgba(236,72,153,0.10) 100%); border: 2px solid var(--primary); box-shadow: 0 8px 20px -6px rgba(79, 70, 229, 0.35); }
.alls-role-card.active .r-check { display: grid; }
.input-ico-wrap { position: relative; }
.input-ico-wrap .ico { position: absolute; left: 14px; top: 50%; transform: translateY(-50%); font-size: 16px; pointer-events: none; }
.input-ico-wrap input { padding-left: 42px; height: 48px; border-radius: 14px; border: 1.5px solid var(--border); background: var(--surface-solid); font-size: 14.5px; width: 100%; color: var(--text); }
.btn-alls-primary { width: 100%; border: none; border-radius: 15px; padding: 14px; background: linear-gradient(135deg, #2563eb 0%, #4f46e5 52%, #7c3aed 100%); color: #fff; font-size: 15px; font-weight: 800; cursor: pointer; box-shadow: 0 10px 22px -6px rgba(79, 70, 229, 0.55); margin-top: 18px; }
.btn-alls-green { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; border: none; border-radius: 15px; padding: 13px; background: linear-gradient(135deg, #10b981 0%, #059669 100%); color: #fff; font-size: 14px; font-weight: 800; cursor: pointer; box-shadow: 0 10px 22px -6px rgba(5, 150, 105, 0.48); margin-top: 12px; }
.btn-alls-forgot { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; border: 1.5px solid var(--border); border-radius: 14px; padding: 11px; background: var(--surface-soft); color: var(--primary); font-size: 13.5px; font-weight: 750; margin-top: 11px; }

/* Standard Form Controls & Modern Buttons */
label { display: block; font-weight: 700; font-size: 12px; margin: 11px 0 5px; color: var(--text-2); }
input, select, textarea { width: 100%; padding: 11px 14px; background: var(--surface-solid); border: 1.5px solid var(--border); border-radius: 14px; font: inherit; color: var(--text); font-size: 14px; transition: 0.18s; }
input:focus, select:focus, textarea:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3.5px rgba(79, 70, 229, 0.16); }
textarea { resize: vertical; min-height: 82px; }

.btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 52%, #ec4899 100%); color: #fff; border: 0; border-radius: 14px; padding: 10px 19px; font-weight: 750; cursor: pointer; font-size: 13.5px; box-shadow: 0 8px 18px -6px rgba(79, 70, 229, 0.5); transition: 0.18s; }
.btn:hover { transform: translateY(-2px); color: #fff; }
.btn.secondary { background: var(--surface-solid); border: 1.5px solid var(--border); color: var(--text); box-shadow: 0 4px 10px rgba(15, 23, 42, 0.06); }
.btn.danger { background: linear-gradient(135deg, #ef4444, #dc2626); box-shadow: 0 8px 18px -6px rgba(220, 38, 38, 0.45); }
.btn.g, .btn.excel { background: linear-gradient(135deg, #10b981, #059669); box-shadow: 0 8px 18px -6px rgba(5, 150, 105, 0.45); }
.btn.edit-btn { background: linear-gradient(135deg, #3b82f6, #4f46e5); box-shadow: 0 6px 14px -4px rgba(59, 130, 246, 0.45); }

.search-bar { display: flex; gap: 8px; margin-bottom: 14px; background: var(--surface); padding: 6px 8px; border-radius: 18px; border: 1.5px solid var(--glass-border); box-shadow: var(--shadow); }
.search-bar input { border: none; background: transparent; padding: 7px 12px; }
.search-bar input:focus { box-shadow: none; }

table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13px; }
th, td { padding: 10px 12px; border-bottom: 1px solid var(--border); text-align: left; }
th { background: var(--surface-soft); font-weight: 800; color: var(--primary); font-size: 11px; text-transform: uppercase; }
.tw { overflow-x: auto; background: var(--surface-solid); border-radius: 16px; border: 1px solid var(--border); }

.badge { display: inline-flex; align-items: center; padding: 3px 10px; border-radius: 9999px; font-size: 11px; font-weight: 800; }
.badge.official { background: #d1fae5; color: #047857; }
.badge.pending { background: #fef3c7; color: #b45309; }
.badge.rejected { background: #fee2e2; color: #b91c1c; }
.badge.registered { background: #dbeafe; color: #1d4ed8; }
.badge.alert { background: #fee2e2; color: #dc2626; border: 1px solid #fca5a5; }
.err { background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; padding: 11px 14px; border-radius: 14px; margin: 10px 0; font-size: 13px; font-weight: 700; }
.msgok { background: #ecfdf5; border: 1px solid #a7f3d0; color: #047857; padding: 11px 14px; border-radius: 14px; margin: 10px 0; font-size: 13px; font-weight: 700; }

.cert-box { max-width: 720px; margin: 18px auto; background: linear-gradient(135deg, #fffbeb 0%, #ffffff 50%, #fdf2f8 100%); color: #1e293b; border: 10px double #d97706; border-radius: 18px; padding: 34px 28px; text-align: center; box-shadow: var(--shadow-xl); }
.cert-box h2 { font-size: 1.65rem; color: #4f46e5; text-transform: uppercase; margin: 10px 0 4px; }
.cert-name { font-size: 1.8rem; font-weight: 850; color: #b45309; margin: 12px 0; border-bottom: 2px solid #fcd34d; display: inline-block; padding: 0 22px 4px; }

.poll-bar-bg { background: var(--surface-soft); border: 1px solid var(--border); border-radius: 999px; height: 11px; overflow: hidden; margin-top: 5px; }
.poll-bar-fill { background: linear-gradient(90deg, #4f46e5, #ec4899); height: 100%; border-radius: 999px; }

.stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 12px; margin-bottom: 14px; }
.stat-card { background: var(--surface); border: 1.5px solid var(--glass-border); border-radius: 22px; padding: 18px 12px; text-align: center; box-shadow: var(--shadow); }
.stat-card .num { font-family: var(--font-display); font-size: 2rem; font-weight: 900; line-height: 1.1; margin-bottom: 4px; }
.stat-card .label { font-size: 11px; font-weight: 800; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.4px; }
.stat-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 10px; margin-bottom: 14px; }
.stat-chip { background: var(--surface-solid); border-radius: 16px; padding: 12px 10px; text-align: center; border: 1px solid var(--border); }
.stat-chip b { display: block; font-family: var(--font-display); font-size: 1.3rem; font-weight: 850; color: var(--primary); }
.stat-chip span { font-size: 11px; color: var(--text-muted); font-weight: 700; }
.form-section { background: var(--surface-soft); border: 1px solid var(--border); border-radius: 18px; padding: 16px 15px 13px; margin: 12px 0; }
.form-section h4 { font-size: 13.5px; font-weight: 800; color: var(--primary); margin: 0 0 8px; }

.toast { position: fixed; top: 18px; right: 18px; z-index: 9999; background: linear-gradient(135deg, #10b981, #059669); color: white; padding: 12px 18px; border-radius: 14px; font-weight: 750; font-size: 13.5px; box-shadow: 0 12px 28px rgba(0, 0, 0, 0.25); animation: slideIn 0.3s ease, fadeOut 0.4s ease 3s forwards; }
@keyframes slideIn { from { transform: translateX(120%); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
@keyframes fadeOut { to { transform: translateY(-20px); opacity: 0; pointer-events: none; } }

main { flex: 1; display: flex; flex-direction: column; }
footer { text-align: center; padding: 18px 16px 92px; color: rgba(255, 255, 255, 0.90); font-size: 12px; margin-top: auto; }
footer a { color: #fef08a; font-weight: 750; }

/* Excel-Style Inline Editable Student Sheet */
.excel-toolbar {
  display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;
  background: linear-gradient(120deg, #065f46 0%, #059669 60%, #0d9488 100%);
  color: #fff; padding: 15px 16px; border-radius: 20px 20px 0 0;
}
.excel-toolbar h3 { font-size: 1.05rem; font-weight: 850; margin: 0; color: #fff; }
.excel-wrap { overflow-x: auto; overflow-y: auto; max-height: 70vh; background: #ffffff; border: 2px solid #059669; border-top: none; border-radius: 0 0 20px 20px; }
[data-theme="dark"] .excel-wrap { background: #0f172a; border-color: #10b981; }
.excel-table { width: max-content; min-width: 100%; border-collapse: collapse; font-size: 12.5px; }
.excel-table th { position: sticky; top: 0; z-index: 5; background: #d1fae5; color: #065f46; font-weight: 800; font-size: 11px; text-transform: uppercase; letter-spacing: 0.4px; padding: 9px 8px; border: 1px solid #6ee7b7; white-space: nowrap; text-align: left; }
[data-theme="dark"] .excel-table th { background: #064e3b; color: #d1fae5; border-color: #065f46; }
.excel-table td { padding: 0; border: 1px solid #cbd5e1; background: #ffffff; vertical-align: middle; }
[data-theme="dark"] .excel-table td { background: #1e293b; border-color: #334155; }
.excel-table tr:nth-child(even) td { background: #f8fafc; }
[data-theme="dark"] .excel-table tr:nth-child(even) td { background: #172033; }
.excel-table td.row-num, .excel-table th.row-num { position: sticky; left: 0; z-index: 4; text-align: center; background: #f1f5f9 !important; color: #334155; font-weight: 800; min-width: 38px; padding: 6px; border-right: 2px solid #94a3b8; }
.excel-table th.row-num { z-index: 7; background: #a7f3d0 !important; color: #065f46; }
[data-theme="dark"] .excel-table td.row-num { background: #0f172a !important; color: #cbd5e1; }
.excel-cell { width: 100%; min-width: 90px; border: none !important; border-radius: 0 !important; background: transparent !important; padding: 8px !important; font-size: 12.5px !important; color: var(--text) !important; box-shadow: none !important; }
.excel-cell:focus { background: #ecfdf5 !important; outline: 2px solid #10b981 !important; outline-offset: -2px; }
[data-theme="dark"] .excel-cell:focus { background: #064e3b !important; }
.excel-row-dirty td { background: #fef9c3 !important; }
[data-theme="dark"] .excel-row-dirty td { background: rgba(234, 179, 8, 0.22) !important; }
.excel-readonly { padding: 7px 9px; font-weight: 800; color: var(--primary); white-space: nowrap; font-size: 12px; }


/* ===== IMAGE-B STYLE LUXURY HORIZONTAL DIGITAL ID CARD ===== */
.id-stage-wrap {
  width: 100%; overflow-x: auto; padding: 8px 0;
  display: flex; flex-direction: column; align-items: center; gap: 18px;
}
.vip-flip-wrap {
  perspective: 1400px; width: 100%; max-width: 540px; margin: 10px auto; cursor: pointer;
}
.vip-flip-inner {
  position: relative; width: 100%; aspect-ratio: 540 / 340;
  transition: transform 0.7s cubic-bezier(0.4, 0.2, 0.2, 1);
  transform-style: preserve-3d;
}
.vip-flip-wrap.flipped .vip-flip-inner { transform: rotateY(180deg); }
.vip-flip-face {
  position: absolute; inset: 0; backface-visibility: hidden; -webkit-backface-visibility: hidden;
}
.vip-flip-back { transform: rotateY(180deg); }

.vip-card {
  width: 540px; height: 340px; border-radius: 16px; position: relative; overflow: hidden;
  color: #ffffff; font-family: 'Plus Jakarta Sans', 'Outfit', 'Noto Sans Ethiopic', sans-serif;
  text-align: left;
  box-shadow: 0 22px 46px -14px rgba(15, 23, 42, 0.55);
  border: 2.5px solid #d4af37;
  user-select: none; -webkit-user-select: none;
}
.vip-card-inner-frame {
  position: absolute; inset: 7px; border: 1.5px solid rgba(251, 191, 36, 0.58);
  border-radius: 11px; pointer-events: none; z-index: 2;
}
.vip-card-watermark {
  position: absolute; right: 90px; bottom: -25px; width: 210px; height: 210px;
  border-radius: 50%; border: 14px solid rgba(255, 255, 255, 0.045);
  pointer-events: none; z-index: 1;
}
/* Leader Distinct Themes (5 Prestigious Styles) */
.vip-card.style-crimson_gold { background: linear-gradient(135deg, #691916 0%, #8b261d 42%, #4a0e0e 100%); border-color: #f59e0b; }
.vip-card.style-imperial_purple { background: linear-gradient(135deg, #2e1065 0%, #5b21b6 48%, #1e1b4b 100%); border-color: #fbbf24; }
.vip-card.style-emerald_gold { background: linear-gradient(135deg, #064e3b 0%, #047857 48%, #022c22 100%); border-color: #fcd34d; }
.vip-card.style-sapphire_silver { background: linear-gradient(135deg, #0f172a 0%, #1e3a8a 48%, #0c4a6e 100%); border-color: #93c5fd; }
.vip-card.style-bronze_amber { background: linear-gradient(135deg, #451a03 0%, #92400e 48%, #290e02 100%); border-color: #fbbf24; }
/* Uniform Regular Member Theme (Identical for ALL regular members!) */
.vip-card.style-member_uniform { background: linear-gradient(135deg, #0b2545 0%, #134074 48%, #0d6e6e 100%); border-color: #38bdf8; }

.vip-hd {
  position: relative; z-index: 3; display: flex; align-items: center; justify-content: space-between;
  padding: 13px 18px 8px; border-bottom: 1px solid rgba(251, 191, 36, 0.32);
}
.vip-hd-left { display: flex; align-items: center; gap: 11px; }
.vip-crest {
  width: 46px; height: 46px; border-radius: 50%; background: #fff;
  border: 2.5px solid #fbbf24; display: grid; place-items: center;
  font-size: 24px; overflow: hidden; flex-shrink: 0;
  box-shadow: 0 4px 10px rgba(0,0,0,0.3);
}
.vip-crest img { width: 100%; height: 100%; object-fit: cover; }
.vip-org-main { font-family: 'Georgia', 'Outfit', serif; font-size: 16.5px; font-weight: 900; letter-spacing: 0.7px; color: #fef3c7; line-height: 1.1; }
.vip-org-sub { font-size: 9.5px; font-weight: 800; letter-spacing: 1px; color: #fde68a; margin-top: 2px; text-transform: uppercase; }
.vip-org-tiny { font-size: 7.5px; font-weight: 700; letter-spacing: 1.2px; opacity: 0.85; text-transform: uppercase; }
.vip-corner-logo {
  width: 42px; height: 42px; border-radius: 8px; background: #ffffff;
  color: #0f172a; display: flex; flex-direction: column; align-items: center; justify-content: center;
  font-weight: 900; font-size: 9px; border: 1.5px solid #fbbf24; flex-shrink: 0;
  box-shadow: 0 4px 10px rgba(0,0,0,0.25);
}

.vip-body {
  position: relative; z-index: 3; display: flex; gap: 14px; padding: 11px 18px 10px; align-items: stretch;
}
.vip-photo-col { width: 114px; flex-shrink: 0; display: flex; flex-direction: column; align-items: center; }
.vip-crown { font-size: 17px; line-height: 1; margin-bottom: -5px; z-index: 4; filter: drop-shadow(0 2px 3px rgba(0,0,0,0.4)); }
.vip-photo-frame {
  width: 106px; height: 124px; border-radius: 10px; overflow: hidden;
  border: 2.5px solid #fbbf24; background: #e2e8f0;
  box-shadow: 0 8px 18px rgba(0,0,0,0.35);
}
.vip-photo-frame img { width: 100%; height: 100%; object-fit: cover; display: block; }
.vip-verified-pill {
  margin-top: -9px; z-index: 4; background: linear-gradient(90deg, #d97706, #fbbf24, #d97706);
  color: #290e02; font-size: 7.5px; font-weight: 900; padding: 3px 9px;
  border-radius: 999px; letter-spacing: 0.5px; text-transform: uppercase;
  box-shadow: 0 3px 8px rgba(0,0,0,0.35); white-space: nowrap;
}
.vip-valid-box {
  margin-top: 7px; width: 100%; background: rgba(0, 0, 0, 0.28);
  border: 1px solid rgba(251, 191, 36, 0.35); border-radius: 7px;
  padding: 5px 6px; font-size: 7.8px; line-height: 1.45; color: #fef3c7; text-align: left;
}

.vip-info-col { flex: 1; display: flex; flex-direction: column; justify-content: space-between; min-width: 0; }
.vip-role-ribbon {
  background: linear-gradient(90deg, #b45309 0%, #f59e0b 45%, #fde68a 75%, #d97706 100%);
  color: #1f0a05; font-family: 'Outfit', sans-serif; font-weight: 900; font-size: 11px;
  letter-spacing: 0.9px; text-align: center; padding: 5px 12px; text-transform: uppercase;
  clip-path: polygon(8px 0%, calc(100% - 8px) 0%, 100% 50%, calc(100% - 8px) 100%, 8px 100%, 0% 50%);
  box-shadow: 0 4px 10px rgba(0,0,0,0.25);
}
.vip-card.style-member_uniform .vip-role-ribbon {
  background: linear-gradient(90deg, #0284c7 0%, #38bdf8 50%, #7dd3fc 78%, #0ea5e9 100%);
  color: #082f49;
}
.vip-lbl { font-size: 7.5px; font-weight: 800; letter-spacing: 0.9px; color: #fcd34d; text-transform: uppercase; margin-top: 6px; }
.vip-name { font-family: 'Georgia', 'Outfit', serif; font-size: 16.5px; font-weight: 900; color: #ffffff; letter-spacing: 0.35px; line-height: 1.18; text-transform: uppercase; text-shadow: 0 2px 6px rgba(0,0,0,0.3); word-break: break-word; }
.vip-row2 { display: flex; gap: 16px; border-top: 1px solid rgba(251, 191, 36, 0.25); padding-top: 5px; margin-top: 4px; }
.vip-val { font-size: 11px; font-weight: 800; color: #ffffff; }
.vip-box {
  background: rgba(0, 0, 0, 0.24); border: 1px solid rgba(251, 191, 36, 0.35);
  border-radius: 7px; padding: 5px 9px; margin-top: 6px;
}
.vip-box-lbl { font-size: 7px; font-weight: 800; letter-spacing: 0.8px; color: #fcd34d; text-transform: uppercase; }
.vip-box-val { font-size: 11px; font-weight: 850; color: #ffffff; letter-spacing: 0.4px; }

.vip-right-col { width: 82px; flex-shrink: 0; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 10px; }
.vip-medal {
  width: 44px; height: 44px; border-radius: 50%;
  background: radial-gradient(circle at 35% 35%, #fef08a, #d97706 65%, #78350f);
  border: 2px solid #fef3c7; color: #290e02; display: flex; flex-direction: column;
  align-items: center; justify-content: center; font-weight: 900; font-size: 9px; line-height: 1;
  box-shadow: 0 5px 14px rgba(0,0,0,0.4);
}
.vip-qr-box {
  background: #ffffff; padding: 5px 5px 3px; border-radius: 8px; border: 1.5px solid #fbbf24;
  text-align: center; box-shadow: 0 5px 12px rgba(0,0,0,0.3);
}
.vip-qr-box span { display: block; font-size: 6.5px; font-weight: 900; color: #0f172a; margin-top: 2px; letter-spacing: 0.4px; }

/* Back Side Specifics (Strict Containment — Zero Barcode Overflow!) */
.vip-back-body { position: relative; z-index: 3; display: flex; gap: 14px; padding: 12px 18px 8px; align-items: flex-start; text-align: left; }
.vip-barcode-card {
  width: 214px; min-height: 126px; flex-shrink: 0; background: #ffffff; color: #0f172a;
  border-radius: 10px; padding: 10px 10px 9px; text-align: center; overflow: hidden;
  border: 1.5px solid #fbbf24; display: flex; flex-direction: column; justify-content: center; align-items: center;
  box-shadow: 0 6px 14px rgba(0,0,0,0.22);
}
.vip-barcode-card svg {
  width: 100% !important; max-width: 192px !important; height: 52px !important; display: block; overflow: hidden;
}
.vip-terms-col { flex: 1; font-size: 8.8px; line-height: 1.45; color: #fef3c7; text-align: left; min-width: 0; }
.vip-terms-col h5 { font-size: 10px; font-weight: 900; color: #fde68a; letter-spacing: 0.8px; margin-bottom: 5px; text-align: left; }
.vip-terms-col ul { padding-left: 14px; margin: 0; text-align: left; list-style-position: outside; }
.vip-terms-col li { margin-bottom: 3.5px; text-align: left; }
.vip-back-footer {
  position: absolute; left: 18px; right: 18px; bottom: 28px; z-index: 3;
  display: flex; align-items: flex-end; justify-content: space-between; gap: 14px;
}
.vip-sig { width: 155px; border-top: 1px solid rgba(251, 191, 36, 0.7); padding-top: 3px; font-size: 8px; color: #fde68a; font-weight: 700; }
.vip-gold-bar {
  position: absolute; left: 14px; right: 14px; bottom: 8px; z-index: 3;
  background: linear-gradient(90deg, #b45309, #fbbf24, #d97706);
  color: #1f0a05; font-size: 8px; font-weight: 900; text-align: center;
  padding: 3px 10px; border-radius: 4px; letter-spacing: 0.7px;
}

/* Responsive mobile scaler for 540px ID card (100% Centered, Zero Cropping!) */
.vip-responsive-outer { width: 100%; position: relative; overflow: hidden; }
.vip-responsive-scale { position: absolute; top: 0; left: 0; width: 540px; transform-origin: top left; }

/* ===== IMAGE-A STYLE 5-OPTION EDITABLE CERTIFICATE STUDIO ===== */
.studio-panel {
  background: linear-gradient(160deg, #1e293b 0%, #0f172a 100%);
  color: #f8fafc; border-radius: 26px; padding: 20px 18px; margin-bottom: 18px;
  border: 1.5px solid rgba(251, 191, 36, 0.32); box-shadow: 0 22px 46px -12px rgba(15, 23, 42, 0.45);
}
.studio-panel label { color: #cbd5e1; }
.studio-pills { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
.style-pill {
  padding: 8px 15px; border-radius: 999px; font-size: 12.5px; font-weight: 800;
  background: rgba(255, 255, 255, 0.09); color: #e2e8f0; border: 1.5px solid rgba(255, 255, 255, 0.16);
  cursor: pointer; transition: 0.18s;
}
.style-pill.active {
  background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
  color: #0f172a; border-color: #fef08a; box-shadow: 0 6px 16px rgba(245, 158, 11, 0.4);
}
.studio-input-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; margin-bottom: 12px; }
.studio-panel input[type="text"], .studio-panel input[type="date"], .studio-panel select, .studio-panel textarea {
  background: #ffffff; color: #0f172a; border-radius: 14px; border: 1.5px solid #cbd5e1; padding: 10px 14px; font-weight: 600;
}
.studio-toggles {
  display: flex; flex-wrap: wrap; gap: 14px; align-items: center;
  background: rgba(255, 255, 255, 0.06); padding: 12px 14px; border-radius: 16px;
  border: 1px solid rgba(255, 255, 255, 0.12); margin-bottom: 14px;
}
.studio-toggles label { display: inline-flex; align-items: center; gap: 7px; margin: 0; color: #f8fafc; font-size: 13px; cursor: pointer; }
.studio-toggles input[type="checkbox"] { width: 18px; height: 18px; accent-color: #3b82f6; }
.studio-upload-btn {
  display: inline-flex; align-items: center; gap: 6px; padding: 7px 14px;
  background: rgba(255, 255, 255, 0.14); border: 1px solid rgba(255, 255, 255, 0.25);
  border-radius: 12px; color: #fff; font-size: 12.5px; font-weight: 750; cursor: pointer;
}

/* Live Certificate Canvas (Exact A4 Landscape Ratio 1122 x 794, scaled nicely on screen) */
.cert-preview-shell {
  width: 100%; overflow: hidden; display: flex; justify-content: center;
  background: rgba(15, 23, 42, 0.28); border-radius: 22px; padding: 14px 8px;
}
.cert-canvas {
  width: 1000px; height: 707px; background: #ffffff; color: #0f172a;
  position: relative; overflow: hidden; flex-shrink: 0;
  box-shadow: 0 24px 54px rgba(0, 0, 0, 0.35);
  font-family: 'Georgia', 'Noto Sans Ethiopic', serif;
  padding: 20px; display: flex; flex-direction: column;
}
.cert-flag-strip {
  position: absolute; top: 0; left: 0; right: 0; height: 9px;
  background: linear-gradient(90deg, #078930 0%, #078930 33.3%, #fcdd09 33.3%, #fcdd09 66.6%, #da121a 66.6%, #da121a 100%);
  z-index: 6;
}
.cert-frame {
  flex: 1; position: relative; display: flex; flex-direction: column; justify-content: space-between;
  border: 6px solid #1e3a8a; outline: 2.5px solid #d97706; outline-offset: -11px;
  background: radial-gradient(circle at 50% 45%, #ffffff 0%, #fffdf5 75%, #fef9e7 100%);
  padding: 18px 34px 18px;
}
/* 5 Distinct Certificate Styles */
.cert-canvas.cstyle-classic .cert-frame { border: 7px double #1e3a8a; outline: 2px solid #b45309; border-radius: 4px; }
.cert-canvas.cstyle-bevel .cert-frame { border: 6px solid #d97706; outline: 2px solid #1e3a8a; clip-path: polygon(22px 0%, calc(100% - 22px) 0%, 100% 22px, 100% calc(100% - 22px), calc(100% - 22px) 100%, 22px 100%, 0% calc(100% - 22px), 0% 22px); }
.cert-canvas.cstyle-rounded .cert-frame { border: 6px solid #065f46; outline: 2.5px solid #f59e0b; border-radius: 34px; }
.cert-canvas.cstyle-arch .cert-frame { border: 6px solid #881337; outline: 2.5px solid #d97706; border-radius: 90px 90px 14px 14px; }
.cert-canvas.cstyle-octa .cert-frame { border: 6px solid #4c1d95; outline: 2.5px solid #f59e0b; clip-path: polygon(36px 0%, calc(100% - 36px) 0%, 100% 36px, 100% calc(100% - 36px), calc(100% - 36px) 100%, 36px 100%, 0% calc(100% - 36px), 0% 36px); }

.cert-hdr-bar {
  background: linear-gradient(90deg, #0f2557 0%, #1e3a8a 60%, #1e40af 100%);
  color: #ffffff; border-radius: 12px; padding: 12px 20px;
  display: flex; align-items: center; justify-content: space-between; gap: 14px;
  border-bottom: 3px solid #f59e0b;
}
.cert-canvas.cstyle-rounded .cert-hdr-bar { background: linear-gradient(90deg, #064e3b, #047857); border-radius: 20px; }
.cert-canvas.cstyle-arch .cert-hdr-bar { background: linear-gradient(90deg, #581c2c, #9f1239); border-radius: 46px 46px 10px 10px; }
.cert-canvas.cstyle-octa .cert-hdr-bar { background: linear-gradient(90deg, #2e1065, #5b21b6); }

.cert-logo-circle {
  width: 56px; height: 56px; border-radius: 50%; background: #fff;
  border: 2.5px solid #fbbf24; display: grid; place-items: center;
  font-size: 28px; overflow: hidden; flex-shrink: 0;
}
.cert-logo-circle img { width: 100%; height: 100%; object-fit: cover; }
.cert-award-pill {
  background: linear-gradient(90deg, #fef08a, #f59e0b); color: #1e293b;
  font-family: 'Outfit', sans-serif; font-size: 10px; font-weight: 900;
  padding: 6px 14px; border-radius: 999px; letter-spacing: 0.7px; white-space: nowrap;
}
.cert-main-title { font-size: 26px; font-weight: 900; color: #1e3a8a; letter-spacing: 1px; text-transform: uppercase; margin-top: 10px; }
.cert-canvas.cstyle-rounded .cert-main-title { color: #065f46; }
.cert-canvas.cstyle-arch .cert-main-title { color: #881337; }
.cert-canvas.cstyle-octa .cert-main-title { color: #4c1d95; }
.cert-rec-name {
  font-size: 36px; font-weight: 900; color: #0f172a; margin: 6px auto 4px;
  border-bottom: 2.5px solid #d97706; display: inline-block; padding: 0 38px 4px;
  text-transform: uppercase; letter-spacing: 1px;
}
.cert-quotes-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin: 10px 0; }
.cert-qbox-dark {
  background: #1e3a8a; color: #fef3c7; border-radius: 10px; padding: 11px 15px;
  font-size: 11.5px; line-height: 1.45; font-style: italic; text-align: center;
}
.cert-canvas.cstyle-rounded .cert-qbox-dark { background: #064e3b; }
.cert-canvas.cstyle-arch .cert-qbox-dark { background: #881337; }
.cert-canvas.cstyle-octa .cert-qbox-dark { background: #3b0764; }
.cert-qbox-light {
  background: #fffbeb; color: #334155; border: 1.5px solid #fcd34d; border-radius: 10px;
  padding: 11px 15px; font-size: 11.5px; line-height: 1.45; font-style: italic; text-align: center;
}
.cert-footer-row {
  display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin-top: 8px; position: relative;
}
.cert-sig-col { width: 250px; text-align: center; border-top: 1.5px solid #334155; padding-top: 5px; font-size: 12px; font-weight: 800; color: #1e293b; }
.cert-seal-medal {
  width: 78px; height: 78px; border-radius: 50%;
  background: radial-gradient(circle at 35% 30%, #fef08a 0%, #f59e0b 55%, #92400e 100%);
  border: 4px double #fffbeb; color: #3b0a09; display: flex; flex-direction: column;
  align-items: center; justify-content: center; font-family: 'Outfit', sans-serif;
  font-weight: 900; font-size: 10px; line-height: 1.1; box-shadow: 0 6px 16px rgba(180, 83, 9, 0.4);
}
.cert-stamp-overlay {
  position: absolute; right: 120px; bottom: 18px; width: 105px; height: 105px;
  object-fit: contain; opacity: 0.85; pointer-events: none; z-index: 5;
}

@media (max-width: 560px) {
  .hub-grid { grid-template-columns: repeat(2, 1fr); gap: 11px; }
  .hub-tile { padding: 15px 12px 14px; min-height: 118px; border-radius: 20px; }
  .hub-ico-circle { width: 42px; height: 42px; font-size: 20px; border-radius: 14px; }
  .hub-tile .t-main { font-size: 13px; }
  .hub-tile .t-sub { font-size: 10.5px; }
  .lang-btn { padding: 5px 8px; font-size: 11px; }
}
`;

const CLIENT_JS = `
<script>
(function(){
  const t = localStorage.getItem('sm_theme') || 'light';
  document.documentElement.setAttribute('data-theme', t);
  const bg = localStorage.getItem('sm_bg') || 'aurora';
  document.documentElement.setAttribute('data-bg', bg);
  const btn = document.getElementById('themeToggle');
  if(btn) btn.textContent = t === 'dark' ? '☀️' : '🌙';
})();

async function triggerHttpDownload(dataUriOrB64, mime, filename){
  try {
    const resp = await fetch('/api/export-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data_b64: dataUriOrB64, mime: mime, filename: filename })
    });
    const res = await resp.json();
    if (res && res.ok && res.url) {
      window.location.href = res.url;
      return;
    }
  } catch (e) {}
  // Fallback if fetch fails
  const a = document.createElement('a');
  a.download = filename;
  a.href = dataUriOrB64.startsWith('data:') ? dataUriOrB64 : ('data:' + mime + ';base64,' + dataUriOrB64);
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

function toggleTheme(){
  const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', cur);
  localStorage.setItem('sm_theme', cur);
  const btn = document.getElementById('themeToggle');
  if(btn) btn.textContent = cur === 'dark' ? '☀️' : '🌙';
}
const BG_THEMES = ['aurora', 'emerald', 'ocean', 'sunset'];
function cycleBgTheme(){
  const cur = localStorage.getItem('sm_bg') || 'aurora';
  const next = BG_THEMES[(BG_THEMES.indexOf(cur) + 1) % BG_THEMES.length];
  document.documentElement.setAttribute('data-bg', next);
  localStorage.setItem('sm_bg', next);
}

(function(){
  const lang = document.documentElement.lang || 'en';
  if (lang === 'en') return;
  const D = {"am": {"Members": "አባላት", "Member No": "የአባልነት ቁጥር", "Full Name": "ሙሉ ስም", "Sex": "ጾታ", "Student ID": "የተማሪ ID", "Campus": "ካምፓስ", "College": "ኮሌጅ", "Department": "ትምህርት ክፍል", "Year": "ዓመት", "Block": "ብሎክ", "Room": "ክፍል", "Zone / Woreda": "ዞን / ወረዳ", "Phone": "ስልክ", "Telegram": "ቴሌግራም", "Email": "ኢሜይል", "Status": "ሁኔታ", "Row Actions": "ተግባራት", "Actions": "ተግባራት", "Action": "ተግባር", "Delete": "ሰርዝ", "Edit": "አስተካክል", "Cancel": "ተወው", "Save": "አስቀምጥ", "Publish": "አትም / ልቀቅ", "Create": "ፍጠር", "Record": "መዝግብ", "Generate": "አዘጋጅ", "Approve": "አጽድቅ", "Reject": "ውድቅ አድርግ", "Back": "ተመለስ", "Reply": "መልስ ስጥ", "Subject": "ርዕስ", "Message": "መልዕክት", "Title": "ርዕስ", "Date": "ቀን", "Amount (ETB)": "መጠን (ብር)", "Type": "ዓይነት", "Note": "ማስታወሻ", "Period (YYYY-MM)": "ወር (ዓ.ም-ወር)", "Start Balance": "መነሻ ቀሪ ሂሳብ", "Income": "ገቢ", "Expense": "ወጪ", "Payment Approvals": "የክፍያ ማረጋገጫ", "Record Transaction": "ገቢ/ወጪ መዝግብ", "Generate Report": "ሪፖርት አዘጋጅ", "Create Staff": "አዲስ ሰራተኛ ፍጠር", "Submit Anonymous Feedback": "ሚስጥራዊ አስተያየት ላክ", "Submit Contribution Payment": "የመዋጮ ክፍያ ላክ", "My Payment History": "የክፍያ ታሪኬ", "Post Lost or Found Item": "የጠፋ ወይም የተገኘ ዕቃ ልጠፍ", "Scan Attendance Code": "የስብሰባ ኮድ ያስገቡ", "Active Attendance Sessions": "ንቁ የስብሰባ ቅኝቶች", "Register as Graduated Alumni": "እንደ ምሩቅ ይመዝገቡ", "Graduated Alumni Directory": "የምሩቃን ዝርዝር", "Send Request": "ጥያቄ ላክ", "Your Inquiries": "ጥያቄዎችዎ", "Update Profile": "መረጃ አዘምን", "Change Password": "የይለፍ ቃል ቀይር", "Update Password": "የይለፍ ቃል አዘምን", "Database Backup": "የዳታቤዝ ባክአፕ", "Download Backup": "ባክአፕ አውርድ", "Send Targeted Broadcast Alert": "ፈጣን መልዕክት ላክ", "Broadcast History": "የተላኩ መልዕክቶች", "Create Attendance Session": "የስብሰባ ቅኝት ፍጠር", "Active Sessions": "ንቁ ስብሰባዎች", "Issue Certificate": "ሰርተፍኬት ስጥ", "Record Meeting": "ስብሰባ መዝግብ"}, "om": {"Members": "Miseensota", "Member No": "Lakk. Miseensaa", "Full Name": "Maqaa Guutuu", "Sex": "Saala", "Student ID": "ID Barataa", "Campus": "Kaampasii", "College": "Koolleejjii", "Department": "Muummee", "Year": "Waggaa", "Block": "Bilookii", "Room": "Kutaa", "Zone / Woreda": "Godina / Aanaa", "Phone": "Bilbila", "Telegram": "Telegram", "Email": "Imeelii", "Status": "Haala", "Row Actions": "Gochaalee", "Actions": "Gochaalee", "Action": "Gocha", "Delete": "Haqi", "Edit": "Gulaali", "Cancel": "Dhiisi", "Save": "Olkaa'i", "Publish": "Maxxansi", "Create": "Uumi", "Record": "Galmeessi", "Generate": "Qopheessi", "Approve": "Mirkaneessi", "Reject": "Kuffisi", "Back": "Deebi'i", "Reply": "Deebii Kenni", "Subject": "Mata Duree", "Message": "Ergaa", "Title": "Mata Duree", "Date": "Guyyaa", "Amount (ETB)": "Hamma (ETB)", "Type": "Gosa", "Note": "Yaadannoo", "Period (YYYY-MM)": "Yeroo (YYYY-MM)", "Start Balance": "Hafaa Jalqabaa", "Income": "Galii", "Expense": "Baasii", "Payment Approvals": "Mirkaneessa Kaffaltii", "Record Transaction": "Galii/Baasii Galmeessi", "Generate Report": "Gabaasa Qopheessi", "Create Staff": "Hojjetaa Haaraa Uumi", "Submit Anonymous Feedback": "Yaada Iccitii Ergi", "Submit Contribution Payment": "Kaffaltii Buusii Ergi", "My Payment History": "Seenaa Kaffaltii Koo", "Post Lost or Found Item": "Meeshaa Bade ykn Argame Maxxansi", "Scan Attendance Code": "Koodii Walgahii Galchi", "Active Attendance Sessions": "Walgahiiwwan Banaa", "Register as Graduated Alumni": "Akka Eebbifamaatti Galmaa'i", "Graduated Alumni Directory": "Tarree Eebbifamtootaa", "Send Request": "Gaaffii Ergi", "Your Inquiries": "Gaaffiiwwan Kee", "Update Profile": "Odeeffannoo Haaromsi", "Change Password": "Jecha Darbii Jijjiiri", "Update Password": "Jecha Darbii Haaromsi", "Database Backup": "Kuusaa Daataa (Backup)", "Download Backup": "Backup Buufadhu", "Send Targeted Broadcast Alert": "Ergaa Ariifataa Ergi", "Broadcast History": "Seenaa Ergaawwanii", "Create Attendance Session": "Hirmaannaa Walgahii Uumi", "Active Sessions": "Walgahiiwwan Banaa", "Issue Certificate": "Waraqaa Ragaa Kenni", "Record Meeting": "Walgahii Galmeessi"}};
  const map = D[lang];
  if (!map) return;
  document.querySelectorAll('th, h3, h4, label, button, a.btn').forEach(el => {
    if (el.children.length === 0) {
      const txt = (el.textContent || '').trim();
      if (map[txt]) el.textContent = map[txt];
    }
  });
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(()=>{});
window.__imgCompressing = null;
document.addEventListener('change', function(e){
  const input = e.target;
  if(!input || input.type !== 'file' || !input.files || !input.files[0]) return;
  const file = input.files[0];
  if(!/^image\\//i.test(file.type) || file.size < 65000) return;
  const maxW = input.name === 'photo' ? 420 : 850;
  const qual = input.name === 'photo' ? 0.72 : 0.75;
  window.__imgCompressing = (async () => {
    try {
      let srcImg, w, ht;
      if (typeof createImageBitmap === 'function') {
        srcImg = await createImageBitmap(file);
        w = srcImg.width; ht = srcImg.height;
      } else {
        const url = URL.createObjectURL(file);
        srcImg = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
        w = srcImg.naturalWidth || srcImg.width; ht = srcImg.naturalHeight || srcImg.height;
        URL.revokeObjectURL(url);
      }
      const scale = w > maxW ? maxW / w : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(ht * scale));
      canvas.getContext('2d').drawImage(srcImg, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', qual));
      if (blob && blob.size < file.size) {
        const dt = new DataTransfer();
        dt.items.add(new File([blob], (file.name || 'photo').replace(/\\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }));
        input.files = dt.files;
      }
    } catch(err) {}
  })();
});
</script>
`;

function langSwitcherHtml(l) {
  return `
    <div class="lang-box" aria-label="Language Selector">
      <a class="lang-btn ${l === 'en' ? 'active' : ''}" href="/lang/en">English</a>
      <a class="lang-btn ${l === 'am' ? 'active' : ''}" href="/lang/am">አማርኛ</a>
      <a class="lang-btn ${l === 'om' ? 'active' : ''}" href="/lang/om">Afaan Oromoo</a>
    </div>
  `;
}

function page(req, title, body, opts = {}) {
  req = req || {};
  const sess = req.session || {};
  const l = (['en', 'am', 'om'].includes(sess.lang) ? sess.lang : 'en');
  const isMember = !!sess.mid;
  const isStaff = !!sess.sr;
  const ethToday = toEthiopianDate(new Date(), l);
  const showPollsNav = opts.electionOn !== false;

  let extNav = '';
  if (isMember) extNav = `<div class="ext-nav"><a class="ext-btn" href="/student-dashboard">🏠 ${h(tr(req, 'hub'))}</a><a class="ext-btn login-btn" href="/logout">${h(tr(req, 'logout'))}</a></div>`;
  else if (isStaff) extNav = `<div class="ext-nav"><a class="ext-btn" href="/admin">🛡️ ${h(tr(req, 'admin'))}</a><a class="ext-btn login-btn" href="/logout">${h(tr(req, 'logout'))}</a></div>`;
  else extNav = `<div class="ext-nav"><a class="ext-btn" href="/about">${h(tr(req, 'about'))}</a><a class="ext-btn login-btn" href="/login">${h(tr(req, 'login'))}</a></div>`;

  const qry = req.query || {};
  const rpath = String(req.path || '');
  let toast = '';
  if (qry.ok) toast = `<div class="toast">✅ ${h(tr(req, 'toast_ok'))}</div>`;
  else if (qry.saved) toast = `<div class="toast">💾 ${h(tr(req, 'toast_saved'))}</div>`;
  else if (qry.rsvp) toast = `<div class="toast">🎉 ${h(tr(req, 'toast_rsvp'))}</div>`;
  else if (qry.voted) toast = `<div class="toast">🗳️ ${h(tr(req, 'toast_voted'))}</div>`;

  // Floating Glass Bottom Dock (100% Pure Selected Language)
  let floatingNav = '';
  if (isMember) {
    floatingNav = `
      <div class="floating-nav-wrap"><nav class="floating-nav">
        <a href="/student-dashboard" class="${rpath === '/student-dashboard' ? 'active' : ''}"><span class="ico">🏠</span>${h(tr(req, 'nav_home'))}</a>
        <a href="/portal/announcements" class="${rpath.includes('announcements') ? 'active' : ''}"><span class="ico">📢</span>${h(tr(req, 'nav_news'))}</a>
        ${showPollsNav ? `<a href="/portal/polls" class="${rpath.includes('polls') ? 'active' : ''}"><span class="ico">🗳️</span>${h(tr(req, 'nav_polls'))}</a>` : `<a href="/portal/leadership" class="${rpath.includes('leadership') ? 'active' : ''}"><span class="ico">👥</span>${h(tr(req, 'nav_leaders'))}</a>`}
        <a href="/portal/events" class="${rpath.includes('events') ? 'active' : ''}"><span class="ico">📅</span>${h(tr(req, 'nav_events'))}</a>
        <a href="/portal/profile" class="${rpath.includes('profile') ? 'active' : ''}"><span class="ico">🪪</span>${h(tr(req, 'nav_profile'))}</a>
      </nav></div>
    `;
  } else if (isStaff) {
    floatingNav = `
      <div class="floating-nav-wrap"><nav class="floating-nav">
        <a href="/admin" class="${rpath === '/admin' ? 'active' : ''}"><span class="ico">📊</span>${h(tr(req, 'nav_home'))}</a>
        <a href="/admin/members" class="${rpath.includes('/admin/members') ? 'active' : ''}"><span class="ico">👥</span>${h(tr(req, 'nav_members'))}</a>
        <a href="/admin/content/announcement" class="${rpath.includes('/admin/content') ? 'active' : ''}"><span class="ico">📢</span>${h(tr(req, 'nav_posts'))}</a>
        <a href="/admin/polls" class="${rpath.includes('/admin/polls') ? 'active' : ''}"><span class="ico">🗳️</span>${h(tr(req, 'nav_polls'))}</a>
        <a href="/admin/finance" class="${rpath.includes('/admin/finance') ? 'active' : ''}"><span class="ico">💰</span>${h(tr(req, 'nav_finance'))}</a>
      </nav></div>
    `;
  }

  return `<!DOCTYPE html>
<html lang="${l}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#4f46e5">
  <link rel="icon" type="image/png" href="/logo.png">
  <link rel="apple-touch-icon" href="/logo.png">
  <link rel="manifest" href="/manifest.json">
  <title>${h(title)} · ${h(tr(req, 'site'))}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+Ethiopic:wght@400;600;700;800&family=Outfit:wght@600;700;800;900&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>${CSS}</style>
</head>
<body class="${opts.authBg ? 'auth-bg' : ''}">
${toast}
${opts.hideHeader ? '' : `
<header>
  <div class="in">
    <!-- Top-Left 3-Language Bar + Right Theme/Style Controls -->
    <div class="header-lang-row">
      ${langSwitcherHtml(l)}
      <div class="header-tools">
        <button class="theme-btn" onclick="cycleBgTheme()" title="${h(tr(req, 'theme_bg'))}">🎨</button>
        <button id="themeToggle" class="theme-btn" onclick="toggleTheme()" title="Dark / Light">🌙</button>
      </div>
    </div>
    <div class="header-main">
      <a href="/" class="logo-area" style="text-decoration:none">
        <div class="logo-icon"><div class="logo-icon-inner" style="padding:2px;overflow:hidden;"><img src="/logo.png" alt="Odaa Logo" style="width:100%;height:100%;object-fit:contain;border-radius:10px;"></div></div>
        <div class="logo-text">
          <h1>${h(tr(req, 'site'))}</h1>
          <p>${h(tr(req, 'uni'))} · 📅 ${h(ethToday)}</p>
        </div>
      </a>
      ${extNav}
    </div>
  </div>
</header>`}
<main>
  <div class="in" style="padding-top: 16px; padding-bottom: 24px; width: 100%;">${body}</div>
</main>
${opts.hideFooter ? '' : `
<footer>
  <div class="in">
    <p>© ${new Date().getFullYear()} ${h(tr(req, 'site'))} · ${h(tr(req, 'uni'))} · ${h(ethToday)}</p>
    <p style="margin-top:5px;">
      <a href="/about">${h(tr(req, 'about'))}</a> · <a href="/campuses">${h(tr(req, 'campuses'))}</a> ·
      <a href="/privacy">${h(tr(req, 'privacy'))}</a> · <a href="/terms">${h(tr(req, 'terms'))}</a>
    </p>
  </div>
</footer>`}
${floatingNav}
${CLIENT_JS}
</body>
</html>`;
}

// Localized Sub-page Top Navigation Bar (100% Pure Selected Language)
function portalMenu(req, activePath, electionOn = true) {
  const items = [
    { p: '/student-dashboard', i: '🏠', t: tr(req, 'hub') },
    { p: '/portal/announcements', i: '📢', t: tr(req, 't_ann') },
    { p: '/portal/payments', i: '💳', t: tr(req, 't_pay') },
    { p: '/portal/lost-found', i: '🔍', t: tr(req, 't_lf') },
    { p: '/portal/freshman-guide', i: '🎓', t: tr(req, 't_fresh') },
    { p: '/portal/attendance', i: '📱', t: tr(req, 't_att') },
    { p: '/portal/alumni', i: '🌟', t: tr(req, 't_alum') },
    { p: '/portal/suggestions', i: '📮', t: tr(req, 't_sugg') },
    { p: '/portal/leadership', i: '👥', t: tr(req, 't_lead') },
    ...(electionOn ? [{ p: '/portal/polls', i: '🗳️', t: tr(req, 't_poll') }] : []),
    { p: '/portal/certificates', i: '🏅', t: tr(req, 't_cert') },
    { p: '/portal/forum', i: '💡', t: tr(req, 't_forum') }
  ];
  return `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:10px;">
      <a href="/student-dashboard" class="btn secondary" style="padding:8px 14px; font-size:12.5px;">← ${h(tr(req, 'back_to_hub'))}</a>
      <form class="search-bar" method="GET" action="/portal/search" style="margin:0; flex:1; min-width:200px;">
        <input name="q" placeholder="🔍 ${h(tr(req, 'search_ph'))}" required>
        <button class="btn" style="padding:6px 14px; font-size:12px;">${h(tr(req, 'search_btn'))}</button>
      </form>
    </div>
    <div class="portal-menu" style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:14px; background:var(--surface); padding:9px; border-radius:18px; border:1.5px solid var(--glass-border); box-shadow:var(--shadow);">
      ${items.map(x => `<a href="${x.p}" style="padding:6px 12px; font-size:11.5px; font-weight:750; border-radius:12px; background:var(--surface-soft); color:var(--text-2); border:1px solid var(--border); display:inline-flex; align-items:center; gap:5px; ${activePath === x.p ? 'background:linear-gradient(135deg, #4f46e5, #ec4899); color:#fff; border-color:transparent; box-shadow:0 4px 12px rgba(79,70,229,0.3);' : ''}">${x.i} ${h(x.t)}</a>`).join('')}
    </div>
  `;
}

function postT(req, p, f) {
  const l = L(req);
  let val = '';
  if (l === 'am') val = p[f + '_am'] || p[f + '_om'] || p[f + '_en'] || '';
  else if (l === 'om') val = p[f + '_om'] || p[f + '_en'] || '';
  else val = p[f + '_en'] || p[f + '_om'] || '';
  return stripReligious(val);
}

function postCard(req, p, extraHtml = '') {
  const isEmergency = p.is_emergency ? `<span class="badge alert" style="margin-left:8px">🚨 EMERGENCY</span>` : '';
  const dtRaw = p.event_date || p.created_at;
  const ethDt = toEthiopianDate(dtRaw, L(req));
  return `<div class="glass-card" style="margin-bottom:14px; border-left: 5px solid ${p.is_emergency ? '#ef4444' : '#7c3aed'}">
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
      <small style="color:var(--text-muted);font-weight:700;font-size:11.5px">${h(p.campus === 'all' ? 'All Campuses' : campusName(req, p.campus))} · ${h(p.event_date || new Date(p.created_at).toLocaleDateString())} ${ethDt ? `(${h(ethDt)})` : ''}</small>
      <div>${isEmergency}</div>
    </div>
    <h3 style="margin:7px 0 8px; font-size:1.1rem; font-weight:800">${h(postT(req, p, 'title'))}</h3>
    ${p.image_id ? `<img style="width:100%;max-height:330px;object-fit:cover;border-radius:14px;margin-bottom:10px" src="/photo/${p.image_id}" alt="">` : ''}
    <div style="color:var(--text-2);font-size:14px;line-height:1.65">${h(postT(req, p, 'body')).replace(/\n/g, '<br>')}</div>
    ${p.file_id ? `<p style="margin-top:12px"><a class="btn secondary" style="padding:6px 14px;font-size:12px" href="/photo/${p.file_id}?dl=1">📥 Download Attachment</a></p>` : ''}
    ${extraHtml}
  </div>`;
}

const scopeOf = req => (CENTRAL.includes(req.session.sr) ? null : (req.session.campus || '-'));
function stripReligious(s) {
  return String(s == null ? '' : s)
    .replace(/Assalaamu\s*Alaikum\s*(Warahmatullaahi\s*(Wabarakaatuh)?)?[!.،,]*/gi, '')
    .replace(/As-?salamu\s*Alaykum[^\n]*/gi, '')
    .replace(/In\s*the\s*name\s*of\s*(Allah|God)[^\n]*/gi, '')
    .replace(/Bismillah[^\n]*/gi, '')
    .replace(/Alhamdulillah[^\n]*/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
async function isElectionOn() {
  try {
    await q(`CREATE TABLE IF NOT EXISTS site_settings (key TEXT PRIMARY KEY, val TEXT)`);
    const [r] = await q(`SELECT val FROM site_settings WHERE key='election_portal_on'`);
    return !r || r.val !== '0';
  } catch (e) { return true; }
}
async function getPaymentAccounts() {
  try {
    const rows = await q(`SELECT key, val FROM site_settings WHERE key IN ('pay_cbe_account','pay_telebirr','pay_other')`);
    const map = Object.fromEntries(rows.map(r => [r.key, r.val]));
    return {
      cbe: map.pay_cbe_account !== undefined ? map.pay_cbe_account : '1000000000000 (Siikkoo-Mandoo MWU)',
      telebirr: map.pay_telebirr !== undefined ? map.pay_telebirr : '0900000000',
      other: map.pay_other || ''
    };
  } catch (e) {
    return { cbe: '1000000000000 (Siikkoo-Mandoo MWU)', telebirr: '0900000000', other: '' };
  }
}
const ROLE_LABELS = {
  central_admin: 'CENTRAL ADMIN',
  president: 'PRESIDENT',
  vice_president: 'VICE PRESIDENT',
  general_secretary: 'GENERAL SECRETARY',
  finance_secretary: 'FINANCE SECRETARY',
  academic_secretary: 'ACADEMIC SECRETARY',
  social_secretary: 'SOCIAL SECRETARY',
  communication_secretary: 'COMMUNICATION SECRETARY',
  media_secretary: 'MEDIA SECRETARY',
  info_secretary: 'INFO SECRETARY',
  dev_secretary: 'DEVELOPMENT SECRETARY',
  campus_rep: 'CAMPUS REPRESENTATIVE',
  campus_coordinator: 'CAMPUS COORDINATOR',
  committee_member: 'COMMITTEE MEMBER',
  member: 'MEMBER'
};

// ---------- IMAGE-B STYLE DIGITAL ID CARD RENDERER (DISTINCT LEADERS VS UNIFORM MEMBERS) ----------
const LEADER_CARD_STYLES = {
  crimson_gold: { label: '1. Royal Crimson & Gold (Executive)', crown: '👑', pill: '★ LEADER VERIFIED ★', badge: 'VIP' },
  imperial_purple: { label: '2. Imperial Purple & Gold', crown: '👑', pill: '★ EXECUTIVE LEADER ★', badge: 'EXEC' },
  emerald_gold: { label: '3. Executive Emerald & Gold', crown: '🌟', pill: '★ UNION OFFICER ★', badge: 'PRO' },
  sapphire_silver: { label: '4. Midnight Sapphire & Platinum', crown: '🎖️', pill: '★ CAMPUS LEADER ★', badge: 'REP' },
  bronze_amber: { label: '5. Burnished Bronze & Amber', crown: '🏅', pill: '★ COMMITTEE LEADER ★', badge: 'LEAD' }
};

function autoLeaderStyle(posText) {
  const s = String(posText || '').toLowerCase();
  if (/vice|v\/p|deputy/.test(s)) return 'imperial_purple';
  if (/president|chair|head|manager/.test(s)) return 'crimson_gold';
  if (/secretary|finance|treasurer|audit/.test(s)) return 'emerald_gold';
  if (/campus|rep|coord/.test(s)) return 'sapphire_silver';
  return 'bronze_amber';
}

function renderVipIdFaceHtml(info, side, domPrefix) {
  const isLeader = !!info.isLeader;
  const styleKey = isLeader ? (LEADER_CARD_STYLES[info.style] ? info.style : autoLeaderStyle(info.roleTitle)) : 'member_uniform';
  const meta = isLeader ? LEADER_CARD_STYLES[styleKey] : { crown: '✦', pill: '★ OFFICIAL MEMBER ★', badge: 'MWU' };
  const avatar = info.photoUrl || "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23e2e8f0'/%3E%3Ctext x='50' y='62' font-size='44' text-anchor='middle'%3E👤%3C/text%3E%3C/svg%3E";
  const badgeLine = isLeader ? 'SIIKKOO-MANDOO · VIP LEADERSHIP BADGE' : 'SIIKKOO-MANDOO · OFFICIAL MEMBER ID';
  const subPill = isLeader ? (info.roleTitle || 'LEADERSHIP ID CARD') : 'OFFICIAL STUDENT MEMBERSHIP CARD';

  if (side === 'front') {
    return `
      <div id="${domPrefix}_front" class="vip-card style-${styleKey}">
        <div class="vip-card-inner-frame"></div>
        <div class="vip-card-watermark"></div>
        <div class="vip-hd">
          <div class="vip-hd-left">
            <div class="vip-crest" data-id-logo style="padding:2px;"><img crossorigin="anonymous" src="${h(info.logoUrl || '/logo.png')}" alt="Odaa"></div>
            <div>
              <div class="vip-org-main">MADDA WALABU UNIVERSITY</div>
              <div class="vip-org-sub">${h(badgeLine)}</div>
              <div class="vip-org-tiny">OFFICIAL ASSOCIATION IDENTIFICATION</div>
            </div>
          </div>
          <div class="vip-corner-logo"><span style="font-size:17px;">🏛️</span><span>MWU</span></div>
        </div>
        <div class="vip-body">
          <div class="vip-photo-col">
            <div class="vip-crown">${meta.crown}</div>
            <div class="vip-photo-frame"><img crossorigin="anonymous" src="${h(avatar)}" alt=""></div>
            <div class="vip-verified-pill">${h(meta.pill)}</div>
            <div class="vip-valid-box">
              <div>Valid From: <b>${h(info.validFrom)}</b></div>
              <div>Valid To: <b>${h(info.validTo)}</b></div>
            </div>
          </div>
          <div class="vip-info-col">
            <div>
              <div class="vip-role-ribbon" data-f-role>${h(info.roleTitle || (isLeader ? 'EXECUTIVE LEADER' : 'OFFICIAL MEMBER'))}</div>
              <div class="vip-lbl">FULL NAME</div>
              <div class="vip-name" data-f-name>${h(info.name || 'STUDENT NAME')}</div>
              <div class="vip-row2">
                <div><div class="vip-lbl" style="margin-top:0;">ID NUMBER</div><div class="vip-val" data-f-id>${h(info.idNo || 'SM-ROB-2026-0001')}</div></div>
                <div><div class="vip-lbl" style="margin-top:0;">PHONE NUMBER</div><div class="vip-val" data-f-phone>${h(info.phone || '+251...')}</div></div>
              </div>
              <div class="vip-box">
                <div class="vip-box-lbl">DEPARTMENT &amp; CAMPUS</div>
                <div class="vip-box-val" data-f-dept>${h(info.department || 'STATISTICS')} · ${h(info.campusLabel || 'ROBE')}</div>
              </div>
              <div class="vip-box">
                <div class="vip-box-lbl">UNIVERSITY STUDENT ID / DORM</div>
                <div class="vip-box-val" data-f-sid>${h(info.studentId || 'UGRR/00000/15')} ${info.dorm ? '· ' + h(info.dorm) : ''}</div>
              </div>
            </div>
          </div>
          <div class="vip-right-col">
            <div class="vip-medal"><span>${meta.badge}</span><span style="font-size:6px;">VERIFIED</span></div>
            <div class="vip-qr-box">
              <div id="${domPrefix}_qr_front" style="width:64px;height:64px;line-height:0;">${qrToSvg("https://sikkoo-mandoo.onrender.com/verify/" + encodeURIComponent(info.idNo || "SM-2026"), 64)}</div>
              <span>VERIFY SCAN</span>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div id="${domPrefix}_back" class="vip-card style-${styleKey}">
      <div class="vip-card-inner-frame"></div>
      <div class="vip-card-watermark"></div>
      <div class="vip-hd">
        <div class="vip-hd-left">
          <div class="vip-crest" data-id-logo style="padding:2px;"><img crossorigin="anonymous" src="${h(info.logoUrl || '/logo.png')}" alt="Odaa"></div>
          <div>
            <div class="vip-org-main">MADDA WALABU UNIVERSITY</div>
            <div style="display:flex;align-items:center;gap:8px;margin-top:2px;">
              <span class="vip-org-sub" style="margin:0;">SIIKKOO-MANDOO</span>
              <span style="background:rgba(0,0,0,0.3);border:1px solid rgba(251,191,36,0.5);padding:2px 10px;border-radius:999px;font-size:8px;font-weight:800;color:#fef3c7;">${h(subPill)}</span>
            </div>
          </div>
        </div>
        <div class="vip-corner-logo"><span style="font-size:17px;">🏛️</span><span>MWU</span></div>
      </div>
      <div class="vip-back-body">
        <div class="vip-barcode-card">
          <div style="font-size:8.5px;font-weight:800;color:#64748b;letter-spacing:1px;margin-bottom:4px;">ID NUMBER</div>
          <div id="${domPrefix}_barcode_wrap" style="width:100%;max-width:192px;overflow:hidden;display:flex;justify-content:center;">${code128ToSvg(info.idNo || "SM-2026", 190, 50)}</div>
          <div style="font-size:13px;font-weight:900;color:#0f172a;letter-spacing:0.8px;margin-top:3px;" data-f-id>${h(info.idNo || 'SM-ROB-2026-0001')}</div>
          <div style="font-size:9.5px;font-weight:800;color:#475569;text-transform:uppercase;margin-top:1px;" data-f-name>${h(info.name || 'STUDENT NAME')}</div>
        </div>
        <div class="vip-terms-col">
          <h5>TERMS &amp; CONDITIONS</h5>
          <ul>
            <li>This card is the property of Siikkoo-Mandoo Students Association, Madda Walabu University.</li>
            <li>It is non-transferable and must be presented at official association assemblies &amp; services.</li>
            <li>Report a lost or stolen card immediately to the Association Office.</li>
            <li>If found, please return it to Siikkoo-Mandoo Students Association, MWU.</li>
          </ul>
        </div>
      </div>
      <div class="vip-back-footer">
        <div class="vip-sig">Cardholder's signature</div>
        <div class="vip-sig">Association President</div>
        <div style="display:flex;align-items:center;gap:6px;">
          <div style="font-size:7.5px;font-weight:800;color:#fde68a;text-align:right;line-height:1.25;">SCAN TO<br>VERIFY</div>
          <div class="vip-qr-box" style="padding:3px;">
            <div id="${domPrefix}_qr_back" style="width:52px;height:52px;line-height:0;">${qrToSvg("https://sikkoo-mandoo.onrender.com/verify/" + encodeURIComponent(info.idNo || "SM-2026"), 52)}</div>
          </div>
        </div>
      </div>
      <div class="vip-gold-bar">VALID FROM ${h(info.validFrom)} • VALID TO ${h(info.validTo)}</div>
    </div>
  `;
}


function staffRoleBanner(req) {
  const sr = (req && req.session && req.session.sr) || 'member';
  const l = L(req);
  const roleMap = (T[l] && T[l].roles) || T.en.roles;
  const label = roleMap[sr] || sr.replace(/_/g, ' ').toUpperCase();
  const cmp = (req && req.session && req.session.campus) ? campusName(req, req.session.campus) : tr(req, 'all_campuses');
  const themes = {
    central_admin: 'linear-gradient(130deg, #1e3a8a 0%, #4f46e5 50%, #9333ea 100%)',
    president: 'linear-gradient(130deg, #92400e 0%, #d97706 48%, #f59e0b 100%)',
    vice_president: 'linear-gradient(130deg, #5b21b6 0%, #7c3aed 55%, #db2777 100%)',
    finance_secretary: 'linear-gradient(130deg, #065f46 0%, #059669 52%, #0d9488 100%)',
    campus_rep: 'linear-gradient(130deg, #075985 0%, #0284c7 52%, #2563eb 100%)',
    committee_member: 'linear-gradient(130deg, #115e59 0%, #0d9488 52%, #059669 100%)'
  };
  const bg = themes[sr] || 'linear-gradient(130deg, #312e81 0%, #4f46e5 55%, #ec4899 100%)';
  const ico = sr === 'president' ? '👑' : (sr === 'central_admin' ? '🛡️' : (sr === 'committee_member' ? '👥' : '🎖️'));
  return `
    <div style="background:${bg}; color:#fff; border-radius:26px; padding:22px 20px; margin-bottom:16px; border:1.5px solid rgba(255,255,255,0.38); box-shadow:0 20px 42px -12px rgba(15,23,42,0.42); position:relative; overflow:hidden;">
      <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px;">
        <div style="display:flex; align-items:center; gap:14px;">
          <div style="width:60px; height:60px; border-radius:18px; background:rgba(255,255,255,0.18); backdrop-filter:blur(10px); border:1.5px solid rgba(255,255,255,0.45); display:grid; place-items:center; font-size:30px; flex-shrink:0;">${ico}</div>
          <div>
            <div style="font-size:10.5px; font-weight:800; letter-spacing:1.3px; opacity:0.88; text-transform:uppercase;">${h(tr(req, 'role_badge_lbl'))}</div>
            <div style="font-family:var(--font-display); font-size:1.55rem; font-weight:900; line-height:1.15; margin:3px 0;">${h(label)}</div>
            <div style="font-size:13px; font-weight:650; opacity:0.94;">👤 ${h((req.session && req.session.sname) || label)} · 📍 ${h(cmp)}</div>
          </div>
        </div>
        <span style="background:rgba(255,255,255,0.20); border:1px solid rgba(255,255,255,0.42); padding:6px 14px; border-radius:999px; font-size:11.5px; font-weight:800;">📅 ${h(toEthiopianDate(new Date(), l))}</span>
      </div>
    </div>
  `;
}

// ---------- DATABASE SCHEMA (GUARANTEED SYNC BEFORE ROUTES) ----------
const DB_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS site_settings (key TEXT PRIMARY KEY, val TEXT)`,
  `CREATE TABLE IF NOT EXISTS files (id SERIAL PRIMARY KEY, mime TEXT, data BYTEA, name TEXT)`,
  `CREATE TABLE IF NOT EXISTS members (
    id SERIAL PRIMARY KEY, member_no TEXT UNIQUE, name TEXT, gender TEXT, phone TEXT, email TEXT,
    campus TEXT, college TEXT, department TEXT, year TEXT, block_no TEXT, room_no TEXT, zone_woreda TEXT, telegram_handle TEXT,
    student_id TEXT UNIQUE, photo_id INTEGER, password TEXT,
    status TEXT DEFAULT 'registered', role TEXT DEFAULT 'student',
    renewal_date TIMESTAMP DEFAULT NOW(), created_at TIMESTAMP DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS posts (
    id SERIAL PRIMARY KEY, type TEXT, subcategory TEXT DEFAULT 'general', campus TEXT DEFAULT 'all',
    title_om TEXT, title_en TEXT, title_am TEXT, body_om TEXT, body_en TEXT, body_am TEXT,
    event_date TEXT, image_id INTEGER, file_id INTEGER, is_emergency INTEGER DEFAULT 0, created_at TIMESTAMP DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS event_rsvps (id SERIAL PRIMARY KEY, post_id INTEGER, member_no TEXT, created_at TIMESTAMP DEFAULT NOW(), UNIQUE(post_id, member_no))`,
  `CREATE TABLE IF NOT EXISTS polls (id SERIAL PRIMARY KEY, title TEXT, description TEXT, options TEXT, candidate_nos TEXT, max_choices INTEGER DEFAULT 5, campus TEXT DEFAULT 'all', status TEXT DEFAULT 'open', created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS poll_votes (id SERIAL PRIMARY KEY, poll_id INTEGER, member_no TEXT, choice TEXT, created_at TIMESTAMP DEFAULT NOW(), UNIQUE(poll_id, member_no, choice))`,
  `CREATE TABLE IF NOT EXISTS certificates (id SERIAL PRIMARY KEY, cert_code TEXT UNIQUE, member_no TEXT, member_name TEXT, title TEXT, role_award TEXT, issue_date TEXT, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS forum_posts (id SERIAL PRIMARY KEY, member_no TEXT, author_name TEXT, campus TEXT, category TEXT DEFAULT 'general', title TEXT, body TEXT, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS forum_replies (id SERIAL PRIMARY KEY, post_id INTEGER, member_no TEXT, author_name TEXT, body TEXT, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS staff (id SERIAL PRIMARY KEY, username TEXT UNIQUE, name TEXT, role TEXT, campus TEXT, password TEXT, active INTEGER DEFAULT 1, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS leaders (id SERIAL PRIMARY KEY, member_no TEXT, name TEXT, phone TEXT, department TEXT, year TEXT, block_no TEXT, room_no TEXT, role_key TEXT, position_om TEXT, position_en TEXT, position_am TEXT, term TEXT DEFAULT '2025-2026', responsibilities TEXT, level TEXT DEFAULT 'central', campus TEXT DEFAULT 'all', photo_id INTEGER, ord INTEGER DEFAULT 0, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS meetings (id SERIAL PRIMARY KEY, campus TEXT DEFAULT 'all', title TEXT, meeting_date TEXT, agenda TEXT, minutes TEXT, resolutions TEXT, attendance_count INTEGER DEFAULT 0, file_id INTEGER, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS support_requests (id SERIAL PRIMARY KEY, member_no TEXT, name TEXT, campus TEXT, subject TEXT, category TEXT DEFAULT 'general', message TEXT, status TEXT DEFAULT 'open', reply TEXT, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS transactions (id SERIAL PRIMARY KEY, kind TEXT, amount NUMERIC, tdate TEXT, note TEXT, campus TEXT DEFAULT 'all', created_by TEXT, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS finance_reports (id SERIAL PRIMARY KEY, period TEXT, campus TEXT, income NUMERIC, expense NUMERIC, starting_balance NUMERIC DEFAULT 0, detail TEXT, approved INTEGER DEFAULT 0, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS audit_logs (id SERIAL PRIMARY KEY, actor TEXT, action TEXT, target TEXT, details TEXT, ip TEXT, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS password_resets (id SERIAL PRIMARY KEY, student_id TEXT, phone TEXT, reason TEXT, status TEXT DEFAULT 'pending', created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS member_payments (id SERIAL PRIMARY KEY, member_no TEXT, name TEXT, campus TEXT, amount NUMERIC, payment_method TEXT, transaction_ref TEXT UNIQUE, receipt_file_id INTEGER, status TEXT DEFAULT 'pending', admin_remark TEXT, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS lost_found (id SERIAL PRIMARY KEY, member_no TEXT, author_name TEXT, campus TEXT, category TEXT DEFAULT 'lost', title TEXT, description TEXT, phone TEXT, image_id INTEGER, status TEXT DEFAULT 'open', created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS mentor_requests (id SERIAL PRIMARY KEY, freshman_no TEXT, freshman_name TEXT, campus TEXT, department TEXT, senior_mentor TEXT, status TEXT DEFAULT 'pending', created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS attendance_sessions (id SERIAL PRIMARY KEY, title TEXT, campus TEXT DEFAULT 'all', event_date TEXT, code TEXT UNIQUE, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS attendance_logs (id SERIAL PRIMARY KEY, session_id INTEGER, member_no TEXT, member_name TEXT, scanned_at TIMESTAMP DEFAULT NOW(), UNIQUE(session_id, member_no))`,
  `CREATE TABLE IF NOT EXISTS alumni (id SERIAL PRIMARY KEY, full_name TEXT, batch_year TEXT, department TEXT, current_role TEXT, employer TEXT, phone TEXT, email TEXT, linkedin TEXT, created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS anonymous_suggestions (id SERIAL PRIMARY KEY, campus TEXT DEFAULT 'all', category TEXT DEFAULT 'general', message TEXT, reply TEXT, status TEXT DEFAULT 'open', created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS media_hub (id SERIAL PRIMARY KEY, title TEXT, youtube_url TEXT, description TEXT, campus TEXT DEFAULT 'all', created_at TIMESTAMP DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS targeted_broadcasts (id SERIAL PRIMARY KEY, title TEXT, target_campus TEXT DEFAULT 'all', target_year TEXT DEFAULT 'all', message TEXT, created_by TEXT, created_at TIMESTAMP DEFAULT NOW())`,
  `ALTER TABLE files ADD COLUMN IF NOT EXISTS name TEXT`,
  `ALTER TABLE members ADD COLUMN IF NOT EXISTS college TEXT`,
  `ALTER TABLE members ADD COLUMN IF NOT EXISTS zone_woreda TEXT`,
  `ALTER TABLE members ADD COLUMN IF NOT EXISTS telegram_handle TEXT`,
  `ALTER TABLE members ADD COLUMN IF NOT EXISTS block_no TEXT`,
  `ALTER TABLE members ADD COLUMN IF NOT EXISTS room_no TEXT`,
  `ALTER TABLE members ADD COLUMN IF NOT EXISTS renewal_date TIMESTAMP DEFAULT NOW()`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS member_no TEXT`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS phone TEXT`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS department TEXT`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS year TEXT`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS block_no TEXT`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS room_no TEXT`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS ord INTEGER DEFAULT 0`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS level TEXT DEFAULT 'central'`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS role_key TEXT`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS position_om TEXT`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS position_am TEXT`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS responsibilities TEXT`,
  `ALTER TABLE posts ADD COLUMN IF NOT EXISTS is_emergency INTEGER DEFAULT 0`,
  `ALTER TABLE posts ADD COLUMN IF NOT EXISTS title_am TEXT`,
  `ALTER TABLE posts ADD COLUMN IF NOT EXISTS body_am TEXT`,
  `ALTER TABLE finance_reports ADD COLUMN IF NOT EXISTS starting_balance NUMERIC DEFAULT 0`,
  `ALTER TABLE polls ADD COLUMN IF NOT EXISTS candidate_nos TEXT`,
  `ALTER TABLE certificates ADD COLUMN IF NOT EXISTS style TEXT DEFAULT 'bevel'`,
  `ALTER TABLE certificates ADD COLUMN IF NOT EXISTS body_text TEXT`,
  `ALTER TABLE certificates ADD COLUMN IF NOT EXISTS quote1 TEXT`,
  `ALTER TABLE certificates ADD COLUMN IF NOT EXISTS quote2 TEXT`,
  `ALTER TABLE certificates ADD COLUMN IF NOT EXISTS signatory1 TEXT`,
  `ALTER TABLE certificates ADD COLUMN IF NOT EXISTS signatory2 TEXT`,
  `ALTER TABLE certificates ADD COLUMN IF NOT EXISTS witnesses TEXT`,
  `ALTER TABLE leaders ADD COLUMN IF NOT EXISTS card_style TEXT`,

  `ALTER TABLE polls ADD COLUMN IF NOT EXISTS max_choices INTEGER DEFAULT 5`,
  `ALTER TABLE poll_votes DROP CONSTRAINT IF EXISTS poll_votes_poll_id_member_no_key`,
  `CREATE UNIQUE INDEX IF NOT EXISTS poll_votes_multi_idx ON poll_votes(poll_id, member_no, choice)`,
  `INSERT INTO site_settings (key, val) VALUES ('election_portal_on', '1') ON CONFLICT (key) DO NOTHING`,
  `INSERT INTO site_settings (key, val) VALUES ('pay_cbe_account', '1000000000000 (Siikkoo-Mandoo MWU)') ON CONFLICT (key) DO NOTHING`,
  `INSERT INTO site_settings (key, val) VALUES ('pay_telebirr', '0900000000') ON CONFLICT (key) DO NOTHING`,
  `INSERT INTO site_settings (key, val) VALUES ('pay_other', '') ON CONFLICT (key) DO NOTHING`
];

const dbReady = (async () => {
  for (const sql of DB_STATEMENTS) {
    try { await q(sql); } catch (e) { console.error('DB step warning:', e.message); }
  }
  try {
    await q(`UPDATE posts SET
      body_en = TRIM(REGEXP_REPLACE(COALESCE(body_en,''), 'Assalaamu\s*Alaikum[^\n]*', '', 'gi')),
      body_om = TRIM(REGEXP_REPLACE(COALESCE(body_om,''), 'Assalaamu\s*Alaikum[^\n]*', '', 'gi')),
      body_am = TRIM(REGEXP_REPLACE(COALESCE(body_am,''), 'Assalaamu\s*Alaikum[^\n]*', '', 'gi')),
      title_en = TRIM(REGEXP_REPLACE(COALESCE(title_en,''), 'Assalaamu\s*Alaikum[^\n]*', '', 'gi')),
      title_om = TRIM(REGEXP_REPLACE(COALESCE(title_om,''), 'Assalaamu\s*Alaikum[^\n]*', '', 'gi')),
      title_am = TRIM(REGEXP_REPLACE(COALESCE(title_am,''), 'Assalaamu\s*Alaikum[^\n]*', '', 'gi'))
      WHERE COALESCE(body_en,'') ~* 'Assalaamu' OR COALESCE(body_om,'') ~* 'Assalaamu' OR COALESCE(body_am,'') ~* 'Assalaamu'`);
  } catch (e) {}
  try {
    const adminPass = bcrypt.hashSync(process.env.ADMIN_PASS || 'sikomando123', 10);
    const adminUser = process.env.ADMIN_USER || 'admin';
    await q(`INSERT INTO staff (username, name, role, campus, password, active) VALUES ($1, 'Central Admin', 'central_admin', NULL, $2, 1)
             ON CONFLICT (username) DO UPDATE SET password = $2, role = 'central_admin', active = 1`, [adminUser, adminPass]);
  } catch (e) { console.error('Admin seed warning:', e.message); }
})();

let dbDone = false;
dbReady.then(() => { dbDone = true; }).catch(() => { dbDone = true; });
app.use((req, res, next) => {
  if (req.path === '/healthz' || req.path === '/manifest.json' || req.path === '/sw.js' || dbDone) return next();
  Promise.race([dbReady, new Promise(r => setTimeout(r, 1200))]).then(() => next(), () => next());
});


// ---------- UNIVERSAL HTTP/HTTPS EXPORT RELAY (ANDROID WEBVIEW + DESKTOP SAFE) ----------

// ---------- INSTANT SERVER-SIDE A4 ID CARD ENGINE (PDF + WORD .DOC, <1s ON ANDROID!) ----------
const CODE128_PATTERNS = [
  "212222","222122","222221","121223","121322","131222","122213","122312","132212","221213",
  "221312","231212","112232","122132","122231","113222","123122","123221","223211","221132",
  "221231","213212","223112","312131","311222","321122","321221","312212","322112","322211",
  "212123","212321","232121","111323","131123","131321","112313","132113","132311","211313",
  "231113","231311","112133","112331","132131","113123","113321","133121","313121","211331",
  "231131","213113","213311","213131","311123","311321","331121","312113","312311","332111",
  "314111","221411","431111","111224","111422","121124","121421","141122","141221","112214",
  "112412","122114","122411","142112","142211","241211","221114","413111","241112","134111",
  "111242","121142","121241","114212","124112","124211","411212","421112","421211","212141",
  "214121","412121","111143","111341","131141","114113","114311","411113","411311","113141",
  "114131","311141","411131","211412","211214","211232","2331112"
];

function encodeCode128B(text) {
  const s = String(text || 'SM-2026');
  const codes = [104];
  let cs = 104;
  for (let i = 0; i < s.length; i++) {
    let v = s.charCodeAt(i) - 32;
    if (v < 0 || v > 94) v = 13;
    codes.push(v);
    cs += (i + 1) * v;
  }
  codes.push(cs % 103);
  codes.push(106);
  const runs = [];
  for (const c of codes) {
    for (const d of CODE128_PATTERNS[c]) runs.push(Number(d));
  }
  return runs;
}

const QR_VER_L = { 1: [21, 19, 7, 1], 2: [25, 34, 10, 1], 3: [29, 55, 15, 1], 4: [33, 80, 20, 1], 5: [37, 108, 26, 1], 6: [41, 136, 18, 2] };
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();
function gfMul(a, b) { return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]; }
function rsEncode(data, nsym) {
  let g = [1];
  for (let i = 0; i < nsym; i++) {
    const ng = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      ng[j] ^= g[j];
      ng[j + 1] ^= gfMul(g[j], GF_EXP[i]);
    }
    g = ng;
  }
  const res = data.concat(new Array(nsym).fill(0));
  for (let i = 0; i < data.length; i++) {
    const c = res[i];
    if (c !== 0) {
      for (let j = 1; j < g.length; j++) res[i + j] ^= gfMul(g[j], c);
    }
  }
  return res.slice(data.length);
}

function makeQrMatrix(text) {
  const rawBuf = Buffer.from(String(text || ''), 'utf8');
  let ver = 6;
  for (let v = 1; v <= 6; v++) {
    if (rawBuf.length + 2 <= QR_VER_L[v][1]) { ver = v; break; }
  }
  const [size, dataCap, ecPerBlk, nBlk] = QR_VER_L[ver];
  const raw = rawBuf.slice(0, dataCap - 2);
  const bits = [];
  const pushBits = (val, n) => { for (let b = n - 1; b >= 0; b--) bits.push((val >> b) & 1); };
  pushBits(4, 4);
  pushBits(raw.length, 8);
  for (const byte of raw) pushBits(byte, 8);
  pushBits(0, Math.min(4, dataCap * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  let pi = 0;
  while (bits.length < dataCap * 8) { pushBits(pi % 2 === 0 ? 0xEC : 0x11, 8); pi++; }
  const cw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i + b];
    cw.push(v);
  }
  const blkLen = Math.floor(dataCap / nBlk);
  const dBlks = [], eBlks = [];
  for (let b = 0; b < nBlk; b++) {
    const blk = cw.slice(b * blkLen, (b + 1) * blkLen);
    dBlks.push(blk);
    eBlks.push(rsEncode(blk, ecPerBlk));
  }
  const fcw = [];
  for (let i = 0; i < blkLen; i++) for (let b = 0; b < nBlk; b++) fcw.push(dBlks[b][i]);
  for (let i = 0; i < ecPerBlk; i++) for (let b = 0; b < nBlk; b++) fcw.push(eBlks[b][i]);

  const mat = Array.from({ length: size }, () => new Array(size).fill(false));
  const func = Array.from({ length: size }, () => new Array(size).fill(false));
  const sf = (r, c, v) => { if (r >= 0 && r < size && c >= 0 && c < size) { mat[r][c] = v; func[r][c] = true; } };
  const finder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inO = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onB = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inI = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        sf(r0 + dr, c0 + dc, inO && (onB || inI));
      }
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  if (ver >= 2) {
    const ac = size - 7;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) sf(ac + dr, ac + dc, Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0));
  }
  for (let i = 8; i < size - 8; i++) { sf(6, i, i % 2 === 0); sf(i, 6, i % 2 === 0); }
  sf(size - 8, 8, true);
  for (let i = 0; i < 9; i++) { if (!func[8][i]) sf(8, i, false); if (!func[i][8]) sf(i, 8, false); }
  for (let i = 0; i < 8; i++) { if (!func[8][size - 1 - i]) sf(8, size - 1 - i, false); if (!func[size - 1 - i][8]) sf(size - 1 - i, 8, false); }

  const abits = [];
  for (const byte of fcw) for (let k = 7; k >= 0; k--) abits.push((byte >> k) & 1);
  let bi = 0, col = size - 1, up = true;
  while (col > 0) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = up ? (size - 1 - step) : step;
      for (const dc of [0, -1]) {
        const c = col + dc;
        if (!func[r][c]) {
          let bit = bi < abits.length ? abits[bi++] : 0;
          if ((r + c) % 2 === 0) bit ^= 1;
          mat[r][c] = Boolean(bit);
        }
      }
    }
    up = !up;
    col -= 2;
  }
  const fmt = 0x77C4;
  for (let i = 0; i < 6; i++) {
    const bit = Boolean((fmt >> i) & 1);
    mat[8][i] = bit;
    mat[size - 1 - i][8] = bit;
  }
  mat[8][7] = Boolean((fmt >> 6) & 1); mat[size - 7][8] = Boolean((fmt >> 6) & 1);
  mat[8][8] = Boolean((fmt >> 7) & 1); mat[8][size - 8] = Boolean((fmt >> 7) & 1);
  mat[7][8] = Boolean((fmt >> 8) & 1); mat[8][size - 7] = Boolean((fmt >> 8) & 1);
  for (let i = 9; i < 15; i++) {
    const bit = Boolean((fmt >> i) & 1);
    mat[14 - i][8] = bit;
    mat[8][size - 15 + i] = bit;
  }
  return mat;
}

function qrToSvg(text, pxSize) {
  const mat = makeQrMatrix(text);
  const sz = mat.length;
  let rects = '';
  for (let r = 0; r < sz; r++) {
    for (let c = 0; c < sz; c++) {
      if (mat[r][c]) rects += `<rect x="${c}" y="${r}" width="1" height="1"/>`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${pxSize}" height="${pxSize}" viewBox="0 0 ${sz} ${sz}" shape-rendering="crispEdges"><rect width="${sz}" height="${sz}" fill="#fff"/><g fill="#0f172a">${rects}</g></svg>`;
}

function code128ToSvg(text, w, hPx) {
  const runs = encodeCode128B(text);
  const tot = runs.reduce((a, b) => a + b, 0);
  let x = 0, rects = '';
  for (let i = 0; i < runs.length; i++) {
    if (i % 2 === 0) rects += `<rect x="${x}" y="0" width="${runs[i]}" height="48"/>`;
    x += runs[i];
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${hPx}" viewBox="0 0 ${tot} 48" preserveAspectRatio="none" shape-rendering="crispEdges"><g fill="#0f172a">${rects}</g></svg>`;
}

function parseJpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  let i = 2;
  while (i + 4 < buf.length) {
    if (buf[i] !== 0xFF) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xD8 || m === 0xD9 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
    const segLen = (buf[i + 2] << 8) | buf[i + 3];
    if (segLen < 2) break;
    if (m === 0xC0 || m === 0xC1 || m === 0xC2) {
      const h = (buf[i + 5] << 8) | buf[i + 6];
      const w = (buf[i + 7] << 8) | buf[i + 8];
      const comp = buf[i + 9];
      if (w > 0 && h > 0 && (comp === 1 || comp === 3)) return { w, h, comp };
    }
    i += 2 + segLen;
  }
  return null;
}

function decodePngToPdfImage(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50) return null;
    let off = 8, w = 0, h = 0, bd = 0, ct = 0, plte = null;
    const idatChunks = [];
    while (off + 8 <= buf.length) {
      const ln = buf.readUInt32BE(off);
      const ctype = buf.toString('ascii', off + 4, off + 8);
      const chunk = buf.slice(off + 8, off + 8 + ln);
      off += 12 + ln;
      if (ctype === 'IHDR') {
        w = chunk.readUInt32BE(0);
        h = chunk.readUInt32BE(4);
        bd = chunk[8];
        ct = chunk[9];
        if (bd !== 8 || chunk[12] !== 0) return null; // Only 8-bit non-interlaced
      } else if (ctype === 'PLTE') {
        plte = chunk;
      } else if (ctype === 'IDAT') {
        idatChunks.push(chunk);
      } else if (ctype === 'IEND') {
        break;
      }
    }
    const chMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
    const ch = chMap[ct];
    if (!w || !h || !ch) return null;
    const raw = zlib.inflateSync(Buffer.concat(idatChunks));
    const stride = w * ch;
    const prev = Buffer.alloc(stride);
    const rgb = Buffer.alloc(w * h * 3);
    let pos = 0, outPos = 0;
    const paeth = (a, b, c) => {
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
    };
    for (let y = 0; y < h; y++) {
      const flt = raw[pos++];
      const cur = Buffer.from(raw.slice(pos, pos + stride));
      pos += stride;
      if (flt === 1) {
        for (let i = ch; i < stride; i++) cur[i] = (cur[i] + cur[i - ch]) & 255;
      } else if (flt === 2) {
        for (let i = 0; i < stride; i++) cur[i] = (cur[i] + prev[i]) & 255;
      } else if (flt === 3) {
        for (let i = 0; i < stride; i++) {
          const a = i >= ch ? cur[i - ch] : 0;
          cur[i] = (cur[i] + ((a + prev[i]) >> 1)) & 255;
        }
      } else if (flt === 4) {
        for (let i = 0; i < stride; i++) {
          const a = i >= ch ? cur[i - ch] : 0;
          const b = prev[i];
          const c = i >= ch ? prev[i - ch] : 0;
          cur[i] = (cur[i] + paeth(a, b, c)) & 255;
        }
      }
      cur.copy(prev);
      for (let x = 0; x < w; x++) {
        if (ct === 2) {
          rgb[outPos++] = cur[x * 3]; rgb[outPos++] = cur[x * 3 + 1]; rgb[outPos++] = cur[x * 3 + 2];
        } else if (ct === 6) {
          const r = cur[x * 4], g = cur[x * 4 + 1], b = cur[x * 4 + 2], a = cur[x * 4 + 3];
          rgb[outPos++] = (r * a + 255 * (255 - a)) >> 8;
          rgb[outPos++] = (g * a + 255 * (255 - a)) >> 8;
          rgb[outPos++] = (b * a + 255 * (255 - a)) >> 8;
        } else if (ct === 0) {
          const g = cur[x]; rgb[outPos++] = g; rgb[outPos++] = g; rgb[outPos++] = g;
        } else if (ct === 4) {
          const g = cur[x * 2], a = cur[x * 2 + 1];
          const v = (g * a + 255 * (255 - a)) >> 8;
          rgb[outPos++] = v; rgb[outPos++] = v; rgb[outPos++] = v;
        } else if (ct === 3 && plte) {
          const idx = cur[x] * 3;
          rgb[outPos++] = plte[idx] || 255; rgb[outPos++] = plte[idx + 1] || 255; rgb[outPos++] = plte[idx + 2] || 255;
        }
      }
    }
    return { w, h, comp: 3, filter: '/FlateDecode', data: zlib.deflateSync(rgb) };
  } catch (e) {
    return null;
  }
}

function buildImagePdfXObj(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  const jpg = parseJpegInfo(buf);
  if (jpg) return { w: jpg.w, h: jpg.h, comp: jpg.comp, filter: '/DCTDecode', data: buf };
  return decodePngToPdfImage(buf);
}

let cachedLogoPdfObj = null;
function getLogoPdfObj() {
  if (!cachedLogoPdfObj) cachedLogoPdfObj = buildImagePdfXObj(ODAA_LOGO_BUF);
  return cachedLogoPdfObj;
}

function pdfEsc(s) {
  const clean = String(s == null ? '' : s).replace(/[^\x20-\x7E]/g, ' ');
  return clean.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

const PDF_ID_PALETTES = {
  crimson_gold:    [[0.46, 0.11, 0.10], [0.35, 0.07, 0.07], [0.96, 0.65, 0.08], [0.98, 0.85, 0.35]],
  imperial_purple: [[0.24, 0.09, 0.45], [0.16, 0.06, 0.33], [0.96, 0.68, 0.10], [0.98, 0.88, 0.42]],
  emerald_gold:    [[0.03, 0.35, 0.26], [0.02, 0.24, 0.18], [0.96, 0.68, 0.10], [0.98, 0.88, 0.42]],
  sapphire_silver: [[0.08, 0.18, 0.44], [0.05, 0.12, 0.32], [0.45, 0.72, 0.96], [0.82, 0.92, 1.00]],
  bronze_amber:    [[0.36, 0.15, 0.03], [0.24, 0.09, 0.02], [0.95, 0.62, 0.08], [0.98, 0.86, 0.38]],
  member_uniform:  [[0.06, 0.20, 0.40], [0.05, 0.32, 0.42], [0.14, 0.68, 0.92], [0.55, 0.88, 1.00]]
};

function generateA4IdSheetPdf(cards, verifyHost, customLogoBuf) {
  const MM = 72.0 / 25.4;
  const PAGE_W = 210 * MM, PAGE_H = 297 * MM;
  const CARD_W = 85.6 * MM, CARD_H = 54.0 * MM;
  const GAP_X = 6.0 * MM, GAP_Y = 9.0 * MM;
  const MARGIN_X = (PAGE_W - (CARD_W * 2 + GAP_X)) / 2;
  const MARGIN_Y = (PAGE_H - (CARD_H * 4 + GAP_Y * 3)) / 2;

  const objs = [];
  const addObj = buf => { objs.push(buf); return objs.length; };

  addObj(Buffer.from('<< /Type /Catalog /Pages 2 0 R >>')); // 1
  addObj(Buffer.alloc(0)); // 2: Pages placeholder
  addObj(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')); // 3
  addObj(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>')); // 4
  addObj(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold >>')); // 5

  const logoImg = (customLogoBuf && buildImagePdfXObj(customLogoBuf)) || getLogoPdfObj();
  let logoObjId = 0;
  if (logoImg) {
    const hdr = Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${logoImg.w} /Height ${logoImg.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter ${logoImg.filter} /Length ${logoImg.data.length} >>\nstream\n`);
    logoObjId = addObj(Buffer.concat([hdr, logoImg.data, Buffer.from('\nendstream')]));
  }

  // Embed each unique photo once
  const photoObjMap = new Map();
  for (const c of cards) {
    if (c.photoBuf && !photoObjMap.has(c.photoKey)) {
      const pImg = buildImagePdfXObj(c.photoBuf);
      if (pImg) {
        const cs = pImg.comp === 1 ? '/DeviceGray' : '/DeviceRGB';
        const hdr = Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${pImg.w} /Height ${pImg.h} /ColorSpace ${cs} /BitsPerComponent 8 /Filter ${pImg.filter} /Length ${pImg.data.length} >>\nstream\n`);
        photoObjMap.set(c.photoKey, addObj(Buffer.concat([hdr, pImg.data, Buffer.from('\nendstream')])));
      }
    }
  }

  const pageIds = [];
  for (let start = 0; start < cards.length; start += 4) {
    const chunk = cards.slice(start, start + 4);
    const ops = [];
    const xObjRefs = [];
    if (logoObjId) xObjRefs.push(`/ImLogo ${logoObjId} 0 R`);

    const rgbFill = c => ops.push(`${c[0].toFixed(3)} ${c[1].toFixed(3)} ${c[2].toFixed(3)} rg`);
    const rgbStroke = c => ops.push(`${c[0].toFixed(3)} ${c[1].toFixed(3)} ${c[2].toFixed(3)} RG`);
    const rectFill = (x, y, w, h, c) => { rgbFill(c); ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`); };
    const rectStroke = (x, y, w, h, c, lw = 1.0) => { rgbStroke(c); ops.push(`${lw.toFixed(2)} w ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re S`); };
    const drawText = (x, y, txt, font = '/F2', size = 8, c = [1, 1, 1]) => {
      rgbFill(c);
      ops.push(`BT ${font} ${size.toFixed(2)} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${pdfEsc(txt)}) Tj ET`);
    };

    chunk.forEach((card, idx) => {
      const topY = PAGE_H - MARGIN_Y - idx * (CARD_H + GAP_Y);
      const y0 = topY - CARD_H;
      const fx = MARGIN_X;
      const bx = MARGIN_X + CARD_W + GAP_X;
      const [bg1, bg2, acc, goldHi] = PDF_ID_PALETTES[card.style] || PDF_ID_PALETTES.member_uniform;

      // ===== FRONT =====
      rectFill(fx, y0, CARD_W, CARD_H, bg1);
      rectFill(fx, y0, CARD_W, CARD_H * 0.42, bg2);
      rectStroke(fx + 0.8, y0 + 0.8, CARD_W - 1.6, CARD_H - 1.6, acc, 1.5);
      rectStroke(fx + 3.2, y0 + 3.2, CARD_W - 6.4, CARD_H - 6.4, goldHi, 0.6);

      const hdrH = 26.0;
      const hdrY = y0 + CARD_H - hdrH - 3.2;
      ops.push(`${acc[0].toFixed(3)} ${acc[1].toFixed(3)} ${acc[2].toFixed(3)} RG 0.5 w ${(fx + 4).toFixed(2)} ${hdrY.toFixed(2)} m ${(fx + CARD_W - 4).toFixed(2)} ${hdrY.toFixed(2)} l S`);
      rectFill(fx + 7, hdrY + 3, 20, 20, [1, 1, 1]);
      rectStroke(fx + 7, hdrY + 3, 20, 20, acc, 1.0);
      if (logoObjId) ops.push(`q 18 0 0 18 ${(fx + 8).toFixed(2)} ${(hdrY + 4).toFixed(2)} cm /ImLogo Do Q`);

      drawText(fx + 31, hdrY + 15.5, 'MADDA WALABU UNIVERSITY', '/F3', 8.2, [1.0, 0.96, 0.82]);
      drawText(fx + 31, hdrY + 8.5, card.isLeader ? 'SIIKKOO-MANDOO · VIP LEADERSHIP BADGE' : 'SIIKKOO-MANDOO · OFFICIAL MEMBER ID', '/F2', 5.2, goldHi);
      drawText(fx + 31, hdrY + 3.0, 'OFFICIAL ASSOCIATION IDENTIFICATION', '/F1', 4.2, [0.90, 0.92, 0.96]);

      rectFill(fx + CARD_W - 26, hdrY + 4, 19, 18, [1, 1, 1]);
      rectStroke(fx + CARD_W - 26, hdrY + 4, 19, 18, acc, 0.9);
      drawText(fx + CARD_W - 23.5, hdrY + 10.5, 'MWU', '/F2', 5.8, [0.06, 0.09, 0.16]);

      // Photo
      const px = fx + 8, py = y0 + 34, pwPt = 46, phPt = 54;
      rectFill(px - 1, py - 1, pwPt + 2, phPt + 2, acc);
      const pObjId = photoObjMap.get(card.photoKey);
      if (pObjId) {
        const imName = `/ImP${idx}`;
        xObjRefs.push(`${imName} ${pObjId} 0 R`);
        ops.push(`q ${pwPt.toFixed(2)} 0 0 ${phPt.toFixed(2)} ${px.toFixed(2)} ${py.toFixed(2)} cm ${imName} Do Q`);
      } else {
        rectFill(px, py, pwPt, phPt, [0.89, 0.91, 0.94]);
        drawText(px + 9, py + 24, 'PHOTO', '/F2', 7.0, [0.39, 0.45, 0.55]);
      }

      rectFill(px - 1, py - 8, pwPt + 2, 7.5, acc);
      drawText(px + 2.5, py - 6.0, card.isLeader ? 'LEADER VERIFIED' : 'OFFICIAL MEMBER', '/F2', 4.3, [0.12, 0.05, 0.02]);

      rectFill(px - 1, y0 + 7, pwPt + 2, 16, [0.04, 0.06, 0.12]);
      rectStroke(px - 1, y0 + 7, pwPt + 2, 16, acc, 0.5);
      drawText(px + 1.5, y0 + 16.5, `Valid From: ${card.validFrom}`, '/F1', 4.3, [0.98, 0.95, 0.85]);
      drawText(px + 1.5, y0 + 9.5, `Valid To:   ${card.validTo}`, '/F1', 4.3, [0.98, 0.95, 0.85]);

      // Info Column
      const ix = fx + 60, iw = 132;
      rectFill(ix, y0 + 78, iw, 12.5, acc);
      drawText(ix + 6, y0 + 81.8, String(card.roleTitle || '').slice(0, 30), '/F2', 6.0, [0.10, 0.04, 0.02]);

      drawText(ix, y0 + 70.5, 'FULL NAME', '/F2', 4.3, goldHi);
      drawText(ix, y0 + 61.5, String(card.name || '').toUpperCase().slice(0, 26), '/F3', 8.2, [1, 1, 1]);

      drawText(ix, y0 + 53.0, 'ID NUMBER', '/F2', 4.2, goldHi);
      drawText(ix, y0 + 45.8, String(card.idNo || ''), '/F2', 5.8, [1, 1, 1]);
      drawText(ix + 68, y0 + 53.0, 'PHONE', '/F2', 4.2, goldHi);
      drawText(ix + 68, y0 + 45.8, String(card.phone || ''), '/F2', 5.8, [1, 1, 1]);

      rectFill(ix, y0 + 26, iw, 16, [0.04, 0.06, 0.12]);
      rectStroke(ix, y0 + 26, iw, 16, acc, 0.5);
      drawText(ix + 4, y0 + 36.2, 'DEPARTMENT & CAMPUS', '/F2', 4.0, goldHi);
      drawText(ix + 4, y0 + 29.0, `${card.department} · ${card.campusLabel}`.slice(0, 34), '/F2', 5.6, [1, 1, 1]);

      rectFill(ix, y0 + 7, iw, 16, [0.04, 0.06, 0.12]);
      rectStroke(ix, y0 + 7, iw, 16, acc, 0.5);
      drawText(ix + 4, y0 + 17.2, 'UNIVERSITY STUDENT ID / DORM', '/F2', 4.0, goldHi);
      drawText(ix + 4, y0 + 10.0, `${card.studentId} · ${card.dorm}`.slice(0, 34), '/F2', 5.6, [1, 1, 1]);

      // Right Medal + QR
      const rx = fx + CARD_W - 43;
      rectFill(rx + 6, y0 + 62, 22, 22, acc);
      rectStroke(rx + 6, y0 + 62, 22, 22, [1, 1, 1], 0.9);
      drawText(rx + 10, y0 + 72, card.isLeader ? 'VIP' : 'MWU', '/F2', 5.8, [0.10, 0.04, 0.02]);
      drawText(rx + 8.5, y0 + 65.5, 'VERIFIED', '/F2', 3.5, [0.10, 0.04, 0.02]);

      const qrBoxX = rx, qrBoxY = y0 + 7, qrBoxS = 36;
      rectFill(qrBoxX, qrBoxY, qrBoxS, qrBoxS + 6, [1, 1, 1]);
      rectStroke(qrBoxX, qrBoxY, qrBoxS, qrBoxS + 6, acc, 0.8);
      const qmat = makeQrMatrix(verifyHost + encodeURIComponent(card.idNo));
      const qsz = qmat.length;
      const cell = (qrBoxS - 4) / qsz;
      rgbFill([0.06, 0.09, 0.16]);
      for (let r = 0; r < qsz; r++) {
        for (let c = 0; c < qsz; c++) {
          if (qmat[r][c]) {
            ops.push(`${(qrBoxX + 2 + c * cell).toFixed(2)} ${(qrBoxY + 6 + (qsz - 1 - r) * cell).toFixed(2)} ${cell.toFixed(2)} ${cell.toFixed(2)} re f`);
          }
        }
      }
      drawText(qrBoxX + 4, qrBoxY + 1.5, 'VERIFY SCAN', '/F2', 4.0, [0.06, 0.09, 0.16]);

      // ===== BACK =====
      rectFill(bx, y0, CARD_W, CARD_H, bg1);
      rectFill(bx, y0, CARD_W, CARD_H * 0.42, bg2);
      rectStroke(bx + 0.8, y0 + 0.8, CARD_W - 1.6, CARD_H - 1.6, acc, 1.5);
      rectStroke(bx + 3.2, y0 + 3.2, CARD_W - 6.4, CARD_H - 6.4, goldHi, 0.6);

      ops.push(`${acc[0].toFixed(3)} ${acc[1].toFixed(3)} ${acc[2].toFixed(3)} RG 0.5 w ${(bx + 4).toFixed(2)} ${hdrY.toFixed(2)} m ${(bx + CARD_W - 4).toFixed(2)} ${hdrY.toFixed(2)} l S`);
      rectFill(bx + 7, hdrY + 3, 20, 20, [1, 1, 1]);
      rectStroke(bx + 7, hdrY + 3, 20, 20, acc, 1.0);
      if (logoObjId) ops.push(`q 18 0 0 18 ${(bx + 8).toFixed(2)} ${(hdrY + 4).toFixed(2)} cm /ImLogo Do Q`);
      drawText(bx + 31, hdrY + 15.5, 'MADDA WALABU UNIVERSITY', '/F3', 8.2, [1.0, 0.96, 0.82]);
      drawText(bx + 31, hdrY + 7.5, `SIIKKOO-MANDOO · ${String(card.roleTitle || '').slice(0, 24)}`, '/F2', 5.2, goldHi);
      rectFill(bx + CARD_W - 26, hdrY + 4, 19, 18, [1, 1, 1]);
      rectStroke(bx + CARD_W - 26, hdrY + 4, 19, 18, acc, 0.9);
      drawText(bx + CARD_W - 23.5, hdrY + 10.5, 'MWU', '/F2', 5.8, [0.06, 0.09, 0.16]);

      // Barcode Box (Strictly Contained)
      const bcX = bx + 8, bcY = y0 + 36, bcW = 94, bcH = 56;
      rectFill(bcX, bcY, bcW, bcH, [1, 1, 1]);
      rectStroke(bcX, bcY, bcW, bcH, acc, 0.9);
      drawText(bcX + 28, bcY + bcH - 8, 'ID NUMBER', '/F2', 4.6, [0.39, 0.45, 0.55]);

      const runs = encodeCode128B(card.idNo);
      const totMod = runs.reduce((a, b) => a + b, 0);
      const modW = (bcW - 10) / totMod;
      let curBx = bcX + 5;
      rgbFill([0.06, 0.09, 0.16]);
      for (let ri = 0; ri < runs.length; ri++) {
        const wPt = runs[ri] * modW;
        if (ri % 2 === 0) ops.push(`${curBx.toFixed(2)} ${(bcY + 18).toFixed(2)} ${wPt.toFixed(2)} 27.00 re f`);
        curBx += wPt;
      }
      drawText(bcX + 14, bcY + 10.5, String(card.idNo || ''), '/F2', 6.2, [0.06, 0.09, 0.16]);
      drawText(bcX + 12, bcY + 4.0, String(card.name || '').toUpperCase().slice(0, 24), '/F2', 4.6, [0.28, 0.33, 0.41]);

      // Terms
      const tx = bx + 108;
      drawText(tx, y0 + 84, 'TERMS & CONDITIONS', '/F2', 5.5, goldHi);
      const terms = [
        '• Property of Siikkoo-Mandoo Students',
        '  Association, Madda Walabu University.',
        '• Non-transferable; must be presented',
        '  at official assemblies & services.',
        '• Report lost/stolen card immediately',
        '  to the Association Office at MWU.',
        '• If found, return to Siikkoo-Mandoo',
        '  Students Association, MWU.'
      ];
      terms.forEach((tl, ti) => drawText(tx, y0 + 76 - ti * 5.6, tl, '/F1', 4.3, [0.98, 0.95, 0.85]));

      // Signatures + Back QR + Gold Bar
      ops.push(`${goldHi[0].toFixed(3)} ${goldHi[1].toFixed(3)} ${goldHi[2].toFixed(3)} RG 0.5 w ${(bx + 8).toFixed(2)} ${(y0 + 23).toFixed(2)} m ${(bx + 76).toFixed(2)} ${(y0 + 23).toFixed(2)} l S`);
      drawText(bx + 10, y0 + 17.5, "Cardholder's signature", '/F1', 4.3, goldHi);
      ops.push(`${goldHi[0].toFixed(3)} ${goldHi[1].toFixed(3)} ${goldHi[2].toFixed(3)} RG 0.5 w ${(bx + 84).toFixed(2)} ${(y0 + 23).toFixed(2)} m ${(bx + 152).toFixed(2)} ${(y0 + 23).toFixed(2)} l S`);
      drawText(bx + 86, y0 + 17.5, 'Association President', '/F1', 4.3, goldHi);

      const bqrX = bx + CARD_W - 34, bqrY = y0 + 15, bqrS = 25;
      rectFill(bqrX, bqrY, bqrS, bqrS, [1, 1, 1]);
      rectStroke(bqrX, bqrY, bqrS, bqrS, acc, 0.7);
      const bcell = (bqrS - 3) / qsz;
      rgbFill([0.06, 0.09, 0.16]);
      for (let r = 0; r < qsz; r++) {
        for (let c = 0; c < qsz; c++) {
          if (qmat[r][c]) {
            ops.push(`${(bqrX + 1.5 + c * bcell).toFixed(2)} ${(bqrY + 1.5 + (qsz - 1 - r) * bcell).toFixed(2)} ${bcell.toFixed(2)} ${bcell.toFixed(2)} re f`);
          }
        }
      }

      rectFill(bx + 6, y0 + 4.5, CARD_W - 12, 8.5, acc);
      drawText(bx + 42, y0 + 6.8, `VALID FROM ${card.validFrom}  •  VALID TO ${card.validTo}`, '/F2', 4.6, [0.10, 0.04, 0.02]);
    });

    const streamComp = zlib.deflateSync(Buffer.from(ops.join('\n'), 'latin1'));
    const cId = addObj(Buffer.concat([Buffer.from(`<< /Filter /FlateDecode /Length ${streamComp.length} >>\nstream\n`), streamComp, Buffer.from('\nendstream')]));
    const pId = addObj(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W.toFixed(2)} ${PAGE_H.toFixed(2)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> /XObject << ${xObjRefs.join(' ')} >> >> /Contents ${cId} 0 R >>`));
    pageIds.push(pId);
  }

  objs[1] = Buffer.from(`<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);

  const chunks = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let byteLen = chunks[0].length;
  const offsets = [0];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(byteLen);
    const hdr = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const ftr = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(hdr, objs[i], ftr);
    byteLen += hdr.length + objs[i].length + ftr.length;
  }
  const xrefPos = byteLen;
  const xrefLines = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`);
  chunks.push(Buffer.from(xrefLines.join(''), 'latin1'));
  return Buffer.concat(chunks);
}

const WORD_ID_COLORS = {
  crimson_gold:    { bg: '#691916', acc: '#f59e0b', hi: '#fde68a' },
  imperial_purple: { bg: '#2e1065', acc: '#f59e0b', hi: '#fde68a' },
  emerald_gold:    { bg: '#064e3b', acc: '#f59e0b', hi: '#fde68a' },
  sapphire_silver: { bg: '#0f172a', acc: '#38bdf8', hi: '#bae6fd' },
  bronze_amber:    { bg: '#451a03', acc: '#f59e0b', hi: '#fde68a' },
  member_uniform:  { bg: '#0b2545', acc: '#38bdf8', hi: '#bae6fd' }
};

function generateA4IdSheetWord(cards, verifyHost, customLogoDataUri) {
  const logoUri = customLogoDataUri || ('data:image/png;base64,' + ODAA_LOGO_BUF.toString('base64'));
  const defaultPhotoUri = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='90' height='108' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23e2e8f0'/%3E%3Ctext x='50' y='62' font-size='44' text-anchor='middle'%3E👤%3C/text%3E%3C/svg%3E";
  let pagesHtml = '';

  for (let i = 0; i < cards.length; i += 4) {
    const chunk = cards.slice(i, i + 4);
    const brk = (i + 4 < cards.length) ? 'page-break-after:always;' : '';
    pagesHtml += `<table style="width:177.2mm;border-collapse:collapse;margin:0 auto;${brk}">`;
    for (const c of chunk) {
      const pal = WORD_ID_COLORS[c.style] || WORD_ID_COLORS.member_uniform;
      const pUri = c.photoDataUri || defaultPhotoUri;
      const qrFront = 'data:image/svg+xml;base64,' + Buffer.from(qrToSvg(verifyHost + encodeURIComponent(c.idNo), 54)).toString('base64');
      const qrBack = 'data:image/svg+xml;base64,' + Buffer.from(qrToSvg(verifyHost + encodeURIComponent(c.idNo), 44)).toString('base64');
      const bcSvg = 'data:image/svg+xml;base64,' + Buffer.from(code128ToSvg(c.idNo, 145, 36)).toString('base64');

      const frontCell = `
        <table style="width:85.6mm;height:54mm;background:${pal.bg};color:#fff;border:2px solid ${pal.acc};border-collapse:collapse;font-family:Arial,sans-serif;">
          <tr>
            <td colspan="3" style="padding:4px 7px;border-bottom:1px solid ${pal.acc};">
              <table style="width:100%;border-collapse:collapse;"><tr>
                <td style="width:28px;"><img src="${logoUri}" width="24" height="24" style="background:#fff;border-radius:12px;border:1px solid ${pal.acc};"></td>
                <td style="color:#fef3c7;font-size:8.5pt;font-weight:bold;line-height:1.15;">MADDA WALABU UNIVERSITY<br><span style="color:${pal.hi};font-size:6pt;">${c.isLeader ? 'SIIKKOO-MANDOO · VIP LEADERSHIP BADGE' : 'SIIKKOO-MANDOO · OFFICIAL MEMBER ID'}</span></td>
                <td style="width:28px;text-align:center;background:#fff;color:#0f172a;font-size:6.5pt;font-weight:bold;border:1px solid ${pal.acc};">MWU</td>
              </tr></table>
            </td>
          </tr>
          <tr>
            <td style="width:24mm;padding:5px;vertical-align:top;text-align:center;">
              <img src="${pUri}" width="66" height="78" style="border:1.5px solid ${pal.acc};object-fit:cover;"><br>
              <div style="background:${pal.acc};color:#1f0a05;font-size:5.5pt;font-weight:bold;padding:1.5px 3px;margin-top:2px;">${c.isLeader ? 'LEADER VERIFIED' : 'OFFICIAL MEMBER'}</div>
              <div style="font-size:5.2pt;color:#fef3c7;margin-top:2px;line-height:1.25;">From: <b>${h(c.validFrom)}</b><br>To: <b>${h(c.validTo)}</b></div>
            </td>
            <td style="padding:5px 4px;vertical-align:top;">
              <div style="background:${pal.acc};color:#1f0a05;font-size:6.5pt;font-weight:bold;text-align:center;padding:2px 4px;margin-bottom:3px;">${h(c.roleTitle)}</div>
              <div style="font-size:5pt;color:${pal.hi};">FULL NAME</div>
              <div style="font-size:8.5pt;font-weight:bold;color:#fff;margin-bottom:3px;">${h(c.name)}</div>
              <div style="font-size:5pt;color:${pal.hi};">ID NUMBER &amp; PHONE</div>
              <div style="font-size:6.5pt;font-weight:bold;color:#fff;margin-bottom:3px;">${h(c.idNo)} · ${h(c.phone)}</div>
              <div style="background:rgba(0,0,0,0.28);border:1px solid ${pal.acc};padding:2.5px 4px;font-size:5.8pt;margin-bottom:3px;">
                <span style="color:${pal.hi};font-size:4.8pt;">DEPARTMENT &amp; CAMPUS</span><br><b>${h(c.department)} · ${h(c.campusLabel)}</b>
              </div>
              <div style="background:rgba(0,0,0,0.28);border:1px solid ${pal.acc};padding:2.5px 4px;font-size:5.8pt;">
                <span style="color:${pal.hi};font-size:4.8pt;">UNIVERSITY STUDENT ID / DORM</span><br><b>${h(c.studentId)} · ${h(c.dorm)}</b>
              </div>
            </td>
            <td style="width:16mm;padding:5px 5px 5px 0;vertical-align:bottom;text-align:center;">
              <div style="background:#fff;padding:2px;border:1px solid ${pal.acc};"><img src="${qrFront}" width="46" height="46"><div style="font-size:4.5pt;color:#0f172a;font-weight:bold;">VERIFY</div></div>
            </td>
          </tr>
        </table>`;

      const backCell = `
        <table style="width:85.6mm;height:54mm;background:${pal.bg};color:#fff;border:2px solid ${pal.acc};border-collapse:collapse;font-family:Arial,sans-serif;">
          <tr>
            <td colspan="2" style="padding:4px 7px;border-bottom:1px solid ${pal.acc};">
              <table style="width:100%;border-collapse:collapse;"><tr>
                <td style="width:28px;"><img src="${logoUri}" width="24" height="24" style="background:#fff;border-radius:12px;border:1px solid ${pal.acc};"></td>
                <td style="color:#fef3c7;font-size:8.5pt;font-weight:bold;line-height:1.15;">MADDA WALABU UNIVERSITY<br><span style="color:${pal.hi};font-size:6pt;">SIIKKOO-MANDOO · ${h(c.roleTitle)}</span></td>
                <td style="width:28px;text-align:center;background:#fff;color:#0f172a;font-size:6.5pt;font-weight:bold;border:1px solid ${pal.acc};">MWU</td>
              </tr></table>
            </td>
          </tr>
          <tr>
            <td style="width:42mm;padding:6px;vertical-align:top;">
              <div style="background:#fff;color:#0f172a;border:1px solid ${pal.acc};padding:4px;text-align:center;">
                <div style="font-size:5.5pt;color:#64748b;font-weight:bold;">ID NUMBER</div>
                <img src="${bcSvg}" width="136" height="34" style="margin:2px 0;"><br>
                <div style="font-size:7pt;font-weight:bold;">${h(c.idNo)}</div>
                <div style="font-size:5.5pt;color:#475569;">${h(c.name)}</div>
              </div>
            </td>
            <td style="padding:6px 6px 6px 2px;vertical-align:top;font-size:5.6pt;color:#fef3c7;line-height:1.35;">
              <b style="color:${pal.hi};font-size:6.2pt;">TERMS &amp; CONDITIONS</b><br>
              • Property of Siikkoo-Mandoo Students Association, MWU.<br>
              • Non-transferable; present at official assemblies.<br>
              • Report lost/stolen card to Association Office.<br>
              • If found, return to Siikkoo-Mandoo, MWU.
            </td>
          </tr>
          <tr>
            <td colspan="2" style="padding:0 7px 3px;">
              <table style="width:100%;border-collapse:collapse;"><tr>
                <td style="font-size:5.2pt;color:${pal.hi};vertical-align:bottom;">___________________<br>Cardholder signature</td>
                <td style="font-size:5.2pt;color:${pal.hi};vertical-align:bottom;">___________________<br>Association President</td>
                <td style="width:42px;text-align:right;"><img src="${qrBack}" width="36" height="36" style="background:#fff;padding:1.5px;border:1px solid ${pal.acc};"></td>
              </tr></table>
            </td>
          </tr>
          <tr>
            <td colspan="2" style="background:${pal.acc};color:#1f0a05;font-size:5.5pt;font-weight:bold;text-align:center;padding:2px;">
              VALID FROM ${h(c.validFrom)} &nbsp;•&nbsp; VALID TO ${h(c.validTo)}
            </td>
          </tr>
        </table>`;

      pagesHtml += `<tr>
        <td style="width:85.6mm;height:54mm;padding:0 3mm 6mm 0;vertical-align:top;">${frontCell}</td>
        <td style="width:85.6mm;height:54mm;padding:0 0 6mm 3mm;vertical-align:top;">${backCell}</td>
      </tr>`;
    }
    pagesHtml += '</table>';
  }

  return Buffer.from(
    '\uFEFF' +
    `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">` +
    `<head><meta charset="utf-8"><style>@page Section1 { size: 210mm 297mm; margin: 14mm 16mm 14mm 16mm; } div.Section1 { page: Section1; } body { margin:0; padding:0; }</style></head>` +
    `<body><div class="Section1">${pagesHtml}</div></body></html>`,
    'utf8'
  );
}


const exportCache = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of exportCache.entries()) {
    if (v.expires < now) exportCache.delete(k);
  }
}, 60 * 1000);

app.post('/api/export-file', (req, res) => {
  try {
    const b = req.body || {};
    const b64 = String(b.data_b64 || '');
    const mime = String(b.mime || 'application/octet-stream').slice(0, 120);
    const rawName = String(b.filename || 'download.pdf').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 100) || 'download.pdf';
    if (!b64) return res.status(400).json({ ok: false, error: 'Missing file data' });
    const cleanB64 = b64.includes(',') ? b64.split(',').pop() : b64;
    const buf = Buffer.from(cleanB64, 'base64');
    const token = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    exportCache.set(token, { buf, mime, filename: rawName, expires: Date.now() + 10 * 60 * 1000 });
    res.json({ ok: true, url: '/download-export/' + token + '/' + encodeURIComponent(rawName) });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err && err.message) || 'Export error' });
  }
});

app.get('/download-export/:token/:filename', (req, res) => {
  const item = exportCache.get(String(req.params.token || ''));
  if (!item) return res.status(404).send('Download link expired. Please click Download again.');
  res.set('Content-Type', item.mime);
  res.set('Content-Disposition', `attachment; filename="${item.filename}"`);
  res.set('Content-Length', String(item.buf.length));
  res.send(item.buf);
});

app.get('/healthz', (req, res) => res.status(200).send('OK'));

app.get('/lang/:l', (req, res) => {
  if (['om', 'am', 'en'].includes(req.params.l)) req.session.lang = req.params.l;
  res.redirect(req.get('referer') || '/');
});

// ---------- UNIFIED ALLS-STYLE LOGIN ----------
function renderAllsLogin(req) {
  const l = L(req);
  let err = '';
  if (req.query.e === 'db') err = `<div class="err">⚠️ ${h(tr(req, 'err_db_login'))}</div>`;
  else if (req.query.e) err = `<div class="err">${h(tr(req, 'err_login'))}</div>`;

  return page(req, tr(req, 'login'), `
    <div class="alls-login-wrap">
      <!-- Top-Left 3-Language Switcher right above the Login Card -->
      <div class="login-top-lang">
        ${langSwitcherHtml(l)}
        <div class="header-tools">
          <button class="theme-btn" onclick="cycleBgTheme()" title="${h(tr(req, 'theme_bg'))}">🎨</button>
          <button id="themeToggle" class="theme-btn" onclick="toggleTheme()">🌙</button>
        </div>
      </div>

      <div class="alls-card">
        <div class="alls-top-bar"></div>
        <div class="alls-logo-ring"><div class="alls-logo-core" style="padding:5px;overflow:hidden;"><img src="/logo.png" alt="Odaa Logo" style="width:100%;height:100%;object-fit:contain;border-radius:18px;"></div></div>
        <h2 class="alls-title">${h(tr(req, 'site'))}</h2>
        <div style="text-align:center;"><span class="alls-pill">✦ ${h(tr(req, 'portal_pill'))}</span></div>
        ${err}
        <form method="POST" action="/login">
          <input type="hidden" name="login_role" id="loginRoleInput" value="student">
          <span class="alls-label">${h(tr(req, 'choose_role'))}</span>
          <div class="alls-role-grid">
            <div class="alls-role-card active" onclick="pickRole(this,'student')"><span class="r-check">✓</span><span class="r-ico">🎓</span><span class="r-txt">${h(tr(req, 'role_student'))}</span></div>
            <div class="alls-role-card" onclick="pickRole(this,'campus_rep')"><span class="r-check">✓</span><span class="r-ico">🏛️</span><span class="r-txt">${h(tr(req, 'role_campus_rep'))}</span></div>
            <div class="alls-role-card" onclick="pickRole(this,'committee')"><span class="r-check">✓</span><span class="r-ico">👥</span><span class="r-txt">${h(tr(req, 'role_committee'))}</span></div>
            <div class="alls-role-card" onclick="pickRole(this,'admin')"><span class="r-check">✓</span><span class="r-ico">🛡️</span><span class="r-txt">${h(tr(req, 'role_admin'))}</span></div>
          </div>
          <span class="alls-label">${h(tr(req, 'id_or_user'))}</span>
          <div class="input-ico-wrap"><span class="ico">🪪</span><input name="u" id="loginUserInput" required placeholder="${h(tr(req, 'ph_student_id'))}" autocomplete="username"></div>
          <span class="alls-label">${h(tr(req, 'pass_or_pin'))}</span>
          <div class="input-ico-wrap"><span class="ico">🔒</span><input name="p" type="password" required placeholder="${h(tr(req, 'ph_pass'))}" autocomplete="current-password"></div>
          <button type="submit" class="btn-alls-primary">${h(tr(req, 'sign_in_btn'))}</button>
        </form>
        <a href="/sikkoo-mandoo-register" class="btn-alls-green">📝 ${h(tr(req, 'new_student_reg'))}</a>
        <a href="/forgot-password" class="btn-alls-forgot">🔑 ${h(tr(req, 'forgot_pass'))}</a>
        <div style="display:flex; justify-content:center; gap:16px; margin-top:16px; font-size:12.5px; font-weight:750;">
          <a href="/about">🏛️ ${h(tr(req, 'about'))}</a>
          <a href="/campuses">📍 ${h(tr(req, 'campuses'))}</a>
        </div>
      </div>
    </div>
    <script>
      function pickRole(el, role){
        document.querySelectorAll('.alls-role-card').forEach(c => c.classList.remove('active'));
        el.classList.add('active');
        document.getElementById('loginRoleInput').value = role;
        document.getElementById('loginUserInput').placeholder = role === 'student' ? ${JSON.stringify(tr(req, 'ph_student_id'))} : ${JSON.stringify(tr(req, 'ph_staff_user'))};
      }
    </script>
  `, { authBg: true, hideHeader: true, hideFooter: true });
}

app.get('/', (req, res) => { if (req.session.mid) return res.redirect('/student-dashboard'); if (req.session.sr) return res.redirect('/admin'); res.send(renderAllsLogin(req)); });
app.get('/login', (req, res) => { if (req.session.mid) return res.redirect('/student-dashboard'); if (req.session.sr) return res.redirect('/admin'); res.send(renderAllsLogin(req)); });
app.get('/admin-login', (req, res) => res.redirect('/login'));

const fails = new Map();
function limited(req, res) {
  const f = fails.get(req.ip) || { n: 0, t: Date.now() };
  if (Date.now() - f.t > 9e5) { f.n = 0; f.t = Date.now(); }
  if (f.n >= 10) { res.status(429).send('Too many login attempts. Please wait 15 minutes.'); return null; }
  return f;
}

app.post('/login', async (req, res) => {
  try {
    const f = limited(req, res); if (!f) return;
    const body = req.body || {};
    const roleChoice = String(body.login_role || 'student'), u = String(body.u || '').trim(), pw = String(body.p || '');
    const isAdminCred = (u.toLowerCase() === 'admin' && pw === 'sikomando123') ||
      (process.env.ADMIN_USER && u.toLowerCase() === String(process.env.ADMIN_USER).toLowerCase() && pw === process.env.ADMIN_PASS);

    if (isAdminCred) {
      req.session.mid = null; req.session.sr = 'central_admin'; req.session.sname = 'Central Admin'; req.session.campus = null;
      await logAudit(req, 'STAFF_LOGIN', 'admin', 'Central Admin signed in');
      return req.session.save(() => res.redirect('/admin'));
    }

    if (roleChoice !== 'student') {
      const [st] = await q(`SELECT * FROM staff WHERE LOWER(username)=LOWER($1) AND active=1`, [u]);
      if (st && bcrypt.compareSync(pw, st.password)) {
        req.session.mid = null; req.session.sr = st.role; req.session.sname = st.name; req.session.campus = CENTRAL.includes(st.role) ? null : st.campus;
        await logAudit(req, 'STAFF_LOGIN', st.username, `Role: ${st.role}`);
        return req.session.save(() => res.redirect('/admin'));
      }
    } else {
      const [m] = await q(`SELECT * FROM members WHERE UPPER(member_no)=UPPER($1) OR UPPER(student_id)=UPPER($1)`, [u]);
      if (m && bcrypt.compareSync(pw, m.password)) {
        req.session.sr = null; req.session.mid = m.member_no; req.session.campus = m.campus;
        await logAudit(req, 'MEMBER_LOGIN', m.member_no, 'Member login');
        return req.session.save(() => res.redirect('/student-dashboard'));
      }
      if (!m && dbOffline) {
        return res.redirect('/login?e=db');
      }
    }
    f.n++; fails.set(req.ip, f);
    return res.redirect('/login?e=1');
  } catch (err) {
    console.error('Login handler error:', err && err.message);
    if (!res.headersSent) res.redirect('/login?e=1');
  }
});

app.get('/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

// ---------- FORGOT PASSWORD & REGISTRATION ----------
app.get('/forgot-password', (req, res) => {
  const newPass = req.query.np || '', name = req.query.nm || '';
  res.send(page(req, 'Password Recovery', `
    <div class="alls-login-wrap"><div class="alls-card">
      <div class="alls-top-bar"></div><div class="alls-logo-ring"><div class="alls-logo-core">🔑</div></div>
      <h2 class="alls-title">Password Reset</h2>
      ${newPass ? `<div class="msgok"><strong>✅ New password for ${h(name)}:</strong><div style="font-size:1.5rem;font-weight:800;letter-spacing:2px;text-align:center;margin:10px 0;padding:10px;border:2px dashed #10b981;border-radius:12px;">${h(newPass)}</div></div><a href="/login" class="btn-alls-primary" style="display:block;text-align:center;">Go to Login →</a>`
      : `${req.query.e ? `<div class="err">No matching member found.</div>` : ''}<form method="POST" action="/forgot-password"><span class="alls-label">STUDENT ID</span><div class="input-ico-wrap"><span class="ico">🪪</span><input name="student_id" required></div><span class="alls-label">ZONE / WOREDA</span><div class="input-ico-wrap"><span class="ico">📍</span><input name="zone_woreda" required></div><button class="btn-alls-primary">Generate New Password</button></form><p style="text-align:center;margin-top:16px;"><a href="/login">← Back to Login</a></p>`}
    </div></div>
  `, { authBg: true, hideHeader: true, hideFooter: true }));
});

app.post('/forgot-password', async (req, res) => {
  const sid = String(req.body.student_id || '').trim(), zone = String(req.body.zone_woreda || '').trim().toLowerCase();
  const [m] = await q(`SELECT * FROM members WHERE UPPER(student_id)=UPPER($1) AND LOWER(COALESCE(zone_woreda,'')) LIKE $2`, [sid, '%' + zone + '%']);
  if (!m) return res.redirect('/forgot-password?e=1');
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let temp = ''; for (let i = 0; i < 8; i++) temp += chars[Math.floor(Math.random() * chars.length)];
  await q(`UPDATE members SET password=$1 WHERE id=$2`, [bcrypt.hashSync(temp, 10), m.id]);
  res.redirect(`/forgot-password?np=${encodeURIComponent(temp)}&nm=${encodeURIComponent(m.name)}`);
});

function regForm(req, err, v) {
  v = v || {};
  const s = (k, o) => o.map(x => `<option value="${x[0]}"${v[k] === x[0] ? ' selected' : ''}>${h(x[1])}</option>`).join('');
  return page(req, tr(req, 'reg'), `
    <div style="max-width:680px; margin:10px auto;"><div class="glass-card">
      <h2 style="text-align:center; margin-bottom:12px;">📝 ${h(tr(req, 'reg'))}</h2>
      ${err ? `<div class="err">${h(err)}</div>` : ''}
      <form method="POST" action="/sikkoo-mandoo-register" enctype="multipart/form-data">
        <div class="form-section"><h4>👤 Personal & Academic Info</h4>
          <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:4px 14px;">
            <div><label>${h(tr(req, 'name'))} *</label><input name="name" required value="${h(v.name)}"></div>
            <div><label>${h(tr(req, 'sid'))} *</label><input name="student_id" required value="${h(v.student_id)}"></div>
            <div><label>${h(tr(req, 'gender'))} *</label><select name="gender">${s('gender', [['M', tr(req, 'male')], ['F', tr(req, 'female')]])}</select></div>
            <div><label>${h(tr(req, 'campus'))} *</label><select name="campus" required>${s('campus', Object.keys(CAMPUS).map(k => [k, campusName(req, k)]))}</select></div>
            <div><label>${h(tr(req, 'college'))} *</label><input name="college" required value="${h(v.college)}"></div>
            <div><label>${h(tr(req, 'dept'))} *</label><input name="department" required value="${h(v.department)}"></div>
            <div><label>${h(tr(req, 'year'))} *</label><select name="year">${s('year', [1,2,3,4,5,6].map(x => [String(x), 'Year ' + x]))}</select></div>
            <div><label>${h(tr(req, 'block_no'))} *</label><input name="block_no" required value="${h(v.block_no)}" placeholder="e.g. BB-12 or Block 5"></div>
            <div><label>${h(tr(req, 'room_no'))} *</label><input name="room_no" required value="${h(v.room_no)}" placeholder="e.g. R-70 or 204"></div>
            <div><label>${h(tr(req, 'zone_woreda'))} *</label><input name="zone_woreda" required value="${h(v.zone_woreda)}"></div>
            <div><label>${h(tr(req, 'phone'))} *</label><input name="phone" required type="tel" value="${h(v.phone)}"></div>
            <div><label>${h(tr(req, 'telegram'))}</label><input name="telegram_handle" value="${h(v.telegram_handle)}" placeholder="@username"></div>
            <div><label>${h(tr(req, 'email'))}</label><input name="email" type="email" value="${h(v.email)}"></div>
          </div>
        </div>
        <div class="form-section"><h4>📷 Photo & Password</h4>
          <label>${h(tr(req, 'photo'))}</label><input name="photo" type="file" accept="image/*">
          <label>${h(tr(req, 'pass'))} (Min. 6 chars) *</label><input name="password" type="password" minlength="6" required>
        </div>
        <label style="display:flex;align-items:center;gap:10px;padding:11px;background:rgba(16,185,129,0.12);border-radius:12px;">
          <input type="checkbox" name="want" value="1" style="width:18px;height:18px;"><span>${h(tr(req, 'want'))}</span>
        </label>
        <button id="regSubmitBtn" class="btn-alls-green" type="submit">${h(tr(req, 'send'))}</button>
      </form>
      <script>
        (function(){
          const fm = document.querySelector('form[action="/sikkoo-mandoo-register"]');
          const btn = document.getElementById('regSubmitBtn');
          if (!fm || !btn) return;
          let submitted = false;
          fm.addEventListener('submit', async function(ev){
            if (submitted) { ev.preventDefault(); return; }
            if (window.__imgCompressing) {
              ev.preventDefault();
              submitted = true;
              btn.disabled = true;
              btn.style.opacity = '0.8';
              btn.textContent = '⏳ Submitting...';
              try { await window.__imgCompressing; } catch(e){}
              fm.submit();
              return;
            }
            submitted = true;
            btn.disabled = true;
            btn.style.opacity = '0.8';
            btn.textContent = '⏳ Submitting...';
          });
        })();
      </script>
    </div></div>
  `);
}

app.get('/sikkoo-mandoo-register', (req, res) => res.send(regForm(req)));
app.post('/sikkoo-mandoo-register', upload.single('photo'), async (req, res) => {
  const b = req.body, c = CAMPUS[b.campus];
  if (!c || !b.name || !b.student_id || !b.phone || !b.department || !b.college || !b.block_no || !b.room_no || !b.zone_woreda || String(b.password || '').length < 6) return res.send(regForm(req, tr(req, 'bad'), b));
  try {
    const sidClean = b.student_id.trim().slice(0, 40);
    const [existsRows, countRows, hash, fileRows] = await Promise.all([
      q(`SELECT 1 FROM members WHERE UPPER(student_id)=UPPER($1)`, [sidClean]),
      q(`SELECT COUNT(*)::int AS n FROM members WHERE campus=$1`, [b.campus]),
      bcrypt.hash(String(b.password), 8),
      (req.file && /^image\/[a-z0-9.+-]+$/i.test(req.file.mimetype))
        ? q(`INSERT INTO files (mime,data,name) VALUES ($1,$2,$3) RETURNING id`, [req.file.mimetype, req.file.buffer, req.file.originalname || 'profile-photo'])
        : Promise.resolve([])
    ]);
    if (existsRows.length) return res.send(regForm(req, tr(req, 'exists'), b));
    const pid = (fileRows && fileRows[0]) ? fileRows[0].id : null;
    const baseN = (countRows && countRows[0] ? countRows[0].n : 0);
    const yr = new Date().getFullYear();
    for (let i = 0; i < 6; i++) {
      const no = `SM-${c.c}-${yr}-${String(baseN + 1 + i).padStart(4, '0')}`;
      try {
        await q(`INSERT INTO members (member_no, name, gender, phone, email, campus, college, department, year, block_no, room_no, zone_woreda, telegram_handle, student_id, photo_id, password, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [no, b.name.trim().slice(0, 80), b.gender === 'F' ? 'F' : 'M', b.phone.trim().slice(0, 30), (b.email || '').slice(0, 80), b.campus, b.college.trim().slice(0, 80), b.department.trim().slice(0, 80), String(b.year || '1'), b.block_no.trim().slice(0, 40), b.room_no.trim().slice(0, 40), b.zone_woreda.trim().slice(0, 100), (b.telegram_handle || '').slice(0, 50), sidClean, pid, hash, b.want ? 'pending' : 'registered']);
        req.session.mid = no; req.session.campus = b.campus;
        return req.session.save(() => res.redirect('/student-dashboard?ok=1'));
      } catch (e) { if (!/duplicate|unique/i.test(e.message)) throw e; }
    }
    res.send(regForm(req, tr(req, 'bad'), b));
  } catch (e) { console.error('Reg error:', e && e.message); res.send(regForm(req, tr(req, 'bad'), b)); }
});

// ---------- ABOUT & CAMPUSES ----------
app.get('/about', (req, res) => {
  res.send(page(req, tr(req, 'about'), `<div class="glass-card" style="padding:26px">
    <div style="text-align:center; margin-bottom:20px"><div class="alls-logo-ring"><div class="alls-logo-core" style="padding:5px;overflow:hidden;"><img src="/logo.png" alt="Odaa Logo" style="width:100%;height:100%;object-fit:contain;border-radius:18px;"></div></div><h2>${h(tr(req, 'site'))}</h2><p style="color:var(--text-muted)">${h(tr(req, 'uni'))}</p><span class="alls-pill">"Tokkummaa, Barnoota fi Aadaa" · "አንድነት፣ ትምህርት እና ባህል"</span></div>
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(250px,1fr)); gap:14px;">
      <div class="form-section" style="margin:0"><h4>🏛️ History</h4><p style="font-size:13.5px; color:var(--text-2);">Founded at Madda Walabu University to cultivate unity, mutual assistance, academic excellence, and cultural heritage across Robe, Goba, and Shashamane campuses.</p></div>
      <div class="form-section" style="margin:0"><h4>🎯 Mission & Vision</h4><p style="font-size:13.5px; color:var(--text-2);">Empowering students through academic collaboration, ethical leadership, and cultural identity preservation.</p></div>
    </div>
  </div>`));
});

app.get('/campuses', async (req, res) => {
  const counts = await q(`SELECT campus, COUNT(*)::int as total, SUM(CASE WHEN status='official' THEN 1 ELSE 0 END)::int as official FROM members GROUP BY campus`);
  const cMap = {}; counts.forEach(c => { cMap[c.campus] = c; });
  res.send(page(req, tr(req, 'campuses'), `<div class="top-pill-banner">🏛️ ${h(tr(req, 'campuses'))}</div>
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(270px,1fr)); gap:14px;">
      ${Object.keys(CAMPUS).map(k => { const c = CAMPUS[k], d = cMap[k] || { total: 0, official: 0 };
        return `<div class="glass-card" style="margin:0"><span class="badge registered">${c.c} CAMPUS</span><h3 style="margin:8px 0 4px;">${c.n}</h3><p style="font-size:12px; color:var(--text-muted); margin-bottom:8px;">📍 ${c.loc}</p><p style="font-size:13px; margin-bottom:10px;">${c.colleges}</p><div style="display:flex; gap:18px;"><div><b style="font-size:1.3rem; color:var(--primary)">${d.total}</b><br><small>Total</small></div><div><b style="font-size:1.3rem; color:#10b981">${d.official}</b><br><small>Official</small></div></div></div>`;
      }).join('')}
    </div>`));
});

// ---------- STUDENT DASHBOARD (Items 1-4 + Vibrant Hub UI) ----------
app.get('/student-dashboard', needMember, async (req, res) => {
  const [m] = await q(`SELECT * FROM members WHERE member_no=$1`, [req.session.mid]).catch(() => [null]);
  if (!m) {
    if (req.session) req.session.mid = null;
    return res.redirect('/login');
  }

  const [emRows, allBcasts, nextEvRows, annRows, evRows, electionActive, certRows, forumRows, allLeadersForMe] = await Promise.all([
    q(`SELECT * FROM posts WHERE type='announcement' AND is_emergency=1 AND (campus='all' OR campus=$1) ORDER BY id DESC LIMIT 1`, [m.campus]),
    q(`SELECT * FROM targeted_broadcasts ORDER BY id DESC LIMIT 10`),
    q(`SELECT * FROM posts WHERE type='event' AND (campus='all' OR campus=$1) ORDER BY id DESC LIMIT 1`, [m.campus]),
    q(`SELECT COUNT(*)::int c FROM posts WHERE type='announcement'`),
    q(`SELECT COUNT(*)::int c FROM posts WHERE type='event'`),
    isElectionOn(),
    q(`SELECT COUNT(*)::int c FROM certificates WHERE member_no=$1`, [m.member_no]),
    q(`SELECT COUNT(*)::int c FROM forum_posts`),
    q(`SELECT * FROM leaders`)
  ]);
  const em = emRows[0];
  const myBcast = allBcasts.find(b => (b.target_campus === 'all' || b.target_campus === m.campus) && (b.target_year === 'all' || String(b.target_year) === String(m.year)));
  const nextEv = nextEvRows[0];
  const annCnt = annRows[0] || { c: 0 };
  const evCnt = evRows[0] || { c: 0 };
  const pollCnt = electionActive ? ((await q(`SELECT COUNT(*)::int c FROM polls WHERE status='open' AND (campus='all' OR campus=$1)`, [m.campus]))[0] || { c: 0 }) : { c: 0 };
  const certCnt = certRows[0] || { c: 0 };
  const forumCnt = forumRows[0] || { c: 0 };

  let joinedNextEv = false, nextEvRsvps = 0;
  if (nextEv) {
    joinedNextEv = (await q(`SELECT 1 FROM event_rsvps WHERE post_id=$1 AND member_no=$2`, [nextEv.id, m.member_no])).length > 0;
    nextEvRsvps = (await q(`SELECT COUNT(*)::int c FROM event_rsvps WHERE post_id=$1`, [nextEv.id]))[0].c;
  }

  const base = 'https://' + req.headers.host + '/verify/' + encodeURIComponent(m.member_no);
  const ethToday = toEthiopianDate(new Date(), L(req));
  const ethRenewal = toEthiopianDate(m.renewal_date || new Date(), L(req));
  const myLeaderRec = allLeadersForMe.find(ld => (ld.member_no && String(ld.member_no).toUpperCase() === String(m.member_no).toUpperCase()) || String(ld.name || '').trim().toLowerCase() === String(m.name || '').trim().toLowerCase());
  const validFromStr = new Date(m.renewal_date || m.created_at || Date.now()).toLocaleDateString('en-GB');
  const validToDt = new Date(m.renewal_date || m.created_at || Date.now()); validToDt.setFullYear(validToDt.getFullYear() + 1);
  const validToStr = validToDt.toLocaleDateString('en-GB');
  const avatarSrc = m.photo_id ? `/photo/${m.photo_id}` : `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23ede9fe'/%3E%3Ctext x='50' y='62' font-size='44' text-anchor='middle'%3E👤%3C/text%3E%3C/svg%3E`;

  const sealSvg = `<svg class="id-seal" width="84" height="84" viewBox="0 0 100 100">
    <circle cx="50" cy="50" r="45" fill="none" stroke="#7c3aed" stroke-width="3" stroke-dasharray="4 2"/>
    <circle cx="50" cy="50" r="35" fill="none" stroke="#ec4899" stroke-width="1.5"/>
    <text x="50" y="48" font-size="9.5" font-weight="800" text-anchor="middle" fill="#7c3aed">SIIKKOO-MANDOO</text>
    <text x="50" y="61" font-size="8" font-weight="700" text-anchor="middle" fill="#ec4899">MWU OFFICIAL</text>
  </svg>`;

  const tiles = [
    { href: '/portal/announcements', cls: 'purple', ico: '📢', t: tr(req, 't_ann'), sub: tr(req, 's_ann'), n: annCnt.c },
    { href: '/portal/payments', cls: 'green', ico: '💳', t: tr(req, 't_pay'), sub: tr(req, 's_pay'), n: 0 },
    { href: '/portal/lost-found', cls: 'orange', ico: '🔍', t: tr(req, 't_lf'), sub: tr(req, 's_lf'), n: 0 },
    { href: '/portal/freshman-guide', cls: 'sky', ico: '🎓', t: tr(req, 't_fresh'), sub: tr(req, 's_fresh'), n: 0 },
    { href: '/portal/attendance', cls: 'pink', ico: '📱', t: tr(req, 't_att'), sub: tr(req, 's_att'), n: 0 },
    { href: '/portal/alumni', cls: 'indigo', ico: '🌟', t: tr(req, 't_alum'), sub: tr(req, 's_alum'), n: 0 },
    { href: '/portal/suggestions', cls: 'teal', ico: '📮', t: tr(req, 't_sugg'), sub: tr(req, 's_sugg'), n: 0 },
    { href: '/portal/leadership', cls: 'yellow', ico: '👥', t: tr(req, 't_lead'), sub: tr(req, 's_lead'), n: 0 },
    { href: '/portal/events', cls: 'orange', ico: '📅', t: tr(req, 't_ev'), sub: tr(req, 's_ev'), n: evCnt.c },
    ...(electionActive ? [{ href: '/portal/polls', cls: 'pink', ico: '🗳️', t: tr(req, 't_poll'), sub: tr(req, 's_poll'), n: pollCnt.c }] : []),
    { href: '/portal/certificates', cls: 'green', ico: '🏅', t: tr(req, 't_cert'), sub: tr(req, 's_cert'), n: certCnt.c },
    { href: '/portal/forum', cls: 'blue', ico: '💡', t: tr(req, 't_forum'), sub: tr(req, 's_forum'), n: forumCnt.c }
  ];

  const html = `
    <!-- Emergency / Broadcast Banner -->
    ${em ? `<a href="/portal/announcements" class="top-pill-banner emergency">🚨 ${h(postT(req, em, 'title'))} →</a>`
         : (myBcast ? `<div class="top-pill-banner">📢 ${h(myBcast.title)}: ${h(String(myBcast.message || '').slice(0, 90))}</div>`
         : `<a href="/portal/announcements" class="top-pill-banner"><img src="/logo.png" alt="" style="width:26px;height:26px;border-radius:50%;background:#fff;padding:1.5px;object-fit:contain;flex-shrink:0;"> ${h(tr(req, 'site'))} · ${h(tr(req, 'portal_pill'))}</a>`)}

    <!-- Personal Welcome Hero Banner -->
    <div class="welcome-hero">
      <img class="welcome-avatar" src="${avatarSrc}" alt="">
      <div class="welcome-info">
        <h2>${h(tr(req, 'greeting'))}, ${h(m.name.split(' ')[0])}! 👋</h2>
        <p>${h(campusName(req, m.campus))} · ${h(m.department)} (${h(tr(req, 'year'))} ${h(m.year)})</p>
        <div class="welcome-pills">
          <span class="w-pill">🪪 ${h(m.member_no)}</span>
          <span class="w-pill">${m.status === 'official' ? '✅ ' : '⏳ '}${h(tr(req, m.status))}</span>
          <span class="w-pill">📅 ${h(ethToday)}</span>
        </div>
      </div>
    </div>

    <!-- Search Bar -->
    <form class="search-bar" method="GET" action="/portal/search">
      <input name="q" placeholder="🔍 ${h(tr(req, 'search_ph'))}" required>
      <button class="btn" style="padding:7px 16px;">${h(tr(req, 'search_btn'))}</button>
    </form>

    <!-- Modern Bento Student Portal Hub -->
    <div class="glass-card">
      <div class="hub-header"><span style="display:inline-flex;align-items:center;gap:8px;"><img src="/logo.png" alt="" style="width:28px;height:28px;border-radius:9px;background:#fff;padding:1.5px;object-fit:contain;border:1px solid var(--border);"> ${h(tr(req, 'student_hub_title'))}</span></div>
      <div class="hub-grid">
        ${tiles.map(t => `
          <a href="${t.href}" class="hub-tile ${t.cls}">
            ${t.n > 0 ? `<span class="notif-badge">${t.n}</span>` : ''}
            <div class="hub-ico-circle">${t.ico}</div>
            <div class="hub-tile-text">
              <div class="t-main">${h(t.t)}</div>
              <div class="t-sub">${h(t.sub)}</div>
            </div>
          </a>
        `).join('')}
      </div>

      <!-- Next Event Card -->
      ${nextEv ? `
        <div class="event-highlight">
          <div>
            <span class="badge pending" data-countdown="${h(nextEv.event_date || '')}">📅 ${h(nextEv.event_date || '')}</span>
            <h4 style="margin:6px 0 2px; font-size:1rem;">${h(postT(req, nextEv, 'title'))}</h4>
            <small style="color:var(--text-muted);">${h(postT(req, nextEv, 'body')).slice(0, 90)}...</small>
          </div>
          <form method="POST" action="/portal/events/${nextEv.id}/rsvp">
            <button class="btn ${joinedNextEv ? 'g' : ''}" style="padding:9px 16px; font-size:12.5px;">
              ${joinedNextEv ? h(tr(req, 'going_btn')) : '✋ ' + h(tr(req, 'attend_btn'))} (${nextEvRsvps})
            </button>
          </form>
        </div>
      ` : ''}
    </div>

    <!-- Image-B Luxury Digital ID Card (VIEW & FLIP ONLY FOR STUDENTS — DOWNLOAD IS ADMIN-ONLY) -->
    <div class="glass-card" oncontextmenu="return false;">
      <div class="hub-header">
        <span>🪪 ${h(tr(req, 'card'))}</span>
        <span class="badge registered" style="font-size:11px;">🔒 ${h(tr(req, 'id_view_only'))}</span>
      </div>

      <div class="vip-responsive-outer" id="stuIdOuter">
        <div class="vip-responsive-scale" id="stuIdScaler">
          <div id="flipCard" class="vip-flip-wrap" style="width:540px;" onclick="this.classList.toggle('flipped')">
            <div class="vip-flip-inner">
              <div class="vip-flip-face">
                ${renderVipIdFaceHtml({
                  isLeader: !!myLeaderRec,
                  style: myLeaderRec ? (myLeaderRec.card_style || autoLeaderStyle(myLeaderRec.position_en || myLeaderRec.position_om || myLeaderRec.position_am)) : 'member_uniform',
                  roleTitle: myLeaderRec ? (myLeaderRec.position_en || myLeaderRec.position_om || myLeaderRec.position_am || 'EXECUTIVE LEADER') : tr(req, m.status).toUpperCase(),
                  name: m.name,
                  idNo: m.member_no,
                  phone: m.phone,
                  department: (m.department || '-') + ' · Y' + (m.year || '1'),
                  campusLabel: (CAMPUS[m.campus] ? CAMPUS[m.campus].c : m.campus),
                  studentId: m.student_id,
                  dorm: (m.block_no || '-') + '/' + (m.room_no || '-'),
                  photoUrl: avatarSrc,
                  validFrom: validFromStr,
                  validTo: validToStr
                }, 'front', 'stu_id')}
              </div>
              <div class="vip-flip-face vip-flip-back">
                ${renderVipIdFaceHtml({
                  isLeader: !!myLeaderRec,
                  style: myLeaderRec ? (myLeaderRec.card_style || autoLeaderStyle(myLeaderRec.position_en || myLeaderRec.position_om || myLeaderRec.position_am)) : 'member_uniform',
                  roleTitle: myLeaderRec ? (myLeaderRec.position_en || myLeaderRec.position_om || myLeaderRec.position_am || 'EXECUTIVE LEADER') : tr(req, m.status).toUpperCase(),
                  name: m.name,
                  idNo: m.member_no,
                  phone: m.phone,
                  department: (m.department || '-') + ' · Y' + (m.year || '1'),
                  campusLabel: (CAMPUS[m.campus] ? CAMPUS[m.campus].c : m.campus),
                  studentId: m.student_id,
                  dorm: (m.block_no || '-') + '/' + (m.room_no || '-'),
                  photoUrl: avatarSrc,
                  validFrom: validFromStr,
                  validTo: validToStr
                }, 'back', 'stu_id')}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div style="text-align:center; margin-top:12px; display:flex; justify-content:center; gap:9px; flex-wrap:wrap;">
        <button onclick="document.getElementById('flipCard').classList.toggle('flipped')" class="btn secondary">🔄 ${h(tr(req, 'flip_card'))}</button>
        ${m.status === 'registered' ? `<form method="POST" action="/student/upgrade" style="display:inline"><button class="btn">${h(tr(req, 'upgrade'))}</button></form>` : ''}
        <form method="POST" action="/student/renew" style="display:inline"><button class="btn secondary">✨ ${h(tr(req, 'renew'))}</button></form>
      </div>
      <div style="max-width:520px; margin:12px auto 0; background:var(--surface-soft); border:1px solid var(--border); border-radius:14px; padding:10px 14px; text-align:center; font-size:12px; color:var(--text-muted); font-weight:650;">
        🔒 ${h(tr(req, 'id_admin_only_note'))}
      </div>
    </div>

    <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js"></script>
    <script>
      function fitStuCard(){
        const outer = document.getElementById('stuIdOuter');
        const scaler = document.getElementById('stuIdScaler');
        if (!outer || !scaler) return;
        const ow = outer.clientWidth || (window.innerWidth - 48);
        const avail = Math.max(220, ow - 4);
        const sc = Math.min(1, avail / 540);
        const leftPx = Math.max(0, (ow - 540 * sc) / 2);
        scaler.style.width = '540px';
        scaler.style.left = leftPx.toFixed(1) + 'px';
        scaler.style.transform = 'scale(' + sc.toFixed(4) + ')';
        outer.style.height = Math.ceil(352 * sc) + 'px';
      }
      fitStuCard();
      window.addEventListener('resize', fitStuCard);
      window.addEventListener('load', fitStuCard);
      document.querySelectorAll('[data-countdown]').forEach(el=>{
        const d=new Date(el.getAttribute('data-countdown'));
        if(isNaN(d.getTime()))return;
        const diff=Math.ceil((d-new Date())/86400000);
        if(diff>0) el.textContent='⏳ '+diff+' days left ('+el.getAttribute('data-countdown')+')';
        else if(diff===0) el.textContent='🔥 Happening Today!';
      });
    </script>
  `;
  res.set('Cache-Control', 'no-store').send(page(req, tr(req, 'dash'), html, { electionOn: electionActive }));
});

app.post('/student/upgrade', needMember, async (req, res) => { await q(`UPDATE members SET status='pending' WHERE member_no=$1 AND status='registered'`, [req.session.mid]); res.redirect('/student-dashboard?ok=1'); });
app.post('/student/renew', needMember, async (req, res) => { await q(`UPDATE members SET renewal_date=NOW() WHERE member_no=$1`, [req.session.mid]); res.redirect('/student-dashboard?ok=1'); });

// ---------- MEMBER PROFILE, POLLS, CERTIFICATES, FORUM, SEARCH ----------
app.get('/portal/profile', needMember, async (req, res) => {
  const [m] = await q(`SELECT * FROM members WHERE member_no=$1`, [req.session.mid]);
  if (!m) return res.redirect('/logout');
  res.send(page(req, 'Profile Settings', portalMenu(req, '/portal/profile') + `<div class="glass-card" style="max-width:720px;margin:0 auto;">
    <div class="hub-header">⚙️ <span>${h(tr(req, 'nav_profile'))}</span></div>
    ${req.query.pwerr ? `<div class="err">Current password incorrect or new password too short (min 6 chars).</div>` : ''}
    <form method="POST" action="/portal/profile" enctype="multipart/form-data">
      <div class="form-section" style="display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:8px 14px;">
        <div><label>Phone</label><input name="phone" required value="${h(m.phone)}"></div>
        <div><label>Email</label><input name="email" type="email" value="${h(m.email || '')}"></div>
        <div><label>Telegram Username</label><input name="telegram_handle" value="${h(m.telegram_handle || '')}"></div>
        <div><label>Academic Year</label><select name="year">${[1,2,3,4,5,6].map(y => `<option value="${y}"${String(m.year)===String(y)?' selected':''}>Year ${y}</option>`).join('')}</select></div>
        <div><label>Dorm Block *</label><input name="block_no" required value="${h(m.block_no || '')}"></div>
        <div><label>Dorm Room *</label><input name="room_no" required value="${h(m.room_no || '')}"></div>
        <div><label>Zone / Woreda</label><input name="zone_woreda" value="${h(m.zone_woreda || '')}"></div>
        <div><label>Update Photo</label><input name="photo" type="file" accept="image/jpeg,image/png,image/webp"></div>
      </div>
      <button class="btn">💾 Update Profile</button>
    </form>
    <hr style="margin:22px 0; border:none; border-top:1.5px dashed var(--card-dash);">
    <h4 style="margin-bottom:8px;">🔐 Change Password</h4>
    <form method="POST" action="/portal/profile/password">
      <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:10px;">
        <div><label>Current Password</label><input name="old_pass" type="password" required></div>
        <div><label>New Password (Min 6)</label><input name="new_pass" type="password" minlength="6" required></div>
      </div>
      <p style="margin-top:12px;"><button class="btn secondary">🔑 Update Password</button></p>
    </form>
  </div>`));
});

app.post('/portal/profile', needMember, upload.single('photo'), async (req, res) => {
  const [m] = await q(`SELECT * FROM members WHERE member_no=$1`, [req.session.mid]); if (!m) return res.redirect('/logout');
  let newPid = null;
  if (req.file && /^image\/[a-z0-9.+-]+$/i.test(req.file.mimetype)) {
    const saved = await q(`INSERT INTO files (mime,data,name) VALUES ($1,$2,$3) RETURNING id`, [req.file.mimetype, req.file.buffer, req.file.originalname || 'profile-photo']);
    if (saved && saved[0]) newPid = saved[0].id;
  }
  const pid = newPid || m.photo_id;
  const b = req.body;
  await q(`UPDATE members SET phone=$1, email=$2, telegram_handle=$3, year=$4, block_no=$5, room_no=$6, zone_woreda=$7, photo_id=COALESCE($8, photo_id) WHERE member_no=$9`, [String(b.phone || m.phone).slice(0, 30), String(b.email || '').slice(0, 80), String(b.telegram_handle || '').slice(0, 50), String(b.year || m.year), String(b.block_no || m.block_no || '').slice(0, 40), String(b.room_no || m.room_no || '').slice(0, 40), String(b.zone_woreda || '').slice(0, 100), pid, req.session.mid]);
  res.redirect('/portal/profile?saved=1');
});

app.post('/portal/profile/password', needMember, async (req, res) => {
  const [m] = await q(`SELECT * FROM members WHERE member_no=$1`, [req.session.mid]);
  if (!m || !bcrypt.compareSync(String(req.body.old_pass || ''), m.password) || String(req.body.new_pass || '').length < 6) return res.redirect('/portal/profile?pwerr=1');
  await q(`UPDATE members SET password=$1 WHERE member_no=$2`, [bcrypt.hashSync(String(req.body.new_pass), 10), req.session.mid]);
  res.redirect('/portal/profile?saved=1');
});

app.get('/portal/polls', needMember, async (req, res) => {
  const electionActive = await isElectionOn();
  if (!electionActive) {
    return res.set('Cache-Control', 'no-store').send(page(req, 'Elections & Polls', portalMenu(req, '/portal/polls', false) + `
      <div class="glass-card" style="text-align:center; padding:46px 22px;">
        <div style="font-size:48px; margin-bottom:10px;">🔒</div>
        <h3 style="margin-bottom:6px;">Election Portal is Currently OFF</h3>
        <p style="color:var(--text-muted); font-size:13.5px;">የምርጫ ፖርታሉ በአሁኑ ሰዓት በአስተዳደሩ ተዘግቷል። ምርጫ ሲጀመር እዚህ ይከፈታል።</p>
      </div>
    `));
  }

  const polls = await q(`SELECT * FROM polls WHERE campus='all' OR campus=$1 ORDER BY (status='open') DESC, id DESC LIMIT 20`, [req.session.campus || 'robe']);
  const votes = await q(`SELECT poll_id, choice, COUNT(*)::int c FROM poll_votes GROUP BY poll_id, choice`);
  const myRows = await q(`SELECT poll_id, choice FROM poll_votes WHERE member_no=$1`, [req.session.mid]);
  const myVotesMap = {};
  myRows.forEach(r => { if (!myVotesMap[r.poll_id]) myVotesMap[r.poll_id] = []; myVotesMap[r.poll_id].push(r.choice); });

  // Load all candidate member details referenced across polls
  const allCandNos = [...new Set(polls.flatMap(p => String(p.candidate_nos || '').split(',').map(x => x.trim()).filter(Boolean)))];
  const candMembers = allCandNos.length ? await q(`SELECT member_no, name, campus, college, department, year, zone_woreda, photo_id FROM members WHERE member_no = ANY($1)`, [allCandNos]) : [];
  const candMap = Object.fromEntries(candMembers.map(m => [m.member_no, m]));

  res.send(page(req, 'Elections & Polls', portalMenu(req, '/portal/polls') + `
    <div class="top-pill-banner">🗳️ ${h(tr(req, 't_poll'))}</div>
    ${polls.map(p => {
      const cNos = String(p.candidate_nos || '').split(',').map(x => x.trim()).filter(Boolean);
      const legacyOpts = String(p.options || '').split(/\r?\n|,/).map(x => x.trim()).filter(Boolean);
      const maxC = Math.max(1, parseInt(p.max_choices, 10) || 5);
      const pVotes = votes.filter(v => v.poll_id === p.id);
      const totalVotes = pVotes.reduce((s, v) => s + v.c, 0);
      const myChoices = myVotesMap[p.id] || [];
      const hasVoted = myChoices.length > 0;

      // Build unified candidate items (either registered member candidates or legacy text options)
      const candidates = cNos.length
        ? cNos.map(no => {
            const cm = candMap[no];
            return cm ? { key: no, member: cm, label: cm.name } : { key: no, member: null, label: no };
          })
        : legacyOpts.map(o => ({ key: o, member: null, label: o }));

      return `<div class="glass-card">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:6px;">
          <h3 style="font-size:1.15rem; font-weight:850;">${h(p.title)}</h3>
          <div style="display:flex; gap:6px; align-items:center;">
            <span class="badge registered">Max ${maxC} ${maxC === 1 ? 'Choice' : 'Choices'}</span>
            <span class="badge ${p.status === 'open' ? 'official' : 'rejected'}">${p.status === 'open' ? '🟢 Election Open' : '🔒 Election Closed'}</span>
          </div>
        </div>
        ${p.description ? `<p style="font-size:13.5px; color:var(--text-2); margin-bottom:14px;">${h(p.description)}</p>` : ''}

        ${(!hasVoted && p.status === 'open') ? `
          <div style="background:rgba(124,58,237,0.08); border:1.5px dashed var(--card-dash); padding:10px 14px; border-radius:14px; margin-bottom:14px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            <span style="font-size:13px; font-weight:700; color:var(--primary);">👆 Select up to <b>${maxC}</b> candidates (እስከ ${maxC} ተወዳዳሪዎችን ይምረጡ)</span>
            <span id="cnt_badge_${p.id}" class="badge pending">Selected: 0 / ${maxC}</span>
          </div>

          <form method="POST" action="/portal/polls/${p.id}/vote" onsubmit="return checkPollSubmit(${p.id})">
            <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(250px, 1fr)); gap:12px;">
              ${candidates.map(c => {
                const cm = c.member;
                const photo = cm && cm.photo_id ? `/photo/${cm.photo_id}` : `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23ede9fe'/%3E%3Ctext x='50' y='62' font-size='44' text-anchor='middle'%3E👤%3C/text%3E%3C/svg%3E`;
                return `
                  <div class="cand-card" id="cc_${p.id}_${h(c.key)}" style="background:var(--surface-solid); border:2px solid var(--border); border-radius:18px; padding:14px; display:flex; flex-direction:column; justify-content:space-between; gap:10px; transition:0.2s;">
                    <div style="display:flex; gap:12px; align-items:center;">
                      <img src="${photo}" style="width:68px; height:82px; border-radius:12px; object-fit:cover; border:2px solid #c084fc; flex-shrink:0;" alt="">
                      <div style="font-size:12px; line-height:1.45;">
                        <b style="font-size:14.5px; color:var(--text); display:block; margin-bottom:2px;">${h(c.label)}</b>
                        ${cm ? `
                          <span style="color:var(--primary); font-weight:700;">🪪 ${h(cm.member_no)}</span><br>
                          <span>🏛️ ${h(campusName(req, cm.campus))}</span><br>
                          <span>🎓 ${h(cm.college || '')} · ${h(cm.department)} (Y${h(cm.year)})</span><br>
                          <span>📍 ${h(cm.zone_woreda || '-')}</span>
                        ` : `<span style="color:var(--text-muted);">Official Candidate</span>`}
                      </div>
                    </div>
                    <input type="checkbox" name="choices" value="${h(c.key)}" class="chk_${p.id}" style="display:none;">
                    <button type="button" onclick="toggleCand(this, ${p.id}, ${maxC})" class="btn secondary" style="width:100%; padding:9px 14px; font-size:13px;">
                      ⬜ Choose Candidate
                    </button>
                  </div>
                `;
              }).join('')}
            </div>
            <p style="margin-top:16px; text-align:center;">
              <button type="submit" class="btn g" style="padding:13px 28px; font-size:15px;">🗳️ Submit My Votes (ድምፄን አረጋግጥ)</button>
            </p>
          </form>
        ` : `
          <div style="margin-top:10px;">
            ${p.status === 'closed' ? `<div class="err" style="margin-bottom:12px;">🔒 Voting for this election has ended (ምርጫው ተጠናቋል).</div>` : `<div class="msgok" style="margin-bottom:12px;">✅ You have already cast your vote in this election!</div>`}
            <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:12px;">
              ${candidates.map(c => {
                const cm = c.member;
                const cnt = (pVotes.find(v => v.choice === c.key) || { c: 0 }).c;
                const pct = totalVotes ? Math.round((cnt / totalVotes) * 100) : 0;
                const isMine = myChoices.includes(c.key);
                const photo = cm && cm.photo_id ? `/photo/${cm.photo_id}` : `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23ede9fe'/%3E%3Ctext x='50' y='62' font-size='44' text-anchor='middle'%3E👤%3C/text%3E%3C/svg%3E`;
                return `
                  <div style="background:var(--surface-soft); border:${isMine ? '2px solid #10b981' : '1.5px solid var(--border)'}; border-radius:16px; padding:12px;">
                    <div style="display:flex; gap:10px; align-items:center; margin-bottom:8px;">
                      <img src="${photo}" style="width:52px; height:62px; border-radius:10px; object-fit:cover; border:1.5px solid #c084fc;" alt="">
                      <div style="font-size:12px; flex:1;">
                        <b style="font-size:14px;">${h(c.label)}</b> ${isMine ? '<span class="badge official">✅ Your Choice</span>' : ''}<br>
                        ${cm ? `<small style="color:var(--text-muted)">${h(campusName(req, cm.campus))} · ${h(cm.department)} · Y${h(cm.year)}</small>` : ''}
                      </div>
                    </div>
                    <div style="display:flex; justify-content:space-between; font-size:12.5px; font-weight:750;">
                      <span>Votes: ${cnt}</span><span>${pct}%</span>
                    </div>
                    <div class="poll-bar-bg"><div class="poll-bar-fill" style="width:${pct}%"></div></div>
                  </div>
                `;
              }).join('')}
            </div>
            <p style="margin-top:10px; font-size:12.5px; color:var(--text-muted); font-weight:700;">Total Votes Cast: ${totalVotes}</p>
          </div>
        `}
      </div>`;
    }).join('') || `<div class="glass-card" style="text-align:center; padding:40px;">No active elections yet.</div>`}
    <script>
      function toggleCand(btn, pollId, maxC){
        const card = btn.closest('.cand-card');
        const chk = card.querySelector('input[type="checkbox"]');
        const allChecked = document.querySelectorAll('.chk_' + pollId + ':checked').length;
        if (!chk.checked) {
          if (allChecked >= maxC) {
            alert('You can select a maximum of ' + maxC + ' candidates! (እስከ ' + maxC + ' ሰው ብቻ መምረጥ ይችላሉ)');
            return;
          }
          chk.checked = true;
          card.style.borderColor = '#10b981';
          card.style.background = 'rgba(16,185,129,0.08)';
          btn.className = 'btn g';
          btn.innerHTML = '✅ Chosen (ተመርጧል)';
        } else {
          chk.checked = false;
          card.style.borderColor = 'var(--border)';
          card.style.background = 'var(--surface-solid)';
          btn.className = 'btn secondary';
          btn.innerHTML = '⬜ Choose Candidate';
        }
        const nowCnt = document.querySelectorAll('.chk_' + pollId + ':checked').length;
        const badge = document.getElementById('cnt_badge_' + pollId);
        if (badge) badge.textContent = 'Selected: ' + nowCnt + ' / ' + maxC;
      }
      function checkPollSubmit(pollId){
        const cnt = document.querySelectorAll('.chk_' + pollId + ':checked').length;
        if (cnt < 1) { alert('Please choose at least 1 candidate first.'); return false; }
        return true;
      }
    </script>
  `));
});

app.post('/portal/polls/:id/vote', needMember, async (req, res) => {
  if (!(await isElectionOn())) return res.redirect('/portal/polls');
  const pid = parseInt(req.params.id, 10) || 0;
  const [p] = await q(`SELECT * FROM polls WHERE id=$1 AND status='open'`, [pid]);
  if (!p) return res.redirect('/portal/polls');

  const maxC = Math.max(1, parseInt(p.max_choices, 10) || 5);
  let rawChoices = req.body.choices || req.body.choice || [];
  if (!Array.isArray(rawChoices)) rawChoices = [rawChoices];
  const uniqueChoices = [...new Set(rawChoices.map(x => String(x || '').trim()).filter(Boolean))].slice(0, maxC);

  const already = await q(`SELECT 1 FROM poll_votes WHERE poll_id=$1 AND member_no=$2`, [pid, req.session.mid]);
  if (!already.length && uniqueChoices.length) {
    for (const ch of uniqueChoices) {
      try {
        await q(`INSERT INTO poll_votes (poll_id, member_no, choice) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [pid, req.session.mid, ch]);
      } catch (e) {}
    }
  }
  res.redirect('/portal/polls?voted=1');
});

app.get('/portal/certificates', needMember, async (req, res) => {
  const certs = await q(`SELECT * FROM certificates WHERE member_no=$1 ORDER BY id DESC`, [req.session.mid]);
  res.send(page(req, tr(req, 't_cert'), portalMenu(req, '/portal/certificates') + `
    <div class="top-pill-banner">🏅 ${h(tr(req, 't_cert'))}</div>
    ${certs.map(c => {
      const verifyUrl = 'https://' + req.headers.host + '/verify-cert/' + encodeURIComponent(c.cert_code);
      const st = ['classic','bevel','rounded','arch','octa'].includes(c.style) ? c.style : 'bevel';
      return `
        <div class="cert-preview-shell" style="margin-bottom:12px;">
          <div class="pcert-scale" style="transform-origin:top center;">
            <div id="cert_${c.id}" class="cert-canvas cstyle-${st}">
              <div class="cert-flag-strip"></div>
              <div class="cert-frame">
                <div class="cert-hdr-bar">
                  <div style="display:flex;align-items:center;gap:14px;">
                    <div class="cert-logo-circle" style="padding:2px;"><img crossorigin="anonymous" src="/logo.png" alt="Odaa"></div>
                    <div style="text-align:left;">
                      <div style="font-size:15px;font-weight:800;color:#fef3c7;">መደ ወላቡ ዩኒቨርሲቲ · የሲቆ-ማንዶ ተማሪዎች ማህበር</div>
                      <div style="font-size:10.5px;font-weight:700;letter-spacing:0.8px;color:#e2e8f0;margin-top:2px;">MADDA WALABU UNIVERSITY · SIIKKOO-MANDOO STUDENTS ASSOCIATION</div>
                    </div>
                  </div>
                  <div class="cert-award-pill">★ AWARD OF EXCELLENCE ★</div>
                </div>
                <div style="text-align:center;padding:8px 16px;">
                  <div class="cert-main-title">🏆 ${h(c.title)}</div>
                  <div style="font-size:11px;font-weight:700;letter-spacing:1.4px;color:#475569;margin-top:4px;">THIS CERTIFICATE IS PROUDLY PRESENTED TO</div>
                  <div class="cert-rec-name">${h(c.member_name)}</div>
                  <div style="font-size:15px;font-weight:800;color:#b45309;margin-top:3px;">${h(c.role_award)}</div>
                  ${c.body_text ? `<p style="font-size:13px;line-height:1.6;color:#334155;max-width:810px;margin:10px auto 8px;">${h(c.body_text)}</p>` : ''}
                  ${(c.quote1 || c.quote2) ? `<div class="cert-quotes-grid"><div class="cert-qbox-dark">${h(c.quote1 || '')}</div><div class="cert-qbox-light">${h(c.quote2 || '')}</div></div>` : ''}
                  <div style="font-size:11.5px;color:#475569;margin-top:6px;font-weight:700;">📅 Date: ${h(c.issue_date)} &nbsp;·&nbsp; 🆔 Cert No: ${h(c.cert_code)}</div>
                </div>
                <div class="cert-footer-row">
                  <div class="cert-sig-col"><div>${h(c.signatory1 || 'Siikkoo-Mandoo President')}</div><small style="font-weight:600;color:#64748b;font-size:9.5px;">AUTHORIZED SIGNATURE</small></div>
                  <div style="display:flex;align-items:center;gap:14px;">
                    <div class="cert-seal-medal"><span>MWU</span><span style="font-size:16px;">★</span><span>OFFICIAL</span></div>
                    <div style="background:#fff;padding:5px;border-radius:10px;border:1px solid #cbd5e1;"><div id="cqr_${c.id}" data-url="${h(verifyUrl)}"></div></div>
                  </div>
                  <div class="cert-sig-col"><div>${h(c.signatory2 || 'General Secretary')}</div><small style="font-weight:600;color:#64748b;font-size:9.5px;">SIGNATURE &amp; SEAL</small></div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div style="text-align:center;margin-bottom:22px;display:flex;justify-content:center;gap:10px;flex-wrap:wrap;">
          <button onclick="dlMemCert('cert_${c.id}','${h(c.cert_code)}','pdf')" class="btn g">📄 Download Landscape PDF</button>
          <button onclick="dlMemCert('cert_${c.id}','${h(c.cert_code)}','png')" class="btn secondary">🖼️ Download PNG</button>
        </div>
      `;
    }).join('') || `<div class="glass-card" style="text-align:center;padding:40px;">${h(tr(req, 'none'))}</div>`}
    <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js"></script>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>
    <script>
      document.querySelectorAll('[id^="cqr_"]').forEach(el=>new QRCode(el,{text:el.getAttribute('data-url'),width:54,height:54}));
      function fitMemCerts(){
        document.querySelectorAll('.cert-preview-shell').forEach(sh=>{
          const scEl = sh.querySelector('.pcert-scale');
          if(!scEl) return;
          const sc = Math.min(1, (sh.clientWidth - 16) / 1000);
          scEl.style.transform = 'scale(' + sc + ')';
          sh.style.height = Math.ceil(707 * sc + 28) + 'px';
        });
      }
      fitMemCerts(); window.addEventListener('resize', fitMemCerts);
      async function dlMemCert(id, code, fmt){
        const orig = document.getElementById(id);
        const st = document.createElement('div');
        st.style.cssText = 'position:fixed;left:-12000px;top:0;width:1000px;height:707px;background:#fff;z-index:-1;';
        const cl = orig.cloneNode(true);
        const qCv = orig.querySelector('canvas'), cBox = cl.querySelector('[id^="cqr_"]');
        if (qCv && cBox) { cBox.innerHTML = '<img src="'+qCv.toDataURL('image/png')+'" style="width:54px;height:54px;display:block;">'; }
        st.appendChild(cl); document.body.appendChild(st);
        const c = await html2canvas(cl, { scale: 2.2, useCORS: true, backgroundColor: '#ffffff' });
        document.body.removeChild(st);
        if (fmt === 'pdf') {
          const { jsPDF } = window.jspdf;
          const d = new jsPDF({ orientation: 'l', unit: 'mm', format: 'a4' });
          d.addImage(c.toDataURL('image/png'), 'PNG', 0, 0, 297, 210);
          await triggerHttpDownload(d.output('datauristring'), 'application/pdf', code + '.pdf');
        } else {
          await triggerHttpDownload(c.toDataURL('image/png'), 'image/png', code + '.png');
        }
      }
    </script>
  `));
});

app.get('/verify-cert/:code', async (req, res) => {
  const [c] = await q(`SELECT * FROM certificates WHERE UPPER(cert_code)=UPPER($1)`, [req.params.code]);
  res.send(page(req, 'Verify Certificate', c ? `<div class="glass-card" style="max-width:440px;margin:28px auto;text-align:center;"><h2 style="color:#10b981;">✔ Authentic Certificate</h2><h3 style="margin:10px 0 4px;">${h(c.member_name)}</h3><p style="color:var(--primary);font-weight:700;">${h(c.title)}</p><p style="font-size:13.5px;margin:8px 0;">${h(c.role_award)}</p><small>Code: ${h(c.cert_code)} · ${h(c.issue_date)}</small></div>` : `<div class="glass-card" style="max-width:380px;margin:28px auto;text-align:center;"><h2 style="color:#ef4444;">✘ Not Found</h2></div>`));
});

app.get('/portal/forum', needMember, async (req, res) => {
  const posts = await q(`SELECT * FROM forum_posts ORDER BY id DESC LIMIT 30`), replies = await q(`SELECT * FROM forum_replies ORDER BY id ASC`);
  res.send(page(req, 'Q&A Forum', portalMenu(req, '/portal/forum') + `<div class="glass-card">
    <div class="hub-header">💡 <span>${h(tr(req, 't_forum'))}</span></div>
    <form method="POST" action="/portal/forum"><div style="display:grid;grid-template-columns:2fr 1fr;gap:8px;"><input name="title" required placeholder="Ask a question..."><select name="category"><option value="academic">📚 Academic</option><option value="freshman">🎓 Freshman</option><option value="exams">📝 Exams</option><option value="campus">🏛️ Campus</option></select></div><textarea name="body" required placeholder="Details..." style="margin-top:8px;"></textarea><p style="margin-top:10px;"><button class="btn">Post Question</button></p></form>
  </div>${posts.map(p => {
    const pr = replies.filter(r => r.post_id === p.id);
    return `<div class="glass-card"><div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;"><span class="badge registered">${h(p.category)}</span><small style="color:var(--text-muted)">By <b>${h(p.author_name)}</b> · ${toEthiopianDate(p.created_at, L(req))}</small></div><h4 style="margin:8px 0 5px;">${h(p.title)}</h4><p style="font-size:13.5px;color:var(--text-2);">${h(p.body).replace(/\n/g, '<br>')}</p><div style="margin-top:12px;padding-left:12px;border-left:3px solid var(--card-dash);">${pr.map(r => `<div style="margin-bottom:7px;font-size:13px;"><b>${h(r.author_name)}:</b> ${h(r.body)}</div>`).join('')}<form method="POST" action="/portal/forum/${p.id}/reply" style="display:flex;gap:8px;margin-top:8px;"><input name="body" required placeholder="Reply..." style="padding:7px 12px;"><button class="btn secondary" style="padding:7px 14px;">Reply</button></form></div></div>`;
  }).join('') || '<div class="glass-card" style="text-align:center;">No discussions yet.</div>'}`));
});

app.post('/portal/forum', needMember, async (req, res) => {
  const [m] = await q(`SELECT name, campus FROM members WHERE member_no=$1`, [req.session.mid]);
  if (m && req.body.title && req.body.body) await q(`INSERT INTO forum_posts (member_no, author_name, campus, category, title, body) VALUES ($1,$2,$3,$4,$5,$6)`, [req.session.mid, m.name, m.campus, req.body.category || 'general', req.body.title.slice(0, 180), req.body.body.slice(0, 2000)]);
  res.redirect('/portal/forum?ok=1');
});
app.post('/portal/forum/:id/reply', needMember, async (req, res) => {
  const [m] = await q(`SELECT name FROM members WHERE member_no=$1`, [req.session.mid]);
  if (m && req.body.body) await q(`INSERT INTO forum_replies (post_id, member_no, author_name, body) VALUES ($1,$2,$3,$4)`, [parseInt(req.params.id, 10) || 0, req.session.mid, m.name, req.body.body.slice(0, 1000)]);
  res.redirect('/portal/forum?ok=1');
});

app.get('/portal/search', needMember, async (req, res) => {
  const term = String(req.query.q || '').trim().slice(0, 60); if (!term) return res.redirect('/student-dashboard');
  const like = '%' + term + '%';
  const posts = await q(`SELECT * FROM posts WHERE title_en ILIKE $1 OR title_om ILIKE $1 OR title_am ILIKE $1 OR body_en ILIKE $1 ORDER BY id DESC LIMIT 25`, [like]);
  const forum = await q(`SELECT * FROM forum_posts WHERE title ILIKE $1 OR body ILIKE $1 ORDER BY id DESC LIMIT 15`, [like]);
  res.send(page(req, 'Search', portalMenu(req, '') + `<div class="glass-card"><h3>🔍 Results for "${h(term)}"</h3><p style="font-size:13px;color:var(--text-muted);">${posts.length} posts · ${forum.length} forum threads</p></div>${posts.map(p => postCard(req, p)).join('')}${forum.map(f => `<div class="glass-card"><h4>💡 ${h(f.title)}</h4><p style="font-size:13px;">${h(f.body).slice(0, 200)}</p><a href="/portal/forum">Open in Forum →</a></div>`).join('')}`));
});

// ---------- PORTAL CONTENT ROUTES ----------
TYPES.forEach(tp => {
  app.get('/portal/' + SLUG[tp], needMember, async (req, res) => {
    const cf = req.query.campus || '';
    const rows = await q(cf ? `SELECT * FROM posts WHERE type=$1 AND (campus=$2 OR campus='all') ORDER BY is_emergency DESC, id DESC LIMIT 60` : `SELECT * FROM posts WHERE type=$1 ORDER BY is_emergency DESC, id DESC LIMIT 60`, cf ? [tp, cf] : [tp]);
    let rsvpCounts = {}, myRsvps = new Set();
    if (tp === 'event' && rows.length) {
      (await q(`SELECT post_id, COUNT(*)::int c FROM event_rsvps GROUP BY post_id`)).forEach(r => rsvpCounts[r.post_id] = r.c);
      (await q(`SELECT post_id FROM event_rsvps WHERE member_no=$1`, [req.session.mid])).forEach(r => myRsvps.add(r.post_id));
    }
    let content = '';
    if (tp === 'gallery') content = `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px">${rows.map(p => `<div class="glass-card" style="padding:10px;margin:0"><img style="width:100%;height:185px;object-fit:cover;border-radius:12px;margin-bottom:7px" src="/photo/${p.image_id}"><p style="font-weight:700;font-size:13.5px">${h(postT(req, p, 'title'))}</p></div>`).join('')}</div>`;
    else if (tp === 'event') {
      content = rows.map(p => {
        const joined = myRsvps.has(p.id), cnt = rsvpCounts[p.id] || 0;
        return postCard(req, p, `<div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;"><span class="badge registered" data-countdown="${h(p.event_date || '')}">📅 ${h(p.event_date || 'Upcoming')}</span><form method="POST" action="/portal/events/${p.id}/rsvp"><button class="btn ${joined ? 'g' : 'secondary'}" style="padding:6px 14px;font-size:12px;">${joined ? '✔ Going' : '✋ I will attend'} (${cnt})</button></form></div>`);
      }).join('') + `<script>document.querySelectorAll('[data-countdown]').forEach(el=>{const d=new Date(el.getAttribute('data-countdown'));if(isNaN(d.getTime()))return;const diff=Math.ceil((d-new Date())/86400000);if(diff>0)el.textContent='⏳ '+diff+' days left ('+el.getAttribute('data-countdown')+')';else if(diff===0)el.textContent='🔥 Happening Today!';});</script>`;
    } else content = rows.map(p => postCard(req, p)).join('');
    res.send(page(req, tr(req, tp), portalMenu(req, '/portal/' + SLUG[tp]) + (rows.length ? content : `<div class="glass-card" style="text-align:center;padding:42px">${h(tr(req, 'none'))}</div>`)));
  });
});

app.post('/portal/events/:id/rsvp', needMember, async (req, res) => {
  try { await q(`INSERT INTO event_rsvps (post_id, member_no) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [parseInt(req.params.id, 10) || 0, req.session.mid]); } catch (e) {}
  res.redirect((req.get('referer') || '/portal/events').split('?')[0] + '?rsvp=1');
});

app.get('/portal/meetings', needMember, async (req, res) => {
  const meets = await q(`SELECT * FROM meetings ORDER BY id DESC LIMIT 30`);
  res.send(page(req, tr(req, 'meetings'), portalMenu(req, '/portal/meetings') + `<div class="glass-card"><div class="hub-header">🤝 <span>Meetings & Minutes</span></div>${meets.map(m => `<div class="form-section"><div style="display:flex;justify-content:space-between;flex-wrap:wrap;"><h4>${h(m.title)}</h4><span class="badge registered">${h(m.meeting_date)} (${toEthiopianDate(m.meeting_date, L(req))})</span></div>${m.agenda ? `<p style="font-size:13px;margin-top:6px"><b>Agenda:</b> ${h(m.agenda)}</p>` : ''}${m.minutes ? `<p style="font-size:13px;margin-top:6px"><b>Minutes:</b> ${h(m.minutes).replace(/\n/g, '<br>')}</p>` : ''}${m.resolutions ? `<p style="font-size:13px;margin-top:6px;color:#10b981"><b>Resolutions:</b> ${h(m.resolutions)}</p>` : ''}${m.file_id ? `<p style="margin-top:8px"><a href="/photo/${m.file_id}?dl=1" class="btn secondary" style="padding:5px 12px;font-size:12px">📥 Download</a></p>` : ''}</div>`).join('') || '<p>No meetings yet.</p>'}</div>`));
});

app.get('/portal/leadership', needMember, async (req, res) => {
  const ls = await q(`SELECT * FROM leaders ORDER BY (level='central') DESC, ord, id`);
  const membersAll = await q(`SELECT member_no, name, phone, campus, college, department, year, block_no, room_no, photo_id FROM members`);
  const byNo = Object.fromEntries(membersAll.map(m => [m.member_no, m]));
  const byName = Object.fromEntries(membersAll.map(m => [String(m.name || '').toLowerCase().trim(), m]));

  const renderLeaderCard = x => {
    const m = (x.member_no && byNo[x.member_no]) || byName[String(x.name || '').toLowerCase().trim()] || {};
    const photo = x.photo_id ? `/photo/${x.photo_id}` : (m.photo_id ? `/photo/${m.photo_id}` : `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23ede9fe'/%3E%3Ctext x='50' y='62' font-size='44' text-anchor='middle'%3E👤%3C/text%3E%3C/svg%3E`);
    const phone = x.phone || m.phone || '-';
    const dept = x.department || m.department || '-';
    const yr = x.year || m.year || '-';
    const blk = x.block_no || m.block_no || '-';
    const rm = x.room_no || m.room_no || '-';
    const cmp = (x.campus && x.campus !== 'all') ? campusName(req, x.campus) : (m.campus ? campusName(req, m.campus) : 'All Campuses');
    return `
      <div class="form-section" style="margin:0; padding:16px; display:flex; flex-direction:column; justify-content:space-between; gap:10px;">
        <div style="display:flex; gap:13px; align-items:center;">
          <img style="width:78px; height:92px; border-radius:14px; object-fit:cover; border:2.5px solid #c084fc; flex-shrink:0;" src="${photo}" alt="">
          <div style="font-size:12px; line-height:1.45;">
            <span class="badge official" style="margin-bottom:4px;">${h(x.position_en || x.position_om || x.position_am || 'Leader')}</span>
            <h4 style="font-size:15.5px; font-weight:850; color:var(--text); margin:2px 0;">${h(x.name)}</h4>
            <small style="color:var(--text-muted); font-weight:700;">Term: ${h(x.term || '2025-2026')}</small>
          </div>
        </div>
        <div style="background:var(--surface-solid); border:1px solid var(--border); border-radius:13px; padding:11px 13px; font-size:12.5px; line-height:1.65;">
          <div>🏛️ <b>Campus:</b> ${h(cmp)}</div>
          <div>🎓 <b>Department:</b> ${h(dept)} ${yr && yr !== '-' ? `(Year ${h(yr)})` : ''}</div>
          <div>📞 <b>Phone:</b> <a href="tel:${h(phone)}" style="font-weight:800; color:var(--primary);">${h(phone)}</a></div>
          <div>🏠 <b>Dormitory:</b> Block <b>${h(blk)}</b> · Room <b>${h(rm)}</b></div>
          ${x.responsibilities ? `<div style="margin-top:5px; color:var(--text-2); border-top:1px dashed var(--border); padding-top:4px;">📋 ${h(x.responsibilities)}</div>` : ''}
        </div>
      </div>
    `;
  };

  const grp = (t, list) => list.length ? `<div class="glass-card"><div class="hub-header">👥 <span>${h(t)}</span></div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(275px,1fr));gap:14px">${list.map(renderLeaderCard).join('')}</div></div>` : '';
  const body = grp('Central Executive Leadership', ls.filter(x => x.level === 'central')) + Object.keys(CAMPUS).map(k => grp(campusName(req, k) + ' Representatives', ls.filter(x => x.level !== 'central' && x.campus === k))).join('');
  res.send(page(req, tr(req, 'leadership'), portalMenu(req, '/portal/leadership') + (body || `<div class="glass-card" style="text-align:center;padding:42px">${h(tr(req, 'none'))}</div>`)));
});

app.get('/portal/finance', needMember, async (req, res) => {
  const rs = await q(`SELECT * FROM finance_reports WHERE approved=1 ORDER BY period DESC, id DESC LIMIT 36`);
  res.send(page(req, tr(req, 'finance'), portalMenu(req, '/portal/finance') + (rs.map(r => `<div class="glass-card"><h4 style="margin-bottom:12px">${h(r.period)} · ${h(r.campus === 'all' ? 'All Campuses' : campusName(req, r.campus))}</h4><div class="stat-row"><div class="stat-chip"><b>${Number(r.starting_balance || 0).toLocaleString()}</b><span>Starting</span></div><div class="stat-chip"><b style="color:#10b981">${Number(r.income).toLocaleString()}</b><span>Income</span></div><div class="stat-chip"><b style="color:#ef4444">${Number(r.expense).toLocaleString()}</b><span>Expense</span></div><div class="stat-chip"><b>${(Number(r.starting_balance || 0) + Number(r.income) - Number(r.expense)).toLocaleString()}</b><span>Net ETB</span></div></div></div>`).join('') || `<div class="glass-card" style="text-align:center;padding:42px">${h(tr(req, 'none'))}</div>`)));
});

app.get('/portal/support', needMember, async (req, res) => {
  const reqs = await q(`SELECT * FROM support_requests WHERE member_no=$1 ORDER BY id DESC LIMIT 20`, [req.session.mid]);
  res.send(page(req, tr(req, 'support'), portalMenu(req, '/portal/support') + `<div class="glass-card"><div class="hub-header">💬 <span>Support Desk</span></div><form method="POST" action="/portal/support"><label>Subject</label><input name="subject" required><label>Message</label><textarea name="message" required></textarea><p style="margin-top:12px"><button class="btn">Send Request</button></p></form></div><div class="glass-card"><h4>Your Inquiries</h4>${reqs.map(r => `<div class="form-section"><b>${h(r.subject)}</b> <span class="badge ${r.status === 'closed' ? 'official' : 'pending'}">${h(r.status)}</span><p style="font-size:13px;margin-top:4px">${h(r.message)}</p>${r.reply ? `<div class="msgok"><b>Reply:</b> ${h(r.reply)}</div>` : ''}</div>`).join('') || '<p>No inquiries yet.</p>'}</div>`));
});
app.post('/portal/support', needMember, async (req, res) => {
  const [m] = await q(`SELECT * FROM members WHERE member_no=$1`, [req.session.mid]);
  if (m && req.body.subject && req.body.message) await q(`INSERT INTO support_requests (member_no, name, campus, subject, message) VALUES ($1,$2,$3,$4,$5)`, [m.member_no, m.name, m.campus, req.body.subject.slice(0, 150), req.body.message.slice(0, 3000)]);
  res.redirect('/portal/support?ok=1');
});

// ---------- PHOTO, VERIFY, LEGAL ----------

/* ==========================================================
   FEATURE ROUTES (3, 4, 5, 6, 9, 13, 14, 15)
   ========================================================== */

/* Feature 3: Payment & Receipt Upload */
app.get('/portal/payments', needMember, async (req, res) => {
  const payments = await q(`SELECT * FROM member_payments WHERE member_no=$1 ORDER BY id DESC`, [req.session.mid]);
  const acc = await getPaymentAccounts();
  res.set('Cache-Control', 'no-store').send(page(req, 'Payment & Receipt', portalMenu(req, '/portal/payments') + `
    <div class="top-pill-banner">💳 ${h(tr(req, 'pay_portal_title'))}</div>
    <div class="glass-card">
      <h3>Submit Contribution Payment</h3>
      <p style="font-size:13px; color:var(--text-muted);">Transfer via Telebirr (*127#) or Bank Account and upload your receipt screenshot/reference below.</p>
      <div style="background:var(--surface-soft); border:1.5px dashed var(--card-dash); padding:14px; border-radius:14px; margin:10px 0; font-size:13.5px; line-height:1.7;">
        ${acc.cbe ? `<div><b>🏦 Bank / CBE Account:</b> <span style="color:var(--primary); font-weight:800;">${h(acc.cbe)}</span></div>` : ''}
        ${acc.telebirr ? `<div><b>📱 Telebirr Number / Merchant:</b> <span style="color:#0d9488; font-weight:800;">${h(acc.telebirr)}</span></div>` : ''}
        ${acc.other ? `<div><b>💳 Additional Account / Note:</b> ${h(acc.other)}</div>` : ''}
      </div>
      <form method="POST" action="/portal/payments" enctype="multipart/form-data">
        <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:10px;">
          <div><label>Amount (ETB)</label><input name="amount" type="number" step="0.01" required placeholder="50"></div>
          <div><label>Payment Method</label><select name="payment_method"><option value="telebirr">Telebirr</option><option value="cbe_birr">CBE Birr</option><option value="bank_transfer">Bank Transfer</option></select></div>
          <div><label>Transaction Reference / ID</label><input name="transaction_ref" required placeholder="e.g. TBR12345678"></div>
          <div><label>Receipt Screenshot / PDF</label><input name="receipt" type="file" accept="image/*,application/pdf" required></div>
        </div>
        <p style="margin-top:14px;"><button class="btn g">📤 Submit Payment for Verification</button></p>
      </form>
    </div>
    <div class="glass-card">
      <h4>My Payment History</h4>
      <div class="tw" style="margin-top:10px;"><table>
        <tr><th>Ref / ID</th><th>Amount</th><th>Method</th><th>Status</th><th>Date</th></tr>
        ${payments.map(p => `<tr>
          <td><b>${h(p.transaction_ref)}</b></td>
          <td>${Number(p.amount).toLocaleString()} ETB</td>
          <td>${h(p.payment_method)}</td>
          <td><span class="badge ${p.status === 'approved' ? 'official' : (p.status === 'rejected' ? 'rejected' : 'pending')}">${h(p.status)}</span></td>
          <td>${new Date(p.created_at).toLocaleDateString()}</td>
        </tr>`).join('')}
      </table></div>
    </div>
  `));
});

app.post('/portal/payments', needMember, upload.single('receipt'), async (req, res) => {
  const [m] = await q(`SELECT * FROM members WHERE member_no=$1`, [req.session.mid]);
  const b = req.body, amt = parseFloat(b.amount);
  let rId = null;
  if (req.file) rId = await saveFile(req.file);
  if (m && amt > 0 && b.transaction_ref) {
    try {
      await q(`INSERT INTO member_payments (member_no, name, campus, amount, payment_method, transaction_ref, receipt_file_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [m.member_no, m.name, m.campus, amt, b.payment_method || 'telebirr', b.transaction_ref.trim(), rId]);
    } catch(e) {}
  }
  res.redirect('/portal/payments?ok=1');
});

/* Feature 4: Lost & Found Board */
app.get('/portal/lost-found', needMember, async (req, res) => {
  const items = await q(`SELECT * FROM lost_found ORDER BY id DESC LIMIT 40`);
  res.send(page(req, 'Lost & Found', portalMenu(req, '/portal/lost-found') + `
    <div class="top-pill-banner">🔍 ${h(tr(req, 't_lf'))}</div>
    <div class="glass-card">
      <h3>Post Lost or Found Item</h3>
      <form method="POST" action="/portal/lost-found" enctype="multipart/form-data">
        <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:10px;">
          <div><label>Type</label><select name="category"><option value="lost">🔴 Lost (የጠፋ)</option><option value="found">🟢 Found (የተገኘ)</option></select></div>
          <div><label>Item Title</label><input name="title" required placeholder="e.g. Student ID, National ID, Phone"></div>
          <div><label>Contact Phone</label><input name="phone" required placeholder="09..."></div>
          <div><label>Photo (Optional)</label><input name="image" type="file" accept="image/*"></div>
        </div>
        <label>Detailed Description & Location</label>
        <textarea name="description" required placeholder="Where was it lost/found? Any distinguishing features..."></textarea>
        <p style="margin-top:12px;"><button class="btn">Post to Board</button></p>
      </form>
    </div>
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(280px,1fr)); gap:14px;">
      ${items.map(i => `<div class="glass-card" style="margin:0; border-left:4px solid ${i.category === 'lost' ? '#ef4444' : '#10b981'}">
        <span class="badge ${i.category === 'lost' ? 'rejected' : 'official'}">${i.category === 'lost' ? '🔴 LOST' : '🟢 FOUND'}</span>
        <h4 style="margin:6px 0 4px;">${h(i.title)}</h4>
        <small style="color:var(--text-muted)">By ${h(i.author_name)} · 📞 ${h(i.phone)}</small>
        ${i.image_id ? `<img style="width:100%; height:160px; object-fit:cover; border-radius:10px; margin:8px 0;" src="/photo/${i.image_id}">` : ''}
        <p style="font-size:13px; color:var(--text-2); margin-top:6px;">${h(i.description)}</p>
      </div>`).join('') || '<div class="glass-card" style="text-align:center;">No lost or found items reported.</div>'}
    </div>
  `));
});

app.post('/portal/lost-found', needMember, upload.single('image'), async (req, res) => {
  const [m] = await q(`SELECT * FROM members WHERE member_no=$1`, [req.session.mid]);
  const b = req.body;
  let imgId = null;
  if (req.file) imgId = await saveFile(req.file);
  if (m && b.title && b.description) {
    await q(`INSERT INTO lost_found (member_no, author_name, campus, category, title, description, phone, image_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [m.member_no, m.name, m.campus, b.category || 'lost', b.title.slice(0,120), b.description.slice(0,1000), b.phone || m.phone, imgId]);
  }
  res.redirect('/portal/lost-found?ok=1');
});

/* Feature 5: Freshman Guide & Mentor Match */
app.get('/portal/freshman-guide', needMember, async (req, res) => {
  const [m] = await q(`SELECT * FROM members WHERE member_no=$1`, [req.session.mid]);
  const [existingMentor] = await q(`SELECT * FROM mentor_requests WHERE freshman_no=$1`, [req.session.mid]);
  res.send(page(req, 'Freshman Guide', portalMenu(req, '/portal/freshman-guide') + `
    <div class="top-pill-banner">🎓 Freshman Survival Guide & Senior Mentor Match</div>
    <div class="glass-card">
      <h3>🏛️ Campus Life & Academic Guide for First-Year Students</h3>
      <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:14px; margin-top:14px;">
        <div class="form-section" style="margin:0">
          <h4>📌 Registration & Dormitory</h4>
          <p style="font-size:13px; color:var(--text-2)">Bring your clearance, admission letter, 4 passport photos, and bedding items. Report to your assigned block proctor upon arrival.</p>
        </div>
        <div class="form-section" style="margin:0">
          <h4>🍽️ Cafeteria & ID Cards</h4>
          <p style="font-size:13px; color:var(--text-2)">Cafeteria service requires your official University ID card and biometric/paper meal ticket. Maintain discipline during rush hours.</p>
        </div>
        <div class="form-section" style="margin:0">
          <h4>📚 Library & Tutorials</h4>
          <p style="font-size:13px; color:var(--text-2)">MWU main and campus libraries are open daily. Siikkoo-Mandoo organizes peer tutorials and mentorship for difficult freshman courses.</p>
        </div>
      </div>
    </div>
    <div class="glass-card">
      <h3>🤝 Request a Senior Student Mentor</h3>
      ${existingMentor ? `
        <div class="msgok">✔ Your mentor request is submitted! Status: <b>${h(existingMentor.status)}</b>. Senior mentors will reach out to you soon.</div>
      ` : `
        <p style="font-size:13px; color:var(--text-muted); margin-bottom:12px;">Get paired with an upperclassman in your department to guide you through exams, assignments, and campus adaptation.</p>
        <form method="POST" action="/portal/mentor-request">
          <button class="btn">🤝 Request Senior Mentor Match</button>
        </form>
      `}
    </div>
  `));
});

app.post('/portal/mentor-request', needMember, async (req, res) => {
  const [m] = await q(`SELECT * FROM members WHERE member_no=$1`, [req.session.mid]);
  if (m) {
    try {
      await q(`INSERT INTO mentor_requests (freshman_no, freshman_name, campus, department) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [m.member_no, m.name, m.campus, m.department]);
    } catch(e) {}
  }
  res.redirect('/portal/freshman-guide?ok=1');
});

/* Feature 6: QR Attendance Scanner */
app.get('/portal/attendance', needMember, async (req, res) => {
  const sessions = await q(`SELECT * FROM attendance_sessions WHERE campus='all' OR campus=$1 ORDER BY id DESC LIMIT 20`, [req.session.campus || 'robe']);
  const myLogs = await q(`SELECT session_id FROM attendance_logs WHERE member_no=$1`, [req.session.mid]);
  const loggedSet = new Set(myLogs.map(l => l.session_id));

  res.send(page(req, 'QR Attendance', portalMenu(req, '/portal/attendance') + `
    <div class="top-pill-banner">📱 QR Code Event & Meeting Attendance</div>
    <div class="glass-card" style="text-align:center; padding:28px;">
      <div style="font-size:42px; margin-bottom:8px;">📷</div>
      <h3>Scan Attendance Code</h3>
      <p style="font-size:13px; color:var(--text-muted); margin-bottom:14px;">Enter the meeting/event attendance code provided by your campus coordinator.</p>
      <form method="POST" action="/portal/attendance/scan" style="max-width:380px; margin:0 auto; display:flex; gap:8px;">
        <input name="code" required placeholder="Enter attendance code (e.g. SM-ATT-26)" style="text-transform:uppercase;">
        <button class="btn">Check-in</button>
      </form>
    </div>
    <div class="glass-card">
      <h4>Active Attendance Sessions</h4>
      ${sessions.map(s => {
        const checkedIn = loggedSet.has(s.id);
        return `<div class="form-section" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
          <div>
            <h4>${h(s.title)}</h4>
            <small style="color:var(--text-muted)">Date: ${h(s.event_date || 'Today')} · Code: <b>${h(s.code)}</b></small>
          </div>
          <div>
            ${checkedIn ? '<span class="badge official">✔ Attendance Recorded</span>' : `<form method="POST" action="/portal/attendance/scan"><input type="hidden" name="code" value="${h(s.code)}"><button class="btn g" style="padding:6px 14px; font-size:12px;">Check-in Now</button></form>`}
          </div>
        </div>`;
      }).join('') || '<p>No active attendance sessions.</p>'}
    </div>
  `));
});

app.post('/portal/attendance/scan', needMember, async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const [m] = await q(`SELECT * FROM members WHERE member_no=$1`, [req.session.mid]);
  const [s] = await q(`SELECT * FROM attendance_sessions WHERE UPPER(code)=UPPER($1)`, [code]);
  if (m && s) {
    try {
      await q(`INSERT INTO attendance_logs (session_id, member_no, member_name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [s.id, m.member_no, m.name]);
    } catch(e) {}
  }
  res.redirect('/portal/attendance?ok=1');
});

/* Feature 9: Alumni Network Directory */
app.get('/portal/alumni', needMember, async (req, res) => {
  const alumni = await q(`SELECT * FROM alumni ORDER BY id DESC LIMIT 50`);
  res.send(page(req, 'Alumni Network', portalMenu(req, '/portal/alumni') + `
    <div class="top-pill-banner">🌟 Alumni Network & Graduated Members Directory</div>
    <div class="glass-card">
      <h3>Register as Graduated Alumni</h3>
      <form method="POST" action="/portal/alumni">
        <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:10px;">
          <div><label>Full Name</label><input name="full_name" required placeholder="Name"></div>
          <div><label>Batch / Graduation Year</label><input name="batch_year" required placeholder="e.g. 2024"></div>
          <div><label>Department</label><input name="department" required placeholder="e.g. Statistics"></div>
          <div><label>Current Job / Role</label><input name="current_role" placeholder="e.g. Data Analyst"></div>
          <div><label>Employer / Company</label><input name="employer" placeholder="Company"></div>
          <div><label>Phone / Contact</label><input name="phone" placeholder="Phone"></div>
          <div><label>Email</label><input name="email" type="email" placeholder="Email"></div>
          <div><label>LinkedIn Profile URL</label><input name="linkedin" placeholder="LinkedIn"></div>
        </div>
        <p style="margin-top:12px;"><button class="btn">🌟 Join Alumni Directory</button></p>
      </form>
    </div>
    <div class="glass-card">
      <h3>Graduated Alumni Directory</h3>
      <div class="tw" style="margin-top:10px;"><table>
        <tr><th>Name</th><th>Batch</th><th>Department</th><th>Current Role & Employer</th><th>Contact</th></tr>
        ${alumni.map(a => `<tr>
          <td><b>${h(a.full_name)}</b></td>
          <td>${h(a.batch_year)}</td>
          <td>${h(a.department)}</td>
          <td>${h(a.current_role || '-')} @ ${h(a.employer || '-')}</td>
          <td><small>${h(a.phone || '')} ${a.linkedin ? '· <a href="' + h(a.linkedin) + '" target="_blank">LinkedIn</a>' : ''}</small></td>
        </tr>`).join('')}
      </table></div>
    </div>
  `));
});

app.post('/portal/alumni', needMember, async (req, res) => {
  const b = req.body;
  if (b.full_name && b.department) {
    try {
      await q(`INSERT INTO alumni (full_name, batch_year, department, current_role, employer, phone, email, linkedin) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [b.full_name.slice(0,80), b.batch_year||'2025', b.department.slice(0,80), b.current_role||'', b.employer||'', b.phone||'', b.email||'', b.linkedin||'']);
    } catch(e) {}
  }
  res.redirect('/portal/alumni?ok=1');
});

/* Feature 13: Anonymous Suggestion Box */
app.get('/portal/suggestions', needMember, async (req, res) => {
  const suggestions = await q(`SELECT * FROM anonymous_suggestions ORDER BY id DESC LIMIT 25`);
  res.send(page(req, 'Suggestion Box', portalMenu(req, '/portal/suggestions') + `
    <div class="top-pill-banner">📮 ${h(tr(req, 'sugg_portal_title'))}</div>
    <div class="glass-card">
      <h3>Submit Anonymous Feedback</h3>
      <p style="font-size:13px; color:var(--text-muted); margin-bottom:10px;">Your identity is 100% confidential and hidden. Share your constructive suggestions, academic concerns, or union feedback.</p>
      <form method="POST" action="/portal/suggestions">
        <div style="display:grid; grid-template-columns:1fr 2fr; gap:10px;">
          <div><label>Campus</label>${sel('campus', campusOpts(null, true))}</div>
          <div><label>Category</label><select name="category"><option value="academic">Academic Quality</option><option value="cafeteria">Cafeteria & Dormitory</option><option value="union">Student Union Services</option><option value="general">General Feedback</option></select></div>
        </div>
        <label>Your Message / Suggestion</label>
        <textarea name="message" required placeholder="Write your honest suggestions here..."></textarea>
        <p style="margin-top:12px;"><button class="btn">🔒 Send Anonymously</button></p>
      </form>
    </div>
    <div class="glass-card">
      <h4>Recent Feedback & Administration Replies</h4>
      ${suggestions.map(s => `
        <div class="form-section">
          <div style="display:flex; justify-content:space-between; flex-wrap:wrap;">
            <span class="badge registered">${h(s.category)} · ${h(s.campus)}</span>
            <small style="color:var(--text-muted)">${new Date(s.created_at).toLocaleDateString()}</small>
          </div>
          <p style="font-size:13.5px; margin-top:8px;">${h(s.message)}</p>
          ${s.reply ? `<div class="msgok" style="margin-top:8px;"><b>Union Reply:</b> ${h(s.reply)}</div>` : ''}
        </div>
      `).join('') || '<p>No feedback submitted yet.</p>'}
    </div>
  `));
});

app.post('/portal/suggestions', needMember, async (req, res) => {
  const b = req.body;
  if (b.message) {
    try {
      await q(`INSERT INTO anonymous_suggestions (campus, category, message) VALUES ($1,$2,$3)`,
        [b.campus || 'all', b.category || 'general', b.message.slice(0, 2000)]);
    } catch(e) {}
  }
  res.redirect('/portal/suggestions?ok=1');
});

/* Feature 14: Heritage & YouTube Media Hub */
app.get('/portal/media-hub', needMember, async (req, res) => {
  const media = await q(`SELECT * FROM media_hub ORDER BY id DESC LIMIT 30`);
  res.send(page(req, 'Heritage Media', portalMenu(req, '/portal/media-hub') + `
    <div class="top-pill-banner">📺 Oromo Heritage & YouTube Media Hub</div>
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(300px,1fr)); gap:16px;">
      ${media.map(m => {
        let embed = '';
        const ytMatch = m.youtube_url.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=))([\w-]{11})/);
        if (ytMatch && ytMatch[1]) {
          embed = `<iframe style="width:100%; height:200px; border-radius:12px; border:none;" src="https://www.youtube.com/embed/${ytMatch[1]}" allowfullscreen></iframe>`;
        }
        return `<div class="glass-card" style="margin:0">
          <h4 style="margin-bottom:8px;">${h(m.title)}</h4>
          ${embed ? embed : `<a href="${h(m.youtube_url)}" target="_blank">🔗 Watch Video Link</a>`}
          <p style="font-size:13px; color:var(--text-2); margin-top:8px;">${h(m.description)}</p>
        </div>`;
      }).join('') || '<div class="glass-card" style="text-align:center; grid-column:1/-1;">No media videos uploaded yet.</div>'}
    </div>
  `));
});

/* Feature 15: Targeted Broadcasts & Admin Tools */
app.get('/admin/broadcast', guard('content'), async (req, res) => {
  const broadcasts = await q(`SELECT * FROM targeted_broadcasts ORDER BY id DESC LIMIT 30`);
  res.send(A(req, 'Targeted Broadcast', `
    <div class="glass-card">
      <h3>📢 Send Targeted Broadcast Alert</h3>
      <form method="POST" action="/admin/broadcast">
        <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:10px;">
          <div><label>Target Campus</label>${sel('target_campus', campusOpts(scopeOf(req), true))}</div>
          <div><label>Target Year Group</label><select name="target_year"><option value="all">All Years</option><option value="1">Year 1</option><option value="2">Year 2</option><option value="3">Year 3</option><option value="4">Year 4</option><option value="5">Year 5</option></select></div>
        </div>
        <label>Broadcast Title</label><input name="title" required placeholder="Important Notice...">
        <label>Message Content</label><textarea name="message" required placeholder="Write alert message..."></textarea>
        <p style="margin-top:12px;"><button class="btn">🚀 Broadcast Alert</button></p>
      </form>
    </div>
    <div class="glass-card">
      <h4>Broadcast History</h4>
      ${broadcasts.map(b => `<div class="form-section">
        <b>${h(b.title)}</b> · <span class="badge registered">Campus: ${h(b.target_campus)} · Year: ${h(b.target_year)}</span>
        <p style="font-size:13px; margin-top:6px;">${h(b.message)}</p>
        <small style="color:var(--text-muted)">Sent by ${h(b.created_by)} on ${new Date(b.created_at).toLocaleString()}</small>
      </div>`).join('') || '<p>No broadcasts sent yet.</p>'}
    </div>
  `));
});

app.post('/admin/broadcast', guard('content'), async (req, res) => {
  const b = req.body;
  if (b.title && b.message) {
    try {
      await q(`INSERT INTO targeted_broadcasts (title, target_campus, target_year, message, created_by) VALUES ($1,$2,$3,$4,$5)`,
        [b.title.slice(0,150), b.target_campus||'all', b.target_year||'all', b.message.slice(0,2000), req.session.sname||'Admin']);
    } catch(e) {}
  }
  res.redirect('/admin/broadcast?ok=1');
});


app.get('/photo/:id', async (req, res) => {
  const [f] = await q(`SELECT mime, data, name FROM files WHERE id=$1`, [parseInt(req.params.id, 10) || 0]); if (!f) return res.status(404).end();
  res.set('Content-Type', f.mime).set('Cache-Control', 'public,max-age=604800');
  if (req.query.dl) res.set('Content-Disposition', `attachment; filename="${String(f.name || 'file').replace(/[^\w.\-]/g, '_')}"`);
  res.send(f.data);
});
app.get('/verify/:no', async (req, res) => {
  const [m] = await q(`SELECT name,member_no,campus,department,status,photo_id FROM members WHERE UPPER(member_no)=UPPER($1)`, [req.params.no]);
  res.send(page(req, tr(req, 'verify'), m ? `<div class="glass-card" style="max-width:380px;margin:28px auto;text-align:center;"><h2 style="color:#10b981;margin-bottom:12px;">${h(tr(req, 'valid'))}</h2><img style="width:96px;height:120px;border-radius:12px;object-fit:cover;" src="${m.photo_id ? '/photo/' + m.photo_id : ''}"><h3 style="margin:10px 0 3px;">${h(m.name)}</h3><p style="color:var(--primary);font-weight:700;">${h(m.member_no)}</p><p style="font-size:12.5px;color:var(--text-muted);margin-bottom:10px;">${h(campusName(req, m.campus))} · ${h(m.department)}</p><span class="badge ${m.status}">${h(tr(req, m.status))}</span></div>` : `<div class="glass-card" style="max-width:360px;margin:28px auto;text-align:center;"><h2 style="color:#ef4444">${h(tr(req, 'invalid'))}</h2></div>`));
});
app.get('/privacy', (req, res) => res.send(page(req, tr(req, 'privacy'), `<div class="glass-card"><h2>🔒 Privacy Policy</h2><p style="margin-top:8px;">Student data is strictly used for Siikkoo-Mandoo MWU membership services.</p></div>`)));
app.get('/terms', (req, res) => res.send(page(req, tr(req, 'terms'), `<div class="glass-card"><h2>📜 Terms & Conditions</h2><p style="margin-top:8px;">Members agree to follow MWU and association bylaws.</p></div>`)));

// ---------- ADMIN PORTAL (Also Styled with Vibrant Hub Tiles & Dashed Cards!) ----------
const A = (req, title, body) => {
  const categories = [
    {
      cat: tr(req, 'cat_core'),
      items: [
        ['/admin', '📊', tr(req, 'a_overview'), tr(req, 'as_overview'), null, 'purple'],
        ['/admin/members', '📗', tr(req, 'a_members'), tr(req, 'as_members'), 'members', 'green'],
        ['/admin/id-cards', '🪪', tr(req, 'a_idcards'), tr(req, 'as_idcards'), 'members', 'pink'],
        ['/admin/leaders', '🎖️', tr(req, 'a_leaders'), tr(req, 'as_leaders'), 'leaders', 'yellow'],
        ['/admin/polls', '🗳️', tr(req, 'a_polls'), tr(req, 'as_polls'), 'polls', 'orange']
      ]
    },
    {
      cat: tr(req, 'cat_comm'),
      items: [
        ['/admin/content/announcement', '📢', tr(req, 'a_ann'), tr(req, 'as_ann'), 'content', 'sky'],
        ['/admin/content/news', '📰', tr(req, 'a_news'), tr(req, 'as_news'), 'content', 'blue'],
        ['/admin/content/event', '📅', tr(req, 'a_events'), tr(req, 'as_events'), 'content', 'pink'],
        ['/admin/broadcast', '🚀', tr(req, 'a_bcast'), tr(req, 'as_bcast'), 'content', 'orange'],
        ['/admin/content/education', '📚', tr(req, 'a_edu'), tr(req, 'as_edu'), 'content', 'indigo'],
        ['/admin/content/gallery', '🖼️', tr(req, 'a_gallery'), tr(req, 'as_gallery'), 'content', 'pink']
      ]
    },
    {
      cat: tr(req, 'cat_ops'),
      items: [
        ['/admin/finance', '💰', tr(req, 'a_finance'), tr(req, 'as_finance'), 'finance', 'green'],
        ['/admin/payments', '💳', tr(req, 'a_payments'), tr(req, 'as_payments'), 'finance', 'teal'],
        ['/admin/meetings', '🤝', tr(req, 'a_meetings'), tr(req, 'as_meetings'), 'meetings', 'sky'],
        ['/admin/attendance', '📱', tr(req, 'a_att'), tr(req, 'as_att'), 'meetings', 'purple'],
        ['/admin/certificates', '🏅', tr(req, 'a_certs'), tr(req, 'as_certs'), 'certificates', 'yellow']
      ]
    },
    {
      cat: tr(req, 'cat_sys'),
      items: [
        ['/admin/support', '💬', tr(req, 'a_support'), tr(req, 'as_support'), 'support', 'purple'],
        ['/admin/suggestions', '📮', tr(req, 'a_sugg'), tr(req, 'as_sugg'), 'support', 'teal'],
        ['/admin/staff', '🔑', tr(req, 'a_staff'), tr(req, 'as_staff'), 'staff', 'gray'],
        ['/admin/audit-logs', '📜', tr(req, 'a_audit'), tr(req, 'as_audit'), 'audit', 'blue'],
        ['/admin/backup', '💾', tr(req, 'a_backup'), tr(req, 'as_backup'), 'backup', 'indigo']
      ]
    }
  ];

  const renderHubGroups = () => categories.map(g => {
    const allowed = g.items.filter(x => !x[4] || can(req, x[4]));
    if (!allowed.length) return '';
    return `
      <div class="hub-cat-title">${h(g.cat)}</div>
      <div class="hub-grid">
        ${allowed.map(x => `
          <a href="${x[0]}" class="hub-tile ${x[5]}">
            <div class="hub-ico-circle">${x[1]}</div>
            <div class="hub-tile-text">
              <div class="t-main">${h(x[2])}</div>
              <div class="t-sub">${h(x[3])}</div>
            </div>
          </a>
        `).join('')}
      </div>
    `;
  }).join('');

  const isOverview = req.path === '/admin' || req.path === '/admin/';
  return page(req, title, `
    ${staffRoleBanner(req)}
    ${isOverview ? `<div class="glass-card"><div class="hub-header"><span>🛡️ ${h(tr(req, 'admin_hub_title'))}</span></div>${renderHubGroups()}</div>`
    : `<div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:12px;">
         <a href="/admin" class="btn secondary" style="padding:8px 16px; font-size:13px;">← ${h(tr(req, 'back_to_admin'))}</a>
         <span class="badge registered" style="font-size:12px; padding:6px 13px;">🛡️ ${h(title)}</span>
       </div>`}
    ${body}
  `);
};

const OKMIME = /^(image\/[a-z0-9.+-]+|application\/(pdf|msword|vnd\.openxmlformats-officedocument\.[\w.]+|vnd\.ms-[\w.]+))$/i;
const up6 = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024 } });
const files6 = fields => (req, res, next) => up6.fields(fields)(req, res, err => (err ? res.status(400).send('File exceeds 6 MB') : next()));
async function saveFile(f) { if (!f || !OKMIME.test(f.mimetype)) return null; return (await q(`INSERT INTO files (mime,data,name) VALUES ($1,$2,$3) RETURNING id`, [f.mimetype, f.buffer, String(f.originalname || 'file').slice(0, 100)]))[0].id; }
const num = v => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
const sel = (name, opts, cur) => `<select name="${name}">${opts.map(o => `<option value="${o[0]}"${cur === o[0] ? ' selected' : ''}>${h(o[1])}</option>`).join('')}</select>`;
const campusOpts = (sc, all) => (sc ? [[sc, CAMPUS[sc].n]] : (all ? [['all', 'All campuses']] : []).concat(Object.keys(CAMPUS).map(k => [k, CAMPUS[k].n])));

app.get('/admin', needStaff, async (req, res) => {
  const sc = scopeOf(req), w = sc ? ' WHERE campus=$1' : '', pr = sc ? [sc] : [];
  const mRows = await q(`SELECT COUNT(*)::int n, SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END)::int p, SUM(CASE WHEN status='official' THEN 1 ELSE 0 END)::int o, SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END)::int r, SUM(CASE WHEN campus='robe' THEN 1 ELSE 0 END)::int robe, SUM(CASE WHEN campus='goba' THEN 1 ELSE 0 END)::int goba, SUM(CASE WHEN campus='shashamane' THEN 1 ELSE 0 END)::int sha FROM members${w}`, pr);
  const m = mRows[0] || { n: 0, p: 0, o: 0, r: 0, robe: 0, goba: 0, sha: 0 };
  const electionActive = await isElectionOn();
  res.set('Cache-Control', 'no-store').send(A(req, tr(req, 'a_overview'), `
    ${dbOffline ? `<div class="err" style="margin-top:0;">⚠️ <b>Neon PostgreSQL Offline:</b> ${h(dbLastError || 'DATABASE_URL not connected')} — Data saved while offline is temporary! <a href="/admin/backup" style="text-decoration:underline;font-weight:800;">Check Backup Status →</a></div>` : ''}
    <div class="glass-card" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; border-left:5px solid ${electionActive ? '#10b981' : '#ef4444'}; margin-top:0;">
      <div>
        <b style="font-size:14.5px;">🗳️ ${h(tr(req, 'elec_status'))}: ${electionActive ? `<span style="color:#10b981">${h(tr(req, 'elec_on_lbl'))}</span>` : `<span style="color:#ef4444">${h(tr(req, 'elec_off_lbl'))}</span>`}</b><br>
        <small style="color:var(--text-muted);">${h(tr(req, 'elec_hint'))}</small>
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <a href="/admin/polls/portal-switch" class="btn ${electionActive ? 'danger' : 'g'}" style="padding:8px 16px; font-size:12.5px;">
          ${electionActive ? '🔴 ' + h(tr(req, 'elec_turn_off')) : '🟢 ' + h(tr(req, 'elec_turn_on'))}
        </a>
        <a href="/admin/polls" class="btn secondary" style="padding:8px 14px; font-size:12.5px;">${h(tr(req, 'manage_elec'))} →</a>
      </div>
    </div>
    <div class="stat-grid">
      <div class="stat-card"><div class="num" style="color:#4f46e5">${m.n || 0}</div><div class="label">${h(tr(req, 'stat_total'))}</div></div>
      <div class="stat-card"><div class="num" style="color:#10b981">${m.o || 0}</div><div class="label">${h(tr(req, 'stat_official'))}</div></div>
      <div class="stat-card"><div class="num" style="color:#f59e0b">${m.p || 0}</div><div class="label">${h(tr(req, 'stat_pending'))}</div></div>
      <div class="stat-card"><div class="num" style="color:#ef4444">${m.r || 0}</div><div class="label">${h(tr(req, 'stat_rejected'))}</div></div>
    </div>
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(290px, 1fr)); gap:14px;">
      <div class="glass-card"><h4 style="margin-bottom:10px;">📊 ${h(tr(req, 'chart_campus'))}</h4><canvas id="campusChart" height="190"></canvas></div>
      <div class="glass-card"><h4 style="margin-bottom:10px;">📈 ${h(tr(req, 'chart_status'))}</h4><canvas id="statusChart" height="190"></canvas></div>
    </div>
    <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
    <script>
      new Chart(document.getElementById('campusChart'), { type:'bar', data:{ labels:[${JSON.stringify(campusName(req,'robe'))},${JSON.stringify(campusName(req,'goba'))},${JSON.stringify(campusName(req,'shashamane'))}], datasets:[{ data:[${m.robe||0},${m.goba||0},${m.sha||0}], backgroundColor:['#4f46e5','#10b981','#f59e0b'], borderRadius:12 }] }, options:{ plugins:{ legend:{ display:false } } } });
      new Chart(document.getElementById('statusChart'), { type:'doughnut', data:{ labels:[${JSON.stringify(tr(req,'stat_official'))},${JSON.stringify(tr(req,'stat_pending'))},${JSON.stringify(tr(req,'stat_reg'))},${JSON.stringify(tr(req,'stat_rejected'))}], datasets:[{ data:[${m.o||0},${m.p||0},${(m.n||0)-(m.o||0)-(m.p||0)-(m.r||0)},${m.r||0}], backgroundColor:['#10b981','#f59e0b','#4f46e5','#ef4444'] }] } });
    </script>
  `));
});

app.get('/admin/polls', guard('polls'), async (req, res) => {
  const sc = scopeOf(req);
  const polls = await q(`SELECT * FROM polls ORDER BY id DESC LIMIT 30`);
  const members = await q(`SELECT member_no, name, student_id, campus, college, department, year, zone_woreda, status, photo_id FROM members ${sc ? 'WHERE campus=$1' : ''} ORDER BY name ASC LIMIT 500`, sc ? [sc] : []);
  const electionActive = await isElectionOn();
  const voteCounts = await q(`SELECT poll_id, choice, COUNT(*)::int c FROM poll_votes GROUP BY poll_id, choice`);
  const mByNo = Object.fromEntries(members.map(m => [m.member_no, m]));

  res.send(A(req, 'Elections & Polls', `
    <!-- Master Election Portal ON / OFF Switch -->
    <div class="glass-card" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; border-left:5px solid ${electionActive ? '#10b981' : '#ef4444'};">
      <div>
        <h3 style="font-size:1.1rem; font-weight:850;">🌐 ${h(tr(req, 'elec_status'))}: ${electionActive ? `<span style="color:#10b981">${h(tr(req, 'elec_on_lbl'))}</span>` : `<span style="color:#ef4444">${h(tr(req, 'elec_off_lbl'))}</span>`}</h3>
        <p style="font-size:13px; color:var(--text-muted);">${h(tr(req, 'elec_hint'))}</p>
      </div>
      <a href="/admin/polls/portal-switch" class="btn ${electionActive ? 'danger' : 'g'}" style="padding:11px 20px; font-size:13.5px;">
        ${electionActive ? '🔴 ' + h(tr(req, 'elec_turn_off')) : '🟢 ' + h(tr(req, 'elec_turn_on'))}
      </a>
    </div>

    <!-- Create Election by Selecting Registered Members as Candidates -->
    <div class="glass-card">
      <div class="hub-header">🗳️ <span>${h(tr(req, 'a_polls'))}</span></div>
      <form method="POST" action="/admin/polls" onsubmit="return validateAdminPoll()">
        <div style="display:grid; grid-template-columns:2fr 1fr 1fr; gap:10px;">
          <div><label>Election Title *</label><input name="title" required placeholder="e.g. 2026 Executive Committee Election"></div>
          <div><label>Campus</label>${sel('campus', campusOpts(sc, true))}</div>
          <div><label>Max Votes Per Student</label><input name="max_choices" type="number" min="1" max="20" value="5" required></div>
        </div>
        <label>Description / Instructions</label>
        <input name="description" placeholder="Select up to 5 candidates for the executive committee...">

        <label style="margin-top:14px;">Select Candidates from Registered Members (ተወዳዳሪዎችን ይምረጡ):</label>
        <input type="text" id="candSearchBox" onkeyup="filterAdminCands()" placeholder="🔍 Search member by name, ID, campus, or department..." style="margin-bottom:10px;">

        <div id="adminCandList" style="max-height:360px; overflow-y:auto; display:grid; grid-template-columns:repeat(auto-fit, minmax(250px, 1fr)); gap:10px; padding:6px; background:var(--surface-soft); border-radius:16px; border:1.5px dashed var(--card-dash);">
          ${members.map(m => {
            const photo = m.photo_id ? `/photo/${m.photo_id}` : `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23ede9fe'/%3E%3Ctext x='50' y='62' font-size='44' text-anchor='middle'%3E👤%3C/text%3E%3C/svg%3E`;
            return `
              <label class="admin-cand-item" data-search="${h((m.name + ' ' + m.member_no + ' ' + m.student_id + ' ' + m.campus + ' ' + m.department).toLowerCase())}" style="display:flex; gap:10px; align-items:center; background:var(--surface-solid); padding:10px; border-radius:14px; border:1.5px solid var(--border); cursor:pointer; margin:0;">
                <input type="checkbox" name="candidate_nos" value="${h(m.member_no)}" style="width:19px; height:19px; flex-shrink:0; accent-color:#7c3aed;">
                <img src="${photo}" style="width:46px; height:56px; border-radius:9px; object-fit:cover; border:1.5px solid #c084fc; flex-shrink:0;" alt="">
                <div style="font-size:11.5px; line-height:1.35;">
                  <b style="font-size:13px; color:var(--text);">${h(m.name)}</b><br>
                  <span style="color:var(--primary); font-weight:700;">${h(m.member_no)}</span><br>
                  <span style="color:var(--text-muted);">${h(campusName(req, m.campus))} · ${h(m.department)} (Y${h(m.year)})</span>
                </div>
              </label>
            `;
          }).join('') || '<p style="padding:14px;">No registered members found yet.</p>'}
        </div>

        <p style="margin-top:14px;"><button class="btn">🚀 Launch Election</button></p>
      </form>
    </div>

    <!-- Active & Closed Elections List with Live Results -->
    <div class="glass-card">
      <div class="hub-header">📊 <span>${h(tr(req, 'a_polls'))}</span></div>
      ${polls.map(p => {
        const cNos = String(p.candidate_nos || '').split(',').map(x => x.trim()).filter(Boolean);
        const pVotes = voteCounts.filter(v => v.poll_id === p.id);
        const total = pVotes.reduce((s, v) => s + v.c, 0);
        return `
          <div class="form-section">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
              <div>
                <b style="font-size:1.05rem;">${h(p.title)}</b>
                <span class="badge ${p.status === 'open' ? 'official' : 'rejected'}" style="margin-left:6px;">${p.status === 'open' ? '🟢 Open' : '🔒 Closed'}</span>
                <span class="badge registered" style="margin-left:4px;">Max ${p.max_choices || 5} choices · ${total} total votes</span>
              </div>
              <div style="display:flex; gap:6px;">
                <a href="/admin/polls/${p.id}/toggle" class="btn ${p.status === 'open' ? 'danger' : 'g'}" style="padding:6px 14px; font-size:12px;">
                  ${p.status === 'open' ? '🔒 Close Election (ምርጫውን ዝጋ)' : '🟢 Reopen Election (ክፈት)'}
                </a>
                <form method="POST" action="/admin/polls/${p.id}/delete">
                  <button class="btn danger" style="padding:5px 11px; font-size:12px;">Delete</button>
                </form>
              </div>
            </div>
            ${cNos.length ? `
              <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:8px; margin-top:10px;">
                ${cNos.map(no => {
                  const cm = mByNo[no];
                  const cnt = (pVotes.find(v => v.choice === no) || { c: 0 }).c;
                  const pct = total ? Math.round((cnt / total) * 100) : 0;
                  return `<div style="background:var(--surface-solid); padding:8px 10px; border-radius:11px; border:1px solid var(--border); font-size:12px;">
                    <b>${h(cm ? cm.name : no)}</b> (${cnt} votes · ${pct}%)
                    <div class="poll-bar-bg"><div class="poll-bar-fill" style="width:${pct}%"></div></div>
                  </div>`;
                }).join('')}
              </div>
            ` : ''}
          </div>
        `;
      }).join('') || '<p>No elections created yet.</p>'}
    </div>

    <script>
      function filterAdminCands(){
        const q = document.getElementById('candSearchBox').value.toLowerCase().trim();
        document.querySelectorAll('.admin-cand-item').forEach(el => {
          el.style.display = el.getAttribute('data-search').includes(q) ? 'flex' : 'none';
        });
      }
      function validateAdminPoll(){
        const checked = document.querySelectorAll('input[name="candidate_nos"]:checked').length;
        if (checked < 2) { alert('Please select at least 2 candidates from registered members.'); return false; }
        return true;
      }
    </script>
  `));
});

async function toggleElectionPortalHandler(req, res) {
  await q(`CREATE TABLE IF NOT EXISTS site_settings (key TEXT PRIMARY KEY, val TEXT)`);
  const cur = await isElectionOn();
  const nextVal = cur ? '0' : '1';
  await q(`INSERT INTO site_settings (key, val) VALUES ('election_portal_on', $1) ON CONFLICT (key) DO UPDATE SET val = EXCLUDED.val`, [nextVal]);
  await logAudit(req, 'ELECTION_PORTAL_SWITCH', 'election_portal_on', nextVal === '1' ? 'Turned ON' : 'Turned OFF');
  res.redirect('/admin/polls?ok=1');
}
app.post('/admin/polls/portal-switch', guard('polls'), toggleElectionPortalHandler);
app.get('/admin/polls/portal-switch', guard('polls'), toggleElectionPortalHandler);

app.post('/admin/polls', guard('polls'), async (req, res) => {
  const b = req.body;
  let cNos = b.candidate_nos || [];
  if (!Array.isArray(cNos)) cNos = [cNos];
  const cleanNos = [...new Set(cNos.map(x => String(x || '').trim()).filter(Boolean))];
  const maxC = Math.min(20, Math.max(1, parseInt(b.max_choices, 10) || 5));

  if (b.title && cleanNos.length >= 2) {
    await q(`INSERT INTO polls (title, description, options, candidate_nos, max_choices, campus) VALUES ($1,$2,$3,$4,$5,$6)`,
      [b.title.slice(0, 200), (b.description || '').slice(0, 500), cleanNos.join(','), cleanNos.join(','), maxC, b.campus || 'all']);
    await logAudit(req, 'ELECTION_CREATE', b.title, `Candidates: ${cleanNos.length}, MaxChoices: ${maxC}`);
  }
  res.redirect('/admin/polls?ok=1');
});

async function toggleSinglePollHandler(req, res) {
  const pid = parseInt(req.params.id, 10) || 0;
  await q(`UPDATE polls SET status = CASE WHEN LOWER(COALESCE(status,'open'))='open' THEN 'closed' ELSE 'open' END WHERE id=$1`, [pid]);
  await logAudit(req, 'ELECTION_STATUS_TOGGLE', String(pid), 'Toggled open/closed');
  res.redirect('/admin/polls?ok=1');
}
app.post('/admin/polls/:id/toggle', guard('polls'), toggleSinglePollHandler);
app.get('/admin/polls/:id/toggle', guard('polls'), toggleSinglePollHandler);

app.post('/admin/polls/:id/delete', guard('polls'), async (req, res) => {
  await q(`DELETE FROM polls WHERE id=$1`, [parseInt(req.params.id, 10) || 0]);
  res.redirect('/admin/polls?ok=1');
});

// ========== ADMIN 5-STYLE EDITABLE CERTIFICATE STUDIO (IMAGE A STYLE) ==========
app.get('/admin/certificates', guard('certificates'), async (req, res) => {
  const sc = scopeOf(req);
  const certs = await q(`SELECT * FROM certificates ORDER BY id DESC LIMIT 40`);
  const members = await q(`SELECT member_no, name, department, campus FROM members ${sc ? 'WHERE campus=$1' : ''} ORDER BY name ASC LIMIT 500`, sc ? [sc] : []);
  const ethNow = toEthiopianDate(new Date(), L(req));
  const defaultCode = 'SM-MWU-' + new Date().getFullYear() + '-' + Math.floor(1000 + Math.random() * 9000);
  const verifyBase = 'https://' + req.headers.host + '/verify-cert/';

  res.set('Cache-Control', 'no-store').send(A(req, tr(req, 'a_certs'), `
    <div class="studio-panel">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
        <h3 style="color:#fef3c7; font-size:1.15rem;">🏅 ${h(tr(req, 'cert_studio_title'))}</h3>
        <select id="certMemberPick" onchange="pickCertMember(this)" style="width:auto; min-width:210px; padding:8px 12px; font-size:12.5px;">
          <option value="">-- Quick Fill from Members --</option>
          ${members.map(m => `<option value="${h(m.member_no)}" data-name="${h(m.name)}" data-dept="${h(m.department || '')}">${h(m.name)} (${h(m.member_no)})</option>`).join('')}
        </select>
      </div>

      <!-- 5 Certificate Style Options (Exact Image A Buttons) -->
      <div class="studio-pills" id="certStyleBar">
        <button type="button" class="style-pill" data-style="classic" onclick="setCertStyle('classic', this)">1. Classic</button>
        <button type="button" class="style-pill active" data-style="bevel" onclick="setCertStyle('bevel', this)">2. Bevel</button>
        <button type="button" class="style-pill" data-style="rounded" onclick="setCertStyle('rounded', this)">3. Rounded</button>
        <button type="button" class="style-pill" data-style="arch" onclick="setCertStyle('arch', this)">4. Arch Top</button>
        <button type="button" class="style-pill" data-style="octa" onclick="setCertStyle('octa', this)">5. Octa-Cut</button>
      </div>

      <!-- Live Editable Certificate Fields -->
      <form id="certIssueForm" method="POST" action="/admin/certificates">
        <input type="hidden" name="style" id="c_style" value="bevel">
        <input type="hidden" name="member_no" id="c_member_no" value="">
        <input type="hidden" name="cert_code" id="c_code_hidden" value="${h(defaultCode)}">

        <div class="studio-input-grid">
          <input type="text" id="c_name" name="member_name" value="HONORED MEMBER / LEADER" placeholder="Recipient Full Name" oninput="syncCert()">
          <input type="text" id="c_role" name="role_award" value="Outstanding Leadership & Dedicated Service" placeholder="Role / Reason Subtitle" oninput="syncCert()">
          <input type="text" id="c_date" name="issue_date" value="${h(ethNow)}" placeholder="Award Date" oninput="syncCert()">
          <input type="text" id="c_sig1" name="signatory1" value="Siikkoo-Mandoo President" placeholder="Signatory 1 (Left)" oninput="syncCert()">
          <input type="text" id="c_sig2" name="signatory2" value="General Secretary" placeholder="Signatory 2 (Right)" oninput="syncCert()">
          <input type="text" id="c_title" name="title" value="CERTIFICATE OF APPRECIATION" placeholder="Certificate Heading" oninput="syncCert()">
        </div>

        <div class="studio-input-grid">
          <input type="text" id="c_org_am" value="መደ ወላቡ ዩኒቨርሲቲ · የሲቆ-ማንዶ ተማሪዎች ማህበር" placeholder="Header Line 1" oninput="syncCert()">
          <input type="text" id="c_org_en" value="MADDA WALABU UNIVERSITY · SIIKKOO-MANDOO STUDENTS ASSOCIATION" placeholder="Header Line 2" oninput="syncCert()">
          <input type="text" id="c_witness" name="witnesses" value="" placeholder="Witnesses / Campus Note (Optional)..." oninput="syncCert()">
        </div>

        <textarea id="c_body" name="body_text" rows="2" style="margin-bottom:10px;" oninput="syncCert()">In heartfelt recognition and deep appreciation for your exemplary commitment, leadership, academic solidarity, and dedicated contribution to the Siikkoo-Mandoo Students Association at Madda Walabu University.</textarea>

        <div class="studio-input-grid">
          <input type="text" id="c_q1" name="quote1" value='"Tokkummaa, Barnoota fi Aadaa — Unity, Education, and Heritage shape our collective future."' placeholder="Left Highlight Quote (Optional)" oninput="syncCert()">
          <input type="text" id="c_q2" name="quote2" value='"Excellence in service and integrity in leadership inspire every generation of MWU scholars."' placeholder="Right Highlight Quote (Optional)" oninput="syncCert()">
        </div>

        <!-- Toggles + Custom Logo & Stamp Upload (Exact Image A Bar) -->
        <div class="studio-toggles">
          <label><input type="checkbox" id="t_flag" checked onchange="syncCert()"> 🇪🇹 Flag Strip</label>
          <label><input type="checkbox" id="t_seal" checked onchange="syncCert()"> 🏅 Seal / Medal</label>
          <label><input type="checkbox" id="t_qr" checked onchange="syncCert()"> 🔳 QR Code</label>
          <label class="studio-upload-btn">🖼️ Logo <input type="file" accept="image/*" style="display:none" onchange="loadCertImg(this,'certLogoImg')"></label>
          <label class="studio-upload-btn">🏛️ Upload Stamp <input type="file" accept="image/*" style="display:none" onchange="loadCertImg(this,'certStampImg')"></label>
        </div>

        <!-- Export & Save Buttons (Exact Image A Hierarchy) -->
        <button type="button" onclick="dlCertPdf()" class="btn g" style="width:100%; padding:13px; font-size:14.5px; margin-bottom:10px;">
          📄 ${h(tr(req, 'dl_pdf_1page'))}
        </button>
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          <button type="button" onclick="dlCertPng()" class="btn" style="flex:1; background:linear-gradient(135deg,#f59e0b,#d97706); padding:11px;">⬇ ${h(tr(req, 'dl_png_hq'))}</button>
          <button type="button" onclick="printCertOnly()" class="btn edit-btn" style="padding:11px 20px;">🖨️ ${h(tr(req, 'print'))}</button>
          <button type="submit" class="btn" style="flex:1; padding:11px;">💾 ${h(tr(req, 'issue_save_cert'))}</button>
        </div>
      </form>
    </div>

    <!-- Live High-Resolution Landscape Certificate Preview -->
    <div class="cert-preview-shell" id="certOuterShell">
      <div id="certScaler" style="transform-origin: top center;">
        <div id="liveCertCanvas" class="cert-canvas cstyle-bevel">
          <div id="v_flag" class="cert-flag-strip"></div>
          <div class="cert-frame">
            <div class="cert-hdr-bar">
              <div style="display:flex; align-items:center; gap:14px;">
                <div class="cert-logo-circle" id="certLogoBox" style="padding:2px;"><img crossorigin="anonymous" src="/logo.png" alt="Odaa"></div>
                <div style="text-align:left;">
                  <div id="v_org_am" style="font-size:15px; font-weight:800; color:#fef3c7;">መደ ወላቡ ዩኒቨርሲቲ · የሲቆ-ማንዶ ተማሪዎች ማህበር</div>
                  <div id="v_org_en" style="font-size:10.5px; font-weight:700; letter-spacing:0.8px; color:#e2e8f0; margin-top:2px;">MADDA WALABU UNIVERSITY · SIIKKOO-MANDOO STUDENTS ASSOCIATION</div>
                </div>
              </div>
              <div class="cert-award-pill">★ AWARD OF EXCELLENCE ★</div>
            </div>

            <div style="text-align:center; padding:6px 16px;">
              <div id="v_title" class="cert-main-title">🏆 CERTIFICATE OF APPRECIATION</div>
              <div style="font-size:11px; font-weight:700; letter-spacing:1.4px; color:#475569; margin-top:4px;">THIS CERTIFICATE OF HONOR AND APPRECIATION IS PROUDLY PRESENTED TO</div>
              <div id="v_name" class="cert-rec-name">HONORED MEMBER / LEADER</div>
              <div id="v_role" style="font-size:15px; font-weight:800; color:#b45309; margin-top:3px;">Outstanding Leadership &amp; Dedicated Service</div>
              <p id="v_body" style="font-size:13px; line-height:1.6; color:#334155; max-width:810px; margin:10px auto 8px;"></p>

              <div id="v_quotes_wrap" class="cert-quotes-grid">
                <div id="v_q1" class="cert-qbox-dark"></div>
                <div id="v_q2" class="cert-qbox-light"></div>
              </div>

              <div style="font-size:11.5px; color:#475569; margin-top:6px; font-weight:700;">
                📅 Date: <span id="v_date">${h(ethNow)}</span> &nbsp;·&nbsp; 🆔 Cert No: <span id="v_code">${h(defaultCode)}</span>
                <span id="v_wit_wrap" style="display:none;"> &nbsp;·&nbsp; ✍️ <span id="v_witness"></span></span>
              </div>
            </div>

            <img id="certStampImg" class="cert-stamp-overlay" style="display:none;" alt="">

            <div class="cert-footer-row">
              <div class="cert-sig-col">
                <div id="v_sig1">Siikkoo-Mandoo President</div>
                <small style="font-weight:600; color:#64748b; font-size:9.5px;">AUTHORIZED SIGNATURE</small>
              </div>
              <div style="display:flex; align-items:center; gap:14px;">
                <div id="v_seal" class="cert-seal-medal"><span>MWU</span><span style="font-size:16px;">★</span><span>OFFICIAL</span></div>
                <div id="v_qr_wrap" style="display:flex; align-items:center; gap:7px; background:#fff; padding:5px 9px; border-radius:10px; border:1px solid #cbd5e1;">
                  <div id="certLiveQr"></div>
                  <div style="text-align:left; font-size:8.5px; line-height:1.3; font-family:'Plus Jakarta Sans',sans-serif;">
                    <b style="color:#047857;">✔ VERIFIED</b><br>
                    <span id="v_code_qr" style="font-weight:800; color:#1e3a8a;">${h(defaultCode)}</span><br>
                    <span style="color:#64748b;">Scan to confirm</span>
                  </div>
                </div>
              </div>
              <div class="cert-sig-col">
                <div id="v_sig2">General Secretary</div>
                <small style="font-weight:600; color:#64748b; font-size:9.5px;">SIGNATURE &amp; OFFICIAL SEAL</small>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Issued Certificates Registry -->
    <div class="glass-card">
      <h4 style="margin-bottom:10px;">📜 Issued Certificates (${certs.length})</h4>
      <div class="tw"><table>
        <tr><th>Code</th><th>Member</th><th>Title</th><th>Style</th><th>Date</th><th>Action</th></tr>
        ${certs.map(c => `<tr>
          <td><b>${h(c.cert_code)}</b></td>
          <td>${h(c.member_name)} ${c.member_no ? '(' + h(c.member_no) + ')' : ''}</td>
          <td>${h(c.title)}</td>
          <td><span class="badge registered">${h(c.style || 'bevel')}</span></td>
          <td>${h(c.issue_date)}</td>
          <td><form method="POST" action="/admin/certificates/${c.id}/delete"><button class="btn danger" style="padding:4px 9px;font-size:11px">Delete</button></form></td>
        </tr>`).join('') || '<tr><td colspan="6" style="text-align:center;padding:20px;">No certificates issued yet.</td></tr>'}
      </table></div>
    </div>

    <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js"></script>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>
    <script>
      const CERT_VERIFY_BASE = ${JSON.stringify(verifyBase)};
      function renderCertQr(code){
        const el = document.getElementById('certLiveQr');
        el.innerHTML = '';
        new QRCode(el, { text: CERT_VERIFY_BASE + encodeURIComponent(code), width: 54, height: 54, colorDark: '#0f172a', colorLight: '#ffffff' });
      }
      function setCertStyle(st, btn){
        document.getElementById('c_style').value = st;
        const cv = document.getElementById('liveCertCanvas');
        cv.className = 'cert-canvas cstyle-' + st;
        document.querySelectorAll('#certStyleBar .style-pill').forEach(b => b.classList.remove('active'));
        if (btn) btn.classList.add('active');
      }
      function pickCertMember(selEl){
        const opt = selEl.options[selEl.selectedIndex];
        if (!opt || !opt.value) return;
        document.getElementById('c_member_no').value = opt.value;
        document.getElementById('c_name').value = opt.getAttribute('data-name') || '';
        const newCode = 'SM-' + opt.value.replace(/[^A-Z0-9]/gi,'').slice(-6) + '-' + Math.floor(100+Math.random()*900);
        document.getElementById('c_code_hidden').value = newCode;
        document.getElementById('v_code').textContent = newCode;
        document.getElementById('v_code_qr').textContent = newCode;
        renderCertQr(newCode);
        syncCert();
      }
      function loadCertImg(input, target){
        if (!input.files || !input.files[0]) return;
        const reader = new FileReader();
        reader.onload = e => {
          if (target === 'certLogoImg') {
            document.getElementById('certLogoBox').innerHTML = '<img src="' + e.target.result + '" alt="">';
          } else {
            const st = document.getElementById('certStampImg');
            st.src = e.target.result;
            st.style.display = 'block';
          }
        };
        reader.readAsDataURL(input.files[0]);
      }
      function syncCert(){
        document.getElementById('v_org_am').textContent = document.getElementById('c_org_am').value;
        document.getElementById('v_org_en').textContent = document.getElementById('c_org_en').value;
        document.getElementById('v_title').textContent = '🏆 ' + document.getElementById('c_title').value;
        document.getElementById('v_name').textContent = document.getElementById('c_name').value;
        document.getElementById('v_role').textContent = document.getElementById('c_role').value;
        document.getElementById('v_body').textContent = document.getElementById('c_body').value;
        document.getElementById('v_date').textContent = document.getElementById('c_date').value;
        document.getElementById('v_sig1').textContent = document.getElementById('c_sig1').value;
        document.getElementById('v_sig2').textContent = document.getElementById('c_sig2').value;
        const q1 = document.getElementById('c_q1').value.trim();
        const q2 = document.getElementById('c_q2').value.trim();
        document.getElementById('v_q1').textContent = q1;
        document.getElementById('v_q2').textContent = q2;
        document.getElementById('v_quotes_wrap').style.display = (q1 || q2) ? 'grid' : 'none';
        const wit = document.getElementById('c_witness').value.trim();
        document.getElementById('v_witness').textContent = wit;
        document.getElementById('v_wit_wrap').style.display = wit ? 'inline' : 'none';
        document.getElementById('v_flag').style.display = document.getElementById('t_flag').checked ? 'block' : 'none';
        document.getElementById('v_seal').style.display = document.getElementById('t_seal').checked ? 'flex' : 'none';
        document.getElementById('v_qr_wrap').style.display = document.getElementById('t_qr').checked ? 'flex' : 'none';
      }
      function fitCertPreview(){
        const shell = document.getElementById('certOuterShell');
        const scaler = document.getElementById('certScaler');
        if (!shell || !scaler) return;
        const avail = Math.min(shell.clientWidth - 16, 1000);
        const sc = Math.min(1, avail / 1000);
        scaler.style.transform = 'scale(' + sc + ')';
        shell.style.height = Math.ceil(707 * sc + 28) + 'px';
      }
      async function captureExactCert(){
        const orig = document.getElementById('liveCertCanvas');
        const stage = document.createElement('div');
        stage.style.cssText = 'position:fixed;left:-12000px;top:0;width:1000px;height:707px;background:#fff;z-index:-1;';
        const clone = orig.cloneNode(true);
        const origQrCv = orig.querySelector('#certLiveQr canvas');
        const cloneQrBox = clone.querySelector('#certLiveQr');
        if (origQrCv && cloneQrBox) {
          cloneQrBox.innerHTML = '';
          const im = document.createElement('img');
          im.src = origQrCv.toDataURL('image/png');
          im.style.width = '54px'; im.style.height = '54px'; im.style.display = 'block';
          cloneQrBox.appendChild(im);
        }
        stage.appendChild(clone);
        document.body.appendChild(stage);
        const canvas = await html2canvas(clone, { scale: 2.4, useCORS: true, backgroundColor: '#ffffff', logging: false });
        document.body.removeChild(stage);
        return canvas;
      }
      async function dlCertPdf(){
        const canvas = await captureExactCert();
        const { jsPDF } = window.jspdf;
        const doc = new jsPDF({ orientation: 'l', unit: 'mm', format: 'a4' });
        doc.addImage(canvas.toDataURL('image/png'), 'PNG', 0, 0, 297, 210);
        const fname = (document.getElementById('c_name').value || 'Certificate').replace(/[^a-z0-9]+/gi, '_');
        await triggerHttpDownload(doc.output('datauristring'), 'application/pdf', 'Siikkoo_Mandoo_Certificate_' + fname + '.pdf');
      }
      async function dlCertPng(){
        const canvas = await captureExactCert();
        const fname = (document.getElementById('c_name').value || 'Certificate').replace(/[^a-z0-9]+/gi, '_');
        await triggerHttpDownload(canvas.toDataURL('image/png'), 'image/png', 'Siikkoo_Mandoo_Certificate_' + fname + '.png');
      }
      function printCertOnly(){
        captureExactCert().then(cv => {
          const w = window.open('');
          if (!w) { window.print(); return; }
          w.document.write('<html><body style="margin:0;text-align:center;"><img src="' + cv.toDataURL('image/png') + '" style="max-width:100%;height:auto;" onload="window.print()"></body></html>');
          w.document.close();
        });
      }
      renderCertQr(${JSON.stringify(defaultCode)});
      syncCert();
      fitCertPreview();
      window.addEventListener('resize', fitCertPreview);
    </script>
  `));
});

app.post('/admin/certificates', guard('certificates'), async (req, res) => {
  const b = req.body || {};
  let memNo = String(b.member_no || '').trim();
  let memName = String(b.member_name || '').trim();
  if (memNo) {
    const [m] = await q(`SELECT member_no, name FROM members WHERE UPPER(member_no)=UPPER($1)`, [memNo]);
    if (m) { memNo = m.member_no; if (!memName) memName = m.name; }
  }
  if (memName && b.title) {
    const code = String(b.cert_code || ('CERT-' + new Date().getFullYear() + '-' + Math.random().toString(36).slice(2, 7).toUpperCase())).slice(0, 40);
    await q(
      `INSERT INTO certificates (cert_code, member_no, member_name, title, role_award, issue_date, style, body_text, quote1, quote2, signatory1, signatory2, witnesses) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        code, memNo, memName.slice(0, 100), String(b.title).slice(0, 140),
        String(b.role_award || '').slice(0, 400), String(b.issue_date || new Date().toISOString().slice(0, 10)).slice(0, 40),
        String(b.style || 'bevel').slice(0, 20), String(b.body_text || '').slice(0, 1500),
        String(b.quote1 || '').slice(0, 400), String(b.quote2 || '').slice(0, 400),
        String(b.signatory1 || 'Siikkoo-Mandoo President').slice(0, 100), String(b.signatory2 || 'General Secretary').slice(0, 100),
        String(b.witnesses || '').slice(0, 200)
      ]
    );
    await logAudit(req, 'CERT_ISSUED', code, `To: ${memName} (${b.style || 'bevel'})`);
  }
  res.redirect('/admin/certificates?saved=1');
});

app.post('/admin/certificates/:id/delete', guard('certificates'), async (req, res) => {
  await q(`DELETE FROM certificates WHERE id=$1`, [parseInt(req.params.id, 10) || 0]);
  res.redirect('/admin/certificates?ok=1');
});

// ========== ADMIN-ONLY DIGITAL ID CARD STUDIO (INSTANT SERVER PDF & WORD EXPORT < 2s!) ==========
async function buildIdCardsData(req, sc) {
  const leaders = await q(`SELECT * FROM leaders ${sc ? 'WHERE campus=$1' : ''} ORDER BY (level='central') DESC, ord, id`, sc ? [sc] : []);
  const members = await q(`SELECT * FROM members ${sc ? 'WHERE campus=$1' : ''} ORDER BY id ASC LIMIT 2000`, sc ? [sc] : []);
  const mByNo = Object.fromEntries(members.map(m => [m.member_no, m]));
  const mByName = Object.fromEntries(members.map(m => [String(m.name || '').toLowerCase().trim(), m]));

  const defaultAvatar = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23e2e8f0'/%3E%3Ctext x='50' y='62' font-size='44' text-anchor='middle'%3E👤%3C/text%3E%3C/svg%3E";
  const nowStr = new Date().toLocaleDateString('en-GB');
  const nextYr = new Date(); nextYr.setFullYear(nextYr.getFullYear() + 1);
  const nextStr = nextYr.toLocaleDateString('en-GB');

  const leaderMemberNos = new Set();
  const leaderNames = new Set();
  const directoryList = [];

  leaders.forEach(l => {
    const m = (l.member_no && mByNo[l.member_no]) || mByName[String(l.name || '').toLowerCase().trim()] || {};
    if (l.member_no) leaderMemberNos.add(String(l.member_no).toUpperCase());
    if (m.member_no) leaderMemberNos.add(String(m.member_no).toUpperCase());
    leaderNames.add(String(l.name || '').toLowerCase().trim());
    const pId = l.photo_id || m.photo_id || null;
    const roleStr = l.position_en || l.position_om || l.position_am || 'EXECUTIVE LEADER';
    directoryList.push({
      uid: 'L_' + l.id,
      isLeader: true,
      style: LEADER_CARD_STYLES[l.card_style] ? l.card_style : autoLeaderStyle(roleStr),
      roleTitle: roleStr.toUpperCase(),
      name: l.name,
      idNo: l.member_no || m.member_no || ('SM-LEAD-' + String(l.id).padStart(4, '0')),
      phone: l.phone || m.phone || '-',
      department: (l.department || m.department || '-') + (l.year || m.year ? ' · Y' + (l.year || m.year) : ''),
      campusLabel: CAMPUS[l.campus] ? CAMPUS[l.campus].c : (CAMPUS[m.campus] ? CAMPUS[m.campus].c : 'MWU'),
      studentId: m.student_id || ('MWU-' + l.id),
      dorm: (l.block_no || m.block_no || '-') + '/' + (l.room_no || m.room_no || '-'),
      photoId: pId,
      photoUrl: pId ? `/photo/${pId}` : defaultAvatar,
      validFrom: nowStr,
      validTo: nextStr
    });
  });

  members.forEach(m => {
    if (leaderMemberNos.has(String(m.member_no || '').toUpperCase()) || leaderNames.has(String(m.name || '').toLowerCase().trim())) return;
    const pId = m.photo_id || null;
    directoryList.push({
      uid: 'M_' + m.id,
      isLeader: false,
      style: 'member_uniform',
      roleTitle: (m.status === 'official' ? 'OFFICIAL MEMBER' : 'REGISTERED MEMBER'),
      name: m.name,
      idNo: m.member_no,
      phone: m.phone || '-',
      department: (m.department || '-') + ' · Y' + (m.year || '1'),
      campusLabel: CAMPUS[m.campus] ? CAMPUS[m.campus].c : m.campus,
      studentId: m.student_id || '-',
      dorm: (m.block_no || '-') + '/' + (m.room_no || '-'),
      photoId: pId,
      photoUrl: pId ? `/photo/${pId}` : defaultAvatar,
      validFrom: nowStr,
      validTo: nextStr
    });
  });

  return { leaders, members, directoryList, defaultAvatar, nowStr, nextStr };
}

// Instant Server-Side PDF & Word (.doc) Export Route (Works in <1s on Android APK & Desktop!)
app.post('/admin/id-cards/export', guard('members'), async (req, res) => {
  try {
    const sc = scopeOf(req);
    const b = req.body || {};
    const fmt = b.format === 'word' ? 'word' : 'pdf';
    const exportMode = b.export_mode || 'batch';
    const { directoryList, nowStr, nextStr } = await buildIdCardsData(req, sc);
    const dirMap = Object.fromEntries(directoryList.map(d => [d.uid, d]));

    let selectedCards = [];
    if (exportMode === 'single') {
      const base = dirMap[b.single_uid] || directoryList[0] || {
        isLeader: false, style: 'member_uniform', roleTitle: 'OFFICIAL MEMBER',
        name: 'STUDENT', idNo: 'SM-2026-0001', phone: '-', department: '-',
        campusLabel: 'MWU', studentId: '-', dorm: '-', photoId: null, validFrom: nowStr, validTo: nextStr
      };
      selectedCards = [{
        ...base,
        style: b.style && LEADER_CARD_STYLES[b.style] ? b.style : base.style,
        roleTitle: String(b.role_title || base.roleTitle).toUpperCase(),
        name: String(b.name || base.name),
        idNo: String(b.id_no || base.idNo),
        phone: String(b.phone || base.phone),
        validFrom: String(b.valid_from || base.validFrom),
        validTo: String(b.valid_to || base.validTo)
      }];
    } else {
      let uids = b.uids || [];
      if (!Array.isArray(uids)) uids = [uids];
      selectedCards = uids.map(u => dirMap[String(u)]).filter(Boolean);
    }

    if (!selectedCards.length) return res.redirect('/admin/id-cards?e=1');

    // Load photo buffers from DB for all selected cards
    const photoCache = new Map();
    for (const c of selectedCards) {
      if (c.photoId && !photoCache.has(c.photoId)) {
        const [f] = await q(`SELECT mime, data FROM files WHERE id=$1`, [c.photoId]);
        if (f && f.data) {
          const buf = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
          photoCache.set(c.photoId, { mime: f.mime || 'image/jpeg', buf });
        }
      }
      const pEntry = c.photoId ? photoCache.get(c.photoId) : null;
      c.photoKey = c.photoId ? `p_${c.photoId}` : 'none';
      c.photoBuf = pEntry ? pEntry.buf : null;
      c.photoDataUri = pEntry ? `data:${pEntry.mime};base64,${pEntry.buf.toString('base64')}` : null;
    }

    const hostUrl = 'https://' + (req.headers.host || 'sikkoo-mandoo.onrender.com') + '/verify/';
    await logAudit(req, 'EXPORT_ID_CARDS', fmt.toUpperCase(), `Exported ${selectedCards.length} CR80 ID cards`);

    const outMime = fmt === 'word' ? 'application/msword' : 'application/pdf';
    const outExt = fmt === 'word' ? 'doc' : 'pdf';
    const outFile = `MWU_Siikkoo_Mandoo_A4_ID_Cards_${selectedCards.length}.${outExt}`;
    const outBuf = fmt === 'word'
      ? generateA4IdSheetWord(selectedCards, hostUrl, null)
      : generateA4IdSheetPdf(selectedCards, hostUrl, null);

    if (req.query.ajax === '1' || req.headers['x-requested-with'] === 'fetch') {
      const token = Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      exportCache.set(token, { buf: outBuf, mime: outMime, filename: outFile, expires: Date.now() + 10 * 60 * 1000 });
      return res.json({ ok: true, url: '/download-export/' + token + '/' + encodeURIComponent(outFile) });
    }

    res.set('Content-Type', outMime);
    res.set('Content-Disposition', `attachment; filename="${outFile}"`);
    res.set('Content-Length', String(outBuf.length));
    return res.send(outBuf);
  } catch (err) {
    console.error('ID Export Error:', err && err.stack || err);
    if (req.query.ajax === '1' || req.headers['x-requested-with'] === 'fetch') {
      return res.status(500).json({ ok: false, error: (err && err.message) || 'ID export failed' });
    }
    res.status(500).send('ID Export error: ' + (err && err.message));
  }
});

app.get('/admin/id-cards', guard('members'), async (req, res) => {
  const sc = scopeOf(req);
  const mode = req.query.mode === 'leader' ? 'leader' : (req.query.mode === 'member' ? 'member' : 'batch');
  const { leaders, members, directoryList, defaultAvatar, nowStr, nextStr } = await buildIdCardsData(req, sc);

  let activeCard = directoryList[0] || {
    uid: 'SAMPLE', isLeader: mode === 'leader',
    style: mode === 'leader' ? 'crimson_gold' : 'member_uniform',
    roleTitle: mode === 'leader' ? 'ASSOCIATION PRESIDENT' : 'OFFICIAL MEMBER',
    name: 'SAMPLE STUDENT', idNo: 'SM-ROB-2026-0001', phone: '+251900000000',
    department: 'STATISTICS · Y3', campusLabel: 'ROBE', studentId: 'UGRR/00000/15',
    dorm: 'BB-12/R-70', photoUrl: defaultAvatar, validFrom: nowStr, validTo: nextStr
  };

  if (mode === 'leader') {
    const found = directoryList.find(d => d.uid === 'L_' + req.query.lid) || directoryList.find(d => d.isLeader);
    if (found) activeCard = Object.assign({}, found, { style: LEADER_CARD_STYLES[req.query.style] ? req.query.style : found.style });
  } else if (mode === 'member') {
    const found = directoryList.find(d => !d.isLeader && String(d.idNo).toUpperCase() === String(req.query.no || '').toUpperCase()) || directoryList.find(d => !d.isLeader);
    if (found) activeCard = found;
  }

  res.set('Cache-Control', 'no-store').send(A(req, tr(req, 'a_idcards'), `
    <div class="studio-panel">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
        <h3 style="color:#fef3c7; font-size:1.12rem;">🪪 ${h(tr(req, 'id_studio_title'))}</h3>
        <span class="badge official" style="font-size:11px;">⚡ Instant Server PDF &amp; Word (&lt;2s)</span>
      </div>

      <div class="studio-pills">
        <a href="/admin/id-cards?mode=batch" class="style-pill ${mode === 'batch' ? 'active' : ''}">📋 Multi-Select A4 Sheet (PDF &amp; Word)</a>
        <a href="/admin/id-cards?mode=leader" class="style-pill ${mode === 'leader' ? 'active' : ''}">👑 Single Leader VIP ID</a>
        <a href="/admin/id-cards?mode=member" class="style-pill ${mode === 'member' ? 'active' : ''}">🎓 Single Member ID</a>
      </div>

      ${mode === 'batch' ? `
        <!-- DIRECT SERVER FORM SUBMISSION: DOWNLOADS IN < 2 SECONDS ON ANDROID APK! -->
        <form id="batchExportForm" method="POST" action="/admin/id-cards/export">
          <input type="hidden" name="export_mode" value="batch">
          <input type="hidden" name="format" id="batchFormatIn" value="pdf">

          <div style="background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.14); border-radius:18px; padding:14px; margin-bottom:14px;">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
              <span style="font-weight:800; font-size:13.5px; color:#fef3c7;">✅ Select People for A4 Print Sheet (Leaders + Members)</span>
              <span id="batchCountBadge" class="badge pending" style="font-size:12px; padding:5px 12px;">Selected: 0 (0 A4 Pages)</span>
            </div>

            <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
              <input type="text" id="batchSearchIn" onkeyup="filterBatchList()" placeholder="🔍 Search by name, ID, role, campus, or department..." style="flex:1; min-width:200px;">
              <button type="button" class="style-pill" onclick="filterBatchType('all')">All (${directoryList.length})</button>
              <button type="button" class="style-pill" onclick="filterBatchType('leader')">👑 Leaders (${directoryList.filter(x => x.isLeader).length})</button>
              <button type="button" class="style-pill" onclick="filterBatchType('member')">🎓 Members (${directoryList.filter(x => !x.isLeader).length})</button>
            </div>

            <div style="display:flex; gap:7px; flex-wrap:wrap; margin-bottom:10px;">
              <button type="button" class="btn secondary" style="padding:6px 12px; font-size:11.5px;" onclick="selectFirstN(4)">☑️ Select 4 (1 A4 Page)</button>
              <button type="button" class="btn secondary" style="padding:6px 12px; font-size:11.5px;" onclick="selectFirstN(8)">☑️ Select 8 (2 A4 Pages)</button>
              <button type="button" class="btn secondary" style="padding:6px 12px; font-size:11.5px;" onclick="selectAllVisible()">☑️ Select All Shown</button>
              <button type="button" class="btn danger" style="padding:6px 12px; font-size:11.5px;" onclick="clearAllBatch()">✖ Clear</button>
            </div>

            <div id="batchPeopleGrid" style="max-height:360px; overflow-y:auto; display:grid; grid-template-columns:repeat(auto-fit, minmax(255px, 1fr)); gap:9px; padding:4px;">
              ${directoryList.map((p, idx) => `
                <label class="batch-person-card" data-type="${p.isLeader ? 'leader' : 'member'}" data-search="${h((p.name + ' ' + p.idNo + ' ' + p.roleTitle + ' ' + p.department + ' ' + p.campusLabel + ' ' + p.studentId).toLowerCase())}" style="display:flex; align-items:center; gap:10px; background:#ffffff; color:#0f172a; padding:9px 11px; border-radius:13px; border:2px solid ${idx < 4 ? '#10b981' : '#cbd5e1'}; cursor:pointer; margin:0;">
                  <input type="checkbox" name="uids" class="batch-chk" value="${h(p.uid)}" ${idx < 4 ? 'checked' : ''} onchange="onBatchCheckChange(this)" style="width:19px; height:19px; flex-shrink:0; accent-color:#059669;">
                  <img src="${h(p.photoUrl)}" style="width:44px; height:52px; border-radius:8px; object-fit:cover; border:1.5px solid ${p.isLeader ? '#d97706' : '#0284c7'}; flex-shrink:0;" alt="">
                  <div style="font-size:11.5px; line-height:1.35; min-width:0; flex:1;">
                    <div><span class="badge ${p.isLeader ? 'pending' : 'registered'}" style="font-size:9.5px; padding:2px 7px;">${p.isLeader ? '👑 ' + h(p.roleTitle) : '🎓 Member'}</span></div>
                    <b style="font-size:12.5px; display:block; margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${h(p.name)}</b>
                    <span style="color:#4f46e5; font-weight:700;">${h(p.idNo)}</span> · <span style="color:#64748b;">${h(p.department)}</span>
                  </div>
                </label>
              `).join('') || '<p style="color:#cbd5e1; padding:14px;">No leaders or members found yet.</p>'}
            </div>
          </div>

          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(240px, 1fr)); gap:10px;">
            <button type="submit" name="format" value="pdf" onclick="event.preventDefault(); submitBatchExport('pdf');" class="btn g" style="padding:14px 16px; font-size:14.5px;">
              📄 Download A4 ID Sheet (PDF · 4 IDs/Page)
            </button>
            <button type="submit" name="format" value="word" onclick="event.preventDefault(); submitBatchExport('word');" class="btn edit-btn" style="padding:14px 16px; font-size:14.5px;">
              📘 Download A4 ID Sheet (Word .doc · 4 IDs/Page)
            </button>
          </div>
        </form>
      ` : `
        ${mode === 'leader' ? `
          <div class="studio-input-grid">
            <div>
              <label>Select Leader (Auto-picks Role Color &amp; Style)</label>
              <select onchange="location.href='/admin/id-cards?mode=leader&lid='+this.value">
                ${leaders.map(l => `<option value="${l.id}"${String(l.id) === String(req.query.lid || (leaders[0] && leaders[0].id)) ? ' selected' : ''}>${h(l.name)} — ${h(l.position_en || l.position_om || 'Leader')}</option>`).join('') || '<option value="">No leaders added yet</option>'}
              </select>
            </div>
            <div>
              <label>Leader Card Color &amp; Style (5 Executive Themes)</label>
              <select id="idStyleSel" onchange="changeLeaderIdStyle(this.value)">
                ${Object.keys(LEADER_CARD_STYLES).map(k => `<option value="${k}"${activeCard.style === k ? ' selected' : ''}>${h(LEADER_CARD_STYLES[k].label)}</option>`).join('')}
              </select>
            </div>
          </div>
        ` : `
          <div class="studio-input-grid">
            <div>
              <label>Select Registered Member (Uniform Official Member Color &amp; Style)</label>
              <select onchange="location.href='/admin/id-cards?mode=member&no='+encodeURIComponent(this.value)">
                ${members.map(m => `<option value="${h(m.member_no)}"${m.member_no === activeCard.idNo ? ' selected' : ''}>${h(m.name)} (${h(m.member_no)} · ${h(m.student_id)})</option>`).join('') || '<option value="">No registered members yet</option>'}
              </select>
            </div>
            <div>
              <label>Member Card Theme</label>
              <input type="text" readonly value="🎓 Official Uniform Member Style (MWU Royal Navy-Teal)" style="opacity:0.9;">
            </div>
          </div>
        `}

        <form id="singleExportForm" method="POST" action="/admin/id-cards/export">
          <input type="hidden" name="export_mode" value="single">
          <input type="hidden" name="single_uid" value="${h(activeCard.uid)}">
          <input type="hidden" name="style" id="singleStyleIn" value="${h(activeCard.style)}">
          <input type="hidden" name="format" id="singleFormatIn" value="pdf">

          <div class="studio-input-grid">
            <div><label>Role / Title Ribbon</label><input type="text" name="role_title" id="id_role_in" value="${h(activeCard.roleTitle)}" oninput="syncIdLive()"></div>
            <div><label>Full Name</label><input type="text" name="name" id="id_name_in" value="${h(activeCard.name)}" oninput="syncIdLive()"></div>
            <div><label>ID Number</label><input type="text" name="id_no" id="id_no_in" value="${h(activeCard.idNo)}" oninput="syncIdLive()"></div>
            <div><label>Phone</label><input type="text" name="phone" id="id_phone_in" value="${h(activeCard.phone)}" oninput="syncIdLive()"></div>
            <div><label>Valid From</label><input type="text" name="valid_from" id="id_vfrom_in" value="${h(activeCard.validFrom)}" oninput="syncIdLive()"></div>
            <div><label>Valid To</label><input type="text" name="valid_to" id="id_vto_in" value="${h(activeCard.validTo)}" oninput="syncIdLive()"></div>
          </div>

          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:10px;">
            <button type="submit" name="format" value="pdf" onclick="event.preventDefault(); submitSingleExport('pdf');" class="btn g" style="padding:13px; font-size:14px;">
              📄 Download A4 ID Card (PDF)
            </button>
            <button type="submit" name="format" value="word" onclick="event.preventDefault(); submitSingleExport('word');" class="btn edit-btn" style="padding:13px; font-size:14px;">
              📘 Download A4 ID Card (Word .doc)
            </button>
          </div>
        </form>
      `}
    </div>

    ${mode === 'batch' ? `
      <div class="glass-card" style="text-align:center;">
        <div class="hub-header">
          <span>📄 A4 PRINT SHEET LIVE PREVIEW (4 IDs PER PAGE · 85.6mm × 54mm)</span>
          <span class="badge official">Front Left · Back Right</span>
        </div>
        <div id="a4PreviewContainer" style="display:flex; flex-direction:column; align-items:center; gap:14px; overflow-x:auto; padding:6px;"></div>
      </div>
    ` : `
      <div class="glass-card" style="text-align:center;">
        <div class="hub-header"><span>FRONT &amp; BACK LIVE PREVIEW</span><span class="badge ${mode === 'leader' ? 'pending' : 'official'}">${mode === 'leader' ? '👑 VIP Leader Badge' : '🎓 Uniform Member Badge'}</span></div>
        <div class="id-stage-wrap" id="adminIdOuter">
          <div style="font-size:11px; font-weight:800; letter-spacing:1.2px; color:var(--text-muted); text-transform:uppercase;">FRONT</div>
          <div class="vip-responsive-outer" id="admFrontOuter">
            <div class="vip-responsive-scale" id="admFrontScaler">${renderVipIdFaceHtml(activeCard, 'front', 'adm_id')}</div>
          </div>
          <div style="font-size:11px; font-weight:800; letter-spacing:1.2px; color:var(--text-muted); text-transform:uppercase; margin-top:6px;">BACK</div>
          <div class="vip-responsive-outer" id="admBackOuter">
            <div class="vip-responsive-scale" id="admBackScaler">${renderVipIdFaceHtml(activeCard, 'back', 'adm_id')}</div>
          </div>
        </div>
      </div>
    `}

    <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js"></script>
    <script>
      const ID_VERIFY_HOST = ${JSON.stringify('https://' + req.headers.host + '/verify/')};
      const ALL_DIRECTORY = ${JSON.stringify(directoryList)};
      const DIR_MAP = Object.fromEntries(ALL_DIRECTORY.map(x => [x.uid, x]));
      const LEADER_STYLES_META = ${JSON.stringify(LEADER_CARD_STYLES)};
      let batchFilterType = 'all';

      function escHtml(s){
        return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      }

      function buildVipFaceMarkup(info, side, prefix){
        const isLeader = !!info.isLeader;
        const styleKey = isLeader ? (LEADER_STYLES_META[info.style] ? info.style : 'crimson_gold') : 'member_uniform';
        const meta = isLeader ? LEADER_STYLES_META[styleKey] : { crown: '✦', pill: '★ OFFICIAL MEMBER ★', badge: 'MWU' };
        const badgeLine = isLeader ? 'SIIKKOO-MANDOO · VIP LEADERSHIP BADGE' : 'SIIKKOO-MANDOO · OFFICIAL MEMBER ID';
        const subPill = isLeader ? (info.roleTitle || 'LEADERSHIP ID CARD') : 'OFFICIAL STUDENT MEMBERSHIP CARD';

        if (side === 'front') {
          return '<div id="' + prefix + '_front" class="vip-card style-' + styleKey + '">' +
            '<div class="vip-card-inner-frame"></div><div class="vip-card-watermark"></div>' +
            '<div class="vip-hd"><div class="vip-hd-left">' +
              '<div class="vip-crest" style="padding:2px;"><img src="/logo.png" alt=""></div>' +
              '<div><div class="vip-org-main">MADDA WALABU UNIVERSITY</div>' +
              '<div class="vip-org-sub">' + escHtml(badgeLine) + '</div>' +
              '<div class="vip-org-tiny">OFFICIAL ASSOCIATION IDENTIFICATION</div></div>' +
            '</div><div class="vip-corner-logo"><span style="font-size:17px;">🏛️</span><span>MWU</span></div></div>' +
            '<div class="vip-body">' +
              '<div class="vip-photo-col">' +
                '<div class="vip-crown">' + meta.crown + '</div>' +
                '<div class="vip-photo-frame"><img src="' + escHtml(info.photoUrl) + '" alt=""></div>' +
                '<div class="vip-verified-pill">' + escHtml(meta.pill) + '</div>' +
                '<div class="vip-valid-box"><div>Valid From: <b>' + escHtml(info.validFrom) + '</b></div><div>Valid To: <b>' + escHtml(info.validTo) + '</b></div></div>' +
              '</div>' +
              '<div class="vip-info-col"><div>' +
                '<div class="vip-role-ribbon">' + escHtml(info.roleTitle) + '</div>' +
                '<div class="vip-lbl">FULL NAME</div>' +
                '<div class="vip-name">' + escHtml(info.name) + '</div>' +
                '<div class="vip-row2">' +
                  '<div><div class="vip-lbl" style="margin-top:0;">ID NUMBER</div><div class="vip-val">' + escHtml(info.idNo) + '</div></div>' +
                  '<div><div class="vip-lbl" style="margin-top:0;">PHONE NUMBER</div><div class="vip-val">' + escHtml(info.phone) + '</div></div>' +
                '</div>' +
                '<div class="vip-box"><div class="vip-box-lbl">DEPARTMENT &amp; CAMPUS</div><div class="vip-box-val">' + escHtml(info.department) + ' · ' + escHtml(info.campusLabel) + '</div></div>' +
                '<div class="vip-box"><div class="vip-box-lbl">UNIVERSITY STUDENT ID / DORM</div><div class="vip-box-val">' + escHtml(info.studentId) + (info.dorm ? ' · ' + escHtml(info.dorm) : '') + '</div></div>' +
              '</div></div>' +
              '<div class="vip-right-col">' +
                '<div class="vip-medal"><span>' + meta.badge + '</span><span style="font-size:6px;">VERIFIED</span></div>' +
                '<div class="vip-qr-box"><div id="' + prefix + '_qr_front" style="width:64px;height:64px;"></div><span>VERIFY SCAN</span></div>' +
              '</div>' +
            '</div></div>';
        }
        return '<div id="' + prefix + '_back" class="vip-card style-' + styleKey + '">' +
          '<div class="vip-card-inner-frame"></div><div class="vip-card-watermark"></div>' +
          '<div class="vip-hd"><div class="vip-hd-left">' +
            '<div class="vip-crest" style="padding:2px;"><img src="/logo.png" alt=""></div>' +
            '<div><div class="vip-org-main">MADDA WALABU UNIVERSITY</div>' +
            '<div style="display:flex;align-items:center;gap:8px;margin-top:2px;">' +
              '<span class="vip-org-sub" style="margin:0;">SIIKKOO-MANDOO</span>' +
              '<span style="background:rgba(0,0,0,0.3);border:1px solid rgba(251,191,36,0.5);padding:2px 10px;border-radius:999px;font-size:8px;font-weight:800;color:#fef3c7;">' + escHtml(subPill) + '</span>' +
            '</div></div>' +
          '</div><div class="vip-corner-logo"><span style="font-size:17px;">🏛️</span><span>MWU</span></div></div>' +
          '<div class="vip-back-body">' +
            '<div class="vip-barcode-card">' +
              '<div style="font-size:8.5px;font-weight:800;color:#64748b;letter-spacing:1px;margin-bottom:4px;">ID NUMBER</div>' +
              '<div style="width:100%;max-width:192px;overflow:hidden;display:flex;justify-content:center;"><svg id="' + prefix + '_barcode"></svg></div>' +
              '<div style="font-size:13px;font-weight:900;color:#0f172a;letter-spacing:0.8px;margin-top:3px;">' + escHtml(info.idNo) + '</div>' +
              '<div style="font-size:9.5px;font-weight:800;color:#475569;text-transform:uppercase;margin-top:1px;">' + escHtml(info.name) + '</div>' +
            '</div>' +
            '<div class="vip-terms-col"><h5>TERMS &amp; CONDITIONS</h5><ul>' +
              '<li>This card is the property of Siikkoo-Mandoo Students Association, Madda Walabu University.</li>' +
              '<li>It is non-transferable and must be presented at official association assemblies &amp; services.</li>' +
              '<li>Report a lost or stolen card immediately to the Association Office.</li>' +
              '<li>If found, please return it to Siikkoo-Mandoo Students Association, MWU.</li>' +
            '</ul></div>' +
          '</div>' +
          '<div class="vip-back-footer">' +
            '<div class="vip-sig">Cardholder&#39;s signature</div>' +
            '<div class="vip-sig">Association President</div>' +
            '<div style="display:flex;align-items:center;gap:6px;">' +
              '<div style="font-size:7.5px;font-weight:800;color:#fde68a;text-align:right;line-height:1.25;">SCAN TO<br>VERIFY</div>' +
              '<div class="vip-qr-box" style="padding:3px;"><div id="' + prefix + '_qr_back" style="width:52px;height:52px;"></div></div>' +
            '</div>' +
          '</div>' +
          '<div class="vip-gold-bar">VALID FROM ' + escHtml(info.validFrom) + ' • VALID TO ' + escHtml(info.validTo) + '</div>' +
        '</div>';
      }

      function populateCardCodes(prefix, idNo){
        try {
          if (typeof QRCode === 'function') {
            const u = ID_VERIFY_HOST + encodeURIComponent(idNo);
            const f = document.getElementById(prefix + '_qr_front');
            const b = document.getElementById(prefix + '_qr_back');
            if (f && !f.querySelector('svg')) { f.innerHTML = ''; new QRCode(f, { text: u, width: 64, height: 64, colorDark: '#0f172a', colorLight: '#ffffff' }); }
            if (b && !b.querySelector('svg')) { b.innerHTML = ''; new QRCode(b, { text: u, width: 52, height: 52, colorDark: '#0f172a', colorLight: '#ffffff' }); }
          }
        } catch(e){}
        try {
          if (typeof JsBarcode === 'function') {
            const bcEl = document.getElementById(prefix + '_barcode');
            if (bcEl) {
              JsBarcode('#' + prefix + '_barcode', idNo || 'SM-2026', { format:'CODE128', width:1.1, height:48, displayValue:false, margin:0, lineColor:'#0f172a' });
              const w = parseFloat(bcEl.getAttribute('width')) || 190; const ht = parseFloat(bcEl.getAttribute('height')) || 48;
              bcEl.setAttribute('viewBox', '0 0 ' + w + ' ' + ht); bcEl.setAttribute('width', '190'); bcEl.setAttribute('height', '50'); bcEl.setAttribute('preserveAspectRatio', 'none');
            }
          }
        } catch(e){}
      }

      function getSelectedPeople(){
        return [...document.querySelectorAll('.batch-chk:checked')].map(c => DIR_MAP[c.value]).filter(Boolean);
      }
      function updateBatchUI(){
        const list = getSelectedPeople();
        const pages = Math.ceil(list.length / 4);
        const badge = document.getElementById('batchCountBadge');
        if (badge) badge.textContent = 'Selected: ' + list.length + ' (' + pages + ' A4 Page' + (pages === 1 ? '' : 's') + ')';
        renderA4Preview(list);
      }
      function onBatchCheckChange(chk){
        const card = chk.closest('.batch-person-card');
        if (card) card.style.borderColor = chk.checked ? '#10b981' : '#cbd5e1';
        updateBatchUI();
      }
      function filterBatchList(){
        const q = (document.getElementById('batchSearchIn').value || '').toLowerCase().trim();
        document.querySelectorAll('.batch-person-card').forEach(el => {
          const typeOk = batchFilterType === 'all' || el.getAttribute('data-type') === batchFilterType;
          const textOk = !q || (el.getAttribute('data-search') || '').includes(q);
          el.style.display = (typeOk && textOk) ? 'flex' : 'none';
        });
      }
      function filterBatchType(tp){ batchFilterType = tp; filterBatchList(); }
      function selectFirstN(n){
        let picked = 0;
        document.querySelectorAll('.batch-person-card').forEach(el => {
          const chk = el.querySelector('.batch-chk');
          if (!chk) return;
          if (el.style.display !== 'none' && picked < n) { chk.checked = true; el.style.borderColor = '#10b981'; picked++; }
          else { chk.checked = false; el.style.borderColor = '#cbd5e1'; }
        });
        updateBatchUI();
      }
      function selectAllVisible(){
        document.querySelectorAll('.batch-person-card').forEach(el => {
          if (el.style.display === 'none') return;
          const chk = el.querySelector('.batch-chk');
          if (chk) { chk.checked = true; el.style.borderColor = '#10b981'; }
        });
        updateBatchUI();
      }
      function clearAllBatch(){
        document.querySelectorAll('.batch-person-card').forEach(el => {
          const chk = el.querySelector('.batch-chk');
          if (chk) { chk.checked = false; el.style.borderColor = '#cbd5e1'; }
        });
        updateBatchUI();
      }
      function renderA4Preview(list){
        const cont = document.getElementById('a4PreviewContainer');
        if (!cont) return;
        if (!list.length) {
          cont.innerHTML = '<p style="color:var(--text-muted); padding:24px;">Select 1 or more people above to preview their A4 print sheet.</p>';
          return;
        }
        const availW = Math.min(cont.clientWidth - 16, 620);
        const cardScale = Math.min(0.52, (availW - 26) / 1080);
        const cardW = Math.round(540 * cardScale);
        const cardH = Math.round(340 * cardScale);

        let html = '';
        for (let i = 0; i < list.length; i += 4) {
          const chunk = list.slice(i, i + 4);
          const pageNo = Math.floor(i / 4) + 1;
          html += '<div style="background:#ffffff; border:1.5px solid #cbd5e1; border-radius:10px; padding:12px; box-shadow:0 10px 26px rgba(15,23,42,0.15);">' +
            '<div style="font-size:10px; font-weight:800; color:#64748b; text-align:right; margin-bottom:6px;">A4 PAGE ' + pageNo + ' (' + chunk.length + ' / 4 IDs)</div>' +
            '<div style="display:flex; flex-direction:column; gap:8px;">';
          chunk.forEach((p, rIdx) => {
            const pfx = 'pv_' + pageNo + '_' + rIdx;
            html += '<div style="display:flex; gap:8px; justify-content:center;">' +
              '<div style="width:' + cardW + 'px; height:' + cardH + 'px; overflow:hidden;"><div style="transform:scale(' + cardScale + '); transform-origin:top left;">' + buildVipFaceMarkup(p, 'front', pfx) + '</div></div>' +
              '<div style="width:' + cardW + 'px; height:' + cardH + 'px; overflow:hidden;"><div style="transform:scale(' + cardScale + '); transform-origin:top left;">' + buildVipFaceMarkup(p, 'back', pfx) + '</div></div>' +
            '</div>';
          });
          html += '</div></div>';
        }
        cont.innerHTML = html;
        for (let i = 0; i < list.length; i += 4) {
          const chunk = list.slice(i, i + 4);
          const pageNo = Math.floor(i / 4) + 1;
          chunk.forEach((p, rIdx) => populateCardCodes('pv_' + pageNo + '_' + rIdx, p.idNo));
        }
      }

      async function runServerIdDownload(formEl, fmt){
        const fd = new URLSearchParams();
        for (const el of formEl.elements) {
          if (!el.name) continue;
          if (el.type === 'checkbox' || el.type === 'radio') {
            if (el.checked) fd.append(el.name, el.value);
          } else {
            fd.append(el.name, el.value);
          }
        }
        fd.set('format', fmt);
        try {
          const r = await fetch('/admin/id-cards/export?ajax=1', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'fetch' },
            body: fd.toString()
          });
          const j = await r.json();
          if (j && j.ok && j.url) {
            window.location.assign(j.url);
            return;
          }
          if (j && j.error) { alert('Export error: ' + j.error); return; }
        } catch (e) {}
        formEl.submit();
      }

      function submitBatchExport(fmt){
        const list = getSelectedPeople();
        if (!list.length) { alert('Please select at least 1 person first!'); return; }
        document.getElementById('batchFormatIn').value = fmt;
        runServerIdDownload(document.getElementById('batchExportForm'), fmt);
      }

      function submitSingleExport(fmt){
        document.getElementById('singleFormatIn').value = fmt;
        runServerIdDownload(document.getElementById('singleExportForm'), fmt);
      }

      function changeLeaderIdStyle(st){
        document.getElementById('singleStyleIn').value = st;
        ['adm_id_front', 'adm_id_back'].forEach(id => {
          const el = document.getElementById(id);
          if (el) el.className = 'vip-card style-' + st;
        });
      }
      function syncIdLive(){
        const role = document.getElementById('id_role_in').value;
        const name = document.getElementById('id_name_in').value;
        const idNo = document.getElementById('id_no_in').value;
        const phone = document.getElementById('id_phone_in').value;
        const vf = document.getElementById('id_vfrom_in').value;
        const vt = document.getElementById('id_vto_in').value;
        document.querySelectorAll('[data-f-role]').forEach(el => el.textContent = role);
        document.querySelectorAll('[data-f-name]').forEach(el => el.textContent = name);
        document.querySelectorAll('[data-f-id]').forEach(el => el.textContent = idNo);
        document.querySelectorAll('[data-f-phone]').forEach(el => el.textContent = phone);
        const vb = document.querySelector('#adm_id_front .vip-valid-box');
        if (vb) vb.innerHTML = '<div>Valid From: <b>' + vf + '</b></div><div>Valid To: <b>' + vt + '</b></div>';
        const gb = document.querySelector('#adm_id_back .vip-gold-bar');
        if (gb) gb.textContent = 'VALID FROM ' + vf + ' • VALID TO ' + vt;
        populateCardCodes('adm_id', idNo);
      }
      function fitAdminIdPreview(){
        [['admFrontOuter','admFrontScaler'],['admBackOuter','admBackScaler']].forEach(([oid, sid]) => {
          const outer = document.getElementById(oid), scaler = document.getElementById(sid);
          if (!outer || !scaler) return;
          const ow = outer.clientWidth || (window.innerWidth - 48);
          const avail = Math.max(220, ow - 4);
          const sc = Math.min(1, avail / 540);
          const leftPx = Math.max(0, (ow - 540 * sc) / 2);
          scaler.style.width = '540px';
          scaler.style.left = leftPx.toFixed(1) + 'px';
          scaler.style.transform = 'scale(' + sc.toFixed(4) + ')';
          outer.style.height = Math.ceil(344 * sc) + 'px';
        });
      }

      if (${JSON.stringify(mode)} === 'batch') {
        updateBatchUI();
        window.addEventListener('resize', () => renderA4Preview(getSelectedPeople()));
      } else {
        fitAdminIdPreview();
        window.addEventListener('resize', fitAdminIdPreview);
        window.addEventListener('load', fitAdminIdPreview);
        populateCardCodes('adm_id', ${JSON.stringify(activeCard.idNo)});
      }
    </script>
  `));
});

const MEMBER_SORT_MAP = {
  order: 'id ASC',
  newest: 'id DESC',
  name_asc: 'LOWER(name) ASC',
  campus: 'campus ASC, LOWER(name) ASC',
  dept: 'LOWER(department) ASC, LOWER(name) ASC',
  year: 'year ASC, LOWER(name) ASC'
};

app.get('/admin/members', guard('members'), async (req, res) => {
  const sc = scopeOf(req);
  const cf = sc || (CAMPUS[req.query.campus] ? req.query.campus : '');
  const sf = req.query.status || '';
  const qs = String(req.query.q || '').trim().slice(0, 50);
  const sortKey = MEMBER_SORT_MAP[req.query.sort] ? req.query.sort : 'order';
  const orderSql = MEMBER_SORT_MAP[sortKey];

  const pr = [], c = [];
  if (cf) { pr.push(cf); c.push(`campus=$${pr.length}`); }
  if (sf) { pr.push(sf); c.push(`status=$${pr.length}`); }
  if (qs) { pr.push('%' + qs + '%'); c.push(`(name ILIKE $${pr.length} OR member_no ILIKE $${pr.length} OR student_id ILIKE $${pr.length} OR phone ILIKE $${pr.length} OR department ILIKE $${pr.length})`); }

  const ms = await q(`SELECT * FROM members ${c.length ? 'WHERE ' + c.join(' AND ') : ''} ORDER BY ${orderSql} LIMIT 5000`, pr);
  const exportQs = new URLSearchParams({ q: qs, campus: cf, status: sf, sort: sortKey }).toString();

  const cntOfficial = ms.filter(x => x.status === 'official').length;
  const cntPending = ms.filter(x => x.status === 'pending').length;
  const cntReg = ms.filter(x => x.status === 'registered').length;

  const optHtml = (opts, cur) => opts.map(o => `<option value="${h(o[0])}"${String(cur || '') === String(o[0]) ? ' selected' : ''}>${h(o[1])}</option>`).join('');
  const campusChoiceOpts = Object.keys(CAMPUS).map(k => [k, CAMPUS[k].c + ' - ' + CAMPUS[k].n.split(' ')[0]]);
  const yearChoiceOpts = [1, 2, 3, 4, 5, 6].map(y => [String(y), 'Year ' + y]);
  const statusChoiceOpts = [['registered', 'Registered'], ['pending', 'Pending'], ['official', 'Official'], ['rejected', 'Rejected']];
  const genderChoiceOpts = [['M', 'M'], ['F', 'F']];

  res.set('Cache-Control', 'no-store').send(A(req, tr(req, 'a_members'), `
    <div class="stat-row">
      <div class="stat-chip"><b>${ms.length}</b><span>${h(tr(req, 'stat_total'))}</span></div>
      <div class="stat-chip"><b style="color:#10b981">${cntOfficial}</b><span>${h(tr(req, 'stat_official'))}</span></div>
      <div class="stat-chip"><b style="color:#f59e0b">${cntPending}</b><span>${h(tr(req, 'stat_pending'))}</span></div>
      <div class="stat-chip"><b style="color:#2563eb">${cntReg}</b><span>${h(tr(req, 'stat_reg'))}</span></div>
    </div>

    <div class="glass-card" style="padding:14px;">
      <!-- Filter & Sort Bar -->
      <form style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;" method="GET" action="/admin/members">
        <input id="liveSheetSearch" name="q" value="${h(qs)}" onkeyup="liveFilterSheet()" placeholder="🔍 ${h(tr(req, 'search_ph'))}" style="flex:1; min-width:170px;">
        ${sc ? '' : sel('campus', [['', tr(req, 'all_campuses')]].concat(campusOpts(null)), cf)}
        ${sel('status', [['', tr(req, 'all_status')], ['official', tr(req, 'official')], ['pending', tr(req, 'pending')], ['registered', tr(req, 'registered')], ['rejected', tr(req, 'rejected')]], sf)}
        ${sel('sort', [['order', tr(req, 'sort_order')], ['name_asc', tr(req, 'sort_name')], ['newest', tr(req, 'sort_newest')], ['campus', tr(req, 'sort_campus')], ['dept', tr(req, 'sort_dept')], ['year', tr(req, 'sort_year')]], sortKey)}
        <button class="btn" style="padding:9px 16px;">${h(tr(req, 'apply_btn'))}</button>
      </form>

      <!-- Quick Add Student Row (Collapsible) -->
      <details style="margin-bottom:12px; background:var(--surface-soft); border:1.5px dashed #10b981; border-radius:14px; padding:10px 12px;">
        <summary style="cursor:pointer; font-weight:800; color:#047857; font-size:13px;">➕ ${h(tr(req, 'quick_add'))}</summary>
        <form method="POST" action="/admin/members/sheet-add" style="margin-top:10px;">
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:8px;">
            <input name="name" required placeholder="Full Name *">
            <select name="gender"><option value="M">Male (M)</option><option value="F">Female (F)</option></select>
            <input name="student_id" required placeholder="Student ID *">
            ${sel('campus', campusOpts(sc, false))}
            <input name="college" required placeholder="College *">
            <input name="department" required placeholder="Department *">
            <select name="year">${[1,2,3,4,5,6].map(y => `<option value="${y}">Year ${y}</option>`).join('')}</select>
            <input name="block_no" required placeholder="Block No *">
            <input name="room_no" required placeholder="Room No *">
            <input name="zone_woreda" required placeholder="Zone / Woreda *">
            <input name="phone" required placeholder="Phone *">
            <input name="telegram_handle" placeholder="Telegram (@...)">
            <input name="email" placeholder="Email">
            <select name="status"><option value="registered">Registered</option><option value="official">Official</option><option value="pending">Pending</option></select>
            <input name="password" placeholder="Password (default: 123456)">
          </div>
          <p style="margin-top:10px;"><button class="btn g" style="padding:8px 16px; font-size:12.5px;">➕ ${h(tr(req, 'add_row_btn'))}</button></p>
        </form>
      </details>

      <!-- Green Excel Top Bar -->
      <div class="excel-toolbar">
        <div>
          <h3>📗 ${h(tr(req, 'excel_title'))} (${ms.length})</h3>
          <small style="opacity:0.9; font-size:11.5px;">${h(tr(req, 'excel_hint'))}</small>
        </div>
        <div style="display:flex; gap:7px; flex-wrap:wrap; align-items:center;">
          <button type="button" id="saveAllBtn" onclick="saveAllEditedRows()" class="btn" style="background:#f59e0b; box-shadow:0 3px 0 #b45309; padding:8px 15px; font-size:12.5px;">💾 ${h(tr(req, 'save_all'))} (0)</button>
          <a class="btn secondary" href="/admin/members/export-xls?${exportQs}" style="padding:8px 13px; font-size:12px;">📗 Excel (.xls)</a>
          <a class="btn secondary" href="/admin/members/export?${exportQs}" style="padding:8px 13px; font-size:12px;">📄 CSV</a>
        </div>
      </div>

      <div id="sheetToast" style="display:none; padding:10px 14px; font-size:13px; font-weight:700; text-align:center;"></div>

      <!-- Editable Excel Grid -->
      <div class="excel-wrap">
        <table class="excel-table" id="membersExcelTable">
          <thead>
            <tr>
              <th class="row-num">#</th>
              <th>Member No</th>
              <th style="min-width:170px;">Full Name</th>
              <th style="min-width:65px;">Sex</th>
              <th style="min-width:130px;">Student ID</th>
              <th style="min-width:135px;">Campus</th>
              <th style="min-width:140px;">College</th>
              <th style="min-width:145px;">Department</th>
              <th style="min-width:85px;">Year</th>
              <th style="min-width:85px;">Block</th>
              <th style="min-width:80px;">Room</th>
              <th style="min-width:135px;">Zone / Woreda</th>
              <th style="min-width:120px;">Phone</th>
              <th style="min-width:115px;">Telegram</th>
              <th style="min-width:155px;">Email</th>
              <th style="min-width:115px;">Status</th>
              <th style="min-width:165px;">Row Actions</th>
            </tr>
          </thead>
          <tbody>
            ${ms.map((m, idx) => `
              <tr data-id="${m.id}" data-search="${h([m.member_no, m.name, m.student_id, m.campus, m.college, m.department, m.phone, m.block_no, m.room_no, m.zone_woreda, m.status].join(' ').toLowerCase())}">
                <td class="row-num">${idx + 1}</td>
                <td><div class="excel-readonly">${h(m.member_no)}</div></td>
                <td><input class="excel-cell" data-f="name" value="${h(m.name || '')}"></td>
                <td><select class="excel-cell" data-f="gender" style="min-width:60px;">${optHtml(genderChoiceOpts, m.gender || 'M')}</select></td>
                <td><input class="excel-cell" data-f="student_id" value="${h(m.student_id || '')}"></td>
                <td><select class="excel-cell" data-f="campus">${optHtml(campusChoiceOpts, m.campus)}</select></td>
                <td><input class="excel-cell" data-f="college" value="${h(m.college || '')}"></td>
                <td><input class="excel-cell" data-f="department" value="${h(m.department || '')}"></td>
                <td><select class="excel-cell" data-f="year" style="min-width:80px;">${optHtml(yearChoiceOpts, m.year || '1')}</select></td>
                <td><input class="excel-cell" data-f="block_no" value="${h(m.block_no || '')}" style="min-width:75px;"></td>
                <td><input class="excel-cell" data-f="room_no" value="${h(m.room_no || '')}" style="min-width:70px;"></td>
                <td><input class="excel-cell" data-f="zone_woreda" value="${h(m.zone_woreda || '')}"></td>
                <td><input class="excel-cell" data-f="phone" value="${h(m.phone || '')}"></td>
                <td><input class="excel-cell" data-f="telegram_handle" value="${h(m.telegram_handle || '')}"></td>
                <td><input class="excel-cell" data-f="email" value="${h(m.email || '')}"></td>
                <td><select class="excel-cell" data-f="status">${optHtml(statusChoiceOpts, m.status || 'registered')}</select></td>
                <td style="padding:4px 6px; white-space:nowrap;">
                  <button type="button" onclick="saveSingleRow(this)" class="btn g" style="padding:5px 10px; font-size:11px; box-shadow:none;">💾 ${h(tr(req, 'save_btn'))}</button>
                  <a class="btn" href="/admin/id-cards?mode=member&no=${encodeURIComponent(m.member_no)}" style="padding:5px 8px; font-size:11px; box-shadow:none;" title="Digital ID">🪪</a>
                  <a class="btn edit-btn" href="/admin/members/${m.id}/edit" style="padding:5px 8px; font-size:11px; box-shadow:none;" title="Password & Photo">🔑</a>
                  <form method="POST" action="/admin/members/${m.id}/delete" style="display:inline" onsubmit="return confirm('Delete ${h(m.name)} permanently?')">
                    <button class="btn danger" style="padding:5px 8px; font-size:11px; box-shadow:none;" title="Delete">🗑️</button>
                  </form>
                </td>
              </tr>
            `).join('') || `<tr><td colspan="17" style="text-align:center; padding:32px; color:var(--text-muted); font-weight:700;">No registered students match this filter yet. Use "➕ Quick Add New Student Row" above or select "All Status".</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>

    <script>
      const dirtyRowIds = new Set();

      function updateSaveBtn(){
        const btn = document.getElementById('saveAllBtn');
        if (!btn) return;
        btn.textContent = '💾 ' + ${JSON.stringify(tr(req, 'save_all'))} + ' (' + dirtyRowIds.size + ')';
        btn.style.background = dirtyRowIds.size > 0 ? '#10b981' : '#f59e0b';
      }

      document.querySelectorAll('#membersExcelTable tbody tr[data-id]').forEach(tr => {
        tr.querySelectorAll('.excel-cell').forEach(el => {
          el.addEventListener('input', () => {
            tr.classList.add('excel-row-dirty');
            dirtyRowIds.add(tr.getAttribute('data-id'));
            updateSaveBtn();
          });
          el.addEventListener('change', () => {
            tr.classList.add('excel-row-dirty');
            dirtyRowIds.add(tr.getAttribute('data-id'));
            updateSaveBtn();
          });
        });
      });

      function extractRowData(tr){
        const obj = { id: Number(tr.getAttribute('data-id')) };
        tr.querySelectorAll('.excel-cell[data-f]').forEach(el => {
          obj[el.getAttribute('data-f')] = el.value;
        });
        return obj;
      }

      function showSheetMsg(msg, isErr){
        const box = document.getElementById('sheetToast');
        box.style.display = 'block';
        box.style.background = isErr ? '#fee2e2' : '#d1fae5';
        box.style.color = isErr ? '#b91c1c' : '#047857';
        box.textContent = msg;
        setTimeout(() => { box.style.display = 'none'; }, 3500);
      }

      async function saveRowsPayload(rows, trs){
        try {
          const resp = await fetch('/admin/members/sheet-save', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rows })
          });
          const data = await resp.json();
          if (resp.ok && data.ok) {
            trs.forEach(tr => {
              tr.classList.remove('excel-row-dirty');
              dirtyRowIds.delete(tr.getAttribute('data-id'));
            });
            updateSaveBtn();
            showSheetMsg('✅ Saved ' + data.updated + ' student record(s) successfully!', false);
          } else {
            showSheetMsg('⚠️ Save failed: ' + (data.error || 'Please try again'), true);
          }
        } catch (e) {
          showSheetMsg('⚠️ Network error while saving.', true);
        }
      }

      async function saveSingleRow(btn){
        const tr = btn.closest('tr[data-id]');
        if (!tr) return;
        const origText = btn.textContent;
        btn.textContent = '⏳...';
        await saveRowsPayload([extractRowData(tr)], [tr]);
        btn.textContent = origText;
      }

      async function saveAllEditedRows(){
        if (dirtyRowIds.size === 0) {
          showSheetMsg('ℹ️ Edit any cell in the sheet first, then click Save.', false);
          return;
        }
        const trs = [...dirtyRowIds].map(id => document.querySelector('#membersExcelTable tbody tr[data-id="' + id + '"]')).filter(Boolean);
        const rows = trs.map(extractRowData);
        await saveRowsPayload(rows, trs);
      }

      function liveFilterSheet(){
        const q = (document.getElementById('liveSheetSearch').value || '').toLowerCase().trim();
        let num = 1;
        document.querySelectorAll('#membersExcelTable tbody tr[data-id]').forEach(tr => {
          const hay = (tr.getAttribute('data-search') || '') + ' ' + [...tr.querySelectorAll('.excel-cell')].map(e => e.value.toLowerCase()).join(' ');
          const match = !q || hay.includes(q);
          tr.style.display = match ? '' : 'none';
          if (match) {
            const rn = tr.querySelector('.row-num');
            if (rn) rn.textContent = String(num++);
          }
        });
      }
    </script>
  `));
});

app.post('/admin/members/sheet-save', guard('members'), async (req, res) => {
  try {
    const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
    const sc = scopeOf(req);
    let updated = 0;
    for (const r of rows) {
      const id = parseInt(r.id, 10) || 0;
      if (!id) continue;
      const cmp = sc || (CAMPUS[r.campus] ? r.campus : 'robe');
      const st = ['registered', 'pending', 'official', 'rejected'].includes(r.status) ? r.status : 'registered';
      const gnd = r.gender === 'F' ? 'F' : 'M';
      await q(
        `UPDATE members SET name=$1, gender=$2, student_id=$3, campus=$4, college=$5, department=$6, year=$7, block_no=$8, room_no=$9, zone_woreda=$10, phone=$11, telegram_handle=$12, email=$13, status=$14 WHERE id=$15`,
        [
          String(r.name || '').trim().slice(0, 80),
          gnd,
          String(r.student_id || '').trim().slice(0, 40),
          cmp,
          String(r.college || '').trim().slice(0, 80),
          String(r.department || '').trim().slice(0, 80),
          String(r.year || '1').trim().slice(0, 10),
          String(r.block_no || '').trim().slice(0, 40),
          String(r.room_no || '').trim().slice(0, 40),
          String(r.zone_woreda || '').trim().slice(0, 100),
          String(r.phone || '').trim().slice(0, 30),
          String(r.telegram_handle || '').trim().slice(0, 50),
          String(r.email || '').trim().slice(0, 80),
          st,
          id
        ]
      );
      updated++;
    }
    await logAudit(req, 'MEMBER_SHEET_EDIT', 'members', `Updated ${updated} row(s) in Excel sheet`);
    res.json({ ok: true, updated });
  } catch (err) {
    res.status(400).json({ ok: false, error: (err && err.message) || 'Update error' });
  }
});

app.post('/admin/members/sheet-add', guard('members'), async (req, res) => {
  const b = req.body || {};
  const sc = scopeOf(req);
  const cmpKey = sc || (CAMPUS[b.campus] ? b.campus : 'robe');
  const c = CAMPUS[cmpKey];
  if (!b.name || !b.student_id || !b.phone) return res.redirect('/admin/members?e=1');
  try {
    const hash = bcrypt.hashSync(String(b.password && b.password.length >= 6 ? b.password : '123456'), 10);
    const yr = new Date().getFullYear();
    const st = ['registered', 'pending', 'official', 'rejected'].includes(b.status) ? b.status : 'registered';
    for (let i = 0; i < 8; i++) {
      const [{ n }] = await q(`SELECT COUNT(*)::int AS n FROM members WHERE campus=$1`, [cmpKey]);
      const no = `SM-${c.c}-${yr}-${String(n + 1 + i).padStart(4, '0')}`;
      try {
        await q(
          `INSERT INTO members (member_no, name, gender, phone, email, campus, college, department, year, block_no, room_no, zone_woreda, telegram_handle, student_id, photo_id, password, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [
            no, String(b.name).trim().slice(0, 80), b.gender === 'F' ? 'F' : 'M',
            String(b.phone).trim().slice(0, 30), String(b.email || '').trim().slice(0, 80),
            cmpKey, String(b.college || '-').trim().slice(0, 80), String(b.department || '-').trim().slice(0, 80),
            String(b.year || '1'), String(b.block_no || '-').trim().slice(0, 40), String(b.room_no || '-').trim().slice(0, 40),
            String(b.zone_woreda || '-').trim().slice(0, 100), String(b.telegram_handle || '').trim().slice(0, 50),
            String(b.student_id).trim().slice(0, 40), null, hash, st
          ]
        );
        await logAudit(req, 'MEMBER_SHEET_ADD', no, `Added ${b.name}`);
        return res.redirect('/admin/members?saved=1');
      } catch (e) { if (!/duplicate|unique/i.test(e.message)) throw e; }
    }
  } catch (e) { console.error('Sheet add error:', e && e.message); }
  res.redirect('/admin/members?ok=1');
});

app.get('/admin/members/export', guard('members'), async (req, res) => {
  const sc = scopeOf(req), cf = sc || (CAMPUS[req.query.campus] ? req.query.campus : ''), sf = req.query.status || '', qs = String(req.query.q || '').trim().slice(0, 50);
  const sortKey = MEMBER_SORT_MAP[req.query.sort] ? req.query.sort : 'order';
  const pr = [], c = [];
  if (cf) { pr.push(cf); c.push(`campus=$${pr.length}`); }
  if (sf) { pr.push(sf); c.push(`status=$${pr.length}`); }
  if (qs) { pr.push('%' + qs + '%'); c.push(`(name ILIKE $${pr.length} OR member_no ILIKE $${pr.length} OR student_id ILIKE $${pr.length})`); }
  const rows = await q(`SELECT * FROM members ${c.length ? 'WHERE ' + c.join(' AND ') : ''} ORDER BY ${MEMBER_SORT_MAP[sortKey]} LIMIT 5000`, pr);
  const headers = ['no','member_no','name','gender','student_id','campus','college','department','year','block_no','room_no','zone_woreda','phone','telegram_handle','email','status','created_at'];
  const lines = [headers.join(',')].concat(rows.map((r, i) => [i + 1].concat(headers.slice(1).map(k => csvEsc(r[k]))).join(',')));
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="sikkoo-members.csv"').send('\uFEFF' + lines.join('\n'));
});

app.get('/admin/members/export-xls', guard('members'), async (req, res) => {
  const sc = scopeOf(req), cf = sc || (CAMPUS[req.query.campus] ? req.query.campus : ''), sf = req.query.status || '', qs = String(req.query.q || '').trim().slice(0, 50);
  const sortKey = MEMBER_SORT_MAP[req.query.sort] ? req.query.sort : 'order';
  const pr = [], c = [];
  if (cf) { pr.push(cf); c.push(`campus=$${pr.length}`); }
  if (sf) { pr.push(sf); c.push(`status=$${pr.length}`); }
  if (qs) { pr.push('%' + qs + '%'); c.push(`(name ILIKE $${pr.length} OR member_no ILIKE $${pr.length} OR student_id ILIKE $${pr.length})`); }
  const rows = await q(`SELECT * FROM members ${c.length ? 'WHERE ' + c.join(' AND ') : ''} ORDER BY ${MEMBER_SORT_MAP[sortKey]} LIMIT 5000`, pr);
  const htmlExcel = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta charset="UTF-8"><style>table{border-collapse:collapse;font-family:Calibri,Arial,sans-serif;font-size:11pt;}th{background:#166534;color:#ffffff;font-weight:bold;border:1px solid #94a3b8;padding:6px;}td{border:1px solid #cbd5e1;padding:5px;}</style></head><body><table><tr><th>#</th><th>Member No</th><th>Full Name</th><th>Sex</th><th>Student ID</th><th>Campus</th><th>College</th><th>Department</th><th>Year</th><th>Block</th><th>Room</th><th>Zone/Woreda</th><th>Phone</th><th>Telegram</th><th>Email</th><th>Status</th></tr>${rows.map((r, i) => `<tr><td>${i + 1}</td><td>${h(r.member_no)}</td><td>${h(r.name)}</td><td>${h(r.gender)}</td><td>${h(r.student_id)}</td><td>${h(r.campus)}</td><td>${h(r.college)}</td><td>${h(r.department)}</td><td>${h(r.year)}</td><td>${h(r.block_no)}</td><td>${h(r.room_no)}</td><td>${h(r.zone_woreda)}</td><td>${h(r.phone)}</td><td>${h(r.telegram_handle)}</td><td>${h(r.email)}</td><td>${h(r.status)}</td></tr>`).join('')}</table></body></html>`;
  res.set('Content-Type', 'application/vnd.ms-excel; charset=utf-8').set('Content-Disposition', 'attachment; filename="sikkoo-mandoo-members.xls"').send('\uFEFF' + htmlExcel);
});

app.get('/admin/members/:id/edit', guard('members'), async (req, res) => {
  const [m] = await q(`SELECT * FROM members WHERE id=$1`, [parseInt(req.params.id, 10) || 0]); if (!m) return res.redirect('/admin/members');
  const s = (k, opts) => opts.map(x => `<option value="${h(x[0])}"${String(m[k]) === String(x[0]) ? ' selected' : ''}>${h(x[1])}</option>`).join('');
  res.send(A(req, 'Edit Member', `<div class="glass-card" style="max-width:780px;margin:0 auto">
    <div style="display:flex; align-items:center; gap:14px; margin-bottom:12px;">
      ${m.photo_id ? `<img src="/photo/${m.photo_id}" style="width:68px; height:80px; object-fit:cover; border-radius:14px; border:2px solid var(--primary);" alt="">` : ''}
      <div><h3>✏️ ${h(m.name)}</h3><small style="color:var(--text-muted);">${h(m.member_no)}</small></div>
    </div>
    <form method="POST" action="/admin/members/${m.id}/edit" enctype="multipart/form-data">
      <div class="form-section" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px 12px">
        <div><label>Name</label><input name="name" required value="${h(m.name)}"></div>
        <div><label>Student ID</label><input name="student_id" required value="${h(m.student_id)}"></div>
        <div><label>Phone</label><input name="phone" required value="${h(m.phone)}"></div>
        <div><label>Campus</label><select name="campus">${s('campus', Object.keys(CAMPUS).map(k => [k, CAMPUS[k].n]))}</select></div>
        <div><label>Department</label><input name="department" value="${h(m.department || '')}"></div>
        <div><label>Year</label><select name="year">${s('year', [1,2,3,4,5,6].map(x => [String(x), 'Year '+x]))}</select></div>
        <div><label>Block</label><input name="block_no" value="${h(m.block_no || '')}"></div>
        <div><label>Room</label><input name="room_no" value="${h(m.room_no || '')}"></div>
        <div><label>Status</label><select name="status">${s('status', [['registered','Registered'],['pending','Pending'],['official','Official'],['rejected','Rejected']])}</select></div>
        <div><label>New Password</label><input name="password" type="password" minlength="6"></div>
        <div><label>${h(tr(req, 'photo'))} (Optional)</label><input name="photo" type="file" accept="image/*"></div>
      </div>
      <button class="btn">💾 ${h(tr(req, 'save_btn'))}</button> <a class="btn secondary" href="/admin/members">Back</a>
    </form>
  </div>`));
});
app.post('/admin/members/:id/edit', guard('members'), files6([{ name: 'photo', maxCount: 1 }]), async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0, b = req.body;
  const newPhotoId = await saveFile(((req.files || {}).photo || [])[0]);
  await q(
    `UPDATE members SET name=$1, student_id=$2, phone=$3, campus=$4, department=$5, year=$6, block_no=$7, room_no=$8, status=$9, photo_id=COALESCE($10, photo_id) WHERE id=$11`,
    [b.name, b.student_id, b.phone, b.campus, b.department, b.year, b.block_no || '', b.room_no || '', b.status, newPhotoId, id]
  );
  if (b.password && String(b.password).length >= 6) await q(`UPDATE members SET password=$1 WHERE id=$2`, [bcrypt.hashSync(String(b.password), 10), id]);
  res.redirect('/admin/members/' + id + '/edit?saved=1');
});
app.post('/admin/members/:id/delete', guard('members'), async (req, res) => {
  await q(`DELETE FROM members WHERE id=$1`, [parseInt(req.params.id, 10) || 0]);
  res.redirect('/admin/members?ok=1');
});
[['approve', 'official'], ['reject', 'rejected'], ['revoke', 'registered']].forEach(([a, st]) => { app.post('/admin/members/:id/' + a, guard('members'), async (req, res) => { await q(`UPDATE members SET status=$1 WHERE id=$2`, [st, parseInt(req.params.id, 10) || 0]); res.redirect('/admin/members?ok=1'); }); });

app.get('/admin/content/:type', guard('content'), async (req, res) => {
  const tp = req.params.type; if (!TYPES.includes(tp)) return res.redirect('/admin');
  const sc = scopeOf(req), ps = await q(`SELECT * FROM posts WHERE type=$1 ${sc ? 'AND campus=$2' : ''} ORDER BY id DESC LIMIT 60`, sc ? [tp, sc] : [tp]);
  res.send(A(req, tp, `<div class="glass-card"><h3>Publish ${h(tp.toUpperCase())}</h3><form method="POST" action="/admin/content/${tp}" enctype="multipart/form-data"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px"><div><label>Campus</label>${sel('campus', campusOpts(sc, true))}</div>${tp === 'announcement' ? `<div><label>Priority</label><select name="is_emergency"><option value="0">Normal</option><option value="1">🚨 Emergency</option></select></div>` : ''}<div><label>Date</label><input name="event_date" type="${tp === 'event' ? 'date' : 'text'}"></div></div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px"><div><label>Title (OM)</label><input name="title_om"></div><div><label>Title (AM)</label><input name="title_am"></div><div><label>Title (EN)</label><input name="title_en"></div></div>${tp === 'gallery' ? '' : `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px"><div><label>Body (OM)</label><textarea name="body_om"></textarea></div><div><label>Body (AM)</label><textarea name="body_am"></textarea></div><div><label>Body (EN)</label><textarea name="body_en"></textarea></div></div>`}<label>Image</label><input name="image" type="file" accept="image/*"><label>Document PDF (Optional)</label><input name="file" type="file"><p style="margin-top:14px"><button class="btn">Publish</button></p></form></div><div class="glass-card">${ps.map(p => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px 0;border-bottom:1px solid var(--border)"><span><b>${h(stripReligious(p.title_en || p.title_om || p.title_am))}</b></span><div style="display:flex;gap:6px;"><a class="btn edit-btn" href="/admin/content/${tp}/${p.id}/edit" style="padding:4px 9px;font-size:11px">✏️ Edit</a><form method="POST" action="/admin/content/${tp}/${p.id}/delete"><button class="btn danger" style="padding:4px 9px;font-size:11px">Delete</button></form></div></div>`).join('')}</div>`));
});
app.post('/admin/content/:type', guard('content'), files6([{ name: 'image', maxCount: 1 }, { name: 'file', maxCount: 1 }]), async (req, res) => {
  const tp = req.params.type, b = req.body, sc = scopeOf(req), s = (k, n) => stripReligious(String(b[k] || '').trim()).slice(0, n);
  const img = await saveFile(((req.files || {}).image || [])[0]), fl = await saveFile(((req.files || {}).file || [])[0]);
  const tEn = s('title_en', 200), tOm = s('title_om', 200), tAm = s('title_am', 200), isEm = parseInt(b.is_emergency, 10) || 0;
  if (tOm || tEn || tAm) {
    await q(`INSERT INTO posts (type, campus, title_om, title_en, title_am, body_om, body_en, body_am, event_date, is_emergency, image_id, file_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [tp, sc || (CAMPUS[b.campus] ? b.campus : 'all'), tOm, tEn, tAm, s('body_om', 4000), s('body_en', 4000), s('body_am', 4000), b.event_date || '', isEm, img, fl]);
    if (['announcement', 'news', 'event'].includes(tp)) postToTelegram(tEn || tOm || tAm, s('body_en', 800) || s('body_om', 800) || s('body_am', 800), tp, isEm);
  }
  res.redirect('/admin/content/' + tp + '?ok=1');
});
app.get('/admin/content/:type/:id/edit', guard('content'), async (req, res) => {
  const tp = req.params.type, id = parseInt(req.params.id, 10) || 0;
  const [p] = await q(`SELECT * FROM posts WHERE id=$1`, [id]);
  if (!p) return res.redirect('/admin/content/' + tp);
  res.send(A(req, 'Edit Post', `<div class="glass-card">
    <h3>✏️ Edit Post</h3>
    <form method="POST" action="/admin/content/${tp}/${p.id}/edit" enctype="multipart/form-data">
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px">
        <div><label>Title (OM)</label><input name="title_om" value="${h(stripReligious(p.title_om || ''))}"></div>
        <div><label>Title (AM)</label><input name="title_am" value="${h(stripReligious(p.title_am || ''))}"></div>
        <div><label>Title (EN)</label><input name="title_en" value="${h(stripReligious(p.title_en || ''))}"></div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px">
        <div><label>Body (OM)</label><textarea name="body_om" rows="5">${h(stripReligious(p.body_om || ''))}</textarea></div>
        <div><label>Body (AM)</label><textarea name="body_am" rows="5">${h(stripReligious(p.body_am || ''))}</textarea></div>
        <div><label>Body (EN)</label><textarea name="body_en" rows="5">${h(stripReligious(p.body_en || ''))}</textarea></div>
      </div>
      <div class="form-section" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;">
        <div>
          <label>Image (Keep existing if empty)</label>
          ${p.image_id ? `<img src="/photo/${p.image_id}" style="width:100%;max-height:140px;object-fit:cover;border-radius:10px;margin-bottom:6px;" alt="">` : ''}
          <input name="image" type="file" accept="image/*">
        </div>
        <div>
          <label>Attachment File (Keep existing if empty)</label>
          ${p.file_id ? `<p style="margin-bottom:6px;"><a class="btn secondary" style="padding:5px 10px;font-size:11.5px;" href="/photo/${p.file_id}?dl=1">📎 View Saved File</a></p>` : ''}
          <input name="file" type="file">
        </div>
      </div>
      <p style="margin-top:14px"><button class="btn">💾 ${h(tr(req, 'save_btn'))}</button> <a class="btn secondary" href="/admin/content/${tp}">Cancel</a></p>
    </form>
  </div>`));
});

app.post('/admin/content/:type/:id/edit', guard('content'), files6([{ name: 'image', maxCount: 1 }, { name: 'file', maxCount: 1 }]), async (req, res) => {
  const tp = req.params.type, id = parseInt(req.params.id, 10) || 0, b = req.body;
  const s = (k, n) => stripReligious(String(b[k] || '').trim()).slice(0, n);
  const newImg = await saveFile(((req.files || {}).image || [])[0]);
  const newFl = await saveFile(((req.files || {}).file || [])[0]);
  await q(
    `UPDATE posts SET title_om=$1, title_am=$2, title_en=$3, body_om=$4, body_am=$5, body_en=$6, image_id=COALESCE($7, image_id), file_id=COALESCE($8, file_id) WHERE id=$9`,
    [s('title_om', 200), s('title_am', 200), s('title_en', 200), s('body_om', 4000), s('body_am', 4000), s('body_en', 4000), newImg, newFl, id]
  );
  res.redirect('/admin/content/' + tp + '?saved=1');
});

app.post('/admin/content/:type/:id/delete', guard('content'), async (req, res) => { await q(`DELETE FROM posts WHERE id=$1`, [parseInt(req.params.id, 10) || 0]); res.redirect('/admin/content/' + req.params.type + '?ok=1'); });

app.get('/admin/meetings', guard('meetings'), async (req, res) => {
  const meets = await q(`SELECT * FROM meetings ORDER BY id DESC LIMIT 40`);
  res.send(A(req, 'Meetings', `<div class="glass-card"><h3>Record Meeting</h3><form method="POST" action="/admin/meetings" enctype="multipart/form-data"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px"><div><label>Title</label><input name="title" required></div><div><label>Date</label><input name="meeting_date" type="date" required></div><div><label>Campus</label>${sel('campus', campusOpts(scopeOf(req), true))}</div></div><label>Agenda</label><textarea name="agenda"></textarea><label>Minutes</label><textarea name="minutes"></textarea><label>Resolutions</label><textarea name="resolutions"></textarea><label>File</label><input name="file" type="file"><p style="margin-top:12px"><button class="btn">Save</button></p></form></div><div class="glass-card">${meets.map(m => `<div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border)"><span><b>${h(m.title)}</b> (${h(m.meeting_date)})</span><form method="POST" action="/admin/meetings/${m.id}/delete"><button class="btn danger" style="padding:4px 9px;font-size:11px">Delete</button></form></div>`).join('')}</div>`));
});
app.post('/admin/meetings', guard('meetings'), files6([{ name: 'file', maxCount: 1 }]), async (req, res) => { const b = req.body, fl = await saveFile(((req.files || {}).file || [])[0]); if (b.title) await q(`INSERT INTO meetings (campus, title, meeting_date, agenda, minutes, resolutions, file_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [b.campus || 'all', b.title, b.meeting_date, b.agenda, b.minutes, b.resolutions, fl]); res.redirect('/admin/meetings?ok=1'); });
app.post('/admin/meetings/:id/delete', guard('meetings'), async (req, res) => { await q(`DELETE FROM meetings WHERE id=$1`, [parseInt(req.params.id, 10) || 0]); res.redirect('/admin/meetings?ok=1'); });

app.get('/admin/leaders', guard('leaders'), async (req, res) => {
  const sc = scopeOf(req);
  const ls = await q(`SELECT * FROM leaders ${sc ? 'WHERE campus=$1' : ''} ORDER BY (level='central') DESC, ord, id`, sc ? [sc] : []);
  const members = await q(`SELECT member_no, name, phone, campus, department, year, block_no, room_no, photo_id FROM members ${sc ? 'WHERE campus=$1' : ''} ORDER BY name ASC LIMIT 500`, sc ? [sc] : []);
  const mByNo = Object.fromEntries(members.map(m => [m.member_no, m]));
  const mByName = Object.fromEntries(members.map(m => [String(m.name || '').toLowerCase().trim(), m]));

  res.send(A(req, 'Leaders', `
    <div class="glass-card">
      <div class="hub-header">🎖️ <span>${h(tr(req, 'a_leaders'))}</span></div>
      <form method="POST" action="/admin/leaders" enctype="multipart/form-data">
        <label>Select from Registered Members (Auto-fills Name, Phone, Dept, Block & Room)</label>
        <select id="leaderMemberPick" name="member_no" onchange="fillLeaderFromMember(this)">
          <option value="">-- Or enter leader details manually below --</option>
          ${members.map(m => `<option value="${h(m.member_no)}" data-name="${h(m.name)}" data-phone="${h(m.phone || '')}" data-campus="${h(m.campus)}" data-dept="${h(m.department || '')}" data-year="${h(m.year || '')}" data-block="${h(m.block_no || '')}" data-room="${h(m.room_no || '')}">${h(m.name)} (${h(m.member_no)} · ${h(m.phone || '')})</option>`).join('')}
        </select>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:10px; margin-top:6px;">
          <div><label>Full Name *</label><input id="ld_name" name="name" required></div>
          <div><label>Position / Role Title *</label><input name="position_en" required placeholder="e.g. President, Vice President"></div>
          <div><label>Phone Number *</label><input id="ld_phone" name="phone" required placeholder="09..."></div>
          <div><label>Dorm Block *</label><input id="ld_block" name="block_no" required placeholder="e.g. BB-12"></div>
          <div><label>Dorm Room *</label><input id="ld_room" name="room_no" required placeholder="e.g. R-70"></div>
          <div><label>Department *</label><input id="ld_dept" name="department" required placeholder="e.g. Statistics"></div>
          <div><label>Year</label><input id="ld_year" name="year" placeholder="e.g. 4"></div>
          <div><label>Term</label><input name="term" value="2025-2026"></div>
          <div><label>Level</label>${sel('level', sc ? [['campus','Campus']] : [['central','Central'],['campus','Campus']])}</div>
          <div><label>Campus</label>${sel('campus', campusOpts(sc, false))}</div>
        </div>
        <label>Responsibilities / Mandate (Optional)</label>
        <input name="responsibilities" placeholder="Brief summary of duties...">
        <label>Leader Photo (Optional if already registered with photo)</label>
        <input name="photo" type="file" accept="image/*">
        <p style="margin-top:14px"><button class="btn">💾 Save Leader</button></p>
      </form>
    </div>

    <div class="glass-card">
      <div class="hub-header">👥 <span>Current Leaders Full Directory (${ls.length})</span></div>
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(275px, 1fr)); gap:12px;">
        ${ls.map(x => {
          const m = (x.member_no && mByNo[x.member_no]) || mByName[String(x.name || '').toLowerCase().trim()] || {};
          const photo = x.photo_id ? `/photo/${x.photo_id}` : (m.photo_id ? `/photo/${m.photo_id}` : `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23ede9fe'/%3E%3Ctext x='50' y='62' font-size='44' text-anchor='middle'%3E👤%3C/text%3E%3C/svg%3E`);
          const phone = x.phone || m.phone || '-';
          const dept = x.department || m.department || '-';
          const yr = x.year || m.year || '-';
          const blk = x.block_no || m.block_no || '-';
          const rm = x.room_no || m.room_no || '-';
          const cmp = (x.campus && x.campus !== 'all') ? campusName(req, x.campus) : (m.campus ? campusName(req, m.campus) : 'All Campuses');
          return `
            <div class="form-section" style="margin:0; display:flex; flex-direction:column; justify-content:space-between; gap:8px;">
              <div style="display:flex; gap:10px; align-items:center;">
                <img src="${photo}" style="width:64px; height:76px; border-radius:12px; object-fit:cover; border:2px solid #c084fc; flex-shrink:0;" alt="">
                <div style="font-size:12px;">
                  <span class="badge official">${h(x.position_en)}</span>
                  <h4 style="font-size:14.5px; margin:3px 0 1px;">${h(x.name)}</h4>
                  <small style="color:var(--text-muted)">${h(cmp)} · ${h(dept)} (Y${h(yr)})</small>
                </div>
              </div>
              <div style="font-size:12px; background:var(--surface-solid); padding:8px 10px; border-radius:10px; border:1px solid var(--border);">
                📞 <b>Phone:</b> ${h(phone)}<br>
                🏠 <b>Dorm:</b> Block <b>${h(blk)}</b> · Room <b>${h(rm)}</b>
              </div>
              <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                <a href="/admin/id-cards?mode=leader&lid=${x.id}" class="btn" style="padding:5px 11px; font-size:11.5px;">🪪 VIP ID Card</a>
                <form method="POST" action="/admin/leaders/${x.id}/delete" style="display:inline;">
                  <button class="btn danger" style="padding:5px 10px;font-size:11.5px">Delete</button>
                </form>
              </div>
            </div>
          `;
        }).join('') || '<p>No leaders added yet.</p>'}
      </div>
    </div>

    <script>
      function fillLeaderFromMember(selEl){
        const opt = selEl.options[selEl.selectedIndex];
        if (!opt || !opt.value) return;
        document.getElementById('ld_name').value = opt.getAttribute('data-name') || '';
        document.getElementById('ld_phone').value = opt.getAttribute('data-phone') || '';
        document.getElementById('ld_block').value = opt.getAttribute('data-block') || '';
        document.getElementById('ld_room').value = opt.getAttribute('data-room') || '';
        document.getElementById('ld_dept').value = opt.getAttribute('data-dept') || '';
        document.getElementById('ld_year').value = opt.getAttribute('data-year') || '';
      }
    </script>
  `));
});

app.post('/admin/leaders', guard('leaders'), files6([{ name: 'photo', maxCount: 1 }]), async (req, res) => {
  const b = req.body, sc = scopeOf(req);
  let pid = await saveFile(((req.files || {}).photo || [])[0]);
  if (!pid && b.member_no) {
    const [m] = await q(`SELECT photo_id FROM members WHERE member_no=$1`, [b.member_no]);
    if (m && m.photo_id) pid = m.photo_id;
  }
  if (b.name) {
    await q(`INSERT INTO leaders (member_no, name, phone, department, year, block_no, room_no, position_en, term, responsibilities, level, campus, photo_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [(b.member_no || '').slice(0, 40), b.name.slice(0, 80), (b.phone || '').slice(0, 30), (b.department || '').slice(0, 80), (b.year || '').slice(0, 10), (b.block_no || '').slice(0, 40), (b.room_no || '').slice(0, 40), (b.position_en || '').slice(0, 100), (b.term || '2025-2026').slice(0, 30), (b.responsibilities || '').slice(0, 400), sc ? 'campus' : (b.level === 'campus' ? 'campus' : 'central'), sc || b.campus || 'all', pid]);
  }
  res.redirect('/admin/leaders?ok=1');
});
app.post('/admin/leaders/:id/delete', guard('leaders'), async (req, res) => { await q(`DELETE FROM leaders WHERE id=$1`, [parseInt(req.params.id, 10) || 0]); res.redirect('/admin/leaders?ok=1'); });

function paymentAccountFormHtml(req, acc, returnTo) {
  return `
    <div class="glass-card" style="border-left:5px solid #10b981;">
      <div class="hub-header">🏦 <span>${h(tr(req, 'pay_settings_title'))}</span></div>
      <p style="font-size:12.5px; color:var(--text-muted); margin-bottom:10px;">Set the Bank Account Number and Telebirr Number that members will see when paying contributions.</p>
      <form method="POST" action="/admin/finance/payment-accounts">
        <input type="hidden" name="return_to" value="${h(returnTo)}">
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:10px;">
          <div>
            <label>🏦 Bank / CBE Account Number & Name *</label>
            <input name="pay_cbe_account" required value="${h(acc.cbe)}" placeholder="e.g. 1000123456789 (Siikkoo-Mandoo MWU)">
          </div>
          <div>
            <label>📱 Telebirr Number / Merchant ID *</label>
            <input name="pay_telebirr" required value="${h(acc.telebirr)}" placeholder="e.g. 0916529382">
          </div>
          <div>
            <label>💳 Other Bank / Payment Instructions (Optional)</label>
            <input name="pay_other" value="${h(acc.other)}" placeholder="e.g. Awash / Coop Bank or Min Amount">
          </div>
        </div>
        <p style="margin-top:12px;"><button class="btn g">💾 ${h(tr(req, 'pay_save_btn'))}</button></p>
      </form>
    </div>
  `;
}
const KINDS = [['contribution', 'Contribution'], ['donation', 'Donation'], ['fundraising', 'Fundraising'], ['income', 'Other Income'], ['expense', 'Expense']];
app.post('/admin/finance/payment-accounts', guard('finance'), async (req, res) => {
  const b = req.body;
  const pairs = [
    ['pay_cbe_account', String(b.pay_cbe_account || '').trim().slice(0, 200)],
    ['pay_telebirr', String(b.pay_telebirr || '').trim().slice(0, 200)],
    ['pay_other', String(b.pay_other || '').trim().slice(0, 300)]
  ];
  for (const [k, v] of pairs) {
    await q(`INSERT INTO site_settings (key, val) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET val = EXCLUDED.val`, [k, v]);
  }
  await logAudit(req, 'PAYMENT_ACCOUNTS_UPDATE', 'site_settings', `CBE: ${pairs[0][1]}, Telebirr: ${pairs[1][1]}`);
  const dest = (b.return_to === '/admin/payments') ? '/admin/payments?saved=1' : '/admin/finance?saved=1';
  res.redirect(dest);
});

app.get('/admin/finance', guard('finance'), async (req, res) => {
  const sc = scopeOf(req), rp = await q(`SELECT * FROM finance_reports ${sc ? 'WHERE campus=$1' : ''} ORDER BY id DESC LIMIT 20`, sc ? [sc] : []);
  const acc = await getPaymentAccounts();
  res.send(A(req, 'Finance', paymentAccountFormHtml(req, acc, '/admin/finance') + `<div class="glass-card"><h3>Record Transaction</h3><form method="POST" action="/admin/finance/tx"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px"><div><label>Type</label>${sel('kind', KINDS)}</div><div><label>Amount (ETB)</label><input name="amount" type="number" required></div><div><label>Date</label><input name="tdate" type="date" required></div><div><label>Campus</label>${sel('campus', campusOpts(sc, true))}</div></div><label>Note</label><input name="note"><p style="margin-top:12px"><button class="btn">Record</button></p></form></div><div class="glass-card"><h3>Generate Report</h3><form method="POST" action="/admin/finance/report" style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end"><div><label>Period (YYYY-MM)</label><input name="period" placeholder="2026-11" required></div><div><label>Start Balance</label><input name="starting_balance" type="number" value="0"></div><div><label>Campus</label>${sel('campus', campusOpts(sc, true))}</div><button class="btn secondary">Generate</button></form><div class="tw" style="margin-top:12px"><table><tr><th>Period</th><th>Income</th><th>Expense</th><th>Status</th><th>Action</th></tr>${rp.map(r => `<tr><td>${h(r.period)}</td><td style="color:#10b981">${Number(r.income).toLocaleString()}</td><td style="color:#ef4444">${Number(r.expense).toLocaleString()}</td><td>${r.approved ? 'Published' : 'Draft'}</td><td>${can(req, 'approve') ? `<form method="POST" action="/admin/finance/report/${r.id}/${r.approved ? 'hide' : 'approve'}"><button class="btn g" style="padding:4px 9px;font-size:11px">${r.approved ? 'Hide' : 'Publish'}</button></form>` : ''}</td></tr>`).join('')}</table></div></div>`));
});
app.post('/admin/finance/tx', guard('finance'), async (req, res) => { const b = req.body; if (num(b.amount) > 0 && b.tdate) await q(`INSERT INTO transactions (kind,amount,tdate,note,campus,created_by) VALUES ($1,$2,$3,$4,$5,$6)`, [b.kind, num(b.amount), b.tdate, b.note || '', scopeOf(req) || b.campus || 'all', req.session.sname || '']); res.redirect('/admin/finance?ok=1'); });
app.post('/admin/finance/report', guard('finance'), async (req, res) => {
  const per = String(req.body.period || '').trim(), cmp = scopeOf(req) || req.body.campus || 'all';
  const rows = await q(`SELECT kind, SUM(amount) a FROM transactions WHERE tdate LIKE $1 ${cmp === 'all' ? '' : 'AND campus=$2'} GROUP BY kind`, cmp === 'all' ? [per + '%'] : [per + '%', cmp]);
  let inc = 0, exp = 0, d = {}; rows.forEach(r => { d[r.kind] = Number(r.a); if (r.kind === 'expense') exp += Number(r.a); else inc += Number(r.a); });
  await q(`INSERT INTO finance_reports (period,campus,income,expense,starting_balance,detail) VALUES ($1,$2,$3,$4,$5,$6)`, [per, cmp, inc, exp, num(req.body.starting_balance), JSON.stringify(d)]);
  res.redirect('/admin/finance?ok=1');
});
app.post('/admin/finance/report/:id/:a', guard('approve'), async (req, res) => { await q(`UPDATE finance_reports SET approved=$1 WHERE id=$2`, [req.params.a === 'approve' ? 1 : 0, parseInt(req.params.id, 10) || 0]); res.redirect('/admin/finance?ok=1'); });

app.get('/admin/support', guard('support'), async (req, res) => {
  const rs = await q(`SELECT * FROM support_requests ORDER BY (status='open') DESC, id DESC LIMIT 80`);
  res.send(A(req, 'Support', rs.map(r => `<div class="glass-card"><small>${h(r.member_no)} · ${h(r.name)}</small><h4>${h(r.subject)} <span class="badge ${r.status==='closed'?'official':'pending'}">${h(r.status)}</span></h4><p style="font-size:13px">${h(r.message)}</p><form method="POST" action="/admin/support/${r.id}/reply" style="margin-top:8px"><textarea name="reply" rows="2">${h(r.reply || '')}</textarea><p style="margin-top:6px"><button class="btn">Reply & Close</button></p></form></div>`).join('') || '<div class="glass-card">No tickets.</div>'));
});
app.post('/admin/support/:id/reply', guard('support'), async (req, res) => { await q(`UPDATE support_requests SET reply=$1, status='closed' WHERE id=$2`, [String(req.body.reply || '').slice(0, 2000), parseInt(req.params.id, 10) || 0]); res.redirect('/admin/support?ok=1'); });

app.get('/admin/staff', guard('staff'), async (req, res) => {
  const st = await q(`SELECT id,username,name,role,campus,active FROM staff ORDER BY id`);
  res.send(A(req, 'Staff', `<div class="glass-card"><h3>Create Staff</h3><form method="POST" action="/admin/staff"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px"><div><label>Name</label><input name="name" required></div><div><label>Username</label><input name="username" required></div><div><label>Role</label>${sel('role', ROLES.map(r => [r, r]))}</div><div><label>Campus</label>${sel('campus', campusOpts(null))}</div></div><label>Password (Min 8)</label><input name="password" type="password" minlength="8" required><p style="margin-top:12px"><button class="btn">Create</button></p></form></div><div class="glass-card"><div class="tw"><table><tr><th>Name</th><th>User</th><th>Role</th><th>Status</th><th>Action</th></tr>${st.map(x => `<tr><td>${h(x.name)}</td><td>${h(x.username)}</td><td>${h(x.role)}</td><td>${x.active ? 'Active' : 'Disabled'}</td><td><form method="POST" action="/admin/staff/${x.id}/toggle"><button class="btn secondary" style="padding:4px 9px;font-size:11px">Toggle</button></form></td></tr>`).join('')}</table></div></div>`));
});
app.post('/admin/staff', guard('staff'), async (req, res) => { const b = req.body; if (ROLES.includes(b.role) && b.name && b.username && String(b.password || '').length >= 8) { try { await q(`INSERT INTO staff (username,name,role,campus,password) VALUES ($1,$2,$3,$4,$5)`, [b.username.trim().toLowerCase(), b.name, b.role, CAMPUS[b.campus] ? b.campus : null, bcrypt.hashSync(String(b.password), 10)]); } catch (e) {} } res.redirect('/admin/staff?ok=1'); });
app.post('/admin/staff/:id/toggle', guard('staff'), async (req, res) => { await q(`UPDATE staff SET active=1-active WHERE id=$1`, [parseInt(req.params.id, 10) || 0]); res.redirect('/admin/staff?ok=1'); });

app.get('/admin/audit-logs', guard('audit'), async (req, res) => {
  const logs = await q(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT 120`);
  res.send(A(req, 'Audit Logs', `<div class="glass-card"><div class="tw"><table><tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th><th>Details</th></tr>${logs.map(l => `<tr><td>${new Date(l.created_at).toLocaleString()}</td><td><b>${h(l.actor)}</b></td><td>${h(l.action)}</td><td>${h(l.target || '-')}</td><td>${h(l.details || '-')}</td></tr>`).join('')}</table></div></div>`));
});


/* Admin Management Routes for Features 3, 6, 13 */
app.get('/admin/payments', guard('finance'), async (req, res) => {
  const payments = await q(`SELECT * FROM member_payments ORDER BY id DESC LIMIT 100`);
  const acc = await getPaymentAccounts();
  res.send(A(req, 'Payment Approvals', paymentAccountFormHtml(req, acc, '/admin/payments') + `
    <div class="glass-card"><div class="tw"><table>
      <tr><th>Ref / ID</th><th>Member</th><th>Campus</th><th>Amount</th><th>Status</th><th>Action</th></tr>
      ${payments.map(p => `<tr>
        <td><b>${h(p.transaction_ref)}</b></td>
        <td>${h(p.name)} (${h(p.member_no)})</td>
        <td>${h(p.campus)}</td>
        <td>${Number(p.amount).toLocaleString()} ETB</td>
        <td><span class="badge ${p.status === 'approved' ? 'official' : (p.status === 'rejected' ? 'rejected' : 'pending')}">${h(p.status)}</span></td>
        <td style="white-space:nowrap">
          ${p.receipt_file_id ? `<a href="/photo/${p.receipt_file_id}" target="_blank" class="btn secondary" style="padding:4px 8px; font-size:11px;">Receipt</a>` : ''}
          ${p.status !== 'approved' ? `<form method="POST" action="/admin/payments/${p.id}/approve" style="display:inline"><button class="btn g" style="padding:4px 9px; font-size:11px;">Approve</button></form>` : ''}
          ${p.status === 'pending' ? `<form method="POST" action="/admin/payments/${p.id}/reject" style="display:inline"><button class="btn danger" style="padding:4px 9px; font-size:11px;">Reject</button></form>` : ''}
        </td>
      </tr>`).join('')}
    </table></div></div>
  `));
});

app.post('/admin/payments/:id/:action', guard('finance'), async (req, res) => {
  const st = req.params.action === 'approve' ? 'approved' : 'rejected';
  await q(`UPDATE member_payments SET status=$1 WHERE id=$2`, [st, parseInt(req.params.id, 10) || 0]);
  res.redirect('/admin/payments?ok=1');
});

app.get('/admin/suggestions', guard('support'), async (req, res) => {
  await q(`CREATE TABLE IF NOT EXISTS anonymous_suggestions (id SERIAL PRIMARY KEY, campus TEXT DEFAULT 'all', category TEXT DEFAULT 'general', message TEXT, reply TEXT, status TEXT DEFAULT 'open', created_at TIMESTAMP DEFAULT NOW())`);
  const suggestions = await q(`SELECT * FROM anonymous_suggestions ORDER BY id DESC LIMIT 100`);
  res.send(A(req, 'Anonymous Suggestions', suggestions.map(s => `
    <div class="glass-card">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
        <div><span class="badge registered">${h(s.category)} · ${h(s.campus)}</span> · <small>${new Date(s.created_at).toLocaleString()}</small></div>
        <form method="POST" action="/admin/suggestions/${s.id}/delete"><button class="btn danger" style="padding:4px 9px; font-size:11px;">Delete</button></form>
      </div>
      <p style="font-size:14px; margin:10px 0;">${h(s.message)}</p>
      <form method="POST" action="/admin/suggestions/${s.id}/reply">
        <textarea name="reply" rows="2" placeholder="Write administration response...">${h(s.reply || '')}</textarea>
        <p style="margin-top:8px;"><button class="btn">Publish Reply</button></p>
      </form>
    </div>
  `).join('') || '<div class="glass-card">No suggestions submitted yet.</div>'));
});

app.post('/admin/suggestions/:id/reply', guard('support'), async (req, res) => {
  await q(`UPDATE anonymous_suggestions SET reply=$1 WHERE id=$2`, [String(req.body.reply || '').slice(0, 2000), parseInt(req.params.id, 10) || 0]);
  res.redirect('/admin/suggestions?ok=1');
});

app.post('/admin/suggestions/:id/delete', guard('support'), async (req, res) => {
  await q(`DELETE FROM anonymous_suggestions WHERE id=$1`, [parseInt(req.params.id, 10) || 0]);
  res.redirect('/admin/suggestions?ok=1');
});

app.get('/admin/attendance', guard('meetings'), async (req, res) => {
  const sessions = await q(`SELECT * FROM attendance_sessions ORDER BY id DESC LIMIT 30`);
  res.send(A(req, 'QR Attendance', `
    <div class="glass-card">
      <h3>Create Attendance Session</h3>
      <form method="POST" action="/admin/attendance">
        <div style="display:grid; grid-template-columns:2fr 1fr; gap:10px;">
          <div><label>Session Title</label><input name="title" required placeholder="e.g. General Assembly"></div>
          <div><label>Campus</label>${sel('campus', campusOpts(scopeOf(req), true))}</div>
        </div>
        <label>Attendance Code (e.g. SM-ROB-01)</label><input name="code" required placeholder="SM-ATT-26">
        <p style="margin-top:12px;"><button class="btn">Create Session</button></p>
      </form>
    </div>
    <div class="glass-card">
      <h4>Active Sessions</h4>
      ${sessions.map(s => `<div class="form-section">
        <b>${h(s.title)}</b> · Code: <b>${h(s.code)}</b> (${h(s.campus)})
      </div>`).join('') || '<p>No sessions.</p>'}
    </div>
  `));
});

app.post('/admin/attendance', guard('meetings'), async (req, res) => {
  const b = req.body;
  if (b.title && b.code) {
    try {
      await q(`INSERT INTO attendance_sessions (title, campus, code) VALUES ($1,$2,$3)`,
        [b.title.slice(0,150), b.campus||'all', b.code.trim().toUpperCase()]);
    } catch(e) {}
  }
  res.redirect('/admin/attendance?ok=1');
});


const BACKUP_TABLES = ['members','posts','polls','poll_votes','certificates','forum_posts','forum_replies','leaders','meetings','support_requests','transactions','finance_reports','staff','audit_logs','member_payments','lost_found','mentor_requests','attendance_sessions','attendance_logs','alumni','anonymous_suggestions','media_hub','targeted_broadcasts','site_settings'];
const upBackup = multer({ storage: multer.memoryStorage(), limits: { fileSize: 35 * 1024 * 1024 } });

app.get('/admin/backup', guard('backup'), async (req, res) => {
  if (!req.query.go) {
    let cloudConnected = false;
    let cloudMembers = 0, cloudFiles = 0;
    if (pool) {
      try {
        const cr = await pool.query(`SELECT (SELECT COUNT(*)::int FROM members) m, (SELECT COUNT(*)::int FROM files) f`);
        cloudConnected = true;
        dbOffline = false;
        dbLastError = '';
        cloudMembers = (cr.rows[0] && cr.rows[0].m) || 0;
        cloudFiles = (cr.rows[0] && cr.rows[0].f) || 0;
      } catch (e) {
        markOffline(e);
      }
    }
    return res.send(A(req, tr(req, 'a_backup'), `
      <div class="glass-card" style="border-left:5px solid ${cloudConnected ? '#10b981' : '#f59e0b'};">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
          <div>
            <h4>${cloudConnected ? `☁️ Neon PostgreSQL Active (${cloudMembers} Students · ${cloudFiles} Photos/Files Saved Permanently)` : '⚠️ Cloud PostgreSQL Offline (' + h(dbLastError || 'Check DATABASE_URL') + ')'}</h4>
            <p style="font-size:12.5px; color:var(--text-muted); margin-top:4px;">
              ${cloudConnected
                ? 'Your Neon PostgreSQL database is live. Every registered student, photo, and file is saved permanently in Neon and will NOT be deleted when you update GitHub or Render.'
                : 'Check DATABASE_URL in Render Environment Variables and click Retry.'}
            </p>
          </div>
          <span class="badge ${cloudConnected ? 'official' : 'pending'}">${cloudConnected ? '✔ Permanent Cloud' : 'Temporary'}</span>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(290px, 1fr)); gap:14px;">
        <div class="glass-card" style="text-align:center; padding:30px 20px; margin:0;">
          <div style="font-size:40px; margin-bottom:8px;">💾</div>
          <h3>Full Backup (Data + All Photos &amp; Files)</h3>
          <p style="font-size:13px; color:var(--text-muted); margin:10px 0 16px;">Downloads every table plus all uploaded student photos, receipts, and PDF attachments in one file.</p>
          <a class="btn g" href="/admin/backup?go=1">⬇ Download Complete Backup (.json)</a>
        </div>

        <div class="glass-card" style="text-align:center; padding:30px 20px; margin:0;">
          <div style="font-size:40px; margin-bottom:8px;">♻️</div>
          <h3>1-Click Restore Backup</h3>
          <p style="font-size:13px; color:var(--text-muted); margin:10px 0 14px;">Upload a previously downloaded backup file to restore all records, photos, and files without losing anything.</p>
          <form method="POST" action="/admin/backup/restore" enctype="multipart/form-data">
            <input type="file" name="backup_file" accept=".json,application/json" required style="margin-bottom:10px;">
            <button class="btn" type="submit">♻️ Restore Data &amp; Photos</button>
          </form>
        </div>
      </div>
    `));
  }
  const out = { exported_at: new Date().toISOString(), platform: 'Siikkoo-Mandoo MWU', version: '10.0' };
  const fileRows = await q(`SELECT id, mime, name, data FROM files ORDER BY id ASC`);
  out.files = fileRows.map(f => ({
    id: f.id,
    mime: f.mime,
    name: f.name || 'file',
    data_b64: Buffer.isBuffer(f.data) ? f.data.toString('base64') : (f.data_b64 || '')
  }));
  for (const t of BACKUP_TABLES) out[t] = await q(`SELECT * FROM ${t}`);
  res.set('Content-Type', 'application/json')
     .set('Content-Disposition', `attachment; filename="sikkoo-mandoo-full-backup-${new Date().toISOString().slice(0,10)}.json"`)
     .send(JSON.stringify(out));
});

app.post('/admin/backup/restore', guard('backup'), upBackup.single('backup_file'), async (req, res) => {
  try {
    if (!req.file || !req.file.buffer) return res.redirect('/admin/backup?e=1');
    const data = JSON.parse(req.file.buffer.toString('utf8'));
    if (!data || typeof data !== 'object') return res.redirect('/admin/backup?e=1');

    if (dbOffline || !pool) {
      if (Array.isArray(data.files)) {
        memDB.files = data.files.map(f => ({
          id: f.id, mime: f.mime, name: f.name || 'file',
          data_b64: f.data_b64 || '',
          data: f.data_b64 ? Buffer.from(f.data_b64, 'base64') : Buffer.alloc(0)
        }));
      }
      for (const t of BACKUP_TABLES) {
        if (Array.isArray(data[t])) memDB[t] = data[t];
      }
      const allIds = [...(memDB.files || []), ...BACKUP_TABLES.flatMap(t => memDB[t] || [])].map(r => Number(r.id) || 0);
      nextMemId = Math.max(nextMemId, ...(allIds.length ? allIds : [100])) + 1;
      persistMemDB();
    } else {
      if (Array.isArray(data.files)) {
        for (const f of data.files) {
          if (!f || !f.id || !f.data_b64) continue;
          const buf = Buffer.from(f.data_b64, 'base64');
          await q(`INSERT INTO files (id, mime, data, name) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`, [f.id, f.mime || 'image/jpeg', buf, f.name || 'file']);
        }
        await q(`SELECT setval(pg_get_serial_sequence('files','id'), COALESCE((SELECT MAX(id) FROM files), 1))`).catch(() => {});
      }
      for (const t of BACKUP_TABLES) {
        if (!Array.isArray(data[t]) || !data[t].length) continue;
        for (const row of data[t]) {
          const cols = Object.keys(row).filter(c => /^[a-z0-9_]+$/i.test(c));
          if (!cols.length) continue;
          const vals = cols.map(c => row[c]);
          const ph = cols.map((_, i) => '$' + (i + 1)).join(',');
          try {
            await q(`INSERT INTO ${t} (${cols.join(',')}) VALUES (${ph}) ON CONFLICT DO NOTHING`, vals);
          } catch (e) {}
        }
        if (t !== 'site_settings') {
          await q(`SELECT setval(pg_get_serial_sequence('${t}','id'), COALESCE((SELECT MAX(id) FROM ${t}), 1))`).catch(() => {});
        }
      }
    }
    await logAudit(req, 'FULL_BACKUP_RESTORE', 'database', 'Restored records & files from JSON backup');
    res.redirect('/admin/backup?saved=1');
  } catch (err) {
    console.error('Restore error:', err && err.message);
    res.redirect('/admin/backup?e=1');
  }
});

app.use((err, req, res, next) => {
  console.error('Route Error:', req.path, err && err.stack || err && err.message);
  if (res.headersSent) return;
  try {
    const safePath = (req && req.path && req.path.startsWith('/')) ? req.path : '/';
    const safeMsg = (err && err.message) ? String(err.message).slice(0, 220) : 'Temporary connection hiccup.';
    res.status(500).send(page(req, 'Temporary Notice', `<div class="glass-card" style="max-width:460px;margin:28px auto;text-align:center;">
      <h3>⚠️ Please Refresh Page</h3>
      <p style="font-size:13.5px;color:var(--text-muted);margin:10px 0;">${h(safeMsg)}</p>
      <a href="${h(safePath)}" class="btn">🔄 Retry Now</a>
    </div>`));
  } catch (e) {
    res.status(500).send(`<!DOCTYPE html><html><body style="font-family:sans-serif;text-align:center;padding:40px;">
      <h3>⚠️ Please Refresh Page</h3>
      <p><a href="/">Go to Login / Home</a></p>
    </body></html>`);
  }
});

process.on('unhandledRejection', err => console.error('Unhandled Rejection:', err && err.message));
process.on('uncaughtException', err => console.error('Uncaught Exception:', err && err.message));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Siikkoo-Mandoo MWU Platform v10.0 running on port ${PORT}`);
  const extUrl = process.env.RENDER_EXTERNAL_URL;
  if (extUrl && typeof fetch === 'function') {
    setInterval(() => {
      fetch(`${extUrl.replace(/\/+$/, '')}/healthz`).catch(() => {});
    }, 10 * 60 * 1000);
  }
});
