// PFS Voice RX contact lookup — read-only, server-to-server.
//
//   GET  /api/pfs/contact-lookup?name=...&email=...&company=...
//   POST /api/pfs/contact-lookup   {"name":"...","email":"...","company":"..."}
//   GET  /api/pfs/health           (same auth; reports data freshness only)
//
// Auth: "Authorization: Bearer <PFS_LOOKUP_TOKEN>".
// Data: data/contacts.enc in kevinesilverman/schedule (contacts the hourly
// Claude task harvested from email headers and signatures), decrypted in memory
// with INBOX_KEY. Nothing is written anywhere: no mail, calendar or PFS access.
//
// Netlify environment variables (set in the Netlify UI, never in the repo):
//   PFS_LOOKUP_TOKEN  long random string; Replit keeps the same value
//   INBOX_KEY         same value as the GitHub secret INBOX_KEY

import crypto from "node:crypto";

const DATA_URL =
  process.env.CONTACTS_URL ||
  "https://raw.githubusercontent.com/kevinesilverman/schedule/main/data/contacts.enc";
const CACHE_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 3000;
const MAX_MATCHES = 10;

const PERSONAL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "rocketmail.com",
  "hotmail.com", "outlook.com", "live.com", "msn.com", "icloud.com", "me.com",
  "mac.com", "aol.com", "comcast.net", "att.net", "sbcglobal.net",
  "verizon.net", "charter.net", "cox.net", "earthlink.net", "protonmail.com",
  "proton.me", "gmx.com", "mail.com", "bellsouth.net", "frontier.com",
  "wowway.com", "rcn.com", "juno.com", "netzero.net",
]);

const NICK = [
  ["robert", "rob", "bob", "bobby", "robbie", "bert"],
  ["william", "will", "bill", "billy", "liam"],
  ["richard", "rich", "rick", "dick", "ricky"],
  ["james", "jim", "jimmy", "jamie"],
  ["john", "jack", "johnny", "jon"],
  ["michael", "mike", "mikey", "mick"],
  ["joseph", "joe", "joey"],
  ["thomas", "tom", "tommy"],
  ["charles", "charlie", "chuck", "chas"],
  ["edward", "ed", "eddie", "ted", "ned"],
  ["daniel", "dan", "danny"],
  ["david", "dave", "davey"],
  ["steven", "stephen", "steve"],
  ["anthony", "tony"],
  ["kenneth", "ken", "kenny"],
  ["christopher", "chris"],
  ["matthew", "matt"],
  ["nicholas", "nick", "nicky"],
  ["benjamin", "ben", "benny"],
  ["samuel", "sam", "sammy"],
  ["alexander", "alex", "al"],
  ["andrew", "andy", "drew"],
  ["gregory", "greg"],
  ["jeffrey", "jeff", "geoffrey"],
  ["lawrence", "larry"],
  ["gerald", "jerry"],
  ["patrick", "pat"],
  ["peter", "pete"],
  ["ronald", "ron", "ronnie"],
  ["donald", "don", "donnie"],
  ["douglas", "doug"],
  ["timothy", "tim", "timmy"],
  ["frederick", "fred", "freddie"],
  ["harold", "harry", "hal"],
  ["henry", "hank"],
  ["leonard", "leo", "len", "lenny"],
  ["raymond", "ray"],
  ["eugene", "gene"],
  ["philip", "phillip", "phil"],
  ["jonathan", "jon", "jonny"],
  ["kevin", "kev"],
  ["elizabeth", "liz", "beth", "betsy", "betty", "eliza", "libby"],
  ["katherine", "catherine", "kathryn", "kate", "katie", "kathy", "cathy", "kat"],
  ["margaret", "maggie", "meg", "peggy", "marge"],
  ["patricia", "pat", "patty", "trish", "tricia"],
  ["jennifer", "jen", "jenny"],
  ["susan", "sue", "suzy"],
  ["deborah", "debra", "deb", "debbie"],
  ["barbara", "barb", "barbie"],
  ["rebecca", "becky", "becca"],
  ["christine", "christina", "chris", "tina"],
  ["victoria", "vicky", "tori"],
  ["jacqueline", "jackie"],
  ["judith", "judy"],
  ["kimberly", "kim"],
  ["pamela", "pam"],
  ["cynthia", "cindy"],
  ["samantha", "sam"],
  ["alexandra", "alex", "sandra", "sandy"],
  ["abigail", "abby"],
  ["dorothy", "dot", "dottie"],
];
const NICKMAP = new Map();
for (const group of NICK) for (const n of group) {
  if (!NICKMAP.has(n)) NICKMAP.set(n, new Set());
  for (const m of group) NICKMAP.get(n).add(m);
}

