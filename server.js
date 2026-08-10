import express from "express";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { loadEnv, hasApiKey } from "./lib/env.js";

loadEnv(); // must run before anything constructs an Anthropic client

import { getDB, saveDB, questionKey } from "./lib/db.js";
import { fetchAllSources, mockListings } from "./lib/sources.js";
import { scoreListing, isExcluded, normalizeKey } from "./lib/scoring.js";
import { tailor, tailorFallback, costOf } from "./lib/ai.js";
import { compileResume } from "./lib/latex.js";
import * as auto from "./lib/orchestrator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;

// ---------- Profile ----------

app.get("/api/profile", (req, res) => {
  res.json(getDB().profile);
});

app.put("/api/profile", (req, res) => {
  const db = getDB();
  db.profile = { ...db.profile, ...req.body };
  saveDB();
  res.json(db.profile);
});

// ---------- Job aggregation ----------

function ingestListings(db, incoming) {
  const existingIds = new Set(db.jobListings.map((j) => j.id));
  const existingKeys = new Set(db.jobListings.map((j) => normalizeKey(j.company, j.title)));
  const appliedKeys = new Set(
    db.applications.map((a) => {
      const job = db.jobListings.find((j) => j.id === a.jobListingId);
      return job ? normalizeKey(job.company, job.title) : null;
    })
  );

  let added = 0;
  let duplicates = 0;
  let known = 0;
  for (const listing of incoming) {
    if (existingIds.has(listing.id)) {
      known++;
      continue;
    }
    const key = normalizeKey(listing.company, listing.title);
    if (existingKeys.has(key) || appliedKeys.has(key)) {
      duplicates++;
      continue;
    }
    listing.fetchedAt = new Date().toISOString();
    db.jobListings.push(listing);
    existingIds.add(listing.id);
    existingKeys.add(key);
    added++;
  }
  return { added, duplicates, known };
}

