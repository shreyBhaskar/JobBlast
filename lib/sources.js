// Job aggregation from official, publicly documented APIs only (per PRD: no scraping).

const UA = { "User-Agent": "JobBlast/0.1 (personal job-search assistant)" };

function stripHtml(html) {
  return (html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<li>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function fetchJSON(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

async function fetchRemoteOK() {
  const data = await fetchJSON("https://remoteok.com/api");
  // First element is a legal notice, not a job.
  return data
    .filter((j) => j && j.id && j.position)
    .map((j) => ({
      id: `remoteok-${j.id}`,
      source: "RemoteOK",
      title: j.position,
      company: j.company || "Unknown",
      location: j.location || "Remote",
      url: j.url || `https://remoteok.com/l/${j.id}`,
      description: stripHtml(j.description),
      postedDate: j.date || null,
      salaryMin: j.salary_min || null,
      salaryMax: j.salary_max || null,
      tags: j.tags || []
    }));
}

async function fetchGreenhouse(board) {
  const data = await fetchJSON(
    `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs?content=true`
  );
  return (data.jobs || []).map((j) => ({
    id: `greenhouse-${board}-${j.id}`,
    source: `Greenhouse (${board})`,
    title: j.title,
    company: data.name || board,
    location: j.location?.name || "",
    url: j.absolute_url,
    description: stripHtml(j.content),
    postedDate: j.updated_at || null,
    salaryMin: null,
    salaryMax: null,
    tags: (j.departments || []).map((d) => d.name)
  }));
}

async function fetchLever(company) {
  const data = await fetchJSON(
    `https://api.lever.co/v0/postings/${encodeURIComponent(company)}?mode=json`
  );
  return (data || []).map((j) => ({
    id: `lever-${company}-${j.id}`,
    source: `Lever (${company})`,
    title: j.text,
    company,
    location: j.categories?.location || "",
    url: j.hostedUrl,
    description: j.descriptionPlain || stripHtml(j.description),
    postedDate: j.createdAt ? new Date(j.createdAt).toISOString() : null,
    salaryMin: j.salaryRange?.min || null,
    salaryMax: j.salaryRange?.max || null,
    tags: [j.categories?.team, j.categories?.commitment].filter(Boolean)
  }));
}

export async function fetchAllSources(sources) {
  const tasks = [];
  const errors = [];

  if (sources.remoteok) {
    tasks.push(fetchRemoteOK().catch((e) => (errors.push(`RemoteOK: ${e.message}`), [])));
  }
  for (const board of sources.greenhouseBoards || []) {
    tasks.push(fetchGreenhouse(board).catch((e) => (errors.push(`Greenhouse "${board}": ${e.message}`), [])));
  }
  for (const company of sources.leverCompanies || []) {
    tasks.push(fetchLever(company).catch((e) => (errors.push(`Lever "${company}": ${e.message}`), [])));
  }

  const results = await Promise.all(tasks);
  return { listings: results.flat(), errors };
}

export function mockListings() {
  const now = new Date().toISOString();
  const mk = (i, title, company, location, salaryMin, salaryMax, description, tags) => ({
    id: `mock-${i}`,
    source: "Sample data",
    title,
    company,
    location,
    url: "https://example.com/jobs/" + i,
    description,
    postedDate: now,
    salaryMin,
    salaryMax,
    tags
  });
  return [
    mk(1, "Senior Software Engineer, Backend", "Acme Cloud", "Remote (US)", 150000, 190000,
      "We're looking for a senior backend engineer with strong experience in Node.js, TypeScript, PostgreSQL, and AWS. You will design APIs, own services end to end, and mentor junior engineers. Experience with Docker, Kubernetes, and CI/CD pipelines is a plus.",
      ["node.js", "typescript", "aws"]),
    mk(2, "Frontend Engineer (React)", "Brightly", "New York, NY", 130000, 160000,
      "Build delightful user interfaces with React, Tailwind CSS, and modern JavaScript. You'll collaborate with designers and product managers, write tests with Jest, and ship weekly. Experience with Next.js and accessibility best practices preferred.",
      ["react", "tailwind", "javascript"]),
    mk(3, "Full Stack Developer", "DataForge", "Remote", 120000, 155000,
      "Join our small team building data pipeline tooling. Stack: Python, FastAPI, React, PostgreSQL. You should be comfortable across the stack, from SQL query optimization to frontend state management. Startup experience a plus.",
      ["python", "react", "postgresql"]),
    mk(4, "Machine Learning Engineer", "Neuronix", "San Francisco, CA", 170000, 220000,
      "Work on production ML systems: model training, evaluation, and deployment. Requires Python, PyTorch, and experience with LLMs or recommendation systems. You'll own the ML lifecycle from data to serving infrastructure.",
      ["python", "pytorch", "ml"]),
    mk(5, "DevOps Engineer", "ShipFast Inc", "Austin, TX", 125000, 150000,
      "Manage our AWS infrastructure with Terraform, improve CI/CD in GitHub Actions, and keep our Kubernetes clusters healthy. On-call rotation with generous comp. Experience with observability tooling (Datadog, Grafana) desired.",
      ["aws", "terraform", "kubernetes"]),
    mk(6, "Product Engineer", "Loopback", "Remote (Global)", 100000, 140000,
      "Generalist role: talk to customers, prototype features, ship them. TypeScript, React, Node.js, and a bias for action. You'll work directly with founders in a team of eight.",
      ["typescript", "react", "node.js"])
  ];
}
