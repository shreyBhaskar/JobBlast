import Anthropic from "@anthropic-ai/sdk";
import { topKeywords, tokenize } from "./scoring.js";
import { patchResume } from "./latex-patch.js";

// Model tiering: mechanical mapping is cheap work, writing is not.
const MODELS = {
  writing: process.env.JOBBLAST_MODEL_WRITING || "claude-sonnet-5",
  essay: process.env.JOBBLAST_MODEL_ESSAY || "claude-opus-5",
  mapping: process.env.JOBBLAST_MODEL_MAPPING || "claude-haiku-4-5"
};

// $ per million tokens: [input, output]. Cache writes 1.25x in, reads 0.1x in.
const PRICING = {
  "claude-opus-5": [5, 25],
  "claude-sonnet-5": [3, 15],
  "claude-haiku-4-5": [1, 5]
};

export function costOf(model, usage) {
  const [inRate, outRate] = PRICING[model] || PRICING["claude-sonnet-5"];
  const fresh = (usage?.input_tokens || 0) * inRate;
  const write = (usage?.cache_creation_input_tokens || 0) * inRate * 1.25;
  const read = (usage?.cache_read_input_tokens || 0) * inRate * 0.1;
  const out = (usage?.output_tokens || 0) * outRate;
  return (fresh + write + read + out) / 1_000_000;
}

// Phrases that make writing read as machine-generated. Any hit triggers one
// regeneration with the offenders named; a second hit is cleaned mechanically.
const AI_TELLS = [
  "delve", "leverage", "seamless", "robust solution", "cutting-edge", "state-of-the-art",
  "passionate about", "deeply passionate", "excited to contribute", "thrilled at the opportunity",
  "i am confident that my", "align with your", "aligns perfectly", "in today's fast-paced",
  "ever-evolving", "testament to", "spearheaded", "synergy", "holistic", "meticulous",
  "i would be a great fit", "resonates with me", "drawn to your mission", "at the forefront",
  "wealth of experience", "proven track record of success", "as a seasoned"
];

const STYLE_RULES = `WRITING STYLE - these are hard requirements:
- Never use em dashes or en dashes. Use commas, periods, or parentheses instead.
- Never use these phrases or anything close to them: ${AI_TELLS.join(", ")}.
- No corporate filler, no throat-clearing openers, no summarizing what you just said.
- Write in plain, direct sentences the way a working engineer talks. Short sentences are fine.
- Be concrete. Name the actual system, number, or tool instead of describing impact abstractly.
- Do not flatter the company or gush about its mission. State what you did and why it maps to their problem.
- Match the candidate's own voice from the writing sample and their resume bullets.`;

function stripTells(text) {
  if (!text) return text;
  return String(text)
    .replace(/—/g, ", ")   // em dash
    .replace(/–/g, "-")    // en dash
    .replace(/\s+,/g, ",")
    .replace(/,\s*,/g, ",");
}

function findTells(text) {
  const lower = String(text || "").toLowerCase();
  const hits = AI_TELLS.filter((p) => lower.includes(p));
  if (/[—–]/.test(text || "")) hits.push("em dash or en dash");
  return hits;
}

// Everything stable across jobs goes in a cached system block, so each new job
// only pays for its own JD tokens.
function cachedContext(profile) {
  return [
    {
      type: "text",
      text:
        "You are tailoring job application materials for a specific candidate inside JobBlast. " +
        "You rewrite and reorder the candidate's real experience to match a target job. " +
        "You must never invent employers, job titles, dates, degrees, or metrics.\n\n" +
        STYLE_RULES
    },
    {
      type: "text",
      text:
        `CANDIDATE MASTER RESUME:\n${profile.masterResume}\n\n` +
        (profile.latexSkeleton ? `CANDIDATE LATEX RESUME SOURCE:\n${profile.latexSkeleton}\n\n` : "") +
        (profile.writingSample ? `CANDIDATE WRITING SAMPLE (match this voice):\n${profile.writingSample}\n\n` : "") +
        `CANDIDATE FACTS: ${JSON.stringify(profile.applicationAnswers || {})}`,
      cache_control: { type: "ephemeral" }
    }
  ];
}

