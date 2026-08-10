import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { chromium } from "playwright";
import { getDB, saveDB, questionKey } from "./db.js";
import { tailor, tailorFallback, answerEssay, mapFormFields, costOf } from "./ai.js";
import { compileResume } from "./latex.js";
import { scoreListing, isExcluded } from "./scoring.js";
import { hasApiKey } from "./env.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHOTS_DIR = path.join(__dirname, "..", "data", "screenshots");

// Signals that a page cannot be completed without the user doing something we
// deliberately never automate.
const BLOCKERS = [
  { type: "captcha", re: /recaptcha|hcaptcha|are you a robot|cf-turnstile/i },
  { type: "account_required", re: /create an account|sign in to apply|create your profile|password/i }
];

let browser = null;
let running = false;
// Pages opened for review are kept so their final state can be read back after
// you submit. That is how corrections get learned.
const openPages = new Map();
const log = [];
const state = { active: 0, done: 0, failed: 0, parked: 0, startedAt: null };

function note(msg, level = "info") {
  const entry = { at: new Date().toISOString(), level, msg };
  log.unshift(entry);
  if (log.length > 300) log.pop();
  console.log(`[auto] ${msg}`);
}

export function status() {
  const db = getDB();
  return {
    running,
    ...state,
    settings: db.autoApply,
    readyCount: db.prepared.filter((p) => p.status === "ready").length,
    parkedCount: db.prepared.filter((p) => p.status === "parked").length,
    spendToday: db.costLog
      .filter((c) => c.at.slice(0, 10) === new Date().toISOString().slice(0, 10))
      .reduce((s, c) => s + c.usd, 0),
    log: log.slice(0, 40)
  };
}

export function spendToday(db) {
  const today = new Date().toISOString().slice(0, 10);
  return db.costLog.filter((c) => c.at.slice(0, 10) === today).reduce((s, c) => s + c.usd, 0);
}

function recordCost(db, model, usage, label) {
  if (!usage) return;
  db.costLog.push({ at: new Date().toISOString(), model, label, usd: costOf(model, usage) });
  if (db.costLog.length > 5000) db.costLog.splice(0, db.costLog.length - 5000);
}

async function getBrowser(headless) {
  if (browser && browser.isConnected()) return browser;
  browser = await chromium.launch({ headless, args: ["--disable-blink-features=AutomationControlled"] });
  return browser;
}

// Reads every fillable control on the page along with its visible label, so the
// model sees the form the way a person does.
// Passed to page.evaluate as a string, so it must be a self-calling expression.
const SCRAPE = `(() => {
  const out = [];
  const labelFor = (el) => {
    if (el.id) {
      const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (l && l.innerText.trim()) return l.innerText.trim();
    }
    const wrap = el.closest('label');
    if (wrap && wrap.innerText.trim()) return wrap.innerText.trim();
    const aria = el.getAttribute('aria-label');
    if (aria) return aria;
    let n = el.parentElement, depth = 0;
    while (n && depth < 4) {
      const t = [...n.childNodes].filter(x => x.nodeType === 3).map(x => x.textContent.trim()).filter(Boolean).join(' ');
      if (t.length > 3) return t.slice(0, 200);
      const lbl = n.querySelector('label,legend,.label,[class*="label"]');
      if (lbl && lbl.innerText.trim()) return lbl.innerText.trim().slice(0, 200);
      n = n.parentElement; depth++;
    }
    return el.name || el.placeholder || '';
  };
  const visible = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  let i = 0;
  document.querySelectorAll('input, select, textarea').forEach((el) => {
    const type = (el.type || el.tagName).toLowerCase();
    if (['hidden','submit','button','reset','image'].includes(type)) return;
    if (!visible(el)) return;
    const ref = 'f' + (i++);
    el.setAttribute('data-jobblast-ref', ref);
    // Greenhouse/Ashby render dropdowns as react-select comboboxes, not <select>.
    const isCombobox = el.getAttribute('role') === 'combobox'
      || el.getAttribute('aria-autocomplete') === 'list'
      || !!el.closest('[class*="select__"],[class*="Select__"],[role="combobox"]');
    const item = {
      ref,
      tag: el.tagName.toLowerCase(),
      type,
      isCombobox,
      name: el.name || '',
      id: el.id || '',
      label: labelFor(el).replace(/\\s+/g, ' ').slice(0, 300),
      required: el.required || el.getAttribute('aria-required') === 'true',
      currentValue: type === 'checkbox' || type === 'radio' ? (el.checked ? 'checked' : '') : (el.value || '')
    };
    // A react-select input is always empty; the chosen value lives in a sibling
    // node. Reading that is what makes the answer bank see real selections.
    if (isCombobox && !item.currentValue) {
      const box = el.closest('[class*="select__"],[class*="Select__"],[role="combobox"]') || el.parentElement;
      const picked = box && box.querySelector('[class*="singleValue"],[class*="single-value"],[class*="multiValue"],[class*="multi-value"]');
      if (picked && picked.innerText.trim()) item.currentValue = picked.innerText.trim();
    }
    if (el.tagName === 'SELECT') {
      item.options = [...el.options].map(o => ({ value: o.value, text: o.textContent.trim() })).slice(0, 60);
    }
    if (type === 'radio' || type === 'checkbox') {
      item.groupOptions = [...document.querySelectorAll('input[name="' + CSS.escape(el.name || '') + '"]')]
        .map(r => ({ value: r.value, text: labelFor(r).replace(/\\s+/g,' ').slice(0,120) })).slice(0, 40);
    }
    out.push(item);
  });
  return { fields: out, text: document.body.innerText.slice(0, 4000) };
})()`;

