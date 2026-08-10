import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESUME_DIR = path.join(__dirname, "..", "data", "resumes");

const PDFLATEX = ["/Library/TeX/texbin/pdflatex", "/usr/local/texlive/bin/pdflatex", "pdflatex"];

function pdflatexBin() {
  return PDFLATEX.find((p) => p === "pdflatex" || fs.existsSync(p)) || "pdflatex";
}

export function safeFileName(s) {
  return String(s || "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
}

// Compiles LaTeX to a PDF named Firstname_Lastname_Company_Role.pdf and returns
// its path. Resolves with an error string instead of throwing on bad LaTeX.
export function compileResume({ latex, name, company, role }) {
  return new Promise((resolve) => {
    fs.mkdirSync(RESUME_DIR, { recursive: true });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobblast-tex-"));
    fs.writeFileSync(path.join(dir, "resume.tex"), latex);
    execFile(
      pdflatexBin(),
      ["-interaction=nonstopmode", "-halt-on-error", "resume.tex"],
      { cwd: dir, timeout: 90000 },
      () => {
        const built = path.join(dir, "resume.pdf");
        if (!fs.existsSync(built)) {
          let firstError = "pdflatex failed";
          try {
            const log = fs.readFileSync(path.join(dir, "resume.log"), "utf8");
            firstError = log.split("\n").find((l) => l.startsWith("!")) || firstError;
          } catch {}
          return resolve({ ok: false, error: firstError });
        }
        const fileName = [safeFileName(name), safeFileName(company), safeFileName(role)].filter(Boolean).join("_") + ".pdf";
        const dest = path.join(RESUME_DIR, fileName);
        fs.copyFileSync(built, dest);
        fs.rmSync(dir, { recursive: true, force: true });
        resolve({ ok: true, path: dest, fileName });
      }
    );
  });
}