const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v", "cfa", "cfp", "md", "phd", "esq", "cpa", "jd", "mba"]);
const PREFIXES = new Set(["mr", "mrs", "ms", "miss", "dr", "prof"]);

// ---------- helpers ----------
const norm = (s) =>
  String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]/g, "");
const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function tokenOk(req) {
  const want = process.env.PFS_LOOKUP_TOKEN || "";
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "");
  if (want.length < 24 || !m) return false;
  const a = crypto.createHash("sha256").update(m[1].trim()).digest();
  const b = crypto.createHash("sha256").update(want).digest();
  return crypto.timingSafeEqual(a, b);
}

function decrypt(text, keyB64) {
  const key = Buffer.from((keyB64 || "").trim(), "base64");
  if (key.length !== 32) throw new Error("INBOX_KEY must be 32 bytes (base64)");
  const raw = Buffer.from(text.trim(), "base64");
  const iv = raw.subarray(0, 12), tag = raw.subarray(raw.length - 16), ct = raw.subarray(12, raw.length - 16);
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString("utf8"));
}

let cache = { at: 0, rows: null, loadedAt: null };
async function loadContacts() {
  if (cache.rows && Date.now() - cache.at < CACHE_MS) return cache;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
    const r = await fetch(DATA_URL, { signal: ctl.signal, headers: { "cache-control": "no-cache" } });
    clearTimeout(t);
    if (!r.ok) throw new Error(`contacts fetch HTTP ${r.status}`);
    const rows = decrypt(await r.text(), process.env.INBOX_KEY);
    cache = { at: Date.now(), rows: Array.isArray(rows) ? rows : [], loadedAt: new Date().toISOString() };
  } catch (e) {
    if (!cache.rows) throw e; // nothing cached: report the failure
    cache.at = Date.now() - CACHE_MS + 30_000; // serve stale, retry in 30s
  }
  return cache;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// one swapped pair of neighbouring letters ("Silvremna" style typos count once)
function oneSwap(a, b) {
  if (a.length !== b.length) return false;
  const diff = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i);
  return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
}

function soundex(s) {
  s = norm(s);
  if (!s) return "";
  const codes = { b: 1, f: 1, p: 1, v: 1, c: 2, g: 2, j: 2, k: 2, q: 2, s: 2, x: 2, z: 2, d: 3, t: 3, l: 4, m: 5, n: 5, r: 6 };
  let out = s[0].toUpperCase(), last = codes[s[0]] || 0;
  for (let i = 1; i < s.length && out.length < 4; i++) {
    const c = codes[s[i]] || 0;
    if (c && c !== last) out += c;
    if (s[i] !== "h" && s[i] !== "w") last = c;
  }
  return out.padEnd(4, "0");
}

// 3 exact, 2 one/two-letter typo, 1 sound-alike, 0 no match
function lastScore(q, c) {
  q = norm(q); c = norm(c);
  if (!q || !c) return 0;
  if (q === c) return 3;
  const d = oneSwap(q, c) ? 1 : levenshtein(q, c);
  const allow = Math.max(q.length, c.length) >= 7 ? 2 : 1;
  if ((d <= allow && q[0] === c[0]) || (d === 1 && q.length >= 4)) return 2;
  if (q.length >= 3 && c.length >= 3 && soundex(q) === soundex(c)) return 1;
  return 0;
}

// 3 exact, 2 nickname/typo/prefix, 1 initial, 0 conflicting
function firstScore(q, c) {
  q = norm(q); c = norm(c);
  if (!q || !c) return 1; // unknown on one side: neutral
  if (q === c) return 3;
  if (NICKMAP.get(q)?.has(c)) return 2;
  if ((q.length >= 3 && c.startsWith(q)) || (c.length >= 3 && q.startsWith(c))) return 2;
  if (q.length >= 4 && levenshtein(q, c) <= 1) return 2;
  if (q.length === 1 || c.length === 1) return q[0] === c[0] ? 1 : 0;
  return 0;
}

export function parseQueryName(name) {
  const toks = clean(name).replace(/[.,]/g, " ").split(" ").filter(Boolean)
    .filter((t, i, a) => !(i === 0 && PREFIXES.has(norm(t))) && !(i > 0 && SUFFIXES.has(norm(t))));
  if (toks.length === 0) return { first: "", last: "" };
  if (toks.length === 1) return { first: "", last: toks[0], single: true };
  return { first: toks[0], last: toks[toks.length - 1] };
}

const domainOf = (e) => (String(e || "").toLowerCase().split("@")[1] || "").trim();
const isEmail = (e) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(String(e || "").trim());

