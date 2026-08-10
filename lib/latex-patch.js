// Rebuilding the whole .tex on every job is slow and expensive, and it risks the
// model mangling the preamble. Instead the model returns only the tailored text
// and we splice it into the user's own skeleton.

function escapeTex(s) {
  return String(s || "")
    .replace(/\\(?![a-zA-Z])/g, "\\textbackslash{}")
    .replace(/([%&#_$])/g, "\\$1")
    .replace(/\^/g, "\\^{}")
    .replace(/~/g, "\\~{}")
    .replace(/[—–]/g, ", ");
}

// Replace the bullet list inside the Nth \resumeItemListStart ... \resumeItemListEnd
function replaceNthItemList(tex, n, bullets) {
  const re = /\\resumeItemListStart([\s\S]*?)\\resumeItemListEnd/g;
  let i = 0;
  return tex.replace(re, (match, inner) => {
    if (i++ !== n) return match;
    const body = bullets.map((b) => `\n    \\resumeItem{${escapeTex(b)}}`).join("");
    return `\\resumeItemListStart${body}\n  \\resumeItemListEnd`;
  });
}

function countItemLists(tex) {
  return (tex.match(/\\resumeItemListStart/g) || []).length;
}

// Rebuild the Technical Projects section from scratch.
function replaceProjects(tex, projects) {
  if (!projects?.length) return tex;
  const start = tex.search(/\\section\{Technical Projects\}/);
  if (start === -1) return tex;
  const after = tex.slice(start);
  const endRel = after.search(/\\resumeSubHeadingListEnd/);
  if (endRel === -1) return tex;
  const endAbs = start + endRel + "\\resumeSubHeadingListEnd".length;

  const entries = projects
    .map((p) => {
      const bullets = (p.bullets || []).map((b) => `\n      \\resumeItem{${escapeTex(b)}}`).join("");
      return `
  \\resumeProjectHeading
    {\\textbf{${escapeTex(p.name)}} $|$ \\emph{${escapeTex(p.stack)}}}{}
    \\resumeItemListStart${bullets}
    \\resumeItemListEnd
`;
    })
    .join("");

  return (
    tex.slice(0, start) +
    `\\section{Technical Projects}\n\\resumeSubHeadingListStart\n${entries}\n\\resumeSubHeadingListEnd` +
    tex.slice(endAbs)
  );
}

function replaceSummary(tex, summary) {
  if (!summary) return tex;
  return tex.replace(
    /(\\begin\{minipage\}\{0\.97\\textwidth\}\s*\\small\{)([\s\S]*?)(\}\s*\\end\{minipage\})/,
    (m, a, _old, c) => `${a}${escapeTex(summary)}${c}`
  );
}

/**
 * @param skeleton  the user's original .tex
 * @param tailored  { summary, experience: [{bullets:[]}], projects: [{name,stack,bullets:[]}] }
 * Returns { ok, latex, warnings } — never throws, so a bad patch can fall back.
 */
export function patchResume(skeleton, tailored) {
  const warnings = [];

  try {
    // Everything before \begin{document} defines the macros we are matching on.
    // Editing there destroys the template, so the preamble is off limits.
    const split = skeleton.indexOf("\\begin{document}");
    if (split === -1) return { ok: false, latex: skeleton, warnings: ["no \\begin{document} found"] };
    const preamble = skeleton.slice(0, split);
    let body = skeleton.slice(split);

    body = replaceSummary(body, tailored.summary);

    const experience = tailored.experience || [];
    const totalLists = countItemLists(body);
    experience.forEach((job, idx) => {
      if (idx < totalLists && job.bullets?.length) {
        body = replaceNthItemList(body, idx, job.bullets);
      } else if (idx >= totalLists) {
        warnings.push(`skipped experience block ${idx}: body has only ${totalLists} bullet lists`);
      }
    });

    body = replaceProjects(body, tailored.projects);

    const tex = preamble + body;
    if (!/\\end\{document\}/.test(tex)) {
      return { ok: false, latex: skeleton, warnings: ["patched document lost \\end{document}"] };
    }
    return { ok: true, latex: tex, warnings };
  } catch (e) {
    return { ok: false, latex: skeleton, warnings: [e.message] };
  }
}