app.post("/api/jobs/fetch", async (req, res) => {
  const db = getDB();
  try {
    const { listings, errors } = await fetchAllSources(db.profile.sources);
    const { added, duplicates, known } = ingestListings(db, listings);
    db.lastFetch = new Date().toISOString();
    saveDB();
    res.json({ fetched: listings.length, added, duplicates, known, errors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/jobs/seed", (req, res) => {
  const db = getDB();
  const { added, duplicates } = ingestListings(db, mockListings());
  saveDB();
  res.json({ added, duplicates });
});

// Ranked review queue: scored, minus skipped/applied/excluded.
app.get("/api/queue", (req, res) => {
  const db = getDB();
  const skipped = new Set(db.skips);
  const applied = new Set(db.applications.map((a) => a.jobListingId));
  const queue = db.jobListings
    .filter((j) => !skipped.has(j.id) && !applied.has(j.id) && !isExcluded(j, db.profile))
    .map((j) => {
      const { score, reasons } = scoreListing(j, db.profile);
      return { ...j, relevanceScore: score, reasons };
    })
    .sort((a, b) => b.relevanceScore - a.relevanceScore);
  res.json(queue);
});

app.post("/api/jobs/:id/skip", (req, res) => {
  const db = getDB();
  if (!db.skips.includes(req.params.id)) db.skips.push(req.params.id);
  saveDB();
  res.json({ ok: true });
});

// ---------- AI tailoring ----------

app.post("/api/tailor/:jobId", async (req, res) => {
  const db = getDB();
  const listing = db.jobListings.find((j) => j.id === req.params.jobId);
  if (!listing) return res.status(404).json({ error: "Job not found" });
  if (!db.profile.masterResume?.trim()) {
    return res.status(400).json({ error: "Add your master resume in Profile first." });
  }
  const tone = req.body?.tone || db.profile.defaultTone || "professional";
  const cached = db.tailorings[listing.id];
  if (cached && cached.tone === tone && !req.body?.force) {
    return res.json(cached);
  }
  let result;
  try {
    result = hasApiKey()
      ? await tailor({ profile: db.profile, listing, tone })
      : tailorFallback({ profile: db.profile, listing, tone });
  } catch (err) {
    result = tailorFallback({ profile: db.profile, listing, tone });
    result.engine += ` (AI failed: ${err.message})`;
  }
  for (const u of result.usages || []) {
    db.costLog.push({ at: new Date().toISOString(), model: u.model, label: `tailor:${listing.company}`, usd: costOf(u.model, u.usage) });
  }
  for (const p of result.suggested_projects || []) {
    if (!db.projectsToBuild.some((x) => x.name === p.name)) {
      db.projectsToBuild.push({
        ...p,
        id: `proj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        forJob: `${listing.title} @ ${listing.company}`,
        createdAt: new Date().toISOString(),
        built: false
      });
    }
  }
  const record = { ...result, tone, jobListingId: listing.id, createdAt: new Date().toISOString() };
  db.tailorings[listing.id] = record;
  saveDB();
  res.json(record);
});

// ---------- Autonomous apply ----------

app.get("/api/auto/status", (req, res) => res.json({ ...auto.status(), hasApiKey: hasApiKey() }));

app.post("/api/auto/start", async (req, res) => {
  if (!hasApiKey()) {
    return res.status(400).json({ error: "No API key. Paste it into jobblast/.env and restart the server." });
  }
  res.json(await auto.start());
});

app.post("/api/auto/stop", (req, res) => res.json(auto.stop()));

app.put("/api/auto/settings", (req, res) => {
  const db = getDB();
  db.autoApply = { ...db.autoApply, ...req.body };
  saveDB();
  res.json(db.autoApply);
});

// ---------- Prepared applications (review + submit) ----------

app.get("/api/prepared", (req, res) => {
  const db = getDB();
  res.json(db.prepared.map(({ plan, ...rest }) => ({ ...rest, fieldCount: plan.length })));
});

app.get("/api/prepared/:id", (req, res) => {
  const p = getDB().prepared.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: "Not found" });
  res.json(p);
});

app.post("/api/prepared/:id/open", async (req, res) => {
  try {
    res.json(await auto.openForSubmit(req.params.id));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Called after you actually submit: logs the application and teaches the answer
// bank from anything you corrected.
app.post("/api/prepared/:id/submitted", async (req, res) => {
  const db = getDB();
  const prep = db.prepared.find((x) => x.id === req.params.id);
  if (!prep) return res.status(404).json({ error: "Not found" });

  // Read the page back so the answer bank learns YOUR edits, not the model's guesses.
  const { answers, corrections, source } = await auto.captureFinalAnswers(prep.id);
  for (const item of answers) {
    const k = questionKey(item.label || item.name);
    if (k && item.value && String(item.value).length < 400) db.answerBank[k] = item.value;
  }
  prep.corrections = corrections;

  const now = new Date();
  const tailoring = db.tailorings[prep.jobListingId];
  db.applications.push({
    id: `app-${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
    jobListingId: prep.jobListingId,
    company: prep.company,
    title: prep.title,
    url: prep.url,
    status: "applied",
    resumeVersion: prep.resumePath ? path.basename(prep.resumePath) : "master",
    coverLetterVersion: tailoring?.tone || null,
    appliedAt: now.toISOString(),
    lastUpdated: now.toISOString(),
    notes: "",
    answers, // audit trail of what was actually submitted
    followUpDate: new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString()
  });
  prep.status = "submitted";
  saveDB();
  res.json({ ok: true, learned: answers.length, corrections: corrections.length, source });
});

app.post("/api/prepared/:id/dismiss", (req, res) => {
  const db = getDB();
  db.prepared = db.prepared.filter((x) => x.id !== req.params.id);
  saveDB();
  res.json({ ok: true });
});

app.get("/api/screenshot/:file", (req, res) => {
  const safe = path.basename(req.params.file);
  const file = path.join(__dirname, "data", "screenshots", safe);
  if (!fs.existsSync(file)) return res.sendStatus(404);
  res.sendFile(file);
});

// ---------- Projects to build ----------

app.get("/api/projects", (req, res) => res.json(getDB().projectsToBuild));

app.patch("/api/projects/:id", (req, res) => {
  const db = getDB();
  const p = db.projectsToBuild.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: "Not found" });
  Object.assign(p, req.body);
  saveDB();
  res.json(p);
});

app.delete("/api/projects/:id", (req, res) => {
  const db = getDB();
  db.projectsToBuild = db.projectsToBuild.filter((x) => x.id !== req.params.id);
  saveDB();
  res.json({ ok: true });
});

// ---------- Answer bank ----------

app.get("/api/answers", (req, res) => res.json(getDB().answerBank));

app.put("/api/answers", (req, res) => {
  const db = getDB();
  db.answerBank = { ...db.answerBank, ...req.body };
  saveDB();
  res.json(db.answerBank);
});

// ---------- Spend ----------

app.get("/api/costs", (req, res) => {
  const db = getDB();
  const today = new Date().toISOString().slice(0, 10);
  const byDay = {};
  const byModel = {};
  for (const c of db.costLog) {
    const d = c.at.slice(0, 10);
    byDay[d] = (byDay[d] || 0) + c.usd;
    byModel[c.model] = (byModel[c.model] || 0) + c.usd;
  }
  res.json({ today: byDay[today] || 0, total: db.costLog.reduce((s, c) => s + c.usd, 0), byDay, byModel, calls: db.costLog.length });
});

app.put("/api/tailor/:jobId", (req, res) => {
  const db = getDB();
  const existing = db.tailorings[req.params.jobId];
  if (!existing) return res.status(404).json({ error: "No tailoring to edit" });
  db.tailorings[req.params.jobId] = { ...existing, ...req.body, editedAt: new Date().toISOString() };
  saveDB();
  res.json(db.tailorings[req.params.jobId]);
});

// ---------- Applications ----------

const STATUSES = ["queued", "approved", "applied", "responded", "interview", "rejected", "offer"];

app.post("/api/applications", (req, res) => {
  const db = getDB();
  const { jobListingId } = req.body;
  const listing = db.jobListings.find((j) => j.id === jobListingId);
  if (!listing) return res.status(404).json({ error: "Job not found" });
  if (db.applications.some((a) => a.jobListingId === jobListingId)) {
    return res.status(409).json({ error: "Already applied to this job" });
  }
  const tailoring = db.tailorings[jobListingId] || null;
  const now = new Date();
  const application = {
    id: `app-${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
    jobListingId,
    company: listing.company,
    title: listing.title,
    url: listing.url,
    status: "applied",
    resumeVersion: tailoring ? `tailored ${tailoring.createdAt}` : "master",
    coverLetterVersion: tailoring ? tailoring.tone : null,
    appliedAt: now.toISOString(),
    lastUpdated: now.toISOString(),
    notes: "",
    followUpDate: new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString()
  };
  db.applications.push(application);
  saveDB();
  res.json(application);
});

app.get("/api/applications", (req, res) => {
  const db = getDB();
  res.json([...db.applications].sort((a, b) => b.appliedAt.localeCompare(a.appliedAt)));
});

app.patch("/api/applications/:id", (req, res) => {
  const db = getDB();
  const application = db.applications.find((a) => a.id === req.params.id);
  if (!application) return res.status(404).json({ error: "Not found" });
  const { status, notes, followUpDate } = req.body;
  if (status) {
    if (!STATUSES.includes(status)) return res.status(400).json({ error: "Invalid status" });
    application.status = status;
  }
  if (notes !== undefined) application.notes = notes;
  if (followUpDate !== undefined) application.followUpDate = followUpDate;
  application.lastUpdated = new Date().toISOString();
  saveDB();
  res.json(application);
});

// ---------- Dashboard stats ----------

app.get("/api/stats", (req, res) => {
  const db = getDB();
  const today = new Date().toISOString().slice(0, 10);
  const todayCount = db.applications.filter((a) => a.appliedAt.slice(0, 10) === today).length;

  const byDay = {};
  for (const a of db.applications) {
    const day = a.appliedAt.slice(0, 10);
    byDay[day] = (byDay[day] || 0) + 1;
  }

  // Streak: consecutive days (ending today or yesterday) with >=1 application.
  let streak = 0;
  const cursor = new Date();
  if (!byDay[cursor.toISOString().slice(0, 10)]) cursor.setDate(cursor.getDate() - 1);
  while (byDay[cursor.toISOString().slice(0, 10)]) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }

  const funnel = {};
  for (const s of STATUSES) funnel[s] = 0;
  for (const a of db.applications) funnel[a.status]++;

  const now = Date.now();
  const needsFollowUp = db.applications.filter(
    (a) => a.status === "applied" && a.followUpDate && new Date(a.followUpDate).getTime() <= now
  );

  const skipped = new Set(db.skips);
  const applied = new Set(db.applications.map((a) => a.jobListingId));
  const queueSize = db.jobListings.filter(
    (j) => !skipped.has(j.id) && !applied.has(j.id) && !isExcluded(j, db.profile)
  ).length;

  res.json({
    todayCount,
    dailyGoal: db.profile.dailyGoal || 50,
    streak,
    total: db.applications.length,
    funnel,
    byDay,
    needsFollowUp,
    queueSize,
    lastFetch: db.lastFetch
  });
});

// ---------- Autofill (bookmarklet on employer sites) ----------

// The bookmarklet runs on the employer's application page and fetches this
// endpoint cross-origin, so it needs CORS (and Chrome's private-network preflight).
function allowCrossOrigin(req, res, next) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
}

app.options("/api/autofill", allowCrossOrigin);
app.get("/api/autofill", allowCrossOrigin, (req, res) => {
  const db = getDB();
  const p = db.profile;
  const pageUrl = req.query.url || "";

  // Best cover letter for this page: match the page's host+path against a known
  // listing URL; otherwise fall back to the most recently generated one.
  let tailoring = null;
  let matchedJob = null;
  const clean = (u) => String(u).replace(/^https?:\/\/(www\.)?/, "").replace(/[?#].*$/, "").replace(/\/$/, "");
  if (pageUrl) {
    matchedJob = db.jobListings.find((j) => j.url && (clean(pageUrl).startsWith(clean(j.url)) || clean(j.url).startsWith(clean(pageUrl))));
    if (matchedJob) tailoring = db.tailorings[matchedJob.id] || null;
  }
  if (!tailoring) {
    tailoring = Object.values(db.tailorings).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))[0] || null;
  }

  const [firstName, ...rest] = (p.name || "").trim().split(/\s+/);
  res.json({
    firstName: firstName || "",
    lastName: rest.join(" "),
    fullName: p.name || "",
    email: p.email || "",
    phone: p.phone || "",
    linkedin: p.linkedin || "",
    github: p.github || "",
    website: p.website || "",
    location: p.location || "",
    coverLetter: tailoring?.cover_letter || "",
    coverLetterFor: matchedJob ? `${matchedJob.title} @ ${matchedJob.company}` : (tailoring ? "most recent tailoring" : null)
  });
});

// ---------- Tailored document downloads ----------

app.get("/api/download/:jobId/cover_letter.txt", (req, res) => {
  const t = getDB().tailorings[req.params.jobId];
  if (!t) return res.status(404).send("No tailoring for this job yet");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", "attachment; filename=cover_letter.txt");
  res.send(t.cover_letter || "");
});

app.get("/api/download/:jobId/resume.tex", (req, res) => {
  const t = getDB().tailorings[req.params.jobId];
  if (!t?.latex_resume) return res.status(404).send("No tailored LaTeX resume for this job (add a LaTeX skeleton in Profile and re-tailor with an API key set)");
  res.setHeader("Content-Type", "application/x-tex");
  res.setHeader("Content-Disposition", "attachment; filename=resume.tex");
  res.send(t.latex_resume);
});

app.get("/api/download/:jobId/resume.pdf", async (req, res) => {
  const db = getDB();
  const t = db.tailorings[req.params.jobId];
  if (!t?.latex_resume) return res.status(404).send("No tailored LaTeX resume for this job yet");
  const job = db.jobListings.find((j) => j.id === req.params.jobId);
  const built = await compileResume({
    latex: t.latex_resume,
    name: db.profile.name,
    company: job?.company,
    role: job?.title
  });
  if (!built.ok) {
    return res.status(500).send(`LaTeX compile failed: ${built.error}\nDownload the .tex and fix it locally.`);
  }
  res.download(built.path, built.fileName);
});

// ---------- CSV export ----------

app.get("/api/export.csv", (req, res) => {
  const db = getDB();
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const header = "Company,Title,URL,Status,Applied,Last Updated,Follow-up,Resume Version,Cover Letter,Notes";
  const rows = db.applications.map((a) =>
    [a.company, a.title, a.url, a.status, a.appliedAt, a.lastUpdated, a.followUpDate, a.resumeVersion, a.coverLetterVersion, a.notes]
      .map(esc)
      .join(",")
  );
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", "attachment; filename=jobblast-applications.csv");
  res.send([header, ...rows].join("\n"));
});

app.listen(PORT, () => {
  console.log(`JobBlast running at http://localhost:${PORT}`);
});
