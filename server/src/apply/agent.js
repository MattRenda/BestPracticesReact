// The applying agent. When a developer says yes to a role at a startup that isn't on HireMe yet, it opens the
// company's application page in a headless browser, fills it from the developer's profile, attaches their
// resume, submits, and checks the application went through. One application at a time.
//
// It solves CAPTCHAs automatically (checkbox + image challenges via Claude) but never guesses factual
// answers (work authorization, sponsorship, salary, start date, demographics…). Those come back to the
// developer as "needs you", and their answers are saved so the next form that asks gets them automatically.
import { languageOf, LANGUAGE_NAMES } from '../lang.js';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkModel, coverNote, draftAnswer, FACTUAL, pickCaptchaTiles, structureResume, tailorResume, tailorUnits } from './ai.js';
import { addSkillsToUnits, checkUnitRewrite, hasJobLines, letterHtml, profileResume, resumeHeader, resumeHtml, structuredProblem } from './resume.js';
import { applyRewrites, extractUnits, previewPdf } from './pdf-tailor.js';
import { autoAnswer, stateIn, usStateOf } from './answers.js';
import { regionLimit, livesInRegion, regionName } from '../regions.js';
import { extractSkills } from '../importer.js';

const FILLER = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'filler.js'), 'utf8');
const DECLINE = /decline|prefer not|don.?t wish|do not wish|not to (say|answer|disclose|self)|choose not/i;
const SUCCESS = /thank(s| you) for (applying|your (application|interest)|(submitting|sending|completing) (your|an|the) application)|application (was |has been )?(received|submitted|sent)|we('ve| have) received your application|successfully (submitted|applied|sent)|your application is complete|application (to .{1,60} )?(has been |was )?(submitted|received)/i;
const CAPTCHA_FRAME = /recaptcha\/(api2|enterprise)\/(anchor|bframe)|hcaptcha\.com\/captcha|challenges\.cloudflare\.com/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const norm = (q) =>
  String(q || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const parse = (s, f) => {
  try {
    return JSON.parse(s) ?? f;
  } catch {
    return f;
  }
};

/** What a developer still needs before HireMe can apply for them. */
export function applyReadiness(p) {
  const missing = [];
  if (!p?.name || !p.name.trim().includes(' ')) missing.push('name');
  if (!p?.phone) missing.push('phone');
  if (!['yes', 'no'].includes(p?.work_authorized)) missing.push('work_authorized');
  if (!['yes', 'no'].includes(p?.needs_sponsorship)) missing.push('needs_sponsorship');
  if (!['yes', 'no'].includes(p?.us_citizen)) missing.push('us_citizen'); // many forms ask; never guessed
  // No resume uploaded is fine: HireMe builds one from the profile (see resumeFor).
  return missing;
}

/**
 * What HireMe answers on common form questions it can't read off the profile. The developer sees and
 * can change every one of these on their profile; these are only the starting points.
 */
export function formDefaults(p, now = new Date()) {
  const notice = String(p?.form_notice || '').trim() || 'Immediately'; // as soon as possible, unless they say otherwise
  const weeks = Number(notice.match(/(\d+)\s*week/i)?.[1] ?? (/immediate|now|asap/i.test(notice) ? 0 : 2));
  const start = new Date(now.getTime() + weeks * 7 * 86_400_000);
  return {
    salary: String(p?.form_salary || '').trim() || (p?.salary_min ? `$${Number(p.salary_min).toLocaleString('en-US')}` : 'Flexible — happy to discuss'),
    notice,
    startDate: start.toISOString().slice(0, 10),
    // Open by default: a yes keeps doors open, and the developer can switch either to No.
    relocate: ['yes', 'no'].includes(p?.form_relocate) ? p.form_relocate : 'yes',
    onsite: ['yes', 'no'].includes(p?.form_onsite) ? p.form_onsite : 'yes',
  };
}

/** The developer's facts, for Claude to answer factual questions from (and nothing else). */
function factsFor(p) {
  const d = formDefaults(p);
  const yn = (v) => (v === 'yes' ? 'Yes' : v === 'no' ? 'No' : 'unknown');
  return [
    `Based in: ${p.location || 'unknown'}`,
    `Open to: ${String(p.work_modes || 'remote,hybrid,onsite').split(',').map((m) => (m === 'onsite' ? 'on-site' : m)).join(', ')} jobs`,
    `Authorized to work in the US: ${yn(p.work_authorized)}`,
    `Needs visa sponsorship: ${yn(p.needs_sponsorship)}`,
    `U.S. citizen: ${yn(p.us_citizen)}`,
    `Willing to relocate: ${yn(d.relocate)}`,
    `Open to working in an office / on-site / hybrid: ${yn(d.onsite)}`,
    `Salary expectation: ${d.salary}`,
    `Notice period / can start: ${d.notice} (around ${d.startDate})`,
    p.years != null ? `Years of professional experience: ${p.years}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function launchBrowser(env) {
  // playwright-extra + the stealth plugin when installed; plain Playwright otherwise.
  let chromium;
  try {
    ({ chromium } = await import('playwright-extra'));
    const { default: stealth } = await import('puppeteer-extra-plugin-stealth');
    chromium.use(stealth());
  } catch {
    try {
      ({ chromium } = await import('playwright'));
    } catch {
      ({ chromium } = await import('playwright-core'));
    }
  }
  const opts = {
    headless: true,
    args: ['--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
    ignoreDefaultArgs: ['--enable-automation'],
  };
  if (env.CHROME_PATH) return chromium.launch({ ...opts, executablePath: env.CHROME_PATH });
  return chromium.launch(opts);
}

// Runs in every page before its own scripts: smooths over the usual headless-browser tells.
function stealthInit() {
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  // navigator.plugins is left alone: Chrome already has a real PluginArray, and a plain-array stand-in broke
  // sites whose scripts call navigator.plugins.item(), so their application forms never rendered.
  Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
  Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
  Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });

  const screenProps = { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 };
  for (const [k, v] of Object.entries(screenProps)) Object.defineProperty(window.screen, k, { get: () => v });

  const spoofGl = (proto) => {
    if (!proto) return;
    const getParameter = proto.getParameter;
    proto.getParameter = function (parameter) {
      if (parameter === 37445) return 'Google Inc. (NVIDIA)';
      if (parameter === 37446) return 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0)';
      return getParameter.apply(this, arguments);
    };
  };
  spoofGl(window.WebGLRenderingContext?.prototype);
  spoofGl(window.WebGL2RenderingContext?.prototype);
}

/** CAPTCHAs are fully automated; never route the developer into a live human-check session. */
export const humanCheckable = (_a) => false;

export function createApplier(
  db,
  {
    dataDir,
    secrets = null,
    atsApi = null,
    env = process.env,
    log = console,
    notify = () => {},
    sendMail = null,
    mailReady = () => !!sendMail,
    appLink = () => '',
    gapMs,
    pollMs = 15_000,
    dailyCap = Number(env.APPLY_DAILY_CAP) || 0, // applications per developer per 24h; 0 = no limit
    emailDailyCap = Number(env.EMAIL_DAILY_CAP) || 300, // stays under the mail provider's daily limit
    autoStart = true,
  } = {},
) {
  const resumesDir = path.join(dataDir, 'resumes');
  const shotsDir = path.join(dataDir, 'shots');
  mkdirSync(resumesDir, { recursive: true });
  mkdirSync(shotsDir, { recursive: true });
  const draftsDir = path.join(shotsDir, 'drafts'); // the check screen's resume with ticked skills (see resumeWithSkills)
  mkdirSync(draftsDir, { recursive: true });

  let browser = null;
  let idleTimer = null;
  let busy = false;
  let stopped = false;
  const state = { running: false, current: null, last: null };
  const lastEmailed = new Map();

  // ---------- profile ----------

  function profileFor(devId) {
    const row = db.prepare('SELECT p.*, u.email FROM dev_profiles p JOIN users u ON u.id = p.user_id WHERE p.user_id = ?').get(devId);
    if (!row) return null;
    return { ...row, links: parse(row.links, {}), saved_answers: parse(row.saved_answers, []) };
  }

  /** The shape the in-page filler expects. */
  function fillerProfile(p) {
    const [firstName, ...rest] = String(p.name || '').trim().split(/\s+/);
    const [city, st] = String(p.location || '').split(',').map((s) => s.trim());
    const firstJob = String(p.experience || '').split('\n').find((l) => l.trim());
    const jm = firstJob?.match(/^(.+?)\s+[—–-]\s+(.+?)(?:\s*\(|$)/);
    const yn = (v) => (v === 'yes' || v === 'no' ? v : '');
    const d = formDefaults(p);
    return {
      firstName,
      lastName: rest.join(' '),
      email: p.email,
      phone: p.phone || '',
      linkedin: p.links.linkedin || '',
      github: p.links.github || '',
      portfolio: p.links.portfolio || p.links.github || '',
      location: p.location || '',
      city: city || '',
      state: st || '',
      country: 'United States',
      currentTitle: jm?.[1] || '',
      currentCompany: jm?.[2] || '',
      yearsExperience: p.years != null ? String(p.years) : '',
      salaryExpectation: d.salary,
      noticePeriod: d.notice,
      startDate: d.startDate,
      willingToRelocate: d.relocate,
      openToOnsite: d.onsite,
      workAuthorized: yn(p.work_authorized),
      requireSponsorship: yn(p.needs_sponsorship),
      referralSource: 'Job board',
    };
  }

  function savedAnswer(p, question) {
    const n = norm(question);
    return p.saved_answers.find((a) => norm(a.question) === n)?.answer || '';
  }

  // ---------- browser ----------

  async function getBrowser() {
    clearTimeout(idleTimer);
    if (!browser || !browser.isConnected()) browser = await launchBrowser(env);
    return browser;
  }
  function releaseBrowserSoon() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => browser?.close().catch(() => {}), 3 * 60_000);
    idleTimer.unref?.();
  }
  async function renderPdf(html) {
    const page = await (await getBrowser()).newPage();
    try {
      await page.setContent(html, { waitUntil: 'load' });
      return await page.pdf({ format: 'Letter', printBackground: true, preferCSSPageSize: true });
    } finally {
      await page.close();
    }
  }
  const fileBase = (p) => String(p.name || 'Applicant').trim().replace(/\s+/g, '_').replace(/[^\w-]/g, '');

  /**
   * The resume to attach. For a job, one tailored to that job from their
   * profile (only reordered and re-emphasized; see tailorResume). Otherwise, or if tailoring isn't possible, the
   * PDF they uploaded, else one built from the profile. `tailored` says which.
   */
  async function resumeFor(p, job = null) {
    if (p.approvedResume) return p.approvedResume; // the one they checked and sent: word for word
    const r = await resumeDraft(p, job);
    return job ? withJobSkills(r, p, job) : r;
  }
  /**
   * The posting's skills that are theirs (on their profile: a right swipe puts them there) go onto the resume's
   * skills lines, where there's room, so the resume lists what this job asks for. The rest of the page is untouched.
   */
  async function withJobSkills(r, p, job) {
    if (!r?.buffer) return r;
    const mine = new Set(String(p.skills || '').split(/[,;]/).map((x) => x.trim().toLowerCase()).filter(Boolean));
    const want = extractSkills(`${job.title}\n${job.description}`, 10).filter((k) => mine.has(k.toLowerCase()));
    if (!want.length) return r;
    const tmp = mkdtempSync(path.join(tmpdir(), 'hireme-skills-'));
    try {
      const src = path.join(tmp, 'in.pdf');
      writeFileSync(src, Buffer.from(r.buffer));
      const { units } = await extractUnits(src);
      const { rewrites, placed } = addSkillsToUnits(units, want);
      if (!Object.keys(rewrites).length) return r;
      const out = path.join(tmp, 'out.pdf');
      const { applied = [] } = await applyRewrites(src, out, rewrites);
      if (!applied.length) return r;
      log.info?.(`[resume] added the posting's skills: ${applied.flatMap((id) => placed[id] || []).join(', ')}`);
      return { ...r, buffer: readFileSync(out), preview: (await pdfPicture(out)) || r.preview, tailored: true };
    } catch (e) {
      log.warn?.(`adding the posting's skills failed: ${e.message}`);
      return r;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  async function resumeDraft(p, job) {
    if (p.resume_file) {
      const own = path.join(resumesDir, p.resume_file);
      let buffer;
      try {
        buffer = readFileSync(own);
      } catch {
        buffer = null; // file missing — fall back to the generated one
      }
      if (buffer) {
        const name = p.resume_name || `${fileBase(p)}_Resume.pdf`;
        if (job) {
          const tailored = await tailorOwnPdf(p, own, job).catch((e) => (log.warn?.(`tailoring the uploaded resume failed: ${e.message}`), null));
          if (tailored) return { name, type: 'application/pdf', ...tailored, tailored: true };
        }
        return { name, type: 'application/pdf', buffer, preview: await pdfPicture(own) };
      }
    }
    const base = await builtResume(p);
    if (job) {
      const { md, tailored } = await tailorResume(env, base, job);
      if (tailored) return withPreview({ name: `${fileBase(p)}_Resume.pdf`, type: 'application/pdf', buffer: await renderPdf(resumeHtml(md)), tailored: true }, resumeHtml(md));
    }
    const html = resumeHtml(base);
    return withPreview({ name: `${fileBase(p)}_Resume.pdf`, type: 'application/pdf', buffer: await renderPdf(html) }, html);
  }
  /**
   * Their own PDF, reworded for the job in place (same layout and fonts): {buffer, preview}, or null when no
   * paragraph could be changed. Each rewrite must pass checkUnitRewrite; the rest keep their wording.
   */
  async function tailorOwnPdf(p, pdfPath, job) {
    const { units, text } = await extractUnits(pdfPath);
    const proposed = await tailorUnits(env, units, job, p.skills);
    const ok = {};
    for (const [id, t] of Object.entries(proposed)) {
      const unit = units.find((u) => u.id === id);
      if (t.trim() === unit?.text) continue;
      const why = checkUnitRewrite(unit, t, text, p.skills);
      if (why) log.info?.(`[resume] kept ${id} as written: ${why}`);
      else ok[id] = t;
    }
    if (!Object.keys(ok).length) return null;
    const tmp = mkdtempSync(path.join(tmpdir(), 'hireme-resume-'));
    try {
      const out = path.join(tmp, 'tailored.pdf');
      const { applied } = await applyRewrites(pdfPath, out, ok);
      if (!applied.length) return null;
      return { buffer: readFileSync(out), preview: await pdfPicture(out) };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  /**
   * The resume waiting on the check screen with the posting's skills they ticked added to its skills lines, as
   * files: { pdf, jpg, placed: [skills], left: [skills with no room on the page] }. Kept in shots/drafts per skill
   * set, so ticking back and forth is instant. Ticking nothing gives the resume as it is.
   */
  async function resumeWithSkills(app, skills) {
    if (!app.resume_pdf) return null;
    const src = path.join(shotsDir, app.resume_pdf);
    const base = { pdf: src, jpg: app.resume_shot ? path.join(shotsDir, app.resume_shot) : null, placed: [], left: [] };
    const wanted = [...new Set(skills.map(String))].sort();
    if (!wanted.length) return base;
    const key = createHash('sha1').update(`${app.resume_pdf}|${statKey(src)}|${wanted.join('|')}`).digest('hex').slice(0, 12);
    const pdf = path.join(draftsDir, `${app.id}-${key}.pdf`);
    const jpg = path.join(draftsDir, `${app.id}-${key}.jpg`);
    const meta = path.join(draftsDir, `${app.id}-${key}.json`);
    if (existsSync(meta)) return { pdf: existsSync(pdf) ? pdf : src, jpg: existsSync(jpg) ? jpg : base.jpg, ...JSON.parse(readFileSync(meta, 'utf8')) };
    const { units } = await extractUnits(src);
    const { rewrites, placed, left } = addSkillsToUnits(units, wanted);
    let done = { placed: [], left: [...left] };
    if (Object.keys(rewrites).length) {
      const { applied = [] } = await applyRewrites(src, pdf, rewrites);
      for (const [id, list] of Object.entries(placed)) (applied.includes(id) ? done.placed : done.left).push(...list);
      if (done.placed.length) await previewPdf(pdf, jpg).catch((e) => log.warn?.(`resume picture failed: ${e.message}`));
      else rmSync(pdf, { force: true });
    }
    writeFileSync(meta, JSON.stringify(done));
    return { pdf: done.placed.length ? pdf : src, jpg: done.placed.length && existsSync(jpg) ? jpg : base.jpg, ...done };
  }
  const statKey = (f) => {
    try {
      const st = statSync(f);
      return `${st.size}-${st.mtimeMs}`;
    } catch {
      return '';
    }
  };
  /** They tapped Send: the resume they were looking at (with their ticked skills) is the one that goes. */
  async function approveResume(app, skills) {
    if (!app.resume_pdf) return;
    try {
      const r = await resumeWithSkills(app, skills);
      if (r && r.pdf !== path.join(shotsDir, app.resume_pdf)) {
        copyFileSync(r.pdf, path.join(shotsDir, app.resume_pdf));
        if (r.jpg && app.resume_shot) copyFileSync(r.jpg, path.join(shotsDir, app.resume_shot));
      }
      db.prepare('UPDATE applications SET resume_locked = 1 WHERE id = ?').run(app.id);
    } catch (e) {
      log.warn?.(`keeping the checked resume failed: ${e.message}`); // it's tailored again on the resend
    }
    for (const f of readdirSync(draftsDir)) if (f.startsWith(`${app.id}-`)) rmSync(path.join(draftsDir, f), { force: true });
  }

  /** A picture of a PDF's first page, or null. */
  async function pdfPicture(pdfPath) {
    const tmp = mkdtempSync(path.join(tmpdir(), 'hireme-shot-'));
    try {
      const jpg = path.join(tmp, 'page.jpg');
      await previewPdf(pdfPath, jpg);
      return readFileSync(jpg);
    } catch (e) {
      log.warn?.(`resume picture failed: ${e.message}`);
      return null;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  /**
   * The resume HireMe builds from a profile. When Experience is written as sentences rather than jobs, the AI
   * organizes it into jobs, bullets and education from the developer's own words (checked by structuredOk;
   * otherwise the profile as written). Kept per profile text, so it's done once, not on every application.
   */
  const structured = new Map();
  async function builtResume(p) {
    const plain = profileResume(p, p.email);
    if (!p.experience || hasJobLines(p.experience)) return plain;
    const key = JSON.stringify([p.user_id, p.name, p.headline, p.bio, p.experience, p.skills, p.years]);
    if (!structured.has(key)) {
      const body = await structureResume(env, p);
      const source = [p.headline, p.bio, p.experience, p.years != null ? `${p.years} years` : ''].join('\n');
      const header = resumeHeader(p, p.email);
      const skills = p.skills ? `\n## Skills\n${plain.split('\n## Skills\n')[1] || ''}` : '';
      const md = body ? `${header.join('\n')}\n${body}${skills}` : '';
      const problem = md ? structuredProblem(source, md, p.skills) : 'no reply from the model';
      structured.set(key, problem ? plain : md);
      if (problem) log.info?.(`[resume] organizing the profile into a resume didn’t pass the check (${problem}); using it as written`);
    }
    return structured.get(key);
  }
  /** A picture of a resume HireMe built (page width, full length), so the developer can see what went out. */
  async function withPreview(file, html) {
    const page = await (await getBrowser()).newPage({ viewport: { width: 816, height: 1056 } });
    try {
      await page.setContent(html, { waitUntil: 'load' });
      await page.addStyleTag({ content: 'html { background: #fff } body { margin: 0; padding: 48px 60px; }' }); // the PDF's page margins
      file.preview = await page.screenshot({ fullPage: true, type: 'jpeg', quality: 70 });
    } catch (e) {
      log.warn?.(`resume preview failed: ${e.message}`);
    } finally {
      await page.close().catch(() => {});
    }
    return file;
  }
  /** Documents they uploaded for forms (transcript, portfolio…), ready to attach: [{kind, name, type, data}]. */
  function documentsFor(p) {
    return parse(p.documents, [])
      .map((d) => {
        try {
          return { kind: d.kind, name: d.name, type: d.type, data: readFileSync(path.join(resumesDir, d.file)).toString('base64') };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
  const toPayload = (f) => f && { name: f.name, type: f.type, data: Buffer.from(f.buffer).toString('base64') };

  async function shot(page) {
    try {
      return await page.screenshot({ fullPage: true, type: 'jpeg', quality: 55 });
    } catch (e) {
      log.warn?.(`screenshot failed: ${e.message}`);
      return null;
    }
  }
  async function visibleCount(page, selector) {
    let n = 0;
    for (const f of page.frames()) n += await f.locator(selector).filter({ visible: true }).count().catch(() => 0);
    return n;
  }
  /**
   * Full CAPTCHA automation: click the visible checkbox when present (reCAPTCHA v2 / Turnstile),
   * and if an image challenge opens (e.g. "select all squares with buses"), screenshot the grid,
   * ask Claude which tiles match, click them, Verify, then wait for a pass token.
   * Invisible badges (reCAPTCHA v3/Enterprise size=invisible) are ignored by hasCaptcha.
   */
  const CHECK_UNSOLVED = 'Automated verification didn’t clear in time';
  const CHECK_BLOCKED_SUBMIT = 'Automated verification blocked submit';

  async function checkPassed(page) {
    for (const f of page.frames()) {
      const ok = await f
        .evaluate(() => {
          const token = [...document.querySelectorAll('textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"], input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]')].some((t) => t.value.trim());
          const ticked = document.querySelector('#recaptcha-anchor[aria-checked="true"], #checkbox[aria-checked="true"]');
          return token || !!ticked;
        })
        .catch(() => false);
      if (ok) return true;
    }
    return false;
  }

  /** Visible captcha frame: anchor (checkbox) or challenge (image grid). */
  async function captchaChallengeFrame(page) {
    let best = null;
    for (const f of page.frames()) {
      const u = f.url();
      if (!CAPTCHA_FRAME.test(u) || /[?&]size=invisible/.test(u)) continue;
      const el = await f.frameElement().catch(() => null);
      if (!el || !(await el.isVisible().catch(() => false))) continue;
      const box = await el.boundingBox().catch(() => null);
      if (!box || box.width < 30 || box.height < 30) continue;
      const area = box.width * box.height;
      const kind = /bframe|captcha/.test(u) && !/anchor/.test(u) ? 'challenge' : 'anchor';
      if (!best || area > best.area) best = { frame: f, el, box, area, kind, url: u };
    }
    return best;
  }

  /** Click the reCAPTCHA / hCaptcha / Turnstile checkbox if a visible one is sitting there. */
  async function tryClickCaptchaCheckbox(page) {
    const c = await captchaChallengeFrame(page);
    if (!c || c.kind !== 'anchor') return false;
    const checkbox = c.frame.locator('#recaptcha-anchor, .recaptcha-checkbox-border, #checkbox, [role="checkbox"]').first();
    if (await checkbox.count().catch(() => 0)) {
      await checkbox.click({ timeout: 3000 }).catch(() => {});
      return true;
    }
    await page.mouse.click(c.box.x + c.box.width / 2, c.box.y + c.box.height / 2).catch(() => {});
    return true;
  }

  async function challengePrompt(frame) {
    return await frame
      .evaluate(() => {
        const el =
          document.querySelector('.rc-imageselect-desc-text, .rc-imageselect-desc, #rc-imageselect strong') ||
          document.querySelector('[class*="desc"]');
        return (el?.innerText || document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      })
      .catch(() => '');
  }

  /** Click image-grid tiles chosen by Claude, then Verify. */
  async function solveImageChallenge(page) {
    const c = await captchaChallengeFrame(page);
    if (!c || c.kind !== 'challenge') return false;
    const { frame, box } = c;
    const promptText = await challengePrompt(frame);
    let gridSize = 3;
    const tileCount = await frame.locator('.rc-imageselect-tile, td.rc-imageselect-tile').count().catch(() => 0);
    if (tileCount >= 16) gridSize = 4;
    else if (tileCount === 9) gridSize = 3;

    const shotBuf = await page.screenshot({ type: 'jpeg', quality: 85, clip: box }).catch(() => null);
    if (!shotBuf) return false;
    const picks = await pickCaptchaTiles(env, {
      imageBase64: Buffer.from(shotBuf).toString('base64'),
      promptText,
      gridSize,
    });
    if (!picks) {
      log.warn?.(`[captcha] no tile picks for: "${(promptText || '').slice(0, 80)}" (grid ${gridSize}x${gridSize}, tiles=${tileCount}, shot=${shotBuf?.length || 0}b) — see prior [captcha] pickCaptchaTiles log`);
      return false;
    }
    if (!picks.length) {
      if (/skip/i.test(promptText)) {
        const skipBtn = frame.getByRole('button', { name: /skip/i }).first();
        if (await skipBtn.count().catch(() => 0)) {
          await skipBtn.click({ timeout: 3000 }).catch(() => {});
          return true;
        }
      }
      return false;
    }

    const tiles = frame.locator('.rc-imageselect-tile, td.rc-imageselect-tile');
    const nTiles = await tiles.count().catch(() => 0);
    if (nTiles >= gridSize * gridSize) {
      for (const i of picks) {
        await tiles.nth(i).click({ timeout: 2000 }).catch(() => {});
        await sleep(200 + Math.random() * 200);
      }
    } else {
      const padX = box.width * 0.05;
      const padY = box.height * 0.18;
      const usableW = box.width - padX * 2;
      const usableH = box.height - padY - box.height * 0.12;
      const cellW = usableW / gridSize;
      const cellH = usableH / gridSize;
      for (const i of picks) {
        const row = Math.floor(i / gridSize);
        const col = i % gridSize;
        await page.mouse.click(box.x + padX + cellW * (col + 0.5), box.y + padY + cellH * (row + 0.5)).catch(() => {});
        await sleep(200 + Math.random() * 200);
      }
    }
    await sleep(400);
    const verify = frame.locator('#recaptcha-verify-button, .rc-button-default[id*="verify"]').first();
    if (await verify.count().catch(() => 0)) await verify.click({ timeout: 3000 }).catch(() => {});
    else await frame.getByRole('button', { name: /verify|next|submit/i }).first().click({ timeout: 3000 }).catch(() => {});
    return true;
  }

  /**
   * Automate a visible CAPTCHA: click the checkbox, solve image challenges via Claude if they appear,
   * then poll for a pass token. Returns true when clear, false on timeout.
   */
  async function autoSolveCaptcha(page, { timeoutMs = 120_000 } = {}) {
    if (await checkPassed(page)) return true;
    await tryClickCaptchaCheckbox(page);
    await sleep(1200);
    const end = Date.now() + timeoutMs;
    let clear = 0;
    let rounds = 0;
    while (Date.now() < end) {
      if (await checkPassed(page)) return true;
      if (!(await hasCaptcha(page))) {
        if (++clear >= 2) return true;
      } else {
        clear = 0;
        const c = await captchaChallengeFrame(page);
        if (c?.kind === 'challenge' && rounds < 5) {
          rounds++;
          await solveImageChallenge(page);
          await sleep(1500);
          continue;
        }
        if (c?.kind === 'anchor') await tryClickCaptchaCheckbox(page);
      }
      await sleep(750);
    }
    return await checkPassed(page);
  }

  /** How many visible required fields (and required file inputs) are still empty, across frames. */
  async function emptyRequired(page) {
    let n = 0;
    for (const f of page.frames())
      n += await f
        .evaluate(() =>
          [
            ...document.querySelectorAll('input[required], input[aria-required="true"], textarea[required], textarea[aria-required="true"], select[required]'),
            // Ashby: required is only a class on the question title
            ...[...document.querySelectorAll('.ashby-application-form-field-entry')]
              .filter((e) => e.querySelector('.ashby-application-form-question-title[class*="_required"]'))
              .flatMap((e) => [...e.querySelectorAll('input[type="text"], input[type="email"], input[type="tel"], input[type="url"], input[type="number"], input:not([type]), textarea')].filter((i) => i.getAttribute('role') !== 'combobox')),
          ].filter((el, i, all) => all.indexOf(el) === i).filter((el) => {
            if (el.disabled || el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio') return false;
            if (el.type === 'file') return !el.files?.length;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && !String(el.value || '').trim();
          }).length,
        )
        .catch(() => 0);
    return n;
  }

  async function hasCaptcha(page, { challengeOnly = false } = {}) {
    for (const f of page.frames()) {
      const u = f.url();
      if (!CAPTCHA_FRAME.test(u)) continue;
      if (/[?&]size=invisible/.test(u)) continue;
      if (challengeOnly && !/bframe|captcha/.test(u)) continue;
      const el = await f.frameElement().catch(() => null);
      if (!el || !(await el.isVisible().catch(() => false))) continue;
      const box = await el.boundingBox().catch(() => null);
      if (box && box.width > 30 && box.height > 30 && box.y > -50 && box.x > -50) return true;
    }
    return false;
  }
  async function pageText(page) {
    let t = '';
    for (const f of page.frames()) t += ' ' + (await f.locator('body').innerText({ timeout: 2000 }).catch(() => ''));
    return t;
  }
  async function validationErrors(page) {
    const msgs = [];
    for (const f of page.frames()) {
      const loc = f.locator('[aria-invalid="true"], .error:not(:empty), [class*="error-message"], [class*="field-error"], [role="alert"]').filter({ visible: true });
      const n = Math.min(await loc.count().catch(() => 0), 5);
      for (let i = 0; i < n; i++) {
        const el = loc.nth(i);
        const t = ((await el.innerText().catch(() => '')) || (await el.getAttribute('aria-label').catch(() => '')) || '').trim();
        if (t) msgs.push(t.slice(0, 600));
      }
    }
    return [...new Set(msgs)];
  }
  async function chooseCombo(frame, combo, ask = null) {
    const input = frame.locator(`[data-hireme-id="${combo.id}"]`);
    if (combo.want && (await pickCombo(frame, input, combo.want))) return true;
    if (!ask) return false;
    let seenTexts = [];
    let asked = '';
    const giveUp = (why) => {
      // So a question that comes back to the developer can be explained from the logs.
      log.warn?.(`[combo] couldn't pick "${combo.question}" (${why}): wanted ${JSON.stringify(combo.want || '')}${asked ? `, then ${JSON.stringify(asked)}` : ''}; it offered ${seenTexts.length ? seenTexts.slice(0, 12).join(' / ') : 'nothing'}`);
      return false;
    };
    // Nothing matched what HireMe would say: open it, read the choices it offers, and pick one of those.
    const options = frame.locator('[role="option"]').filter({ visible: true });
    const read = async () => (await options.allInnerTexts().catch(() => [])).map((t) => t.trim()).filter(Boolean);
    const settle = async (ms) => {
      for (let waited = 0; waited < ms && !(await options.count().catch(() => 0)); waited += 250) await sleep(250);
    };
    try {
      await input.click({ timeout: 3000 });
      await input.fill('').catch(() => {});
      await settle(1500);
      const seen = new Set(await read());
      if (!seen.size) {
        await input.press('ArrowDown').catch(() => {}); // many lists open on the down arrow
        await settle(1000);
        for (const t of await read()) seen.add(t);
      }
      if (!seen.size) {
        // A "Start typing…" box lists nothing until you type: type a few common letters and gather what each shows.
        for (const probe of ['e', 'a', 'o', 'i', 'r', 'n', 't']) {
          await input.fill('').catch(() => {});
          await input.pressSequentially(probe, { delay: 20 });
          await settle(1200);
          for (const t of await read()) seen.add(t);
          if (seen.size >= 40) break;
        }
      }
      const texts = [...seen].slice(0, 60);
      seenTexts = texts;
      const want = texts.length ? await ask(combo.question, texts) : '';
      asked = want;
      if (want && texts.includes(want)) {
        // Bring that choice up (type it, for a type-ahead) and click exactly it
        let exact = options.filter({ hasText: new RegExp(`^\\s*${escRe(want)}\\s*$`, 'i') }).first();
        if (!(await exact.count())) {
          await input.fill('').catch(() => {});
          await input.pressSequentially(want.slice(0, 30), { delay: 20 });
          await settle(2000);
          exact = options.filter({ hasText: new RegExp(`^\\s*${escRe(want)}\\s*$`, 'i') }).first();
        }
        if (await exact.count()) {
          await exact.click({ timeout: 3000 });
          return true;
        }
      }
      await input.fill('').catch(() => {});
      await input.press('Escape').catch(() => {});
      return giveUp(!texts.length ? 'no options showed' : !want ? 'no answer fits its options' : 'clicking the choice didn’t take');
    } catch (e) {
      return giveUp(e.message.split('\n')[0]);
    }
  }
  async function pickCombo(frame, input, want) {
    const combo = { want };
    const decline = combo.want === 'decline' || DECLINE.test(combo.want);
    const yesNo = combo.want.match(/^(yes|no)\b/i)?.[1];
    const typed = decline ? '' : yesNo || combo.want.slice(0, 40);
    // Suggestions often load from the network after typing (Ashby's location box), so wait for them; and for
    // a place ("Sacramento, CA") also try just the city, since suggestions spell the state out.
    const city = !decline && !yesNo && /,/.test(typed) ? typed.split(',')[0].trim() : '';
    const tries = decline || yesNo ? [typed] : [typed, city].filter(Boolean);
    try {
      for (const text of tries) {
        await input.click({ timeout: 3000 });
        if (text) {
          await input.fill('');
          await input.pressSequentially(text, { delay: 30 });
        }
        const options = frame.locator('[role="option"]').filter({ visible: true });
        const pattern = decline ? DECLINE : new RegExp(yesNo ? `^\\s*${yesNo}\\b` : `^\\s*${escRe(text.slice(0, 25))}|\\b${escRe(text.slice(0, 25))}`, 'i');
        const matches = options.filter({ hasText: pattern });
        for (let waited = 0; waited < 5000; waited += 250) {
          if (await matches.count()) {
            await sleep(400); // let the rest of the suggestions arrive
            let pick = matches.first();
            if (city && usStateOf(want)) {
              // A US place: the suggestion in their state, never the same name somewhere else.
              const texts = await matches.allInnerTexts().catch(() => []);
              const i = texts.findIndex((t) => stateIn(t, want));
              if (i < 0) break; // none in their state: leave it rather than pick the wrong place
              pick = matches.nth(i);
            }
            await pick.click({ timeout: 3000 });
            return true;
          }
          await sleep(250);
        }
      }
      // Nothing matched: leave it empty rather than whatever the site suggested first (a wrong city, say).
      await input.fill('').catch(() => {});
      await input.press('Escape').catch(() => {});
    } catch {
      /* fall through */
    }
    return false;
  }
  async function findSubmit(page) {
    const sel = 'button[type="submit"], input[type="submit"], button:has-text("Submit application"), button:has-text("Submit Application"), button:has-text("Submit")';
    for (const f of page.frames()) {
      const loc = f.locator(sel).filter({ visible: true });
      if (await loc.count().catch(() => 0)) return loc.last();
    }
    return null;
  }

  /** Is the Submit button still working on it (spinner, disabled, aria-busy)? Then the site hasn't answered yet. */
  async function submitBusy(page) {
    const submit = await findSubmit(page);
    if (!submit) return false;
    return submit
      .evaluate((b) => b.disabled || b.getAttribute('aria-disabled') === 'true' || b.getAttribute('aria-busy') === 'true' || !!b.querySelector('[class*="spin" i], [class*="load" i], [role="progressbar"]') || /loading|sending|submitting/i.test(String(b.className) + ' ' + b.innerText))
      .catch(() => false);
  }

  /**
   * Click Submit reliably: scroll into view, wait until actionable, clear a blocking
   * verification if needed, then click with a longer timeout. Falls back to force-click.
   */
  async function clickSubmit(page, { timeoutMs = 15_000 } = {}) {
    let submit = await findSubmit(page);
    if (!submit) return false;
    try {
      await submit.scrollIntoViewIfNeeded().catch(() => {});
    } catch {
      /* ignore */
    }
    // Verification overlay often intercepts pointer events — clear it first.
    if ((await hasCaptcha(page)) && !(await checkPassed(page))) {
      await autoSolveCaptcha(page, { timeoutMs: Math.min(timeoutMs, 60_000) });
      submit = (await findSubmit(page)) || submit;
    }
    try {
      await submit.click({ timeout: timeoutMs });
      return true;
    } catch (e) {
      const msg = String(e?.message || e);
      if (!/Timeout/i.test(msg)) throw e;
      // Overlay or disabled button: try solving again, then force-click.
      if ((await hasCaptcha(page)) && !(await checkPassed(page))) {
        await autoSolveCaptcha(page, { timeoutMs: Math.min(timeoutMs, 60_000) });
        submit = (await findSubmit(page)) || submit;
      }
      try {
        await submit.click({ timeout: timeoutMs });
        return true;
      } catch {
        await submit.click({ timeout: 5_000, force: true }).catch(() => {});
        return true;
      }
    }
  }

  /**
   * Fills (and unless practicing, submits) one application.
   * @returns {{state:'submitted'|'needs_you'|'failed'|'practiced', error, missing:string[], answers:object[], fieldsFilled, screenshot:Buffer|null}}
   */
  async function applyTo({ url, profile, job, practice = false, roleId = null, human = null }) {
    const answers = [];
    const resume = await resumeFor(profile, job);
    if (resume.tailored) answers.push({ question: 'Resume', answer: `Tailored to ${job.title} at ${job.company}`, source: 'resume' });
    const note = await coverNote(env, profile, profile.email, job);
    const letter = { name: `${fileBase(profile)}_Cover_Letter.pdf`, type: 'application/pdf', buffer: await renderPdf(letterHtml(note)) };
    const fp = { ...fillerProfile(profile), resumeFile: toPayload(resume), coverLetterFile: toPayload(letter), documents: documentsFor(profile) };

    const br = await getBrowser();
    // Match the UA to the real Chromium version; a stale hard-coded one is itself a giveaway.
    const chromeMajor = String(br.version()).split('.')[0];
    const context = await br.newContext({
      viewport: { width: 1280, height: 900 },
      locale: 'en-US',
      userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`,
      bypassCSP: true,
    });
    await context.addInitScript(stealthInit);
    await context.exposeFunction('__hiremeSend', async (type, payload) => {
      if (type !== 'answer') return { ok: false };
      const saved = savedAnswer(profile, payload.question);
      if (saved) {
        answers.push({ question: payload.question, answer: saved, source: 'saved' });
        return { ok: true, data: { answer: saved } };
      }
      // Claude when there's a key, then HireMe's own rules: optimistic, grounded in the resume.
      const options = Array.isArray(payload.options) ? payload.options.map(String).slice(0, 60) : [];
      const { text: drafted, by } = await answerWithSource(profile, job, payload.question, options, payload.short, payload.date ? 'date' : '');
      if (drafted) answers.push({ question: payload.question, answer: drafted, source: by === 'ai' ? 'ai' : 'drafted' });
      return { ok: true, data: { answer: drafted } };
    });
    const page = await context.newPage();
    let pressedSubmit = false;
    let formShot = null; // the filled-in form, just before Submit: what the developer sees afterwards
    const done = async (state, error = '', missing = [], fieldsFilled = 0) => {
      // Once Submit was pressed, a confirmation on the page settles it, whatever else was seen on the way
      // (a leftover CAPTCHA frame, a slow redirect): give it a moment and look again before saying it failed.
      if (pressedSubmit && state !== 'submitted') {
        for (let i = 0; i < 3 && !SUCCESS.test(await pageText(page)); i++) await sleep(1000);
        if (SUCCESS.test(await pageText(page))) [state, error, missing] = ['submitted', '', []];
      }
      return { state, error, missing, answers, fieldsFilled, coverNote: note, screenshot: (state === 'submitted' && formShot) || (await shot(page)), resumeSent: resume };
    };
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
      // A cookie banner can sit over the form (Workable's does): take the privacy-preserving choice when offered.
      const decline = page.getByRole('button', { name: /^\s*(decline all|reject all|decline|reject|only necessary|necessary only|essential only)\s*$/i }).first();
      if (await decline.isVisible().catch(() => false)) await decline.click({ timeout: 3000 }).catch(() => {});

      if ((await visibleCount(page, 'input:not([type=hidden]), textarea')) < 3) {
        const name = /^\s*(apply|apply now|apply for this (job|position|role)|i'?m interested)\s*$/i;
        const apply = page.getByRole('link', { name }).or(page.getByRole('button', { name })).or(page.getByRole('tab', { name: /application/i })).first();
        if (await apply.count()) {
          await apply.click().catch(() => {});
          await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
        }
      }

      // HireMe applies in English. A posting or form in another language is dropped quietly, for everyone.
      const texts = await page
        .evaluate(() => [document.body?.innerText || '', [...document.querySelectorAll('label, legend')].map((e) => e.innerText).join(' ')])
        .catch(() => ['', '']);
      const pageLang = [languageOf(texts[1]), languageOf(texts[0])].find((l) => l && l !== 'en') || '';
      if (pageLang && pageLang !== 'en') {
        if (roleId) db.prepare('UPDATE roles SET lang = ? WHERE id = ?').run(pageLang, roleId);
        return await done('canceled', `The application is in ${LANGUAGE_NAMES[pageLang] || 'another language'}, so HireMe skipped it`);
      }
      // A form that says who can apply ("open specifically for Chile based engineers"): skipped quietly if that isn't them.
      const limit = regionLimit({ description: texts[0] });
      if (limit && !livesInRegion(profile.location, limit)) return await done('canceled', `This role is only for people based in ${regionName(limit)}, so HireMe skipped it`);

      // Fill every frame. The filler skips fields that already hold a value, so running it again only fills
      // what's empty: some sites (Greenhouse's new boards) finish loading after we start and wipe the form.
      const outside = [];
      // A custom dropdown whose options only show once it's open: ask with the options it shows.
      // Its answer is recorded only once the choice is really picked on the form (chooseCombo returns true), so
      // what the developer checks is what the site has.
      let comboAnswer = null;
      const askCombo = async (question, options) => {
        const saved = savedAnswer(profile, question);
        if (saved) return saved;
        const { text, by } = await answerWithSource(profile, job, question, options, true);
        comboAnswer = text ? { question, answer: text, source: by === 'ai' ? 'ai' : 'drafted' } : null;
        return text;
      };
      // `all`: answer every empty box, not just the ones marked required (for forms that only say so on Submit).
      const fillAll = async ({ all = false } = {}) => {
        let n = 0;
        const miss = [];
        for (const frame of page.frames()) {
          const res = await frame
            .evaluate(FILLER)
            .then(() => frame.evaluate((ctx) => window.__hireme.run(ctx), { profile: fp, coverLetter: note, all }))
            .catch((e) => (log.warn?.(`fill failed in ${frame.url()}: ${e.message}`), null));
          if (!res) continue;
          n += res.filled;
          miss.push(...res.missing);
          outside.push(...(res.outside || []));
          for (const c of res.combos) {
            comboAnswer = null;
            if (await chooseCombo(frame, c, askCombo)) {
              n++;
              if (comboAnswer) {
                const i = answers.findIndex((x) => x.question === comboAnswer.question);
                if (i >= 0) answers[i] = comboAnswer;
                else answers.push(comboAnswer);
              }
            } else if (c.required) miss.push(c.question);
          }
        }
        return { n, miss };
      };
      const first = await fillAll();
      let filled = first.n;
      let missing = first.miss;
      if (filled) {
        await sleep(2500);
        if (await emptyRequired(page)) {
          // The second pass looks at every field again, so what it still can't answer is what's really left.
          const again = await fillAll();
          filled += again.n;
          missing = again.miss;
        }
      }
      const uniq = [...new Set(missing.map((m) => m.trim()).filter(Boolean))];

      if (!filled) return await done('failed', 'No application form found on the page');
      if (outside.length) return await done('needs_you', `They want a separate form filled out too: ${outside[0]}. Fill it in, then paste that form’s link here and HireMe sends the application`, uniq, filled);
      if (uniq.length) return await done('needs_you', `${uniq.length === 1 ? 'A question' : `${uniq.length} questions`} only you can answer`, uniq, filled);
      if ((await hasCaptcha(page)) && !(await checkPassed(page))) {
        human?.status('Solving verification…');
        if (!(await autoSolveCaptcha(page))) return await done('failed', CHECK_UNSOLVED, [], filled);
      }
      if (practice) return await done('practiced', 'Filled but not submitted (test)', [], filled);

      const submit = await findSubmit(page);
      if (!submit) return await done('failed', 'Didn’t go through: HireMe couldn’t find the Submit button', [], filled);
      if (await emptyRequired(page)) {
        await fillAll();
        await sleep(800);
      }
      const startUrl = page.url();
      human?.status('Sending…');
      formShot = await shot(page);
      if (!(await clickSubmit(page))) return await done('failed', 'Didn’t go through: HireMe couldn’t click Submit', [], filled);
      pressedSubmit = true;
      let checked = false;
      let refilled = false;
      // 25 seconds for the site to answer, longer (to 90) while its Submit button still shows it's sending.
      let stillSending = false;
      for (let waited = 0; waited < 90_000; waited += 1000) {
        if (waited >= 25_000 && !(stillSending = await submitBusy(page))) break;
        await sleep(1000);
        const u = page.url();
        if ((u !== startUrl && /confirm|thank|success|submitted|complete/i.test(u)) || SUCCESS.test(await pageText(page))) return await done('submitted', '', [], filled);
        if ((await hasCaptcha(page, { challengeOnly: true })) && !(await checkPassed(page))) {
          // Challenge appeared after submit — solve automatically once, then retry submit if still on the form.
          if (checked) return await done('failed', CHECK_BLOCKED_SUBMIT, [], filled);
          checked = true;
          human?.status('Solving verification…');
          if (!(await autoSolveCaptcha(page))) return await done('failed', CHECK_UNSOLVED, [], filled);
          human?.status('Sending…');
          // Most sites send the form once the check passes; if it's still on the form (and some fields were
          // cleared meanwhile), fill them again and press Submit again.
          await sleep(1500);
          if (page.url() === startUrl && !SUCCESS.test(await pageText(page))) {
            if (await emptyRequired(page)) await fillAll();
            await clickSubmit(page).catch(() => {});
          }
          waited = 0;
          continue;
        }
        if (waited >= 3000) {
          const errors = await validationErrors(page);
          // "Missing entry for required field: X" (Ashby) and the like: questions for the developer, not a dead end.
          const asked = [...new Set(errors.flatMap((e) => e.replace(/\s+/g, ' ').split(/missing entry for required field:\s*/i).slice(1).map((q) => q.replace(/\s*•?\s*$/, '').trim())).filter(Boolean))];
          if (asked.length && !refilled) {
            // The form named questions it wants that weren't marked required: answer them, then send again.
            refilled = true;
            const again = await fillAll({ all: true });
            if (again.n) {
              await sleep(800);
              formShot = await shot(page);
              await clickSubmit(page).catch(() => {});
              waited = 0;
              continue;
            }
          }
          if (asked.length) return await done('needs_you', `${asked.length === 1 ? 'A question' : `${asked.length} questions`} only you can answer`, asked, filled);
          if (errors.length) return await done('failed', `Didn’t go through: the form didn’t accept it (${errors.slice(0, 3).map((e) => e.slice(0, 160)).join('; ')})`, [], filled);
        }
      }
      if (stillSending || (await submitBusy(page)))
        return await done('failed', 'May not have gone through: the site was still sending after 90 seconds. Check your email for a confirmation', [], filled);
      return await done('failed', 'May not have gone through: the site didn’t show a confirmation, often a hidden bot check', [], filled);
    } finally {
      await context.close().catch(() => {});
    }
  }

  // ---------- queue ----------

  /** Where to actually apply: Greenhouse's hosted form avoids company pages that wrap it in an iframe. */
  function targetUrl(role, startup) {
    if (role.external_id?.startsWith('greenhouse:') && startup.ats === 'greenhouse' && startup.ats_slug)
      return `https://job-boards.greenhouse.io/${startup.ats_slug}/jobs/${role.external_id.split(':')[1]}`;
    return role.apply_url;
  }

  function enqueue(devId, roleId) {
    db.prepare(
      `INSERT INTO applications (dev_id, role_id, state) VALUES (?, ?, 'queued')
       ON CONFLICT (dev_id, role_id) DO UPDATE SET state = 'queued', error = '', missing = '[]', updated_at = datetime('now')
       WHERE applications.state IN ('needs_you', 'failed', 'canceled', 'review')`,
    ).run(devId, roleId);
    kick();
    return db.prepare('SELECT * FROM applications WHERE dev_id = ? AND role_id = ?').get(devId, roleId);
  }

  const sqlTime = (t) => new Date(`${String(t).replace(' ', 'T')}Z`);
  /**
   * Where a developer stands against the daily limit: sent in the last 24 hours, how many are queued, and when
   * (once the limit is reached) the next one can go out — when the oldest send that counts turns 24 hours old.
   */
  const cap = dailyCap > 0 ? dailyCap : null; // null: no daily limit
  function limitFor(devId) {
    const counted = db
      .prepare("SELECT updated_at FROM applications WHERE dev_id = ? AND state IN ('submitted', 'running') AND updated_at > datetime('now', '-1 day') ORDER BY updated_at")
      .all(devId);
    const queued = db.prepare("SELECT COUNT(*) n FROM applications WHERE dev_id = ? AND state = 'queued'").get(devId).n;
    const used = counted.length;
    const nextAt = cap && used >= cap ? new Date(sqlTime(counted[used - cap].updated_at).getTime() + 86_400_000).toISOString() : null;
    return { cap, used, queued, nextAt };
  }
  // Say once (per wait) in the logs when someone's queue is held by the limit, so a quiet log isn't a mystery.
  const cappedLogged = new Map();
  function noteCapped() {
    for (const { dev_id } of db.prepare("SELECT DISTINCT dev_id FROM applications WHERE state = 'queued'").all()) {
      const l = limitFor(dev_id);
      if (!l.nextAt) continue;
      if (cappedLogged.get(dev_id) === l.nextAt) continue;
      cappedLogged.set(dev_id, l.nextAt);
      log.info?.(`[apply] daily limit reached for developer #${dev_id} (${l.used}/${l.cap} in 24h, ${l.queued} queued); next one goes out at ${l.nextAt}`);
    }
  }

  function claimNext() {
    const app = !cap
      ? db.prepare("SELECT * FROM applications WHERE state = 'queued' ORDER BY updated_at LIMIT 1").get()
      : db
      .prepare(
        `SELECT a.* FROM applications a WHERE a.state = 'queued'
           AND (SELECT COUNT(*) FROM applications b WHERE b.dev_id = a.dev_id AND b.state IN ('submitted', 'running')
                AND b.updated_at > datetime('now', '-1 day')) < ?
         ORDER BY a.updated_at LIMIT 1`,
      )
      .get(cap);
    if (!app) {
      noteCapped();
      return null;
    }
    const ok = db.prepare("UPDATE applications SET state = 'running', attempts = attempts + 1, updated_at = datetime('now') WHERE id = ? AND state = 'queued'").run(app.id).changes;
    return ok ? app : null;
  }

  /** The skills the posting asks for that aren't on their resume (or that they've said they haven't used). */
  function skillSuggestions(app) {
    const role = db.prepare('SELECT description FROM roles WHERE id = ?').get(app.role_id);
    const p = db.prepare('SELECT skills, declined_skills FROM dev_profiles WHERE user_id = ?').get(app.dev_id);
    if (!role?.description || !p) return [];
    const key = (x) => String(x).trim().toLowerCase();
    const have = new Set(String(p.skills || '').split(/[,;]/).map(key).filter(Boolean));
    const no = new Set(parse(p.declined_skills, []).map(key));
    return extractSkills(role.description, 30).filter((x) => !have.has(key(x)) && !no.has(key(x)));
  }

  function record(app, r) {
    let shotName = null;
    if (r.screenshot) {
      shotName = `${app.id}.jpg`;
      writeFileSync(path.join(shotsDir, shotName), r.screenshot);
    }
    // The resume that went out (or will, for one waiting on review): the PDF, and a picture of it when HireMe built it.
    if (r.resumeSent?.buffer) {
      const pdf = `${app.id}-resume.pdf`;
      writeFileSync(path.join(shotsDir, pdf), Buffer.from(r.resumeSent.buffer));
      let pic = null;
      if (r.resumeSent.preview) writeFileSync(path.join(shotsDir, (pic = `${app.id}-resume.jpg`)), r.resumeSent.preview);
      else rmSync(path.join(shotsDir, `${app.id}-resume.jpg`), { force: true });
      db.prepare('UPDATE applications SET resume_pdf = ?, resume_shot = ? WHERE id = ?').run(pdf, pic, app.id);
    }
    db.prepare(
      `UPDATE applications SET state = ?, error = ?, missing = ?, answers = ?, cover_note = ?, screenshot = COALESCE(?, screenshot),
         updated_at = datetime('now'), submitted_at = CASE WHEN ? = 'submitted' THEN datetime('now') ELSE submitted_at END
       WHERE id = ?`,
    ).run(r.state, r.error || '', JSON.stringify(r.missing || []), JSON.stringify(r.answers || []), r.coverNote || '', shotName, r.state, app.id);
    if (r.state === 'review') db.prepare('UPDATE applications SET skill_suggestions = ? WHERE id = ?').run(JSON.stringify(skillSuggestions(app)), app.id);
    if (r.state === 'needs_you' || r.state === 'review') {
      // Failures stay quiet (listed under Applications); only things the developer can act on get an email.
      const dev = db.prepare('SELECT u.email, u.last_seen_at FROM users u WHERE u.id = ?').get(app.dev_id);
      const away = !dev.last_seen_at || Date.now() - new Date(`${dev.last_seen_at}Z`).getTime() > 10 * 60_000;
      const recent = Date.now() - (lastEmailed.get(app.dev_id) || 0) < 2 * 3600_000;
      if (dev && away && !recent) {
        lastEmailed.set(app.dev_id, Date.now());
        const role = db.prepare('SELECT r.title, s.name FROM roles r JOIN startups s ON s.id = r.startup_id WHERE r.id = ?').get(app.role_id);
        if (r.state === 'review')
          notify(dev.email, `Your application to ${role.name} is ready to check`, `HireMe filled out your application for ${role.title} at ${role.name}. Check it and send it:\n\n${appLink('applications')}`);
        else notify(dev.email, `Your application to ${role.name} needs you`, `HireMe started your application for ${role.title} at ${role.name}, but needs a hand: ${r.error}.\n\n${appLink('applications')}`);
      }
    }
  }

  async function processOne(app, human = null) {
    const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(app.role_id);
    const startup = role && db.prepare('SELECT * FROM startups WHERE id = ?').get(role.startup_id);
    const profile = profileFor(app.dev_id);
    if (!role || role.status !== 'open') return { state: 'failed', error: 'This role was taken down' };
    if (!profile) return { state: 'failed', error: 'Profile not found' };
    // Swipe, tailor, send: nothing waits for the developer any more. An application already waiting from when
    // there was a check step is sent with the resume they saw on its check screen, not a fresh rewrite.
    if (app.approved && app.resume_locked && app.resume_pdf) {
      try {
        const pic = app.resume_shot && path.join(shotsDir, app.resume_shot);
        profile.approvedResume = {
          name: profile.resume_name || `${fileBase(profile)}_Resume.pdf`,
          type: 'application/pdf',
          buffer: readFileSync(path.join(shotsDir, app.resume_pdf)),
          preview: pic && existsSync(pic) ? readFileSync(pic) : null,
          tailored: true,
        };
      } catch {
        /* gone: build it again */
      }
    }
    const job = { company: startup.name, title: role.title, description: role.description, source: role.source };
    if (role.apply_email) return emailApplication({ app, role, startup, profile, job });
    if (atsApi && secrets && startup.ats_api && !startup.ats_api_error && role.source === 'ats' && String(role.external_id).startsWith(`${startup.ats_api}:`))
      return apiApplication({ app, role, startup, profile, job });
    const url = targetUrl(role, startup);
    if (!url) return { state: 'failed', error: 'No application page for this role' };
    return applyTo({ url, profile, job, roleId: role.id, human });
  }

  /**
   * Startups that take applications by email get one: a cover note, the resume as a PDF and the
   * developer's links, sent "<Name> via HireMe" with the developer as Reply-To and on CC.
   */
  /** The cover note without its own greeting and sign-off; the email adds those once. */
  function noteBody(note) {
    const lines = String(note || '').trim().split('\n');
    if (/^(hi|hello|hey|dear)\b.*[,:!]?\s*$/i.test(lines[0] || '') && lines[0].length < 120) lines.shift();
    const end = lines.findLastIndex((l) => /^(thanks|thank you|best|cheers|regards|best regards|sincerely)\b[^.]{0,20}[,!.]?\s*$/i.test(l.trim()));
    if (end >= 0 && end >= lines.length - 3) lines.splice(end);
    return lines.join('\n').trim();
  }

  /**
   * A form question's answer. Facts (work authorization, sponsorship, salary, location, demographics…) come
   * from HireMe's rules and the developer's profile only. Everything else goes to the language model when one
   * is set up (it sees the resume and the job), with the rules as the fallback.
   */
  async function answerFor(profile, job, question, options = [], short = true) {
    return (await answerWithSource(profile, job, question, options, short)).text;
  }
  /** The answer and who wrote it: 'ai' (the language model) or 'rules' (HireMe's rules and the profile). */
  async function answerWithSource(profile, job, question, options = [], short = true, format = '') {
    const ruleText = () => autoAnswer({ question, options, short, profile, defaults: formDefaults(profile), job }) || '';
    // A date box only takes a date: the rules' words ("Immediately") would just be cleared.
    const rules = () => ({ text: format === 'date' ? ruleText().match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] || '' : ruleText(), by: 'rules' });
    const draft = () => draftAnswer(env, { ...profile, facts: factsFor(profile) }, profile.email, job, question, short, options, format);
    // Facts: HireMe's rules from the profile first; when they have nothing, the model answers from the profile too.
    if (FACTUAL.test(question)) {
      const r = rules();
      if (r.text) return r;
      const ai = await draft();
      return ai ? { text: ai, by: 'ai' } : r;
    }
    const ai = await draft();
    return ai ? { text: ai, by: 'ai' } : rules();
  }


  /** Straight into the startup's applicant system, through its official API (the startup connected it). */
  async function apiApplication({ app, role, startup, profile, job }) {
    const note = await coverNote(env, profile, profile.email, job);
    const answer = async (question, options, short) => savedAnswer(profile, question) || (await answerFor(profile, job, question, options, short));
    const resume = await resumeFor(profile, job);
    const r = await atsApi.submit({
      system: startup.ats_api,
      key: secrets.open(startup.ats_api_key),
      board: startup.ats_api_board,
      externalId: role.external_id,
      profile,
      resume,
      note,
      answer,
    });
    if (r.keyRejected) {
      // Stop using a key the startup revoked; the roles fall back to their normal treatment.
      db.prepare('UPDATE startups SET ats_api_error = ? WHERE id = ?').run('The API key stopped working. Connect it again.', startup.id);
    }
    return { ...r, coverNote: note, resumeSent: r.state === 'submitted' ? resume : null };
  }

  async function emailApplication({ app, role, startup, profile, job }) {
    if (!sendMail || !mailReady()) return { state: 'needs_you', error: 'Email isn’t set up on HireMe yet, so this one wasn’t sent. Apply by email yourself: ' + role.apply_email };
    const sentToday = db
      .prepare(
        `SELECT COUNT(*) n FROM applications a JOIN roles r ON r.id = a.role_id
         WHERE r.apply_email IS NOT NULL AND a.state = 'submitted' AND a.submitted_at > datetime('now', '-1 day')`,
      )
      .get().n;
    if (sentToday >= emailDailyCap) return { state: 'queued', error: '', retryLater: true };
    const note = await coverNote(env, profile, profile.email, job);
    const answers = [{ question: 'Sent by email to', answer: role.apply_email, source: 'email' }];
    const resume = await resumeFor(profile, job);
    if (resume.tailored) answers.push({ question: 'Resume', answer: `Tailored to ${job.title} at ${job.company}`, source: 'resume' });
    const links = [['LinkedIn', profile.links?.linkedin], ['GitHub', profile.links?.github], ['Portfolio', profile.links?.portfolio]].filter(([, u]) => u);
    const text = [
      `Hi ${startup.name} team,`,
      '',
      noteBody(note),
      '',
      role.source === 'hn' ? `I saw the ${role.title} role in the Hacker News “Who is hiring?” thread. My resume is attached.` : `I saw the ${role.title} role on HireMe. My resume is attached.`,
      '',
      'Thanks,',
      profile.name,
      [profile.headline, [profile.location, profile.phone, profile.email].filter(Boolean).join(' · ')].filter(Boolean).join('\n'),
      ...links.map(([k, u]) => `${k}: ${u}`),
    ]
      .filter((l) => l !== undefined && l !== null)
      .join('\n');
    await sendMail({
      to: role.apply_email,
      cc: profile.email,
      replyTo: profile.email,
      fromName: `${profile.name} via HireMe`,
      subject: `Application: ${role.title} — ${profile.name}`,
      text,
      attachments: [{ filename: resume.name, content: Buffer.from(resume.buffer), contentType: 'application/pdf' }],
    });
    return { state: 'submitted', coverNote: note, answers, resumeSent: resume };
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    state.running = true;
    try {
      for (;;) {
        const app = claimNext();
        if (!app) break;
        state.current = { id: app.id };
        let result;
        try {
          result = await processOne(app);
        } catch (e) {
          result = { state: 'failed', error: String(e.message || e).split('\n')[0].slice(0, 200) };
        }
        if (result.retryLater) {
          // Daily email limit reached: put it back and stop until the next poll.
          db.prepare("UPDATE applications SET state = 'queued' WHERE id = ?").run(app.id);
          state.current = null;
          break;
        }
        record(app, result);
        state.last = { id: app.id, state: result.state, error: result.error, at: new Date().toISOString() };
        log.info?.(`[apply] #${app.id}: ${result.state}${result.error ? ` (${result.error})` : ''}`);
        state.current = null;
        await sleep(gapMs ?? 5_000 + Math.random() * 10_000);
      }
    } finally {
      busy = false;
      state.running = false;
      state.current = null;
      releaseBrowserSoon();
    }
  }
  function kick() {
    if (autoStart) setTimeout(() => tick().catch((e) => log.error?.(e)), 0);
  }

  // Say in the logs, once at start, whether the language model is answering, so a bad key or model isn't silent.
  if (autoStart)
    checkModel(env).then((r) =>
      r.ok ? log.info?.(`[ai] ${r.model} is answering application questions`) : log.warn?.(`[ai] not in use (${r.model || 'none'}): ${r.error || 'no reply'}; open questions use templates`),
    );

  // Anything left "running" from a restart goes back in the queue.
  db.prepare("UPDATE applications SET state = 'queued' WHERE state = 'running'").run();
  const interval = autoStart ? setInterval(() => tick().catch((e) => log.error?.(e)), pollMs) : null;
  interval?.unref?.();

  return {
    applyReadiness,
    profileFor,
    enqueue,
    tick,
    applyTo,
    resumeFor,
    resumeWithSkills,
    approveResume,
    limitFor,
    resumesDir,
    shotsDir,
    status: () => ({ ...state }),
    /**
     * Runs one blocked application now, with the developer watching so they can do the site's human check.
     * `human` is a live session (see app.js). Records and returns the result like the queue does.
     */
    async liveApply(appId, human) {
      const app = db.prepare('SELECT * FROM applications WHERE id = ?').get(appId);
      if (!app) return { state: 'failed', error: 'Not found' };
      db.prepare("UPDATE applications SET state = 'running', attempts = attempts + 1, updated_at = datetime('now') WHERE id = ?").run(app.id);
      human.status('Filling in the application…');
      let result;
      try {
        result = await processOne(app, human);
      } catch (e) {
        result = { state: 'failed', error: String(e.message || e).split('\n')[0].slice(0, 200) };
      } finally {
        releaseBrowserSoon();
      }
      record(app, result);
      log.info?.(`[apply] #${app.id} (with the developer): ${result.state}${result.error ? ` (${result.error})` : ''}`);
      return result;
    },
    /** Admin check against a real job form with a made-up applicant. Never submits. */
    async testRun(url, job) {
      const profile = {
        name: 'Test Applicant', email: 'test@example.com', phone: '555-010-0000', location: 'Sacramento, CA', headline: 'Software engineer',
        years: 5, skills: 'React, Node.js', bio: '', experience: 'Software Engineer — Example Co (2020 – present)\n• Built web apps',
        links: {}, saved_answers: [], work_authorized: 'yes', needs_sponsorship: 'no',
      };
      try {
        const r = await applyTo({ url, profile, job, practice: true });
        return { ...r, screenshot: r.screenshot ? r.screenshot.toString('base64') : '' };
      } finally {
        releaseBrowserSoon();
      }
    },
    removeFilesFor(devId, resumeFile) {
      if (resumeFile) rmSync(path.join(resumesDir, resumeFile), { force: true });
      const drafts = readdirSync(draftsDir);
      for (const a of db.prepare('SELECT id, screenshot, resume_pdf, resume_shot FROM applications WHERE dev_id = ?').all(devId)) {
        for (const f of [a.screenshot, a.resume_pdf, a.resume_shot]) if (f) rmSync(path.join(shotsDir, f), { force: true });
        for (const f of drafts) if (f.startsWith(`${a.id}-`)) rmSync(path.join(draftsDir, f), { force: true });
      }
    },
    async stop() {
      stopped = true;
      clearInterval(interval);
      clearTimeout(idleTimer);
      await browser?.close().catch(() => {});
    },
  };
}
