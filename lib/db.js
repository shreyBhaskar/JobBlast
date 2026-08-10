import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
const DB_PATH = path.join(DATA_DIR, "db.json");

const DEFAULTS = {
  profile: {
    name: "",
    email: "",
    phone: "",
    linkedin: "",
    github: "",
    website: "",
    location: "",
    masterResume: "",
    latexSkeleton: "",
    writingSample: "",
    coverLetterTones: ["professional", "enthusiastic", "concise"],
    defaultTone: "professional",
    targetRoles: [],
    seniorityLevel: "mid",
    targetLocations: [],
    salaryFloor: 0,
    excludedCompanies: [],
    dailyGoal: 50,
    // Answers to the disclosure / logistics questions every ATS asks. The AI
    // maps these onto each form's wording; it never invents them.
    applicationAnswers: {
      workAuthorized: "Yes",
      needsSponsorship: "Yes",
      visaStatus: "F-1 STEM OPT",
      veteranStatus: "I am not a protected veteran",
      disabilityStatus: "No, I do not have a disability",
      gender: "Male",
      race: "I do not wish to answer",
      hispanicLatino: "I do not wish to answer",
      salaryExpectation: "$120,000+",
      startDate: "4 weeks from offer",
      willingToRelocate: "Yes",
      howHeard: "Company website",
      currentlyEmployed: "Yes",
      yearsOfExperience: "4",
      requiresVisaNow: "No, I am authorized to work now on STEM OPT",
      // Questions almost every ATS asks that have a safe, factual answer.
      previouslyWorkedHere: "No",
      previouslyAppliedHere: "No",
      relatedToEmployee: "No",
      nonCompete: "No",
      criminalRecord: "No",
      agreeToPolicies: "Yes, I agree",
      acknowledgeTerms: "Yes, I acknowledge",
      referredBy: "",
      preferredPronouns: "He/Him",
      overEighteen: "Yes",
      canPassBackgroundCheck: "Yes",
      remotePreference: "Open to onsite, hybrid, or remote"
    },
    sources: {
      remoteok: true,
      greenhouseBoards: ["stripe", "databricks", "anthropic", "cloudflare", "figma", "gitlab", "airbnb", "robinhood", "duolingo", "dropbox"],
      leverCompanies: ["spotify"]
    }
  },
  autoApply: {
    enabled: false,
    dryRun: true,
    concurrency: 5,
    minScore: 55,
    maxPerCompany: 3,
    maxPerDay: 50,
    maxAgeDays: 21,
    maxSpendPerDay: 3.0, // hard stop on API spend, checked before every application
    headless: false
  },
  jobListings: [],
  applications: [],
  skips: [],
  tailorings: {},
  prepared: [],      // applications filled and waiting for review+submit
  projectsToBuild: [], // every AI-invented project, logged so it can be built for real
  answerBank: {},    // normalized question -> your approved answer
  costLog: [],
  lastFetch: null
};

let db = null;

function load() {
  if (db) return db;
  try {
    const saved = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
    db = { ...structuredClone(DEFAULTS), ...saved };
    db.profile = { ...DEFAULTS.profile, ...db.profile };
    db.profile.sources = { ...DEFAULTS.profile.sources, ...(db.profile.sources || {}) };
    db.profile.applicationAnswers = {
      ...DEFAULTS.profile.applicationAnswers,
      ...(db.profile.applicationAnswers || {})
    };
    db.autoApply = { ...DEFAULTS.autoApply, ...(db.autoApply || {}) };
    for (const key of ["prepared", "projectsToBuild", "costLog"]) {
      if (!Array.isArray(db[key])) db[key] = [];
    }
    if (!db.answerBank || typeof db.answerBank !== "object") db.answerBank = {};
  } catch {
    db = structuredClone(DEFAULTS);
  }
  return db;
}

export function getDB() {
  return load();
}

export function saveDB() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

// Normalizing question text lets the answer bank hit across companies that word
// the same question slightly differently.
export function questionKey(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(please|kindly|the|a|an|your|you|do|does|did|are|is|will|would|of|to|in|for|this|that|our|we|us)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}