// react-select dropdowns hold no <option> tags; their choices only render once
// opened. Without this the model is picking blind on exactly the fields that
// matter most (office location, disclosures).
async function enrichComboboxOptions(page, fields) {
  for (const f of fields.filter((x) => x.isCombobox)) {
    try {
      const el = page.locator(`[data-jobblast-ref="${f.ref}"]`).first();
      if (!(await el.count())) continue;
      await el.click({ timeout: 3000 });
      await page.waitForTimeout(350);
      const opts = page.locator('[role="option"]:visible, [class*="select__option"]:visible');
      const n = Math.min(await opts.count(), 40);
      const texts = [];
      for (let i = 0; i < n; i++) {
        const t = (await opts.nth(i).innerText().catch(() => "")).trim();
        if (t) texts.push(t);
      }
      if (texts.length) f.options = texts.map((t) => ({ value: t, text: t }));
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(100);
    } catch {
      /* a dropdown that will not open is left for the review pile */
    }
  }
  return fields;
}

async function fillField(page, field, value) {
  const sel = `[data-jobblast-ref="${field.ref}"]`;
  const el = page.locator(sel).first();
  if (!(await el.count())) return false;

  // Custom dropdown: open it, type, then pick the closest listed option.
  if (field.isCombobox) {
    await el.click({ timeout: 5000 });
    await el.fill("").catch(() => {});
    await el.type(String(value).slice(0, 60), { delay: 15 });
    await page.waitForTimeout(700);
    const options = page.locator('[role="option"]:visible, [class*="select__option"]:visible');
    const count = await options.count();
    if (count) {
      const wanted = String(value).toLowerCase();
      let chosen = 0;
      for (let i = 0; i < count; i++) {
        const text = (await options.nth(i).innerText().catch(() => "")).toLowerCase();
        if (text.includes(wanted) || wanted.includes(text.trim())) { chosen = i; break; }
      }
      await options.nth(chosen).click({ timeout: 5000 }).catch(() => {});
      return true;
    }
    await el.press("Enter").catch(() => {});
    return true;
  }

  if (field.tag === "select") {
    try { await el.selectOption({ value: String(value) }); }
    catch { await el.selectOption({ label: String(value) }); }
    return true;
  }
  if (field.type === "radio" || field.type === "checkbox") {
    const group = page.locator(`input[name="${field.name}"]`);
    const n = await group.count();
    for (let i = 0; i < n; i++) {
      const opt = group.nth(i);
      const v = await opt.getAttribute("value");
      if (String(v) === String(value)) { await opt.check({ force: true }); return true; }
    }
    if (field.type === "checkbox" && /^(yes|true|1|on|checked)$/i.test(String(value))) {
      await el.check({ force: true });
      return true;
    }
    return false;
  }
  await el.fill(String(value));
  return true;
}