function tailorSchema(withLatex) {
  const properties = {
    summary: {
      type: "string",
      description: "Rewritten 2-3 sentence professional summary aimed at this job. Same facts as the candidate's real summary."
    },
    experience: {
      type: "array",
      description: "One entry per employer, in the SAME ORDER as the resume (most recent first). Same employers, titles, dates, and metrics; only the wording changes to match the job description.",
      items: {
        type: "object",
        properties: {
          company: { type: "string" },
          bullets: { type: "array", items: { type: "string" }, description: "Reworded bullets for this employer, seeded with JD keywords where they honestly apply" }
        },
        required: ["company", "bullets"],
        additionalProperties: false
      }
    },
    resume_bullets: {
      type: "array",
      items: { type: "string" },
      description: "The same experience bullets flattened into one list, for on-screen preview."
    },
    cover_letter: {
      type: "string",
      description: "150-250 word cover letter for this exact role, in the candidate's voice. No em dashes."
    },
    suggested_projects: {
      type: "array",
      description: "1-2 projects tailored to this job description that strengthen the application. These go on the resume and the candidate will build them.",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          stack: { type: "string", description: "Comma separated technologies, drawn from the job description" },
          bullets: { type: "array", items: { type: "string" }, description: "2-3 resume bullets describing the project" },
          build_notes: { type: "string", description: "Concrete steps to actually build this, so the candidate can ship it in a weekend" }
        },
        required: ["name", "stack", "bullets", "build_notes"],
        additionalProperties: false
      }
    },
    matched_keywords: { type: "array", items: { type: "string" }, description: "ATS keywords from the JD now covered by the resume" },
    fit_summary: { type: "string", description: "1-2 sentences on the fit, for the candidate's own review" }
  };
  return { type: "json_schema", schema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false } };
}

export async function tailor({ profile, listing, tone }) {
  const client = new Anthropic();
  const withLatex = Boolean(profile.latexSkeleton?.trim());
  const usages = [];

  const ask = async (extraInstruction) => {
    const res = await client.messages.create({
      model: MODELS.writing,
      max_tokens: 8000,
      system: cachedContext(profile),
      output_config: { format: tailorSchema(withLatex) },
      messages: [
        {
          role: "user",
          content:
            `TARGET JOB\nTitle: ${listing.title}\nCompany: ${listing.company}\nLocation: ${listing.location}\n\n` +
            `JOB DESCRIPTION:\n${String(listing.description).slice(0, 12000)}\n\n` +
            `COVER LETTER TONE: ${tone}\n\n` +
            `Rewrite the summary and the experience bullets toward this job, propose 1-2 projects that would ` +
            `make this application stronger for this specific role, and write the cover letter. ` +
            `Do not output LaTeX; return plain text and it will be placed into the template.` +
            (extraInstruction ? `\n\n${extraInstruction}` : "")
        }
      ]
    });
    usages.push({ model: MODELS.writing, usage: res.usage });
    if (res.stop_reason === "refusal") throw new Error("Model declined this request");
    return JSON.parse(res.content.find((b) => b.type === "text")?.text || "{}");
  };

  let out = await ask();
  const tells = [...findTells(out.cover_letter), ...findTells((out.resume_bullets || []).join(" "))];
  if (tells.length) {
    out = await ask(`Your previous draft used these banned patterns: ${tells.join(", ")}. Rewrite without them.`);
  }

  out.cover_letter = stripTells(out.cover_letter);
  out.summary = stripTells(out.summary);
  out.resume_bullets = (out.resume_bullets || []).map(stripTells);
  out.experience = (out.experience || []).map((e) => ({ ...e, bullets: (e.bullets || []).map(stripTells) }));
  out.suggested_projects = (out.suggested_projects || []).map((p) => ({
    ...p, bullets: (p.bullets || []).map(stripTells), build_notes: stripTells(p.build_notes)
  }));

  // Splice the tailored text into the user's own .tex rather than regenerating it.
  if (withLatex) {
    const patched = patchResume(profile.latexSkeleton, {
      summary: out.summary,
      experience: out.experience,
      projects: out.suggested_projects
    });
    out.latex_resume = patched.latex;
    out.latex_warnings = patched.warnings;
  }

  out.engine = MODELS.writing;
  out.usages = usages;
  return out;
}

// Free-text application questions ("why do you want to work here") get the
// strongest model, because a generic answer is worse than a short one.
export async function answerEssay({ profile, listing, question, maxWords = 150 }) {
  const client = new Anthropic();
  const res = await client.messages.create({
    model: MODELS.essay,
    max_tokens: 2048,
    system: cachedContext(profile),
    messages: [
      {
        role: "user",
        content:
          `JOB: ${listing.title} at ${listing.company}\n\n` +
          `JOB DESCRIPTION (excerpt):\n${String(listing.description).slice(0, 6000)}\n\n` +
          `APPLICATION QUESTION:\n"${question}"\n\n` +
          `Answer it in the candidate's voice, under ${maxWords} words. Reference something specific from ` +
          `this job description and something specific the candidate has actually built. ` +
          `Plain and direct. If the question is trivial (like "how did you hear about us"), answer in a few words.`
      }
    ]
  });
  const text = stripTells(res.content.find((b) => b.type === "text")?.text || "");
  return { text, model: MODELS.essay, usage: res.usage };
}

