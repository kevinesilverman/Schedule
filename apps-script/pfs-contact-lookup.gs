/**
 * PFS Voice RX contact lookup — Google Apps Script web app (read-only).
 *
 * Attach to the sheet "New Contacts from Email — CURRENT"
 * (ID 1b7nGUdLCd5zzTF-sTvJyGHTJiWVioOxG2EgwiJhhoPM): Extensions > Apps Script,
 * paste this file, then Deploy > New deployment > Web app,
 * Execute as: Me, Who has access: Anyone.
 *
 * Project Settings > Script properties:
 *   PFS_LOOKUP_TOKEN  long random string (same value Replit keeps in Secrets)
 *
 * Apps Script cannot read HTTP headers, so the token travels in the body or query:
 *   POST <web app URL>   {"token":"...","name":"...","email":"...","company":"..."}
 *   GET  <web app URL>?token=...&name=...&email=...&company=...
 *   action=health        -> {"ok":true,"contacts":N,"newestContact":"..."}
 * Google answers with a 302 redirect: the caller must follow redirects.
 * Errors come back as HTTP 200 with {"error":"...","status":401|400|503}.
 *
 * Reads the sheet only. Never touches mail, calendar or PFS.
 */

var SHEET_ID = '1b7nGUdLCd5zzTF-sTvJyGHTJiWVioOxG2EgwiJhhoPM';
var TAB = 'Contacts';
var MAX_MATCHES = 10;

var PERSONAL_DOMAINS = ['gmail.com','googlemail.com','yahoo.com','ymail.com','rocketmail.com','hotmail.com',
  'outlook.com','live.com','msn.com','icloud.com','me.com','mac.com','aol.com','comcast.net','att.net',
  'sbcglobal.net','verizon.net','charter.net','cox.net','earthlink.net','protonmail.com','proton.me','gmx.com',
  'mail.com','bellsouth.net','frontier.com','wowway.com','rcn.com','juno.com','netzero.net'];

var NICK = [
  ['robert','rob','bob','bobby','robbie','bert'],['william','will','bill','billy','liam'],
  ['richard','rich','rick','dick','ricky'],['james','jim','jimmy','jamie'],['john','jack','johnny','jon'],
  ['michael','mike','mikey','mick'],['joseph','joe','joey'],['thomas','tom','tommy'],
  ['charles','charlie','chuck','chas'],['edward','ed','eddie','ted','ned'],['daniel','dan','danny'],
  ['david','dave','davey'],['steven','stephen','steve'],['anthony','tony'],['kenneth','ken','kenny'],
  ['christopher','chris'],['matthew','matt'],['nicholas','nick','nicky'],['benjamin','ben','benny'],
  ['samuel','sam','sammy'],['alexander','alex','al'],['andrew','andy','drew'],['gregory','greg'],
  ['jeffrey','jeff','geoffrey'],['lawrence','larry'],['gerald','jerry'],['patrick','pat'],['peter','pete'],
  ['ronald','ron','ronnie'],['donald','don','donnie'],['douglas','doug'],['timothy','tim','timmy'],
  ['frederick','fred','freddie'],['harold','harry','hal'],['henry','hank'],['leonard','leo','len','lenny'],
  ['raymond','ray'],['eugene','gene'],['philip','phillip','phil'],['jonathan','jon','jonny'],['kevin','kev'],
  ['elizabeth','liz','beth','betsy','betty','eliza','libby'],
  ['katherine','catherine','kathryn','kate','katie','kathy','cathy','kat'],
  ['margaret','maggie','meg','peggy','marge'],['patricia','pat','patty','trish','tricia'],
  ['jennifer','jen','jenny'],['susan','sue','suzy'],['deborah','debra','deb','debbie'],
  ['barbara','barb','barbie'],['rebecca','becky','becca'],['christine','christina','chris','tina'],
  ['victoria','vicky','tori'],['jacqueline','jackie'],['judith','judy'],['kimberly','kim'],['pamela','pam'],
  ['cynthia','cindy'],['samantha','sam'],['alexandra','alex','sandra','sandy'],['abigail','abby'],
  ['dorothy','dot','dottie']
];
var NICKMAP = {};
NICK.forEach(function (g) { g.forEach(function (n) { NICKMAP[n] = NICKMAP[n] || {}; g.forEach(function (m) { NICKMAP[n][m] = true; }); }); });
var SUFFIXES = {jr:1,sr:1,ii:1,iii:1,iv:1,v:1,cfa:1,cfp:1,md:1,phd:1,esq:1,cpa:1,jd:1,mba:1};
var PREFIXES = {mr:1,mrs:1,ms:1,miss:1,dr:1,prof:1};

// ---------- entry points ----------
function doGet(e) { return handle_((e && e.parameter) || {}); }

