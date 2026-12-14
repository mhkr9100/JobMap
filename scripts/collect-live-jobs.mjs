#!/usr/bin/env node
// Collects real, current on-site and hybrid job postings in the St. Louis metro
// from public applicant-tracking-system APIs and writes data/live-jobs.json in
// the JobMap jobs-file format (see README.md, section "Jobs file").
//
// Sources (all public, no key): Greenhouse, Lever, Ashby, SmartRecruiters and
// the Workday CXS JSON API. Employers and their St. Louis buildings live in
// scripts/stl-employers.json. Addresses are geocoded with the keyless ArcGIS
// World geocoder and cached in data/geocode-cache.json.
//
// Usage: node scripts/collect-live-jobs.mjs [--only=token1,token2] [--out=data/live-jobs.json]
// Plain Node 22 ESM, no dependencies.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Node's built-in fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY=1 (Node >= 22.21).
// When a proxy is configured, re-run this script with that switch so every request uses it.
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  const r = spawnSync(process.execPath, process.argv.slice(1), {
    stdio: "inherit",
    env: { ...process.env, NODE_USE_ENV_PROXY: "1", NODE_NO_WARNINGS: "1" },
  });
  process.exit(r.status ?? 1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.length ? v.join("=") : true];
  }),
);
const OUT = path.resolve(ROOT, args.out || "data/live-jobs.json");
const EMPLOYERS_FILE = path.join(ROOT, "scripts/stl-employers.json");
const CACHE_FILE = path.join(ROOT, "data/geocode-cache.json");
const ONLY = args.only ? new Set(String(args.only).toLowerCase().split(",")) : null;

const BBOX = { minLat: 38.3, maxLat: 39.0, minLng: -90.9, maxLng: -89.8 };
const MAX_AGE_DAYS = 365; // postings older than this (by posted date) are treated as stale
const UA = "JobMap-collector/1.0 (+https://github.com/; public job board reader)";