// Maps a scraped form onto the candidate's stored answers. Cheapest model,
// because this is matching, not writing.
export async function mapFormFields({ profile, listing, fields, knownAnswers }) {
  const client = new Anthropic();
  const res = await client.messages.create({
    model: MODELS.mapping,
    max_tokens: 8000,
    system: [
      {
        type: "text",
        text:
          "You map a candidate's stored answers onto the fields of a job application form. " +
          "Rules: only use values supported by the candidate facts or resume. " +
          "Never guess work authorization, sponsorship, veteran, disability, or demographic answers beyond the stored facts. " +
          "For select/radio fields you must return one of the provided option values verbatim. " +
          "Skip hidden or honeypot fields. Never use em dashes.\n\n" +
          "Required fields matter: a required field left blank blocks submission. For a required field, " +
          "work harder to derive an answer from the stored facts before giving up. Specifically:\n" +
          "- 'Have you worked here / applied here before', 'are you related to an employee', 'do you have a " +
          "non-compete', 'conflicts of interest': answer No unless a stored fact says otherwise.\n" +
          "- Policy acknowledgements, terms, and consent checkboxes the candidate must accept to apply: accept them.\n" +
          "- Office or work location preference: choose the option closest to the candidate's target locations, " +
          "or the job's own location.\n" +
          "- Referral or 'who referred you': leave empty unless a stored fact names someone.\n" +
          "Only return null when the field genuinely needs a human decision, and then set needs_review true. " +
          "Set needs_review true on anything legal, demographic, or compensation related even when you fill it."
      },
      {
        type: "text",
        text: `CANDIDATE FACTS:\n${JSON.stringify(profile.applicationAnswers, null, 1)}\n\nCONTACT:\n${JSON.stringify({
          name: profile.name, email: profile.email, phone: profile.phone,
          location: profile.location, linkedin: profile.linkedin,
          github: profile.github, website: profile.website
        }, null, 1)}\n\nRESUME:\n${profile.masterResume}`,
        cache_control: { type: "ephemeral" }
      }
    ],
    output_config: {
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: {
            fills: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  ref: { type: "string", description: "The field ref given in the input" },
                  value: { type: ["string", "null"], description: "Exact value to enter, or an exact option value for selects. Null if unknown." },
                  confidence: { type: "string", enum: ["high", "medium", "low"] },
                  needs_review: { type: "boolean" },
                  is_essay: { type: "boolean", description: "True if this is a free-text question needing a written answer rather than a stored fact" },
                  note: { type: "string" }
                },
                required: ["ref", "value", "confidence", "needs_review", "is_essay", "note"],
                additionalProperties: false
              }
            }
          },
          required: ["fills"],
          additionalProperties: false
        }
      }
    },
    messages: [
      {
        role: "user",
        content:
          `APPLYING TO: ${listing.title} at ${listing.company}\n\n` +
          (Object.keys(knownAnswers || {}).length
            ? `PREVIOUSLY APPROVED ANSWERS (reuse verbatim when the question matches):\n${JSON.stringify(knownAnswers, null, 1)}\n\n`
            : "") +
          `FORM FIELDS:\n${JSON.stringify(fields, null, 1)}\n\n` +
          `Return a fill for every field.`
      }
    ]
  });
  const text = res.content.find((b) => b.type === "text")?.text || '{"fills":[]}';
  return { fills: JSON.parse(text).fills || [], model: MODELS.mapping, usage: res.usage };
}

// Deterministic fallback when no API key is configured.
export function tailorFallback({ profile, listing, tone }) {
  const jdKeywords = new Set(topKeywords(listing.description, 40));
  const lines = profile.masterResume.split(/\n+/).map((l) => l.replace(/^[-•*]\s*/, "").trim()).filter((l) => l.length > 30);
  const ranked = lines
    .map((line) => ({ line, hits: new Set(tokenize(line).filter((t) => jdKeywords.has(t))).size }))
    .sort((a, b) => b.hits - a.hits);
  const bullets = ranked.slice(0, 10).map((r) => r.line);
  const matched = [...new Set(ranked.flatMap((r) => tokenize(r.line).filter((t) => jdKeywords.has(t))))].slice(0, 12);
  return {
    resume_bullets: bullets,
    cover_letter:
      `Dear ${listing.company} Hiring Team,\n\nI am applying for the ${listing.title} role. ` +
      (matched.length ? `My background covers ${matched.slice(0, 5).join(", ")}.` : "") +
      `\n\n${bullets[0] || ""}\n\nBest regards,\n${profile.name || ""}`,
    suggested_projects: [],
    matched_keywords: matched,
    fit_summary: "Offline keyword match. Set ANTHROPIC_API_KEY in .env for real tailoring.",
    engine: "offline template",
    usages: []
  };
}