async function prepareOne(job, db) {
  const profile = db.profile;
  const settings = db.autoApply;
  const cap = settings.maxSpendPerDay || Infinity;
  if (spendToday(db) >= cap) {
    running = false;
    note(`spend cap hit, skipping ${job.company}`, "warn");
    return null;
  }
  note(`preparing ${job.title} @ ${job.company}`);

  // 1. Tailored documents (cached per job)
  let t = db.tailorings[job.id];
  if (!t || !t.latex_resume) {
    t = hasApiKey()
      ? await tailor({ profile, listing: job, tone: profile.defaultTone })
      : tailorFallback({ profile, listing: job, tone: profile.defaultTone });
    for (const u of t.usages || []) recordCost(db, u.model, u.usage, `tailor:${job.company}`);
    t.tone = profile.defaultTone;
    t.jobListingId = job.id;
    t.createdAt = new Date().toISOString();
    db.tailorings[job.id] = t;

    // Log every invented project so it can actually be built later.
    for (const p of t.suggested_projects || []) {
      if (!db.projectsToBuild.some((x) => x.name === p.name)) {
        db.projectsToBuild.push({
          ...p,
          id: `proj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          forJob: `${job.title} @ ${job.company}`,
          createdAt: new Date().toISOString(),
          built: false
        });
      }
    }
    saveDB();
  }

  // 2. Tailored resume PDF
  let resumePath = null;
  if (t.latex_resume) {
    const built = await compileResume({
      latex: t.latex_resume, name: profile.name, company: job.company, role: job.title
    });
    if (built.ok) resumePath = built.path;
    else note(`LaTeX compile failed for ${job.company}: ${built.error}`, "warn");
  }

  // 3. Open the application page
  const b = await getBrowser(settings.headless);
  const context = await b.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const prepared = {
    id: `prep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    jobListingId: job.id,
    company: job.company,
    title: job.title,
    url: job.url,
    createdAt: new Date().toISOString(),
    status: "ready",
    plan: [],
    needsReview: [],
    resumePath,
    resumeAttached: false,
    screenshot: null,
    note: ""
  };

  try {
    await page.goto(job.url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(2500);

    const body = await page.evaluate("document.body.innerText");
    const blocker = BLOCKERS.find((b2) => b2.re.test(body));
    const { fields } = await page.evaluate(SCRAPE);

    if (blocker && fields.length < 3) {
      prepared.status = "parked";
      prepared.note = blocker.type === "captcha"
        ? "CAPTCHA on this page. Finish it manually."
        : "This site needs an account. Sign in yourself, then use the prepared documents.";
      state.parked++;
    } else if (!fields.length) {
      prepared.status = "parked";
      prepared.note = "No application form found on this URL. Open it and check.";
      state.parked++;
    } else {
      // 4. Map fields with the answer bank first, AI for the rest
      const known = {};
      for (const f of fields) {
        const k = questionKey(f.label || f.name);
        if (db.answerBank[k]) known[f.label || f.name] = db.answerBank[k];
      }
      await enrichComboboxOptions(page, fields);
      const mapped = hasApiKey()
        ? await mapFormFields({ profile, listing: job, fields, knownAnswers: known })
        : { fills: [], model: null, usage: null };
      if (mapped.usage) recordCost(db, mapped.model, mapped.usage, `map:${job.company}`);

      // 5. Essays get the strong model
      for (const fill of mapped.fills) {
        const field = fields.find((f) => f.ref === fill.ref);
        if (!field) continue;
        if (fill.is_essay && hasApiKey() && !fill.value) {
          const essay = await answerEssay({ profile, listing: job, question: field.label });
          recordCost(db, essay.model, essay.usage, `essay:${job.company}`);
          fill.value = essay.text;
          fill.needs_review = true;
          fill.note = "AI-written answer, read before submitting";
        }
      }

      // 6. Fill
      let filled = 0;
      for (const fill of mapped.fills) {
        const field = fields.find((f) => f.ref === fill.ref);
        if (!field || fill.value == null || fill.value === "") continue;
        try {
          if (await fillField(page, field, fill.value)) {
            filled++;
            prepared.plan.push({ ref: field.ref, name: field.name, label: field.label, tag: field.tag, type: field.type, value: fill.value });
            if (fill.needs_review || fill.confidence === "low") {
              prepared.needsReview.push({ label: field.label, value: String(fill.value).slice(0, 200), why: fill.note || fill.confidence });
            }
          }
        } catch (e) {
          note(`could not fill "${field.label?.slice(0, 40)}": ${e.message}`, "warn");
        }
      }

      // 7. Attach the tailored resume
      if (resumePath) {
        const fileInput = page.locator('input[type="file"]').first();
        if (await fileInput.count()) {
          try {
            await fileInput.setInputFiles(resumePath);
            prepared.resumeAttached = true;
          } catch (e) {
            note(`resume attach failed at ${job.company}: ${e.message}`, "warn");
          }
        }
      }

      // Required fields left empty are the user's to finish.
      for (const f of fields) {
        if (f.required && !prepared.plan.some((p) => p.ref === f.ref)) {
          prepared.needsReview.push({ label: f.label || f.name, value: "", why: "required and left blank" });
        }
      }
      prepared.note = `${filled} field(s) filled${prepared.resumeAttached ? ", resume attached" : ""}`;
      state.done++;
    }

    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    const shot = path.join(SHOTS_DIR, `${prepared.id}.png`);
    await page.screenshot({ path: shot, fullPage: false });
    prepared.screenshot = `/api/screenshot/${prepared.id}.png`;
  } catch (e) {
    prepared.status = "failed";
    prepared.note = e.message.slice(0, 200);
    state.failed++;
    note(`failed ${job.company}: ${e.message}`, "error");
  } finally {
    await context.close().catch(() => {});
  }

  db.prepared.unshift(prepared);
  saveDB();
  note(`${prepared.status}: ${job.title} @ ${job.company} (${prepared.note})`);
  return prepared;
}

function pickJobs(db, limit) {
  const settings = db.autoApply;
  const today = new Date().toISOString().slice(0, 10);
  const appliedToday = db.applications.filter((a) => a.appliedAt.slice(0, 10) === today).length;
  // A failed attempt produced nothing, so it neither spends the daily budget nor
  // blocks a retry of that job.
  const preparedToday = db.prepared.filter((p) => p.createdAt.slice(0, 10) === today && p.status !== "failed").length;
  const budget = settings.maxPerDay - appliedToday - preparedToday;
  if (budget <= 0) return [];

  const skipped = new Set(db.skips);
  const done = new Set([
    ...db.applications.map((a) => a.jobListingId),
    ...db.prepared.filter((p) => p.status !== "failed").map((p) => p.jobListingId)
  ]);
  const perCompany = {};
  for (const p of db.prepared.filter((x) => x.createdAt.slice(0, 10) === today)) {
    perCompany[p.company] = (perCompany[p.company] || 0) + 1;
  }
  const maxAge = Date.now() - settings.maxAgeDays * 86400000;

  return db.jobListings
    .filter((j) => !skipped.has(j.id) && !done.has(j.id) && !isExcluded(j, db.profile))
    .map((j) => ({ job: j, ...scoreListing(j, db.profile) }))
    .filter((x) => x.score >= settings.minScore)
    .filter((x) => {
      const posted = x.job.postedDate ? new Date(x.job.postedDate).getTime() : null;
      return !posted || posted >= maxAge; // freshness gate
    })
    .sort((a, b) => {
      const pa = a.job.postedDate ? new Date(a.job.postedDate).getTime() : 0;
      const pb = b.job.postedDate ? new Date(b.job.postedDate).getTime() : 0;
      if (pb !== pa) return pb - pa;          // freshest first
      return b.score - a.score;
    })
    .filter((x) => {
      const c = perCompany[x.job.company] || 0;
      if (c >= settings.maxPerCompany) return false;
      perCompany[x.job.company] = c + 1;
      return true;
    })
    .slice(0, Math.min(limit, budget))
    .map((x) => x.job);
}

export async function start() {
  if (running) return { ok: false, error: "Already running" };
  const db = getDB();
  if (!db.profile.masterResume?.trim()) return { ok: false, error: "Add your master resume in Profile first" };
  running = true;
  state.startedAt = new Date().toISOString();
  state.active = 0; state.done = 0; state.failed = 0; state.parked = 0;
  note(`started (concurrency ${db.autoApply.concurrency}, dryRun ${db.autoApply.dryRun})`);

  (async () => {
    try {
      while (running) {
        const db2 = getDB();
        const spent = spendToday(db2);
        const cap = db2.autoApply.maxSpendPerDay || Infinity;
        if (spent >= cap) {
          note(`spend cap reached ($${spent.toFixed(2)} of $${cap.toFixed(2)} today), stopping`, "warn");
          break;
        }
        const batch = pickJobs(db2, db2.autoApply.concurrency);
        if (!batch.length) { note("no more jobs match the gate, stopping"); break; }
        state.active = batch.length;
        await Promise.all(batch.map((job) => prepareOne(job, getDB()).catch((e) => note(`worker error: ${e.message}`, "error"))));
        state.active = 0;
      }
    } finally {
      running = false;
      state.active = 0;
      if (browser?.isConnected()) { await browser.close().catch(() => {}); browser = null; }
      note("stopped");
    }
  })();

  return { ok: true };
}

export function stop() {
  running = false;
  note("stop requested, finishing in-flight applications");
  return { ok: true };
}

// Reopens a prepared application, replays the saved plan (no AI calls), and
// leaves the page open in front of the user to review and submit.
export async function openForSubmit(preparedId) {
  const db = getDB();
  const prep = db.prepared.find((p) => p.id === preparedId);
  if (!prep) return { ok: false, error: "Not found" };

  const b = await getBrowser(false); // always visible for review
  const context = await b.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await page.goto(prep.url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(2000);
  await page.evaluate(SCRAPE); // re-stamp refs

  // React forms often re-render and drop a value written too early, so each
  // field is read back and retried once before moving on.
  let replayed = 0;
  for (const item of prep.plan) {
    try {
      await fillField(page, item, item.value);
      await page.waitForTimeout(120);
      const stuck = await page.evaluate(
        `(() => { const el = document.querySelector('[data-jobblast-ref="${item.ref}"]');
          if (!el) return false;
          if (el.type === 'checkbox' || el.type === 'radio') return el.checked;
          if (el.value) return true;
          const box = el.closest('[class*="select__"],[class*="Select__"],[role="combobox"]') || el.parentElement;
          const picked = box && box.querySelector('[class*="singleValue"],[class*="single-value"]');
          return !!(picked && picked.innerText.trim());
        })()`
      );
      if (stuck) { replayed++; continue; }
      await fillField(page, item, item.value); // one retry after hydration settles
      await page.waitForTimeout(150);
      replayed++;
    } catch {}
  }
  if (prep.resumePath && fs.existsSync(prep.resumePath)) {
    const fileInput = page.locator('input[type="file"]').first();
    if (await fileInput.count()) await fileInput.setInputFiles(prep.resumePath).catch(() => {});
  }
  await page.bringToFront();
  openPages.set(preparedId, { context, page });
  return { ok: true, replayed };
}

/**
 * Reads the page back after you have edited and submitted it, so the answer bank
 * stores what YOU actually sent rather than what the model guessed.
 * Falls back to the original plan when the page was never opened for review.
 */
export async function captureFinalAnswers(preparedId) {
  const entry = openPages.get(preparedId);
  const db = getDB();
  const prep = db.prepared.find((p) => p.id === preparedId);
  if (!entry || !prep) return { answers: prep?.plan || [], corrections: [], source: "plan" };

  const { context, page } = entry;
  try {
    const { fields } = await page.evaluate(SCRAPE);
    const byRef = new Map(fields.map((f) => [f.ref, f]));
    const answers = [];
    const corrections = [];

    for (const f of fields) {
      const label = f.label || f.name;
      if (!label) continue;
      let value = f.currentValue;
      if (f.type === "checkbox" || f.type === "radio") {
        if (value !== "checked") continue;
        value = "Yes";
      }
      if (!value) continue;
      answers.push({ label, value });

      const planned = prep.plan.find((p) => p.ref === f.ref);
      const before = planned ? String(planned.value) : "";
      if (String(value).trim() !== before.trim()) {
        corrections.push({ label, before, after: String(value).slice(0, 300) });
      }
    }
    // A field you cleared is a correction, but only count it when the value is
    // actually readable. Custom dropdowns hide their selection in markup we
    // cannot always parse, and reporting those as "cleared" would be wrong.
    const READABLE = new Set(["text", "textarea", "tel", "email", "url", "number"]);
    for (const planned of prep.plan) {
      const live = byRef.get(planned.ref);
      if (!live || live.isCombobox || live.tag === "select") continue;
      if (!READABLE.has(live.type)) continue;
      if (!live.currentValue && String(planned.value).trim()) {
        corrections.push({ label: planned.label || planned.name, before: String(planned.value), after: "" });
      }
    }
    note(`captured ${answers.length} final answers, ${corrections.length} correction(s) from ${prep.company}`);
    return { answers, corrections, source: "live page" };
  } catch (e) {
    note(`could not read back ${prep.company}: ${e.message}`, "warn");
    return { answers: prep.plan, corrections: [], source: "plan (read-back failed)" };
  } finally {
    openPages.delete(preparedId);
    await context.close().catch(() => {});
  }
}