function splitAddress(addr) {
  const a = clean(addr);
  if (!a) return { workAddress: "", city: "", state: "", zipcode: "" };
  const m = /^(.*\S)\s*,\s*([A-Za-z .'-]+?)\s*,?\s+([A-Z]{2})\.?\s+(\d{5}(?:-\d{4})?)(?:\s*,?\s*(?:USA|US|United States))?$/.exec(a);
  if (!m) return { workAddress: a, city: "", state: "", zipcode: "" };
  return { workAddress: clean(m[1]), city: clean(m[2]), state: m[3], zipcode: m[4] };
}

function sourceOf(c) {
  const acct = String(c.account || c.source || "").toLowerCase();
  if (acct.includes("uwm")) return "uwm";
  if (acct.includes("carmel") || acct.includes("outlook") || acct.includes("m365")) return "carmel";
  if (domainOf(c.email) === "uwm.edu") return "uwm";
  return "gmail";
}

function ymd(v) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v || ""));
  return m ? m[1] : "";
}

export function toMatch(c) {
  let first = clean(c.first), middle = clean(c.middle);
  if (!middle && first.includes(" ")) {
    const parts = first.split(" ");
    first = parts.shift();
    middle = parts.join(" ");
  }
  const em = clean(c.email).toLowerCase();
  const personal = isEmail(em) && PERSONAL_DOMAINS.has(domainOf(em));
  const addr = splitAddress(c.address);
  const display = clean(`${clean(c.first)} ${clean(c.last)}`);
  return {
    source: sourceOf(c),
    first,
    middle,
    lastname: clean(c.last),
    title: clean(c.title),
    company: clean(c.company),
    email: isEmail(em) && !personal ? em : "",
    personalEmail: personal ? em : "",
    officePhone: clean(c.phone),
    cellphone: clean(c.mobile),
    ...addr,
    evidence: {
      from: em ? (display ? `${display} <${em}>` : em) : display,
      subject: clean(c.source_subject),
      date: ymd(c.updated_at) || ymd(c.first_seen),
    },
  };
}

export function lookup(rows, { name = "", email = "", company = "" }) {
  const q = parseQueryName(name);
  const qEmail = clean(email).toLowerCase();
  const qCo = norm(company);
  const scored = [];
  for (const c of rows) {
    const cEmail = clean(c.email).toLowerCase();
    const emailHit = qEmail && cEmail && qEmail === cEmail;
    const ls = q.last ? lastScore(q.last, c.last) : 0;
    let fs = 1;
    if (q.single) {
      // One word: treat it as the last name. A first-name-only hit is never returned.
      if (!ls && !emailHit) continue;
    } else {
      if (!ls) {
        // Last name given but not matching: only an exact email match on a record
        // with no stored last name may come back.
        if (!(emailHit && !clean(c.last))) continue;
      }
      fs = firstScore(q.first, c.first);
      if (fs === 0 && !emailHit) continue; // different person, same surname
    }
    let score = ls * 10 + fs * 4 + (emailHit ? 100 : 0);
    const cCo = norm(c.company);
    if (qCo && cCo && (cCo.includes(qCo) || qCo.includes(cCo))) score += 6;
    score += ["email", "phone", "mobile", "title", "company", "address"].filter((k) => clean(c[k])).length * 0.1;
    scored.push({ score, at: String(c.updated_at || c.first_seen || ""), c });
  }
  scored.sort((a, b) => b.score - a.score || b.at.localeCompare(a.at));
  return scored.slice(0, MAX_MATCHES).map((s) => toMatch(s.c));
}

async function readParams(req) {
  const url = new URL(req.url);
  const p = { name: url.searchParams.get("name") || "", email: url.searchParams.get("email") || "", company: url.searchParams.get("company") || "" };
  if (req.method === "POST") {
    try {
      const b = await req.json();
      for (const k of ["name", "email", "company"]) if (typeof b?.[k] === "string" && b[k].trim()) p[k] = b[k];
    } catch { /* fall back to query string */ }
  }
  for (const k of Object.keys(p)) p[k] = String(p[k]).slice(0, 200);
  return p;
}

export default async (req) => {
  if (req.method !== "GET" && req.method !== "POST") return json(405, { error: "method not allowed" });
  if (!tokenOk(req)) return json(401, { error: "unauthorized" });
  const path = new URL(req.url).pathname;
  let data;
  try {
    data = await loadContacts();
  } catch (e) {
    return json(503, { error: "contact data unavailable", detail: String(e.message || e).slice(0, 120) });
  }
  if (path.endsWith("/health")) {
    const newest = data.rows.reduce((m, c) => (String(c.updated_at || c.first_seen || "") > m ? String(c.updated_at || c.first_seen) : m), "");
    return json(200, { ok: true, contacts: data.rows.length, newestContact: newest, loadedAt: data.loadedAt });
  }
  const p = await readParams(req);
  if (!clean(p.name)) return json(400, { error: "name is required" });
  return json(200, { matches: lookup(data.rows, p) });
};

export const config = { path: ["/api/pfs/contact-lookup", "/api/pfs/health"] };
