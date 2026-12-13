require('dotenv').config();
const fs = require('fs'), path = require('path');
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
const hasDbUrl = !!(process.env.DATABASE_URL && String(process.env.DATABASE_URL).trim());
let dbOffline = !hasDbUrl;
let dbRetryAt = 0;
let dbLastError = dbOffline ? 'DATABASE_URL is not set' : '';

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
  dbRetryAt = Date.now() + 20000;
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
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 30000,
  max: 10
}) : null;

if (pool) {
  pool.on('error', err => {
    console.error('PG Pool error:', err.message);
    if (isConnErr(err)) markOffline(err);
  });
}

const q = async (s, p) => {
  if (!pool) return memQuery(s, p);
  if (dbOffline && Date.now() < dbRetryAt) return memQuery(s, p);
  try {
    const res = await pool.query(s, p || []);
    if (dbOffline) {
      dbOffline = false;
      dbLastError = '';
      console.log('Cloud PostgreSQL reconnected successfully!');
    }
    return res.rows;
  } catch (err) {
    if (isConnErr(err)) {
      markOffline(err);
      console.error('Cloud DB transient error (will auto-retry):', err.message);
      return memQuery(s, p);
    }
    throw err;
  }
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
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(express.json({ limit: '5mb' }));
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

// ---------- PWA MANIFEST & SERVICE WORKER ----------
app.get('/manifest.json', (req, res) => {
  res.json({
    name: 'Siikkoo-Mandoo Students Association · MWU',
    short_name: 'Siikkoo-Mandoo',
    start_url: '/',
    display: 'standalone',
    background_color: '#7c3aed',
    theme_color: '#7c3aed',
    icons: [{
      src: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' rx='24' fill='%237c3aed'/%3E%3Ctext x='50' y='67' font-size='54' text-anchor='middle'%3E🌳%3C/text%3E%3C/svg%3E",
      sizes: '192x192', type: 'image/svg+xml'
    }]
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

/* Responsive mobile scaler for 540px ID card */
.vip-responsive-outer { width: 100%; display: flex; justify-content: center; overflow: hidden; }
.vip-responsive-scale { transform-origin: top center; }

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
        <div class="logo-icon"><div class="logo-icon-inner">🌳</div></div>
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
            <div class="vip-crest" data-id-logo>${info.logoUrl ? `<img crossorigin="anonymous" src="${h(info.logoUrl)}">` : '🌳'}</div>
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
              <div id="${domPrefix}_qr_front" style="width:64px;height:64px;"></div>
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
          <div class="vip-crest" data-id-logo>${info.logoUrl ? `<img crossorigin="anonymous" src="${h(info.logoUrl)}">` : '🌳'}</div>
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
          <div style="width:100%;max-width:192px;overflow:hidden;display:flex;justify-content:center;"><svg id="${domPrefix}_barcode"></svg></div>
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
            <div id="${domPrefix}_qr_back" style="width:52px;height:52px;"></div>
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
app.use(async (req, res, next) => {
  if (req.path === '/healthz' || req.path === '/manifest.json' || req.path === '/sw.js' || dbDone) return next();
  await Promise.race([dbReady, new Promise(r => setTimeout(r, 3500))]);
  next();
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
        <div class="alls-logo-ring"><div class="alls-logo-core">🌳</div></div>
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
    <div style="text-align:center; margin-bottom:20px"><div class="alls-logo-ring"><div class="alls-logo-core">🌳</div></div><h2>${h(tr(req, 'site'))}</h2><p style="color:var(--text-muted)">${h(tr(req, 'uni'))}</p><span class="alls-pill">"Tokkummaa, Barnoota fi Aadaa" · "አንድነት፣ ትምህርት እና ባህል"</span></div>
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

  const [em] = await q(`SELECT * FROM posts WHERE type='announcement' AND is_emergency=1 AND (campus='all' OR campus=$1) ORDER BY id DESC LIMIT 1`, [m.campus]);
  const allBcasts = await q(`SELECT * FROM targeted_broadcasts ORDER BY id DESC LIMIT 10`);
  const myBcast = allBcasts.find(b => (b.target_campus === 'all' || b.target_campus === m.campus) && (b.target_year === 'all' || String(b.target_year) === String(m.year)));
  const [nextEv] = await q(`SELECT * FROM posts WHERE type='event' AND (campus='all' OR campus=$1) ORDER BY id DESC LIMIT 1`, [m.campus]);
  const annCnt = (await q(`SELECT COUNT(*)::int c FROM posts WHERE type='announcement'`))[0] || { c: 0 };
  const evCnt = (await q(`SELECT COUNT(*)::int c FROM posts WHERE type='event'`))[0] || { c: 0 };
  const electionActive = await isElectionOn();
  const pollCnt = electionActive ? ((await q(`SELECT COUNT(*)::int c FROM polls WHERE status='open' AND (campus='all' OR campus=$1)`, [m.campus]))[0] || { c: 0 }) : { c: 0 };
  const certCnt = (await q(`SELECT COUNT(*)::int c FROM certificates WHERE member_no=$1`, [m.member_no]))[0] || { c: 0 };
  const forumCnt = (await q(`SELECT COUNT(*)::int c FROM forum_posts`))[0] || { c: 0 };

  let joinedNextEv = false, nextEvRsvps = 0;
  if (nextEv) {
    joinedNextEv = (await q(`SELECT 1 FROM event_rsvps WHERE post_id=$1 AND member_no=$2`, [nextEv.id, m.member_no])).length > 0;
    nextEvRsvps = (await q(`SELECT COUNT(*)::int c FROM event_rsvps WHERE post_id=$1`, [nextEv.id]))[0].c;
  }

  const base = 'https://' + req.headers.host + '/verify/' + encodeURIComponent(m.member_no);
  const ethToday = toEthiopianDate(new Date(), L(req));
  const ethRenewal = toEthiopianDate(m.renewal_date || new Date(), L(req));
  const allLeadersForMe = await q(`SELECT * FROM leaders`);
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
         : `<a href="/portal/announcements" class="top-pill-banner">🌳 ${h(tr(req, 'site'))} · ${h(tr(req, 'portal_pill'))}</a>`)}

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
      <div class="hub-header"><span>🌳 ${h(tr(req, 'student_hub_title'))}</span></div>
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
      new QRCode(document.getElementById('stu_id_qr_front'),{text:${JSON.stringify(base)},width:64,height:64,colorDark:"#0f172a",colorLight:"#ffffff"});
      new QRCode(document.getElementById('stu_id_qr_back'),{text:${JSON.stringify(base)},width:52,height:52,colorDark:"#0f172a",colorLight:"#ffffff"});
      try {
        JsBarcode('#stu_id_barcode', ${JSON.stringify(m.member_no)}, { format:'CODE128', width:1.1, height:48, displayValue:false, margin:0, lineColor:'#0f172a' });
        const bcEl = document.getElementById('stu_id_barcode');
        if (bcEl) { const w = parseFloat(bcEl.getAttribute('width')) || 190; const ht = parseFloat(bcEl.getAttribute('height')) || 48; bcEl.setAttribute('viewBox', '0 0 ' + w + ' ' + ht); bcEl.setAttribute('width', '190'); bcEl.setAttribute('height', '50'); bcEl.setAttribute('preserveAspectRatio', 'none'); }
      } catch(e){}
      function fitStuCard(){
        const outer = document.getElementById('stuIdOuter');
        const scaler = document.getElementById('stuIdScaler');
        if (!outer || !scaler) return;
        const avail = Math.min(outer.clientWidth - 4, 540);
        const sc = Math.min(1, avail / 540);
        scaler.style.transform = 'scale(' + sc + ')';
        outer.style.height = Math.ceil(358 * sc) + 'px';
      }
      fitStuCard(); window.addEventListener('resize', fitStuCard);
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
                    <div class="cert-logo-circle">🌳</div>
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
          d.save(code + '.pdf');
        } else {
          const a = document.createElement('a'); a.download = code + '.png'; a.href = c.toDataURL('image/png'); a.click();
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
                <div class="cert-logo-circle" id="certLogoBox">🌳</div>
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
        doc.save('Siikkoo_Mandoo_Certificate_' + fname + '.pdf');
      }
      async function dlCertPng(){
        const canvas = await captureExactCert();
        const a = document.createElement('a');
        const fname = (document.getElementById('c_name').value || 'Certificate').replace(/[^a-z0-9]+/gi, '_');
        a.download = 'Siikkoo_Mandoo_Certificate_' + fname + '.png';
        a.href = canvas.toDataURL('image/png');
        a.click();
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

// ========== ADMIN-ONLY DIGITAL ID CARD STUDIO (IMAGE B STYLE: DISTINCT LEADERS vs UNIFORM MEMBERS) ==========
app.get('/admin/id-cards', guard('members'), async (req, res) => {
  const sc = scopeOf(req);
  const mode = req.query.mode === 'leader' ? 'leader' : 'member';
  const leaders = await q(`SELECT * FROM leaders ${sc ? 'WHERE campus=$1' : ''} ORDER BY (level='central') DESC, ord, id`, sc ? [sc] : []);
  const members = await q(`SELECT * FROM members ${sc ? 'WHERE campus=$1' : ''} ORDER BY id ASC LIMIT 2000`, sc ? [sc] : []);
  const mByNo = Object.fromEntries(members.map(m => [m.member_no, m]));
  const mByName = Object.fromEntries(members.map(m => [String(m.name || '').toLowerCase().trim(), m]));

  const defaultAvatar = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23e2e8f0'/%3E%3Ctext x='50' y='62' font-size='44' text-anchor='middle'%3E👤%3C/text%3E%3C/svg%3E";
  const nowStr = new Date().toLocaleDateString('en-GB');
  const nextYr = new Date(); nextYr.setFullYear(nextYr.getFullYear() + 1);
  const nextStr = nextYr.toLocaleDateString('en-GB');

  let activeCard = {
    isLeader: mode === 'leader',
    style: mode === 'leader' ? 'crimson_gold' : 'member_uniform',
    roleTitle: mode === 'leader' ? 'ASSOCIATION PRESIDENT' : 'OFFICIAL MEMBER',
    name: 'SAMPLE STUDENT',
    idNo: 'SM-ROB-2026-0001',
    phone: '+251900000000',
    department: 'STATISTICS · Y3',
    campusLabel: 'ROBE',
    studentId: 'UGRR/00000/15',
    dorm: 'BB-12/R-70',
    photoUrl: defaultAvatar,
    validFrom: nowStr,
    validTo: nextStr
  };

  if (mode === 'leader') {
    const selLeader = leaders.find(l => String(l.id) === String(req.query.lid)) || leaders[0];
    if (selLeader) {
      const m = (selLeader.member_no && mByNo[selLeader.member_no]) || mByName[String(selLeader.name || '').toLowerCase().trim()] || {};
      const pId = selLeader.photo_id || m.photo_id;
      const roleStr = selLeader.position_en || selLeader.position_om || selLeader.position_am || 'EXECUTIVE LEADER';
      activeCard = {
        isLeader: true,
        style: LEADER_CARD_STYLES[req.query.style] ? req.query.style : (selLeader.card_style || autoLeaderStyle(roleStr)),
        roleTitle: roleStr.toUpperCase(),
        name: selLeader.name,
        idNo: selLeader.member_no || ('SM-LEAD-' + String(selLeader.id).padStart(4, '0')),
        phone: selLeader.phone || m.phone || '-',
        department: (selLeader.department || m.department || '-') + (selLeader.year || m.year ? ' · Y' + (selLeader.year || m.year) : ''),
        campusLabel: CAMPUS[selLeader.campus] ? CAMPUS[selLeader.campus].c : (CAMPUS[m.campus] ? CAMPUS[m.campus].c : 'MWU'),
        studentId: m.student_id || ('MWU-' + selLeader.id),
        dorm: (selLeader.block_no || m.block_no || '-') + '/' + (selLeader.room_no || m.room_no || '-'),
        photoUrl: pId ? `/photo/${pId}` : defaultAvatar,
        validFrom: nowStr,
        validTo: nextStr
      };
    }
  } else {
    const selMember = members.find(m => String(m.member_no).toUpperCase() === String(req.query.no || '').toUpperCase()) || members[0];
    if (selMember) {
      activeCard = {
        isLeader: false,
        style: 'member_uniform',
        roleTitle: (selMember.status === 'official' ? 'OFFICIAL MEMBER' : 'REGISTERED MEMBER'),
        name: selMember.name,
        idNo: selMember.member_no,
        phone: selMember.phone || '-',
        department: (selMember.department || '-') + ' · Y' + (selMember.year || '1'),
        campusLabel: CAMPUS[selMember.campus] ? CAMPUS[selMember.campus].c : selMember.campus,
        studentId: selMember.student_id || '-',
        dorm: (selMember.block_no || '-') + '/' + (selMember.room_no || '-'),
        photoUrl: selMember.photo_id ? `/photo/${selMember.photo_id}` : defaultAvatar,
        validFrom: nowStr,
        validTo: nextStr
      };
    }
  }

  const verifyUrl = 'https://' + req.headers.host + '/verify/' + encodeURIComponent(activeCard.idNo);

  res.set('Cache-Control', 'no-store').send(A(req, tr(req, 'a_idcards'), `
    <div class="studio-panel">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
        <h3 style="color:#fef3c7; font-size:1.12rem;">🪪 ${h(tr(req, 'id_studio_title'))}</h3>
        <span class="badge official" style="font-size:11px;">🛡️ Admin Exclusive Issuance</span>
      </div>

      <!-- Mode Switcher: Leaders (Distinct Styles) vs Members (Uniform Official Style) -->
      <div class="studio-pills">
        <a href="/admin/id-cards?mode=leader" class="style-pill ${mode === 'leader' ? 'active' : ''}">👑 ${h(tr(req, 'tab_leader_id'))}</a>
        <a href="/admin/id-cards?mode=member" class="style-pill ${mode === 'member' ? 'active' : ''}">🎓 ${h(tr(req, 'tab_member_id'))}</a>
      </div>

      ${mode === 'leader' ? `
        <div class="studio-input-grid">
          <div>
            <label>Select Leader (Auto-picks Role Color &amp; Style)</label>
            <select onchange="location.href='/admin/id-cards?mode=leader&lid='+this.value">
              ${leaders.map(l => `<option value="${l.id}"${String(l.id) === String(req.query.lid || (leaders[0] && leaders[0].id)) ? ' selected' : ''}>${h(l.name)} — ${h(l.position_en || l.position_om || 'Leader')}</option>`).join('') || '<option value="">No leaders added yet (add in Leaders menu)</option>'}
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

      <!-- Quick Live Overrides before Downloading -->
      <div class="studio-input-grid">
        <div><label>Role / Title Ribbon</label><input type="text" id="id_role_in" value="${h(activeCard.roleTitle)}" oninput="syncIdLive()"></div>
        <div><label>Full Name</label><input type="text" id="id_name_in" value="${h(activeCard.name)}" oninput="syncIdLive()"></div>
        <div><label>ID Number</label><input type="text" id="id_no_in" value="${h(activeCard.idNo)}" oninput="syncIdLive()"></div>
        <div><label>Phone</label><input type="text" id="id_phone_in" value="${h(activeCard.phone)}" oninput="syncIdLive()"></div>
        <div><label>Valid From</label><input type="text" id="id_vfrom_in" value="${h(activeCard.validFrom)}" oninput="syncIdLive()"></div>
        <div><label>Valid To</label><input type="text" id="id_vto_in" value="${h(activeCard.validTo)}" oninput="syncIdLive()"></div>
      </div>

      <div class="studio-toggles">
        <label class="studio-upload-btn">🖼️ Upload Logo <input type="file" accept="image/*" style="display:none" onchange="uploadIdLogo(this)"></label>
        <label class="studio-upload-btn">📷 Override Photo <input type="file" accept="image/*" style="display:none" onchange="uploadIdPhoto(this)"></label>
      </div>

      <!-- Admin-Only Export Buttons (PDF + Front PNG + Back PNG + Both PNG + Print) -->
      <button type="button" onclick="dlVipId('both','pdf')" class="btn g" style="width:100%; padding:13px; font-size:14.5px; margin-bottom:10px;">
        📑 ${h(tr(req, 'dl_id_pdf'))}
      </button>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" onclick="dlVipId('both','png')" class="btn" style="flex:1; background:linear-gradient(135deg,#f59e0b,#d97706); padding:10px;">🖼️ Both Sides PNG</button>
        <button type="button" onclick="dlVipId('front','png')" class="btn secondary" style="padding:10px 14px;">📄 Front PNG</button>
        <button type="button" onclick="dlVipId('back','png')" class="btn secondary" style="padding:10px 14px;">📄 Back PNG</button>
        <button type="button" onclick="printVipId()" class="btn edit-btn" style="padding:10px 16px;">🖨️ ${h(tr(req, 'print'))}</button>
      </div>
    </div>

    <!-- Live Front & Back Preview (Exact Image B Stacked Front & Back Layout) -->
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

    <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js"></script>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js"></script>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>
    <script>
      const ID_VERIFY_HOST = ${JSON.stringify('https://' + req.headers.host + '/verify/')};
      function drawIdCodes(idNo){
        const u = ID_VERIFY_HOST + encodeURIComponent(idNo);
        const f = document.getElementById('adm_id_qr_front');
        const b = document.getElementById('adm_id_qr_back');
        if (f) { f.innerHTML = ''; new QRCode(f, { text: u, width: 64, height: 64, colorDark: '#0f172a', colorLight: '#ffffff' }); }
        if (b) { b.innerHTML = ''; new QRCode(b, { text: u, width: 52, height: 52, colorDark: '#0f172a', colorLight: '#ffffff' }); }
        try {
          JsBarcode('#adm_id_barcode', idNo || 'SM-2026', { format:'CODE128', width:1.1, height:48, displayValue:false, margin:0, lineColor:'#0f172a' });
          const bcEl = document.getElementById('adm_id_barcode');
          if (bcEl) { const w = parseFloat(bcEl.getAttribute('width')) || 190; const ht = parseFloat(bcEl.getAttribute('height')) || 48; bcEl.setAttribute('viewBox', '0 0 ' + w + ' ' + ht); bcEl.setAttribute('width', '190'); bcEl.setAttribute('height', '50'); bcEl.setAttribute('preserveAspectRatio', 'none'); }
        } catch(e){}
      }
      function changeLeaderIdStyle(st){
        ['adm_id_front', 'adm_id_back'].forEach(id => {
          const el = document.getElementById(id);
          if (!el) return;
          el.className = 'vip-card style-' + st;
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
        drawIdCodes(idNo);
      }
      function uploadIdLogo(input){
        if (!input.files || !input.files[0]) return;
        const r = new FileReader();
        r.onload = e => {
          document.querySelectorAll('[data-id-logo]').forEach(el => { el.innerHTML = '<img src="' + e.target.result + '" alt="">'; });
        };
        r.readAsDataURL(input.files[0]);
      }
      function uploadIdPhoto(input){
        if (!input.files || !input.files[0]) return;
        const r = new FileReader();
        r.onload = e => {
          const im = document.querySelector('#adm_id_front .vip-photo-frame img');
          if (im) im.src = e.target.result;
        };
        r.readAsDataURL(input.files[0]);
      }
      function fitAdminIdPreview(){
        [['admFrontOuter','admFrontScaler'],['admBackOuter','admBackScaler']].forEach(([oid, sid]) => {
          const outer = document.getElementById(oid), scaler = document.getElementById(sid);
          if (!outer || !scaler) return;
          const avail = Math.min(outer.clientWidth - 4, 540);
          const sc = Math.min(1, avail / 540);
          scaler.style.transform = 'scale(' + sc + ')';
          outer.style.height = Math.ceil(348 * sc) + 'px';
        });
      }
      async function captureVipFace(elId){
        const orig = document.getElementById(elId);
        const stage = document.createElement('div');
        stage.style.cssText = 'position:fixed;left:-12000px;top:0;width:540px;height:340px;background:#ffffff;z-index:-1;';
        const clone = orig.cloneNode(true);
        // Copy rendered QR canvases to crisp PNG data URLs
        const origCvs = orig.querySelectorAll('canvas');
        const cloneQrBoxes = clone.querySelectorAll('#adm_id_qr_front, #adm_id_qr_back');
        origCvs.forEach((cv, idx) => {
          if (cloneQrBoxes[idx]) {
            cloneQrBoxes[idx].innerHTML = '';
            const im = document.createElement('img');
            im.src = cv.toDataURL('image/png');
            im.style.width = cv.width + 'px'; im.style.height = cv.height + 'px'; im.style.display = 'block';
            cloneQrBoxes[idx].appendChild(im);
          }
        });
        stage.appendChild(clone);
        document.body.appendChild(stage);
        const canvas = await html2canvas(clone, { scale: 3, useCORS: true, backgroundColor: null, logging: false });
        document.body.removeChild(stage);
        return canvas;
      }
      async function buildVipCanvas(sideMode){
        if (sideMode === 'front') return await captureVipFace('adm_id_front');
        if (sideMode === 'back') return await captureVipFace('adm_id_back');
        const cf = await captureVipFace('adm_id_front');
        const cb = await captureVipFace('adm_id_back');
        const pad = 42, gap = 54;
        const out = document.createElement('canvas');
        out.width = cf.width + pad * 2;
        out.height = cf.height + cb.height + pad * 2 + gap;
        const ctx = out.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.fillStyle = '#475569';
        ctx.font = 'bold 28px sans-serif';
        ctx.fillText('FRONT', pad, pad - 10);
        ctx.drawImage(cf, pad, pad);
        ctx.fillText('BACK', pad, pad + cf.height + gap - 10);
        ctx.drawImage(cb, pad, pad + cf.height + gap);
        return out;
      }
      async function dlVipId(sideMode, fmt){
        const cv = await buildVipCanvas(sideMode);
        const safeName = (document.getElementById('id_no_in').value || 'ID').replace(/[^a-z0-9_-]+/gi, '_');
        if (fmt === 'pdf') {
          const { jsPDF } = window.jspdf;
          const pdfW = sideMode === 'both' ? 110 : 86;
          const pdfH = (cv.height / cv.width) * pdfW;
          const doc = new jsPDF({ orientation: pdfH > pdfW ? 'p' : 'l', unit: 'mm', format: [pdfW, pdfH] });
          doc.addImage(cv.toDataURL('image/png'), 'PNG', 0, 0, pdfW, pdfH);
          doc.save(safeName + '_Digital_ID_' + sideMode.toUpperCase() + '.pdf');
        } else {
          const a = document.createElement('a');
          a.download = safeName + '_Digital_ID_' + sideMode.toUpperCase() + '.png';
          a.href = cv.toDataURL('image/png');
          a.click();
        }
      }
      function printVipId(){
        buildVipCanvas('both').then(cv => {
          const w = window.open('');
          if (!w) { window.print(); return; }
          w.document.write('<html><body style="margin:0;text-align:center;"><img src="' + cv.toDataURL('image/png') + '" style="max-width:460px;height:auto;" onload="window.print()"></body></html>');
          w.document.close();
        });
      }
      drawIdCodes(${JSON.stringify(activeCard.idNo)});
      fitAdminIdPreview();
      window.addEventListener('resize', fitAdminIdPreview);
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
    const cloudConnected = !!pool && !dbOffline;
    return res.send(A(req, tr(req, 'a_backup'), `
      <div class="glass-card" style="border-left:5px solid ${cloudConnected ? '#10b981' : '#f59e0b'};">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
          <div>
            <h4>${cloudConnected ? '☁️ Cloud PostgreSQL Connected (Permanent Storage Active)' : '⚠️ Temporary Disk Storage (Connect Neon PostgreSQL for Permanent Cloud Storage)'}</h4>
            <p style="font-size:12.5px; color:var(--text-muted); margin-top:4px;">
              ${cloudConnected
                ? 'All student records, photos, and PDF files are stored permanently in Cloud PostgreSQL and will NEVER be lost on code updates.'
                : 'To keep all photos and files permanently across GitHub/Render updates, set an active Neon PostgreSQL DATABASE_URL in Render Environment Variables.'}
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
  const out = { exported_at: new Date().toISOString(), platform: 'Siikkoo-Mandoo MWU', version: '9.3' };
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
  console.log(`Siikkoo-Mandoo MWU Platform v9.3 running on port ${PORT}`);
  const extUrl = process.env.RENDER_EXTERNAL_URL;
  if (extUrl && typeof fetch === 'function') {
    setInterval(() => {
      fetch(`${extUrl.replace(/\/+$/, '')}/healthz`).catch(() => {});
    }, 10 * 60 * 1000);
  }
});