function doPost(e) {
  var p = {};
  try { p = JSON.parse((e && e.postData && e.postData.contents) || '{}') || {}; } catch (err) { p = {}; }
  var q = (e && e.parameter) || {};
  ['token','name','email','company','action'].forEach(function (k) { if (!p[k] && q[k]) p[k] = q[k]; });
  return handle_(p);
}

function handle_(p) {
  if (!tokenOk_(p.token)) return out_({ error: 'unauthorized', status: 401 });
  var rows;
  try { rows = loadRows_(); } catch (err) { return out_({ error: 'contact data unavailable', status: 503 }); }
  if (String(p.action || '') === 'health') {
    var newest = '';
    rows.forEach(function (c) { var d = String(c.updated_at || c.first_seen || ''); if (d > newest) newest = d; });
    return out_({ ok: true, contacts: rows.length, newestContact: newest });
  }
  var name = clean_(p.name).slice(0, 200);
  if (!name) return out_({ error: 'name is required', status: 400 });
  return out_({ matches: lookup_(rows, { name: name, email: clean_(p.email).slice(0, 200), company: clean_(p.company).slice(0, 200) }) });
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function tokenOk_(given) {
  var want = PropertiesService.getScriptProperties().getProperty('PFS_LOOKUP_TOKEN') || '';
  given = String(given || '').trim();
  if (want.length < 24 || !given) return false;
  var a = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, given);
  var b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, want);
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= (a[i] ^ b[i]);
  return diff === 0;
}

function loadRows_() {
  var sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(TAB) || SpreadsheetApp.openById(SHEET_ID).getSheets()[0];
  var v = sh.getDataRange().getDisplayValues();
  if (v.length < 2) return [];
  var head = v[0].map(function (h) { return String(h).trim().toLowerCase(); });
  var rows = [];
  for (var r = 1; r < v.length; r++) {
    var o = {};
    for (var c = 0; c < head.length; c++) if (head[c]) o[head[c]] = v[r][c];
    if (clean_(o.first) || clean_(o.last) || clean_(o.email)) rows.push(o);
  }
  return rows;
}

// ---------- matching ----------
function norm_(s) { return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, ''); }
function clean_(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }

