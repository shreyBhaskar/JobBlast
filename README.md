# JobBlast

A high-volume job application assistant. It aggregates listings from official job board APIs, scores them against your resume, writes a tailored resume and cover letter for each one, opens the real application page, and fills it in. **You review and click submit yourself** — nothing is ever submitted automatically.

## What it does

1. **Aggregates** listings from RemoteOK, Greenhouse job boards, and Lever (official public APIs only, no scraping).
2. **Scores** every listing 0–100 against your resume, target roles, locations, and seniority level, with readable reasons.
3. **Tailors** a resume and cover letter per job using the Claude API, splicing the rewritten content into your own LaTeX template and compiling it to PDF.
4. **Fills** the application form in a real browser, including custom dropdowns and disclosure questions, and attaches the tailored PDF.
5. **Learns** from what you actually submit, so repeat questions get answered consistently and for free.
6. **Tracks** every application, its status, follow-up dates, and the exact answers submitted.

## Requirements

- Node.js 20+
- An [Anthropic API key](https://platform.claude.com)
- A LaTeX install with `pdflatex` (optional, for tailored PDF resumes)

## Setup

```bash
npm install
npx playwright install chromium
cp .env.example .env    # then paste your API key into .env
npm start
```

Open http://localhost:3000 and fill in the **Profile** tab: your master resume as plain text, your LaTeX resume source, target roles, seniority level, contact details, and the disclosure answers every application asks for (work authorization, sponsorship, veteran and disability status, salary expectation, start date).

## Using it

**Review Queue** — browse scored jobs, press `t` to tailor, `a` to approve and open, `s` to skip. Download the tailored `.tex`, `.pdf`, or cover letter per job.

**Auto-Apply** — set your gates (concurrency, minimum score, max per company per day, max spend per day) and press start. It works through the queue in parallel and stops on its own. Each finished application appears under *Ready to submit*: open it, review it, submit it on the employer's site, then mark it submitted so JobBlast can learn your answers.

**Projects** — every project the tailoring proposed, with build notes, so you can actually build them.

## Safety and limits

- **Never submits.** The pipeline fills forms and stops.
- **Never invents disclosures.** Work authorization, sponsorship, veteran, disability, and demographic answers come from what you stored. Anything it cannot derive is flagged for you.
- **Hard spend cap** checked before every application.
- **Parks what it should not automate.** CAPTCHAs and sites requiring account creation are set aside with your documents ready.
- Greenhouse, Lever, and Ashby fill nearly completely. Workday fills partially.

## Configuration

Model tiering is set in `.env`. Defaults: Sonnet for writing, Opus for free-text essays, Haiku for field mapping. Roughly $0.13 per application.

## Data

Everything lives in `data/db.json` on your machine, alongside generated resumes and screenshots. That directory is gitignored — it holds your resume, contact details, and disclosure answers.