const log = (...a) => console.error(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inBox = ([lng, lat]) =>
  Number.isFinite(lng) && Number.isFinite(lat) &&
  lat >= BBOX.minLat && lat <= BBOX.maxLat && lng >= BBOX.minLng && lng <= BBOX.maxLng;
const round = (n) => Math.round(n * 1e6) / 1e6;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// ---------------------------------------------------------------- HTTP

const hostStats = {}; // host -> {ok, fail, codes:{}}
function note(url, code) {
  const h = new URL(url).host;
  const s = (hostStats[h] ||= { ok: 0, fail: 0, codes: {} });
  if (code >= 200 && code < 300) s.ok++;
  else s.fail++;
  s.codes[code] = (s.codes[code] || 0) + 1;
}

async function http(url, { method = "GET", body, json = true, retries = 2, timeout = 30000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeout);
    let res;
    try {
      res = await fetch(url, {
        method,
        signal: ctl.signal,
        headers: {
          "user-agent": UA,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      clearTimeout(t);
      note(url, 0);
      if (attempt < retries) { await sleep(1000 * (attempt + 1)); continue; }
      return { ok: false, status: 0, error: e.message };
    }
    clearTimeout(t);
    note(url, res.status);
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const text = await res.text().catch(() => "");
      // A Cloudflare bot challenge will not clear by retrying; give up at once.
      if (/challenge|captcha/i.test(text)) return { ok: false, status: res.status, challenge: true };
      await sleep(2000 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, status: res.status, challenge: /challenge|captcha/i.test(text) };
    }
    if (!json) return { ok: true, status: res.status, data: await res.text() };
    try {
      return { ok: true, status: res.status, data: await res.json() };
    } catch {
      return { ok: false, status: res.status, error: "bad json" };
    }
  }
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

// ---------------------------------------------------------------- geocoding

const cache = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")) : {};
let geocodeCalls = 0;
const geoInflight = new Map();

async function geocode(query) {
  const key = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (key in cache) return cache[key];
  if (geoInflight.has(key)) return geoInflight.get(key);
  const p = (async () => {
    const u = new URL("https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates");
    u.searchParams.set("SingleLine", query);
    u.searchParams.set("f", "json");
    u.searchParams.set("maxLocations", "1");
    u.searchParams.set("countryCode", "USA");
    u.searchParams.set("outFields", "Addr_type,Match_addr");
    geocodeCalls++;
    const r = await http(u.toString());
    if (!r.ok) return null; // not cached: try again next run
    const c = r.data?.candidates?.[0];
    const v = c
      ? { lng: round(c.location.x), lat: round(c.location.y), score: c.score, type: c.attributes?.Addr_type, match: c.attributes?.Match_addr }
      : null;
    cache[key] = v;
    return v;
  })();
  geoInflight.set(key, p);
  return p;
}

const BUILDING_TYPES = new Set(["PointAddress", "Subaddress", "POI"]);

// ---------------------------------------------------------------- text helpers

function decodeEntities(s) {
  return String(s || "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ").replace(/&mdash;/g, "—").replace(/&ndash;/g, "–").replace(/&amp;/g, "&")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d));
}
const htmlToText = (h) =>
  decodeEntities(decodeEntities(h)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const STATES = { mo: "MO", missouri: "MO", il: "IL", illinois: "IL" };

// Pull "City, ST" pairs for Missouri/Illinois out of free location text.
function cityStatePairs(text) {
  const out = [];
  const re = /([A-Za-z][A-Za-z.'’ -]{1,40}?)\s*,\s*(MO|IL|Missouri|Illinois)\b/gi;
  for (const m of String(text).matchAll(re)) {
    let city = m[1].replace(/^.*?\b(?:in|at|near)\s+/i, "").replace(/^[-\s]+/, "").trim();
    city = city.replace(/\s+/g, " ");
    if (!city || /^(remote|united states|usa|hybrid|onsite|on-site)$/i.test(city)) continue;
    out.push({ city, state: STATES[m[2].toLowerCase()] });
  }
  return out;
}

const SCOTT_AFB = /scott\s*(a\.?f\.?b\.?|air\s*force\s*base)/i;
const STL_HINT = /st\.?\s*louis|saint\s*louis|\bstl\b|scott\s*(afb|air force)|,\s*(mo|il|missouri|illinois)\b/i;

function detectHybrid(text) {
  return /\bhybrid\s*(work|schedule|role|position|model|opportunity|arrangement|environment\b(?!\s+of)|work environment)|\b(role|position|job) is (a )?hybrid|\(hybrid\)|\bhybrid\s*[-–:]\s*\d|\bhybrid\s*\(\s*\d|\b\d\s*days? (per week |a week )?(in|on)[- ](the )?(office|site)|work(place)? (type|model|arrangement|location)\s*:?\s*hybrid|\bhybrid\b(?=\s*(,|\/)\s*(st\.? louis|saint louis))|location:\s*hybrid/i.test(
    text,
  );
}

// ---------------------------------------------------------------- salary

function toNum(s, k) {
  let n = parseFloat(String(s).replace(/,/g, ""));
  if (!Number.isFinite(n)) return NaN;
  if (k && /k/i.test(k)) n *= 1000;
  if (k && /m/i.test(k)) n *= 1e6;
  return n;
}
function yearly(min, max, unit) {
  if (!Number.isFinite(min)) return null;
  if (!Number.isFinite(max)) max = min;
  if (max < min) [min, max] = [max, min];
  let mult = 1;
  if (unit === "hour") mult = 2080;
  else if (unit === "week") mult = 52;
  else if (unit === "month") mult = 12;
  else if (unit === "day") return null;
  else if (!unit) {
    if (max <= 300) mult = 2080; // bare small numbers are hourly wages
  }
  min = Math.round(min * mult);
  max = Math.round(max * mult);
  if (min < 15000 || max > 1500000 || max / min > 4) return null;
  return { salary_min: min, salary_max: max };
}
function parseSalaryText(text) {
  if (!text) return null;
  const t = text.replace(/ /g, " ");
  // Unit right after the range ("$20 - $25 per hour", "$90k-$110k/yr") wins; otherwise look just before it
  // ("Hourly rate: $20 - $25"). "monthly bonus" and the like must not turn a salary into a monthly rate.
  const after = (s) =>
    /^\s*(usd)?\s*(\/|per|an?)\s*(hour|hr)\b|^\s*(usd)?\s*hourly/i.test(s) ? "hour"
    : /^\s*(usd)?\s*(\/|per|an?)\s*(year|yr|annum)\b|^\s*(usd)?\s*(annually|annual|yearly)/i.test(s) ? "year"
    : /^\s*(usd)?\s*(\/|per|a)\s*(month|mo)\b/i.test(s) ? "month"
    : /^\s*(usd)?\s*(\/|per|a)\s*(week|wk)\b|^\s*(usd)?\s*weekly/i.test(s) ? "week"
    : /^\s*(usd)?\s*(\/|per|a)\s*day\b|^\s*(usd)?\s*daily/i.test(s) ? "day" : null;
  const before = (s) =>
    /(hourly|per hour|hour(ly)? (rate|wage|pay))[^$]{0,25}$/i.test(s) ? "hour"
    : /(salary|annual|annually|yearly|base pay|pay range|compensation)[^$]{0,40}$/i.test(s) ? "year" : null;
  const range = /\$\s?(\d[\d,]*(?:\.\d+)?)\s*([kKmM])?\s*(?:USD|usd)?\s*(?:-|–|—|to|and)\s*\$?\s?(\d[\d,]*(?:\.\d+)?)\s*([kKmM])?([^.;\n]{0,40})/g;
  for (const m of t.matchAll(range)) {
    const a = toNum(m[1], m[2] || m[4]);
    const b = toNum(m[3], m[4]);
    let unit = after(m[5]) || before(t.slice(Math.max(0, m.index - 60), m.index));
    if ((m[2] || m[4]) && unit !== "hour") unit = "year"; // "$50-60k" is a yearly figure
    const r = yearly(a, b, unit);
    if (r) return r;
  }
  const single = /\$\s?(\d[\d,]*(?:\.\d+)?)\s*([kK])?\s*(?:\/|per|an|a)\s*(hour|hr|year|yr|annum)/gi;
  for (const m of t.matchAll(single)) {
    const r = yearly(toNum(m[1], m[2]), NaN, /h/i.test(m[3]) ? "hour" : "year");
    if (r) return r;
  }
  return null;
}

// ---------------------------------------------------------------- classification

const FUNCTIONS = [
  ["Healthcare", /\b(nurse|rn\b|lpn|cna\b|physician|psychiatrist|therapist|clinician|clinical|medical assistant|phlebotom|pharmac|counselor|psycholog|dental|hygienist|caregiver|home health|patient|nurse practitioner|aprn|pmhnp|health aide|behavior technician|speech language|occupational therap|physical therap)/i],
  ["Data", /\b(data (scientist|engineer|analyst|architect)|analytics|machine learning|\bml\b|\bai\b engineer|business intelligence|\bbi\b developer|gis analyst|geospatial analyst|statistic)/i],
  ["Design", /\b(designer|design (lead|manager)|\bux\b|\bui\b|architect(?!ure engineer| iii)(?=.*(design|interior))|interior design|graphic)/i],
  ["Engineering", /\b(engineer|developer|software|devops|sre\b|programmer|architect|cyber|security operations|it specialist|systems administrator|network|cloud|technical lead|full[- ]stack|front[- ]end|back[- ]end|qa\b|quality assurance|help desk|desktop support|controls|automation|electrical|mechanical|structural|civil|estimator)/i],
  ["Product", /\b(product manager|product owner|product management|program manager|project manager|project coordinator|scrum master|pmo\b|project director|project executive)/i],
  ["Research", /\b(scientist|research|laborator|lab tech|chemist|biolog|assay|microbiolog|r&d\b)/i],
  ["Education", /\b(teacher|teaching|instructor|educator|tutor|professor|faculty|curriculum|school|montessori|guide\b|lecturer|paraprofessional|aftercare|before & after)/i],
  ["Sales", /\b(sales|account executive|account manager|business development|\bbdr\b|\bsdr\b|territory|client manager|relationship manager|budtender|retail associate|sales consultant|store associate)/i],
  ["Marketing", /\b(marketing|brand|communications|content|social media|seo\b|public relations|copywriter)/i],
  ["Finance", /\b(account(ant|ing)|finance|financial|fp&a|controller|payroll|audit|tax\b|treasury|billing|accounts (payable|receivable)|\bap\b specialist|credit|underwrit|actuar)/i],
  ["Admin", /\b(administrative|administrator|receptionist|office (manager|coordinator|assistant)|executive assistant|front desk|clerk|coordinator|human resources|\bhr\b|recruit|talent|people partner|legal|counsel|paralegal|compliance)/i],
  ["Operations", /\b(manager|supervisor|operations|warehouse|driver|delivery|technician|mechanic|electrician|operator|assembler|production|manufactur|maintenance|logistics|superintendent|foreman|laborer|crew|cook|server|dishwasher|host|bartender|housekeep|houseperson|attendant|cashier|security officer|custodian|janitor|porter|valet|buyer|scheduler|inspector|shift lead|general manager|restaurant|food|banquet|catering|lot attendant|inventory|carpenter|plumber|pipefitter|welder|painter|mason|roofer|paving|concrete|construction|crew member|team member|budtender|customer service|cleaner|stocker|loader|handler|delivery)/i],
];
function jobFunction(title, dept = "") {
  const t = `${title}`;
  for (const [name, re] of FUNCTIONS) if (re.test(t)) return name;
  const d = `${dept}`;
  for (const [name, re] of FUNCTIONS) if (re.test(d)) return name;
  return "Other";
}
function jobType(raw, title = "", text = "") {
  const s = `${raw || ""}`.toLowerCase();
  if (/part/.test(s)) return "Part-time";
  if (/contract|temp|intern|seasonal|fixed/.test(s)) return "Contract";
  if (/full|permanent|regular/.test(s)) return "Full-time";
  const t = `${title}`;
  if (/part[- ]time/i.test(t)) return "Part-time";
  if (/\b(contract|contractor|temporary|temp|intern|internship|seasonal)\b/i.test(t)) return "Contract";
  if (/\bpart[- ]time\b/i.test(text) && !/\bfull[- ]time\b/i.test(text)) return "Part-time";
  return "Full-time";
}

// ---------------------------------------------------------------- employer sites

async function resolveSites(emp) {
  for (const s of emp.sites || []) {
    if (s.coords) { s._coords = s.coords.map(round); continue; }
    const g = await geocode(s.address);
    if (g && inBox([g.lng, g.lat])) s._coords = [g.lng, g.lat];
    else log(`  ! could not geocode site ${s.address} for ${emp.name}`);
    if (s.match) s._re = new RegExp(s.match, "i");
  }
}

function matchSite(emp, text) {
  for (const s of emp.sites || []) if (s._re && s._coords && s._re.test(text)) return s;
  return null;
}
const defaultSite = (emp) => (emp.sites || []).find((s) => s.default && s._coords) || null;

// Decide where a posting goes. `locs` is a list of {text, city, state, address, postal, lat, lng}.
// Returns {coords, precision, label} or null when nothing is in the St. Louis area.
async function place(emp, locs, extraText = "") {
  const allText = locs.map((l) => l.text).join(" ; ");
  const nLocs = locs.length;
  // 1. A posting that names a street address: geocode it.
  for (const l of locs) {
    if (!l.address || !/\d/.test(l.address)) continue;
    const q = [l.address, l.city, l.state, l.postal].filter(Boolean).join(", ");
    const g = await geocode(q);
    if (g && inBox([g.lng, g.lat])) {
      const site = matchSite(emp, `${l.text} ${l.address}`);
      if (site) return { coords: site._coords, precision: site.precision || "building", label: site.label };
      const precision = BUILDING_TYPES.has(g.type) ? "building" : g.type === "StreetAddress" ? "address" : "approximate";
      const label = precision === "approximate" ? `${l.city}, ${l.state}` : (g.match || q).replace(/, Missouri, /, ", MO ").replace(/, Illinois, /, ", IL ");
      return { coords: [g.lng, g.lat], precision, label };
    }
  }
  // 2. Coordinates given with the location (e.g. BAYADA puts "zip | lat | lng" in the name).
  for (const l of locs) {
    if (Number.isFinite(l.lat) && Number.isFinite(l.lng) && l.exactCoords && inBox([l.lng, l.lat])) {
      return { coords: [round(l.lng), round(l.lat)], precision: "address", label: l.label || l.text };
    }
  }
  // 3. A known employer building named in the location text.
  const site = matchSite(emp, allText + " " + extraText);
  if (site) {
    // Make sure the posting really is local (a site regex like "St. Charles" must not catch St. Charles, IL).
    const local = await anyLocalCity(locs);
    if (local || SCOTT_AFB.test(allText)) return { coords: site._coords, precision: site.precision || "building", label: site.label };
  }
  // 4. City-level location in the metro.
  const local = await anyLocalCity(locs);
  if (!local) return null;
  // Broad "any of these N cities" postings without a known local office are not really St. Louis jobs.
  if (nLocs > 4 && !defaultSite(emp)) return null;
  const def = defaultSite(emp);
  if (def) return { coords: def._coords, precision: def.precision || "building", label: def.label };
  return { coords: local.coords, precision: "approximate", label: `${local.city}, ${local.state}` };
}

async function anyLocalCity(locs) {
  for (const l of locs) {
    const pairs = [];
    if (l.city && l.state) pairs.push({ city: l.city, state: l.state });
    pairs.push(...cityStatePairs(l.text));
    if (SCOTT_AFB.test(l.text)) pairs.push({ city: "Scott Air Force Base", state: "IL" });
    if (!pairs.length && /^\s*(st\.?|saint)\s*louis\s*$/i.test(l.text)) pairs.push({ city: "St. Louis", state: "MO" });
    for (const p of pairs) {
      const city = p.city.replace(/^st\.?\s+/i, "St. ").replace(/^saint\s+louis$/i, "St. Louis");
      const g = await geocode(`${city}, ${p.state}`);
      if (g && inBox([g.lng, g.lat]) && !/remote/i.test(l.text.replace(/100% onsite or/i, ""))) {
        return { coords: [g.lng, g.lat], city, state: p.state };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- fetchers → raw postings

// raw = { jobId, title, company?, locs[], workplace, employment, department, text, posted, updated, url, salary? }

async function fetchGreenhouse(emp) {
  const r = await http(`https://boards-api.greenhouse.io/v1/boards/${emp.token}/jobs?content=true`, { timeout: 60000 });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (r.data.jobs || []).map((j) => {
    const text = htmlToText(j.content);
    const locs = [];
    const name = j.location?.name || "";
    // BAYADA-style "Saint Louis, MO 63101 | 38.63 | -90.19"
    const m = name.match(/^(.*?)\s*\|\s*(-?\d+\.\d+)\s*\|\s*(-?\d+\.\d+)/);
    if (m) locs.push({ text: m[1], label: m[1], lat: +m[2], lng: +m[3], exactCoords: true });
    else locs.push({ text: name });
    for (const o of j.offices || []) locs.push({ text: `${o.name || ""} ${o.location ? "| " + o.location : ""}`.trim() });
    const meta = Object.fromEntries((j.metadata || []).map((x) => [String(x.name).toLowerCase(), x.value]));
    const empType = meta["employment type"] || meta["time type"] || meta["job type"] || "";
    const wp = String(meta["workplace type"] || meta["location type"] || meta["remote status"] || "");
    return {
      jobId: j.id,
      title: j.title,
      locs,
      workplace: /hybrid/i.test(wp + " " + name) ? "hybrid" : /remote/i.test(wp) ? "remote" : detectHybrid(text) ? "hybrid" : "onsite",
      employment: Array.isArray(empType) ? empType.join(" ") : empType,
      department: (j.departments || []).map((d) => d.name).join(", "),
      text,
      posted: j.first_published || j.updated_at,
      updated: j.updated_at,
      url: j.absolute_url,
    };
  });
}

async function fetchLever(emp) {
  const r = await http(`https://api.lever.co/v0/postings/${emp.token}?mode=json`, { timeout: 60000 });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (r.data || []).map((j) => {
    const text = [j.descriptionPlain, ...(j.lists || []).map((l) => `${l.text}: ${htmlToText(l.content)}`), j.additionalPlain].filter(Boolean).join(" ");
    const all = [j.categories?.location, ...(j.categories?.allLocations || [])].filter(Boolean);
    const locs = [...new Set(all)].map((t) => ({ text: t }));
    let salary = null;
    if (j.salaryRange && Number.isFinite(j.salaryRange.min) && (j.salaryRange.currency || "USD") === "USD") {
      const unit = /hour/i.test(j.salaryRange.interval) ? "hour" : /year|annual/i.test(j.salaryRange.interval) ? "year" : /month/i.test(j.salaryRange.interval) ? "month" : null;
      salary = yearly(j.salaryRange.min, j.salaryRange.max, unit);
    }
    return {
      jobId: j.id,
      title: j.text,
      locs,
      workplace: j.workplaceType === "remote" ? "remote" : j.workplaceType === "hybrid" ? "hybrid" : detectHybrid(text) ? "hybrid" : "onsite",
      employment: j.categories?.commitment || "",
      department: [j.categories?.department, j.categories?.team].filter(Boolean).join(", "),
      text: `${text} ${j.salaryDescriptionPlain || ""}`,
      posted: j.createdAt ? new Date(j.createdAt).toISOString() : null,
      url: j.hostedUrl,
      salary,
    };
  });
}

async function fetchAshby(emp) {
  const r = await http(`https://api.ashbyhq.com/posting-api/job-board/${emp.token}?includeCompensation=true`, { timeout: 60000 });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (r.data.jobs || []).filter((j) => j.isListed !== false).map((j) => {
    const mk = (label, pa) => ({
      text: [label, pa?.addressLocality, pa?.addressRegion].filter(Boolean).join(", "),
      city: pa?.addressLocality || null,
      state: STATES[String(pa?.addressRegion || "").toLowerCase()] || null,
      address: pa?.streetAddress || null,
      postal: pa?.postalCode || null,
    });
    const locs = [mk(j.location, j.address?.postalAddress), ...(j.secondaryLocations || []).map((s) => mk(s.location, s.address?.postalAddress))];
    let salary = null;
    for (const c of j.compensation?.summaryComponents || []) {
      if (c.compensationType !== "Salary" || (c.currencyCode && c.currencyCode !== "USD")) continue;
      const unit = /HOUR/.test(c.interval) ? "hour" : /YEAR/.test(c.interval) ? "year" : /MONTH/.test(c.interval) ? "month" : /WEEK/.test(c.interval) ? "week" : null;
      salary = yearly(c.minValue, c.maxValue, unit);
      if (salary) break;
    }
    return {
      jobId: j.id,
      title: j.title,
      locs,
      workplace: /remote/i.test(j.workplaceType || "") || (j.isRemote && !/hybrid|onsite|on-site/i.test(j.workplaceType || "")) ? "remote" : /hybrid/i.test(j.workplaceType || "") ? "hybrid" : "onsite",
      employment: j.employmentType || "",
      department: [j.department, j.team].filter(Boolean).join(", "),
      text: htmlToText(j.descriptionHtml || j.descriptionPlain || ""),
      posted: j.publishedAt,
      url: j.jobUrl,
      salary,
    };
  });
}

const SR_CITIES = [
  "St. Louis", "Saint Louis", "Clayton", "Chesterfield", "Creve Coeur", "Maryland Heights", "St. Charles", "Saint Charles", "O'Fallon",
  "Earth City", "Edwardsville", "Belleville", "Fenton", "Florissant", "Kirkwood", "Brentwood", "Ballwin", "Arnold", "Wentzville", "St. Peters",
  "Hazelwood", "Bridgeton", "Collinsville", "Granite City", "Manchester", "Ellisville", "Affton", "Lake Saint Louis", "Lake St. Louis", "Mascoutah",
  "Swansea", "Shiloh", "Glen Carbon", "Alton", "Godfrey", "Highland", "Festus", "Imperial", "Valley Park", "Webster Groves", "Maplewood",
  "Richmond Heights", "Des Peres", "Town and Country", "University City", "Overland", "Olivette", "Sunset Hills", "Crestwood", "Ladue", "Eureka",
  "Pacific", "House Springs", "High Ridge", "Lemay", "Mehlville", "Oakville", "Spanish Lake", "Black Jack", "Berkeley", "Ferguson", "Jennings",
  "Cottleville", "Dardenne Prairie", "Weldon Spring", "Sauget", "Cahokia", "East St. Louis", "Columbia", "Waterloo", "Millstadt", "Fairview Heights",
  "Scott Air Force Base", "Scott AFB", "Lebanon", "Wood River", "Bethalto", "Maryville", "Troy", "St. Ann", "Woodson Terrace", "Frontenac",
  "Rock Hill", "Shrewsbury", "Bel-Nor", "Normandy", "Pagedale", "Wellston", "Breckenridge Hills", "Moline Acres", "Bellefontaine Neighbors",
];

async function fetchSmartRecruiters(emp) {
  const base = `https://api.smartrecruiters.com/v1/companies/${emp.token}/postings`;
  const head = await http(`${base}?limit=1`);
  if (!head.ok) throw new Error(`HTTP ${head.status}`);
  const total = head.data.totalFound || 0;
  const found = new Map();
  if (emp.sr_mode === "cities" || total > 1000) {
    await pool(SR_CITIES, 4, async (city) => {
      for (let offset = 0; offset < 1000; offset += 100) {
        const r = await http(`${base}?limit=100&offset=${offset}&city=${encodeURIComponent(city)}`);
        if (!r.ok) break;
        for (const p of r.data.content || []) found.set(p.id, p);
        if ((r.data.content || []).length < 100) break;
      }
    });
  } else {
    for (let offset = 0; offset < total; offset += 100) {
      const r = await http(`${base}?limit=100&offset=${offset}`);
      if (!r.ok) break;
      for (const p of r.data.content || []) found.set(p.id, p);
    }
  }
  // Keep only postings whose own coordinates (or region) put them near St. Louis before fetching details.
  const near = [...found.values()].filter((p) => {
    const L = p.location || {};
    const lat = parseFloat(L.latitude), lng = parseFloat(L.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return inBox([lng, lat]);
    return /^(mo|il)$/i.test(L.region || "") || SCOTT_AFB.test(L.city || "") || /st\.? charles|st\.? louis/i.test(L.city || "");
  });
  const details = await pool(near, 4, async (p) => {
    const r = await http(`${base}/${p.id}`);
    return r.ok ? r.data : null;
  });
  return near.map((p, i) => {
    const d = details[i] || {};
    const L = p.location || {};
    const sections = d.jobAd?.sections || {};
    const text = htmlToText(Object.values(sections).map((s) => s?.text || "").join(" "));
    const region = L.region || (/(st\.? charles|ameristar)/i.test(L.address || "") ? "MO" : "");
    return {
      jobId: p.id,
      title: p.name,
      company: p.company?.name,
      locs: [{ text: `${L.city || ""}, ${region}`.trim(), city: L.city, state: STATES[String(region).toLowerCase()] || region || null, address: L.address || null, postal: L.postalCode || null }],
      workplace: L.remote && !L.hybrid ? "remote" : L.hybrid ? "hybrid" : detectHybrid(text) ? "hybrid" : "onsite",
      employment: p.typeOfEmployment?.label || "",
      department: [p.function?.label, p.department?.label].filter(Boolean).join(", "),
      text,
      posted: p.releasedDate,
      url: d.postingUrl || `https://jobs.smartrecruiters.com/${p.company?.identifier || emp.token}/${p.id}`,
    };
  });
}

async function fetchWorkday(emp) {
  const host = emp.workday_host;
  const tenant = emp.token;
  let site = null;
  let lastErr = "";
  for (const s of emp.workday_sites || ["External"]) {
    const r = await http(`https://${host}/wday/cxs/${tenant}/${s}/jobs`, {
      method: "POST",
      body: { appliedFacets: {}, limit: 1, offset: 0, searchText: "" },
      retries: 1,
    });
    if (r.ok && r.data?.jobPostings) { site = s; break; }
    lastErr = r.challenge ? `HTTP ${r.status} (bot challenge)` : `HTTP ${r.status}`;
    if (r.challenge) break; // Cloudflare challenge: the whole tenant is blocked for us
    await sleep(500);
  }
  if (!site) throw new Error(`no Workday site answered (${lastErr})`);
  const max = emp.max_jobs || 300;
  const list = [];
  for (let offset = 0; offset < max; offset += 20) {
    const r = await http(`https://${host}/wday/cxs/${tenant}/${site}/jobs`, {
      method: "POST",
      body: { appliedFacets: {}, limit: 20, offset, searchText: "" },
    });
    if (!r.ok) break;
    const posts = r.data.jobPostings || [];
    list.push(...posts);
    if (posts.length < 20) break;
    await sleep(250);
  }
  const details = await pool(list.slice(0, max), 3, async (p) => {
    const r = await http(`https://${host}/wday/cxs/${tenant}/${site}${p.externalPath}`);
    return r.ok ? r.data?.jobPostingInfo : null;
  });
  return list.slice(0, max).map((p, i) => {
    const d = details[i] || {};
    const text = htmlToText(d.jobDescription || "");
    const locText = [d.location || p.locationsText, ...(d.additionalLocations || [])].filter(Boolean).join(" ; ");
    return {
      jobId: d.jobReqId || p.bulletFields?.[0] || p.externalPath,
      title: d.title || p.title,
      // Workday campus names ("Medical Campus") rarely carry a state; assume the employer's home metro.
      locs: [{ text: `${locText}, St. Louis, MO` }],
      workplace: /remote/i.test(d.remoteType || "") && !/hybrid/i.test(d.remoteType || "") ? "remote" : /hybrid/i.test(d.remoteType || "") || detectHybrid(text) ? "hybrid" : "onsite",
      employment: d.timeType || "",
      department: "",
      text,
      posted: d.startDate || null,
      url: d.externalUrl || `https://${host}/${site}${p.externalPath}`,
    };
  });
}

const FETCHERS = { greenhouse: fetchGreenhouse, lever: fetchLever, ashby: fetchAshby, smartrecruiters: fetchSmartRecruiters, workday: fetchWorkday };
const SOURCE_KEY = { greenhouse: "greenhouse", lever: "lever", ashby: "ashby", smartrecruiters: "smartrecruiters", workday: "workday" };

// ---------------------------------------------------------------- main

async function main() {
  const cfg = JSON.parse(fs.readFileSync(EMPLOYERS_FILE, "utf8"));
  const employers = cfg.employers.filter((e) => !ONLY || ONLY.has(e.token.toLowerCase()) || ONLY.has(e.ats));
  const now = Date.now();
  const jobs = [];
  const report = [];

  for (const emp of employers) {
    const t0 = Date.now();
    await resolveSites(emp);
    let raws;
    try {
      raws = await FETCHERS[emp.ats](emp);
    } catch (e) {
      log(`- ${emp.ats}/${emp.token}: FAILED ${e.message}`);
      report.push({ employer: emp.name, ats: emp.ats, token: emp.token, error: e.message, jobs: 0 });
      continue;
    }
    let kept = 0, remote = 0, stale = 0, elsewhere = 0, capped = 0;
    const perSite = new Map();
    for (const raw of raws) {
      const anyHint = raw.locs.some((l) => STL_HINT.test(l.text) || (l.state && /^(MO|IL)$/.test(l.state)));
      if (!anyHint) { elsewhere++; continue; }
      // Greenhouse/Lever/Ashby/Workday list only open postings. SmartRecruiters boards keep
      // long-forgotten and test postings, so those are dropped by age.
      const postedMs = Date.parse(raw.updated || raw.posted || "");
      if (emp.ats === "smartrecruiters" && Number.isFinite(postedMs) && now - postedMs > MAX_AGE_DAYS * 864e5) { stale++; continue; }
      if (emp.skip_title && new RegExp(emp.skip_title, "i").test(raw.title)) continue;
      if (/^(test|visage test|test uat)\b/i.test(raw.title)) { stale++; continue; }
      // Pipeline / "talent community" postings are not jobs.
      if (/talent (community|pool|network)|general application|^apply to .*(division|team)|join our talent|future opportunities? (pool|list)/i.test(raw.title)) { stale++; continue; }
      const where = await place(emp, raw.locs, raw.title);
      if (!where) { elsewhere++; continue; }
      if (raw.workplace === "remote") { remote++; continue; }
      const key = where.coords.join(",");
      if (emp.max_per_site) {
        const n = perSite.get(key) || 0;
        if (n >= emp.max_per_site) { capped++; continue; }
        perSite.set(key, n + 1);
      }
      const salary = raw.salary || parseSalaryText(raw.text);
      const company = emp.name;
      const posted = raw.posted ? new Date(raw.posted) : null;
      const job = {
        id: `${SOURCE_KEY[emp.ats]}-${slug(emp.token)}-${slug(raw.jobId)}`,
        title: raw.title.trim().replace(/\s+/g, " "),
        company,
        location_label: where.label,
        coords: where.coords,
        location_precision: where.precision,
        workType: raw.workplace === "hybrid" ? "Hybrid" : "On-site",
        job_type: jobType(raw.employment, raw.title, raw.text),
        job_function: jobFunction(raw.title, raw.department),
        industry: emp.industry || "Other",
        ...(salary || {}),
        posted_at: posted && Number.isFinite(posted.getTime()) ? posted.toISOString().slice(0, 10) : undefined,
        application_url: raw.url,
      };
      jobs.push(job);
      kept++;
    }
    const ms = Date.now() - t0;
    log(`- ${emp.ats}/${emp.token}: ${raws.length} postings, kept ${kept} (remote ${remote}, stale ${stale}, not local ${elsewhere}${capped ? `, over per-site cap ${capped}` : ""}) ${ms}ms`);
    report.push({ employer: emp.name, ats: emp.ats, token: emp.token, postings: raws.length, jobs: kept, remote_skipped: remote, stale_skipped: stale, capped });
  }

  // Dedupe: same id, or same company + title + building.
  const seen = new Set();
  const out = [];
  for (const j of jobs) {
    const k1 = j.id;
    const k2 = `${j.company}|${j.title.toLowerCase()}|${j.coords.join(",")}|${j.job_type}`;
    if (seen.has(k1) || seen.has(k2)) continue;
    seen.add(k1);
    seen.add(k2);
    out.push(j);
  }
  out.sort((a, b) => (b.posted_at || "").localeCompare(a.posted_at || "") || a.company.localeCompare(b.company));

  const bySource = {};
  const byEmployer = {};
  for (const j of out) {
    const s = j.id.split("-")[0];
    bySource[s] = (bySource[s] || 0) + 1;
    byEmployer[j.company] = (byEmployer[j.company] || 0) + 1;
  }
  const result = {
    generated_at: new Date().toISOString(),
    note: "Real job postings read from public applicant-tracking-system boards (Greenhouse, Lever, Ashby, SmartRecruiters, Workday) by scripts/collect-live-jobs.mjs. Only St. Louis-area on-site and hybrid jobs are kept. location_precision 'building'/'address'/'site' means the job is placed on a known employer building or the posting's street address; 'approximate' means the posting names only a city.",
    sources: { ...bySource, total: out.length },
    employers: byEmployer,
    fetch_report: report,
    jobs: out,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 1) + "\n");
  fs.writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(Object.entries(cache).sort()), null, 1) + "\n");
  log(`\nwrote ${out.length} jobs to ${path.relative(ROOT, OUT)} (${geocodeCalls} new geocoder calls)`);
  log("by source:", bySource);
  log("hosts:", Object.fromEntries(Object.entries(hostStats).map(([h, s]) => [h, s.codes])));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
