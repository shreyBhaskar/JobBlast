const STOPWORDS = new Set(
  `a an and are as at be but by for from has have if in into is it its of on or our so
   that the their there these they this to was we will with you your not can more than
   who what when where how all any each other some such only own same both about across
   after also am been before being below between during few further he her here hers him
   his i me my no nor once out over she should just do does did doing don had having them
   then through under until up very were which while whom why won would yours able years
   experience work team role job company us new including work working strong plus etc
   apply candidates candidate position looking help build make within must may per day`
    .split(/\s+/)
    .filter(Boolean)
);

export function tokenize(text) {
  return (text || "")
    .toLowerCase()
    .replace(/<[^>]+>/g, " ")
    .split(/[^a-z0-9+#.]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

export function topKeywords(text, n = 20) {
  const counts = new Map();
  for (const t of tokenize(text)) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([w]) => w);
}

// Seniority is a ladder, not a keyword match: a mid-level engineer applying to a
// Staff role is filtered out by the recruiter, so distance from your level must
// cost points rather than merely failing to earn them.
export const SENIORITY_LEVELS = [
  { value: "intern", label: "Intern / co-op", rank: 0 },
  { value: "entry", label: "Entry level / new grad", rank: 1 },
  { value: "mid", label: "Mid-level (no title prefix, SDE II, ~2-5 yrs)", rank: 2 },
  { value: "senior", label: "Senior", rank: 3 },
  { value: "staff", label: "Staff / Principal / Lead", rank: 4 },
  { value: "director", label: "Director / VP / Head of", rank: 5 }
];

const TITLE_PATTERNS = [
  { rank: 5, label: "director-level", re: /\b(director|vp|vice president|head of|chief|c[teo]o)\b/i },
  { rank: 4, label: "staff\/principal", re: /\b(staff|principal|prin|distinguished|fellow|architect|tech lead|team lead)\b/i },
  { rank: 3, label: "senior", re: /\b(senior|sr\.?|snr)\b/i },
  { rank: 0, label: "intern", re: /\b(intern|internship|co-?op)\b/i },
  { rank: 1, label: "entry-level", re: /\b(new ?grad|graduate program|entry[- ]level|junior|jr\.?|associate|apprentice|early career)\b/i }
];

// Rank of the role itself; untitled roles ("Software Engineer") are mid-level.
export function levelOfTitle(title) {
  for (const p of TITLE_PATTERNS) {
    if (p.re.test(title || "")) return { rank: p.rank, label: p.label };
  }
  return { rank: 2, label: "mid-level" };
}

function profileRank(profile) {
  const explicit = SENIORITY_LEVELS.find((l) => l.value === profile.seniorityLevel);
  if (explicit) return explicit.rank;
  return levelOfTitle(profile.targetRoles.join(" ")).rank; // fall back to target-role wording
}

export function normalizeKey(company, title) {
  const clean = (s) =>
    (s || "")
      .toLowerCase()
      .replace(/\(.*?\)/g, "")
      .replace(/[^a-z0-9 ]/g, "")
      .replace(/\b(inc|llc|ltd|corp|co)\b/g, "")
      .trim()
      .replace(/\s+/g, " ");
  return `${clean(company)}::${clean(title)}`;
}

// Score a listing 0-100 against the user profile, with human-readable reasons.
export function scoreListing(listing, profile) {
  const reasons = [];
  let score = 0;

  const titleTokens = new Set(tokenize(listing.title));
  const roleTokens = new Set(profile.targetRoles.flatMap((r) => tokenize(r)));
  const titleHits = [...titleTokens].filter((t) => roleTokens.has(t));
  if (roleTokens.size > 0) {
    const titleScore = Math.min(1, titleHits.length / Math.max(2, roleTokens.size / profile.targetRoles.length || 2));
    score += titleScore * 45;
    if (titleHits.length) reasons.push(`Title matches: ${titleHits.slice(0, 4).join(", ")}`);
  } else {
    score += 20; // no target roles set — neutral baseline
  }

  const resumeKw = new Set(topKeywords(profile.masterResume, 40));
  const jdKw = topKeywords(listing.description, 40);
  const kwHits = jdKw.filter((k) => resumeKw.has(k));
  if (resumeKw.size > 0 && jdKw.length > 0) {
    score += Math.min(1, kwHits.length / 10) * 35;
    if (kwHits.length) reasons.push(`Skills overlap: ${kwHits.slice(0, 6).join(", ")}`);
  }

  const you = profileRank(profile);
  const job = levelOfTitle(listing.title);
  const gap = job.rank - you;
  if (gap === 0) {
    score += 12;
    reasons.push(`Seniority match (${job.label})`);
  } else if (gap === 1) {
    score -= 12;
    reasons.push(`A level above you (${job.label}) — a stretch`);
  } else if (gap >= 2) {
    score -= 45;
    reasons.push(`Too senior (${job.label})`);
  } else if (gap === -1) {
    score -= 8;
    reasons.push(`A level below you (${job.label})`);
  } else {
    score -= 30;
    reasons.push(`Too junior (${job.label})`);
  }

  if (profile.targetLocations.length) {
    const loc = (listing.location || "").toLowerCase();
    const hit = profile.targetLocations.find(
      (l) => loc.includes(l.toLowerCase()) || l.toLowerCase() === "remote" && /remote|anywhere/.test(loc)
    );
    if (hit) {
      score += 10;
      reasons.push(`Location: ${hit}`);
    }
  } else {
    score += 5;
  }

  if (profile.salaryFloor > 0 && listing.salaryMax && listing.salaryMax < profile.salaryFloor) {
    score -= 25;
    reasons.push(`Below salary floor ($${listing.salaryMax.toLocaleString()} max)`);
  }

  return { score: Math.max(0, Math.round(score)), reasons };
}

export function isExcluded(listing, profile) {
  const company = (listing.company || "").toLowerCase();
  return profile.excludedCompanies.some((c) => company.includes(c.toLowerCase()));
}