function lev_(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  var prev = [], i, j;
  for (j = 0; j <= b.length; j++) prev[j] = j;
  for (i = 1; i <= a.length; i++) {
    var cur = [i];
    for (j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

function oneSwap_(a, b) {
  if (a.length !== b.length) return false;
  var d = [];
  for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) d.push(i);
  return d.length === 2 && d[1] === d[0] + 1 && a[d[0]] === b[d[1]] && a[d[1]] === b[d[0]];
}

function soundex_(s) {
  s = norm_(s);
  if (!s) return '';
  var codes = {b:1,f:1,p:1,v:1,c:2,g:2,j:2,k:2,q:2,s:2,x:2,z:2,d:3,t:3,l:4,m:5,n:5,r:6};
  var out = s[0].toUpperCase(), last = codes[s[0]] || 0;
  for (var i = 1; i < s.length && out.length < 4; i++) {
    var c = codes[s[i]] || 0;
    if (c && c !== last) out += c;
    if (s[i] !== 'h' && s[i] !== 'w') last = c;
  }
  return (out + '000').slice(0, 4);
}

// 3 exact, 2 typo, 1 sound-alike, 0 no match
function lastScore_(q, c) {
  q = norm_(q); c = norm_(c);
  if (!q || !c) return 0;
  if (q === c) return 3;
  var d = oneSwap_(q, c) ? 1 : lev_(q, c);
  var allow = Math.max(q.length, c.length) >= 7 ? 2 : 1;
  if ((d <= allow && q[0] === c[0]) || (d === 1 && q.length >= 4)) return 2;
  if (q.length >= 3 && c.length >= 3 && soundex_(q) === soundex_(c)) return 1;
  return 0;
}

// 3 exact, 2 nickname/prefix/typo, 1 initial or unknown, 0 conflicting
function firstScore_(q, c) {
  q = norm_(q); c = norm_(c);
  if (!q || !c) return 1;
  if (q === c) return 3;
  if (NICKMAP[q] && NICKMAP[q][c]) return 2;
  if ((q.length >= 3 && c.indexOf(q) === 0) || (c.length >= 3 && q.indexOf(c) === 0)) return 2;
  if (q.length >= 4 && lev_(q, c) <= 1) return 2;
  if (q.length === 1 || c.length === 1) return q[0] === c[0] ? 1 : 0;
  return 0;
}

function parseName_(name) {
  var t = clean_(name).replace(/[.,]/g, ' ').split(' ').filter(String);
  t = t.filter(function (x, i) { return !(i === 0 && PREFIXES[norm_(x)]) && !(i > 0 && SUFFIXES[norm_(x)]); });
  if (!t.length) return { first: '', last: '' };
  if (t.length === 1) return { first: '', last: t[0], single: true };
  return { first: t[0], last: t[t.length - 1] };
}

function domain_(e) { return (String(e || '').toLowerCase().split('@')[1] || '').trim(); }
function isEmail_(e) { return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(String(e || '').trim()); }

function splitAddress_(a) {
  a = clean_(a);
  if (!a) return { workAddress: '', city: '', state: '', zipcode: '' };
  var m = /^(.*\S)\s*,\s*([A-Za-z .'-]+?)\s*,?\s+([A-Z]{2})\.?\s+(\d{5}(?:-\d{4})?)(?:\s*,?\s*(?:USA|US|United States))?$/.exec(a);
  if (!m) return { workAddress: a, city: '', state: '', zipcode: '' };
  return { workAddress: clean_(m[1]), city: clean_(m[2]), state: m[3], zipcode: m[4] };
}

function sourceOf_(c) {
  var s = clean_(c.source).toLowerCase();
  if (s === 'carmel' || s === 'gmail' || s === 'uwm') return s;
  var acct = clean_(c.account).toLowerCase();
  if (acct.indexOf('uwm') >= 0) return 'uwm';
  if (acct.indexOf('carmel') >= 0 || acct.indexOf('outlook') >= 0) return 'carmel';
  if (domain_(c.email) === 'uwm.edu') return 'uwm';
  return 'gmail';
}

function ymd_(v) { var m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v || '')); return m ? m[1] : ''; }

function toMatch_(c) {
  var first = clean_(c.first), middle = clean_(c.middle);
  if (!middle && first.indexOf(' ') > 0) { var p = first.split(' '); first = p.shift(); middle = p.join(' '); }
  var em = clean_(c.email).toLowerCase();
  var personal = isEmail_(em) && PERSONAL_DOMAINS.indexOf(domain_(em)) >= 0;
  var pe = clean_(c.personal_email).toLowerCase();
  var addr = splitAddress_(c.address);
  if (clean_(c.city) || clean_(c.state) || clean_(c.zipcode)) {
    addr = { workAddress: addr.city ? addr.workAddress : clean_(c.address), city: clean_(c.city), state: clean_(c.state), zipcode: clean_(c.zipcode) };
  }
  var display = clean_(clean_(c.first) + ' ' + clean_(c.last));
  return {
    source: sourceOf_(c),
    first: first,
    middle: middle,
    lastname: clean_(c.last),
    title: clean_(c.title),
    company: clean_(c.company),
    email: isEmail_(em) && !personal ? em : '',
    personalEmail: isEmail_(pe) ? pe : (personal ? em : ''),
    officePhone: clean_(c.phone),
    cellphone: clean_(c.mobile),
    workAddress: addr.workAddress,
    city: addr.city,
    state: addr.state,
    zipcode: addr.zipcode,
    evidence: {
      from: em ? (display ? display + ' <' + em + '>' : em) : display,
      subject: clean_(c.source_subject),
      date: ymd_(c.updated_at) || ymd_(c.first_seen)
    }
  };
}

function lookup_(rows, q0) {
  var q = parseName_(q0.name), qEmail = q0.email.toLowerCase(), qCo = norm_(q0.company);
  var scored = [];
  rows.forEach(function (c) {
    var cEmail = clean_(c.email).toLowerCase(), cPe = clean_(c.personal_email).toLowerCase();
    var emailHit = !!(qEmail && ((cEmail && qEmail === cEmail) || (cPe && qEmail === cPe)));
    var ls = q.last ? lastScore_(q.last, c.last) : 0;
    var fs = 1;
    if (q.single) {
      if (!ls && !emailHit) return;           // one word = last name; never a first-name-only hit
    } else {
      if (!ls && !(emailHit && !clean_(c.last))) return;
      fs = firstScore_(q.first, c.first);
      if (fs === 0 && !emailHit) return;      // same surname, clearly different person
    }
    var score = ls * 10 + fs * 4 + (emailHit ? 100 : 0);
    var cCo = norm_(c.company);
    if (qCo && cCo && (cCo.indexOf(qCo) >= 0 || qCo.indexOf(cCo) >= 0)) score += 6;
    score += ['email','phone','mobile','title','company','address'].filter(function (k) { return clean_(c[k]); }).length * 0.1;
    scored.push({ s: score, at: String(c.updated_at || c.first_seen || ''), c: c });
  });
  scored.sort(function (a, b) { return b.s - a.s || (b.at > a.at ? 1 : b.at < a.at ? -1 : 0); });
  return scored.slice(0, MAX_MATCHES).map(function (x) { return toMatch_(x.c); });
}

/** Run once from the editor (select testLookup, Run) to check it reads the sheet. */
function testLookup() {
  var rows = loadRows_();
  Logger.log('rows: ' + rows.length);
  if (rows.length) {
    var r = rows[rows.length - 1];
    Logger.log(JSON.stringify(lookup_(rows, { name: clean_(r.first) + ' ' + clean_(r.last), email: '', company: '' })[0]));
  }
}
