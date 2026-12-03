import express from 'express';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, MAX_HEADCOUNT, LARGE_HEADCOUNT } from './db.js';
import { createAuth } from './auth.js';
import { createMailer } from './mail.js';
import { siteDomain } from './rules.js';
import { createImporter } from './importer.js';
import { createApplier, applyReadiness, formDefaults, humanCheckable } from './apply/agent.js';
import { parseResume } from './resume-parse.js';
import { imageKind, pdfFromImage } from './apply/pdf-tailor.js';
import { hiringRoutes } from './hiring.js';
import { createSecrets } from './secrets.js';
import { createAtsApi } from './apply/ats-api.js';
import { autoAnswer } from './apply/answers.js';
import { enhanceAnswer } from './apply/ai.js';
import { docKind, sniffDoc } from './documents.js';
import { languageOf } from './lang.js';
import { regionLimit, livesInRegion, regionName } from './regions.js';
import { createFindMe } from './findme.js';

const WEB_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');

const str = (v, max) => String(v ?? '').trim().slice(0, max);
const int = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const oneOf = (v, list, fallback) => (list.includes(v) ? v : fallback);
const skillList = (s) =>
  String(s || '')
    .split(/[,\n]/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
const parse = (s, fallback) => {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
};
const cleanUrl = (u) => {
  const s = str(u, 300);
  if (!s) return '';
  const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try {
    return new URL(withProto).protocol.startsWith('http') ? withProto : '';
  } catch {
    return '';
  }
};

const REPORT_REASONS = ['recruiter', 'too_big', 'closed', 'spam', 'other'];
const HIDE_AFTER_REPORTS = 3;

/**
 * @param opts.mailer      email sender (tests pass a fake)
 * @param opts.publicUrl   e.g. https://hireme.example — used in emails and cookie security
 * @param opts.adminEmails people who see reports and run the importer
 */
export function createApp(
  db = openDb(),
  {
    mailer = createMailer(),
    publicUrl = process.env.PUBLIC_URL?.replace(/\/$/, ''),
    adminEmails = String(process.env.ADMIN_EMAILS || '').split(','),
    production = process.env.NODE_ENV === 'production',
    log = console,
    ipLimit = 12, // sign-in emails per IP per 15 minutes
    fetchImpl = fetch, // used by the job importer
    dataDir = path.dirname(process.env.DB_PATH || path.resolve('data', 'hireme.db')), // resumes and screenshots
    applierOptions = {},
    googleClientId = process.env.GOOGLE_CLIENT_ID || '',
    findMe = null, // GitHub lookup for "Find me" (tests pass a fake)
  } = {},
) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.locals.db = db;
  app.locals.mailer = mailer;
  const importer = createImporter(db, { fetchImpl, log });
  app.locals.importer = importer;
  const secrets = createSecrets({ dataDir });
  const atsApi = createAtsApi({ fetchImpl });
  const applier = createApplier(db, {
    dataDir,
    secrets,
    atsApi,
    log,
    notify: (to, subject, text) => mailer.send({ to, subject, text }).catch(() => {}),
    sendMail: (msg) => mailer.send(msg),
    mailReady: () => mailer.configured || !production,
    appLink: (hash) => `${publicUrl || ''}/#/${hash}`,
    ...applierOptions,
  });
  app.locals.applier = applier;

  const auth = createAuth(db, { mailer, publicUrl, adminEmails, production, log, ipLimit, googleClientId, fetchImpl, claimGuest });
  const { requireUser, requireRole, requireAdmin } = auth;

  // File uploads are the only big request bodies: a resume (PDF up to 4 MB, image up to 12 MB) or a document a
  // form asked for (up to 8 MB), sent as base64, which is about a third bigger.
  const smallJson = express.json({ limit: '200kb' });
  const bigJson = express.json({ limit: '17mb' });
  app.use((req, res, next) => (req.path === '/api/profile/resume' || req.path === '/api/profile/documents' ? bigJson : smallJson)(req, res, next));
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    res.set('X-Frame-Options', 'DENY');
    next();
  });
  app.use('/api', auth.middleware);
  auth.routes(app);

  const notify = (to, subject, text) =>
    mailer.send({ to, subject, text }).catch((e) => log.warn?.(`email to ${to} failed: ${e.message}`));
  const link = (req, hash) => `${auth.baseUrl(req)}/#/${hash}`;

  // ---------- shared lookups ----------
  // The kinds of jobs a developer wants in their deck: Remote, Hybrid, On-site (any of them; none ticked means all).
  const MODES = ['remote', 'hybrid', 'onsite'];
  const modeList = (v) => String(v || '').split(',').filter((m) => MODES.includes(m));
  // Full-time and/or contract & part-time jobs (a role that doesn't say counts as full-time).
  const JOB_TYPES = ['fulltime', 'contract'];
  const typeList = (v) => String(v || '').split(',').filter((t) => JOB_TYPES.includes(t));
  const typeOf = (employment) => (employment === 'contract' || employment === 'parttime' ? 'contract' : 'fulltime');
  /** From a profile save: the ticked modes, or (older clients and onboarding) the one work_pref they chose. */
  function workModes(b) {
    const ticked = Array.isArray(b.work_modes) ? MODES.filter((m) => b.work_modes.includes(m)) : [];
    if (ticked.length) return ticked;
    return MODES.includes(b.work_pref) ? [b.work_pref] : MODES;
  }
  const getProfile = (userId) => {
    const p = db.prepare('SELECT * FROM dev_profiles WHERE user_id = ?').get(userId);
    return p
      ? {
          ...p,
          links: parse(p.links, {}),
          visible: !!p.visible,
          auto_apply: undefined,
          work_modes: modeList(p.work_modes).length ? modeList(p.work_modes) : MODES,
          include_larger: !!p.include_larger,
          job_types: typeList(p.job_types).length ? typeList(p.job_types) : JOB_TYPES,
          tailor_resume: p.tailor_resume !== 0,
          saved_answers: parse(p.saved_answers, []),
          documents: parse(p.documents, []).map(({ kind, name }) => ({ kind, name })),
          resume_file: undefined,
          has_resume: !!p.resume_file,
          form_defaults: formDefaults(p), // what HireMe will actually answer, defaults filled in
        }
      : null;
  };
  const profileComplete = (p) => !!(p && p.name && p.headline && p.skills);
  // ---------- me ----------
  app.get('/api/health', (_req, res) => res.json({ ok: true, email: mailer.configured }));
  // Public settings the web app needs before sign-in. The Google client ID is public by design.
  app.get('/api/config', (_req, res) => res.json({ googleClientId: googleClientId || null }));

  app.get('/api/me', (req, res) => {
    if (!req.user) return res.json({ user: null });
    const u = req.user;
    const profile = getProfile(u.id);
    const out = {
      user: { ...u, isGuest: !!u.isGuest, pendingEmail: u.pendingEmail || '' },
      profile,
      profileComplete: profileComplete(profile),
      counts: {
        needsYou: db.prepare("SELECT COUNT(*) n FROM applications WHERE dev_id = ? AND state = 'needs_you'").get(u.id).n,
        toReview: db.prepare("SELECT COUNT(*) n FROM applications WHERE dev_id = ? AND state = 'review'").get(u.id).n,
      },
    };
    if (u.isAdmin) out.counts.openReports = db.prepare('SELECT COUNT(*) n FROM reports WHERE resolved = 0').get().n;
    res.json(out);
  });

  // ---------- guests ----------
  /**
   * A guest (someone who started without signing up) just signed in as `userId`. Moves the guest's
   * profile and swipes over unless the account already has a finished profile, then sends the
   * applications the guest swiped right on (swiping right is the go-ahead).
   * Returns the startups HireMe started applying to.
   */
  function claimGuest(guestId, userId) {
    const liked = db.prepare('SELECT role_id FROM dev_swipes WHERE dev_id = ? AND liked = 1').all(guestId).map((r) => r.role_id);
    if (guestId !== userId) {
      const gp = db.prepare('SELECT * FROM dev_profiles WHERE user_id = ?').get(guestId);
      const tp = db.prepare('SELECT * FROM dev_profiles WHERE user_id = ?').get(userId);
      if (gp && !profileComplete(tp)) {
        if (tp?.resume_file && !gp.resume_file) db.prepare('UPDATE dev_profiles SET resume_file = ?, resume_name = ? WHERE user_id = ?').run(tp.resume_file, tp.resume_name, guestId);
        else if (tp?.resume_file) applier.removeFilesFor(userId, tp.resume_file);
        db.prepare('DELETE FROM dev_profiles WHERE user_id = ?').run(userId);
        db.prepare('UPDATE dev_profiles SET user_id = ? WHERE user_id = ?').run(userId, guestId);
      } else if (gp) {
        // Keep the account's own profile; take the guest's resume and apply settings if it has none.
        if (gp.resume_file && !tp.resume_file) db.prepare('UPDATE dev_profiles SET resume_file = ?, resume_name = ? WHERE user_id = ?').run(gp.resume_file, gp.resume_name, userId);
        else if (gp.resume_file) applier.removeFilesFor(guestId, gp.resume_file);
        db.prepare(
          `UPDATE dev_profiles SET phone = COALESCE(NULLIF(phone, ''), ?),
             work_authorized = COALESCE(NULLIF(work_authorized, ''), ?), needs_sponsorship = COALESCE(NULLIF(needs_sponsorship, ''), ?),
             us_citizen = COALESCE(NULLIF(us_citizen, ''), ?) WHERE user_id = ?`,
        ).run(gp.phone, gp.work_authorized, gp.needs_sponsorship, gp.us_citizen, userId);
      }
      db.prepare('UPDATE OR IGNORE dev_swipes SET dev_id = ? WHERE dev_id = ?').run(userId, guestId);
      db.prepare('UPDATE OR IGNORE reports SET reporter_id = ? WHERE reporter_id = ?').run(userId, guestId);
      db.prepare('DELETE FROM users WHERE id = ? AND is_guest = 1').run(guestId);
    }
    return { sent: sendLiked(userId, liked) };
  }

  /**
   * The same job at the same company already applied to under another listing (a re-post gets a new id):
   * applying again would be a double application.
   */
  /** The biggest company a developer's deck includes: 50, or up to 1,000 with "Include companies over 50 people" on. */
  const maxFor = (userId) => (db.prepare('SELECT include_larger FROM dev_profiles WHERE user_id = ?').get(userId)?.include_larger ? LARGE_HEADCOUNT : MAX_HEADCOUNT);
  const SAME_JOB_APPLIED = `EXISTS (SELECT 1 FROM applications a2 JOIN roles r2 ON r2.id = a2.role_id
      WHERE a2.dev_id = @dev AND a2.role_id != r.id AND a2.state IN ('submitted', 'self_applied')
        AND r2.startup_id = r.startup_id AND lower(trim(r2.title)) = lower(trim(r.title))
        AND lower(trim(r2.location)) = lower(trim(r.location)))`; // same title elsewhere is a different opening
  const appliedToSameJob = (devId, roleId) => !!db.prepare(`SELECT 1 FROM roles r WHERE r.id = @role AND ${SAME_JOB_APPLIED}`).get({ dev: devId, role: roleId });
  /** Queue an application, unless they already applied to this job under another listing (kept, marked as such). */
  function enqueueOnce(devId, roleId) {
    if (!appliedToSameJob(devId, roleId)) return applier.enqueue(devId, roleId);
    db.prepare("INSERT OR IGNORE INTO applications (dev_id, role_id, state, error) VALUES (?, ?, 'canceled', 'Already applied to this job at this company')").run(devId, roleId);
    return db.prepare('SELECT * FROM applications WHERE dev_id = ? AND role_id = ?').get(devId, roleId);
  }

  /** Recent right swipes HireMe hasn't applied to yet (never tried, so a canceled one isn't sent again). */
  const unsentLiked = (userId) =>
    db
      .prepare(
        `SELECT d.role_id FROM dev_swipes d WHERE d.dev_id = ? AND d.liked = 1 AND d.created_at > datetime('now', '-14 days')
           AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.dev_id = d.dev_id AND a.role_id = d.role_id)`,
      )
      .all(userId)
      .map((r) => r.role_id);

  /** Swiping right is the go-ahead: queues applications for these roles once the developer is ready. */
  function sendLiked(userId, roleIds) {
    const p = applier.profileFor(userId);
    if (!roleIds.length || applyReadiness(p).length) return [];
    const sent = [];
    for (const id of roleIds) {
      const role = db
        .prepare(`SELECT r.id, s.name FROM roles r JOIN startups s ON s.id = r.startup_id WHERE r.id = @id AND ${LIVE}`)
        .get({ id, max: maxFor(userId) });
      const already = db.prepare('SELECT 1 FROM applications WHERE dev_id = ? AND role_id = ?').get(userId, id);
      if (role && !already) {
        if (enqueueOnce(userId, id)?.state === 'canceled') continue;
        sent.push(role.name);
      }
    }
    return sent;
  }

  /** Guests who never added an email: dropped after 30 days without a visit. */
  app.locals.cleanupGuests = () => {
    const old = db
      .prepare("SELECT u.id, p.resume_file FROM users u LEFT JOIN dev_profiles p ON p.user_id = u.id WHERE u.is_guest = 1 AND COALESCE(u.last_seen_at, u.created_at) < datetime('now', '-30 days')")
      .all();
    for (const g of old) {
      applier.removeFilesFor(g.id, g.resume_file);
      db.prepare('DELETE FROM users WHERE id = ?').run(g.id);
    }
    return old.length;
  };

  app.delete('/api/me', requireUser, (req, res) => {
    applier.removeFilesFor(req.user.id, db.prepare('SELECT resume_file FROM dev_profiles WHERE user_id = ?').get(req.user.id)?.resume_file);
    db.prepare('DELETE FROM users WHERE id = ?').run(req.user.id);
    res.append('Set-Cookie', 'hm_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    res.status(204).end();
  });

  // ---------- developer profile ----------
  app.get('/api/profile', requireRole('dev'), (req, res) => {
    const p = getProfile(req.user.id);
    res.json(p ? { ...p, applyMissing: applyReadiness(applier.profileFor(req.user.id)) } : {});
  });

  app.put('/api/profile', requireRole('dev'), (req, res) => {
    const b = req.body || {};
    const links = {
      github: cleanUrl(b.links?.github),
      linkedin: cleanUrl(b.links?.linkedin),
      portfolio: cleanUrl(b.links?.portfolio),
    };
    const p = {
      name: str(b.name, 80),
      headline: str(b.headline, 120),
      location: str(b.location, 80),
      work_modes: workModes(b).join(','),
      include_larger: b.include_larger ? 1 : 0,
      job_types: (Array.isArray(b.job_types) && JOB_TYPES.filter((t) => b.job_types.includes(t)).length ? JOB_TYPES.filter((t) => b.job_types.includes(t)) : JOB_TYPES).join(','),
      years: int(b.years),
      skills: skillList(b.skills).slice(0, 30).join(', '),
      bio: str(b.bio, 1500),
      experience: str(b.experience, 6000),
      links: JSON.stringify(links),
      salary_min: int(b.salary_min),
      visible: b.visible === false ? 0 : 1,
      phone: str(b.phone, 40),
      work_authorized: oneOf(b.work_authorized, ['yes', 'no'], ''),
      needs_sponsorship: oneOf(b.needs_sponsorship, ['yes', 'no'], ''),
      us_citizen: oneOf(b.us_citizen, ['yes', 'no'], ''),
      auto_apply: 1,
      form_salary: str(b.form_salary, 80),
      form_notice: str(b.form_notice, 60),
      form_relocate: oneOf(b.form_relocate, ['yes', 'no'], ''),
      form_onsite: oneOf(b.form_onsite, ['yes', 'no'], ''),
      tailor_resume: b.tailor_resume === false ? 0 : 1,
      saved_answers: JSON.stringify(
        (Array.isArray(b.saved_answers) ? b.saved_answers : [])
          .map((a) => ({ question: str(a?.question, 300), answer: str(a?.answer, 2000) }))
          .filter((a) => a.question && a.answer)
          .slice(0, 100),
      ),
    };
    p.work_pref = p.work_modes.includes(',') ? 'any' : p.work_modes;
    db.prepare(
      `INSERT INTO dev_profiles (user_id, name, headline, location, work_pref, years, skills, bio, experience, links, salary_min, visible,
         phone, work_authorized, needs_sponsorship, us_citizen, auto_apply, saved_answers, form_salary, form_notice, form_relocate, form_onsite, tailor_resume, work_modes, include_larger, job_types)
       VALUES (@user_id, @name, @headline, @location, @work_pref, @years, @skills, @bio, @experience, @links, @salary_min, @visible,
         @phone, @work_authorized, @needs_sponsorship, @us_citizen, @auto_apply, @saved_answers, @form_salary, @form_notice, @form_relocate, @form_onsite, @tailor_resume, @work_modes, @include_larger, @job_types)
       ON CONFLICT (user_id) DO UPDATE SET name=@name, headline=@headline, location=@location, work_pref=@work_pref, years=@years,
         skills=@skills, bio=@bio, experience=@experience, links=@links, salary_min=@salary_min, visible=@visible,
         phone=@phone, work_authorized=@work_authorized, needs_sponsorship=@needs_sponsorship, us_citizen=@us_citizen, auto_apply=@auto_apply,
         saved_answers=@saved_answers, form_salary=@form_salary, form_notice=@form_notice, form_relocate=@form_relocate,
         form_onsite=@form_onsite, tailor_resume=@tailor_resume, work_modes=@work_modes, include_larger=@include_larger, job_types=@job_types,
         updated_at=datetime('now')`,
    ).run({ user_id: req.user.id, ...p });
    const saved = getProfile(req.user.id);
    // Right swipes that were waiting on missing details go out now that they're filled in.
    const sent = req.user.isGuest ? [] : sendLiked(req.user.id, unsentLiked(req.user.id));
    if (!req.user.isGuest) requeueAnswered(req.user.id); // e.g. citizenship now set: waiting forms can go
    res.json({ ...saved, complete: profileComplete(saved), applyMissing: applyReadiness(applier.profileFor(req.user.id)), sent });
  });

  // ---------- resume file ----------
  // Upload works before the profile is saved (setup can start from a resume); the deck stays
  // locked until name, headline and skills are saved.
  // With { parse: true } the response carries suggested profile fields read from the PDF.
  // "Find me": GitHub accounts that look like the developer's (and the LinkedIn they link to). Nothing is
  // saved here; the developer confirms one in the app.
  // Brave bills per search beyond a $5 monthly credit (~1,000 searches). Stop at BRAVE_MONTHLY_LIMIT (default
  // 900) so there's never a bill; "Find me" then falls back to GitHub, the developer's website and Paste.
  const braveLimit = Number(process.env.BRAVE_MONTHLY_LIMIT) || 900;
  const spendSearch = () => {
    const key = `brave_searches:${new Date().toISOString().slice(0, 7)}`;
    const used = Number(db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value || 0);
    if (used >= braveLimit) return false;
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(used + 1));
    return true;
  };
  const finder = findMe || createFindMe({ fetchImpl, log, spendSearch });
  app.post('/api/profile/find-links', requireUser, async (req, res) => {
    if (auth.limited(`findme:${req.user.id}`, 15, 24 * 3600_000)) return res.status(429).json({ error: 'That’s a lot of searches today. Try again tomorrow.' });
    const p = getProfile(req.user.id) || {};
    const name = str(req.body?.name, 120) || p.name || '';
    const emails = [req.user.email, p.email, str(req.body?.email, 254)].filter(Boolean);
    const location = str(req.body?.location, 120) || p.location || '';
    if (!name.trim() && !emails.some((e) => /@/.test(e) && !/\.invalid$/.test(e))) return res.status(400).json({ error: 'Add your name first, so HireMe knows who to look for' });
    try {
      const site = str(req.body?.website, 300) || p.links?.portfolio || '';
      // "Find me" next to the GitHub box only needs GitHub; next to the LinkedIn box it also reads their site and searches.
      const githubOnly = req.body?.only === 'github';
      const [candidates, fromSite, linkedinMatches] = await Promise.all([
        finder.find({ name, emails, location }),
        githubOnly ? '' : (finder.linkedinFromSite?.(site).catch(() => '') ?? ''),
        githubOnly ? null : (finder.searchLinkedin?.({ name, location }).catch((e) => (log.warn?.(`[findme] LinkedIn search: ${e.message}`), [])) ?? null),
      ]);
      res.json({
        candidates,
        linkedin: fromSite ? { url: fromSite, from: site.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/.*$/, '') } : null,
        linkedinMatches, // null when no search key is set up
        linkedinSearch: { enabled: linkedinMatches != null, name: name.trim().split(/\s+/).length >= 2 ? name.trim() : '' },
      });
    } catch (e) {
      log.warn?.(`[findme] ${e.message}`);
      res.status(e.busy ? 503 : 502).json({ error: e.busy ? e.message : 'Couldn’t reach GitHub. Try again in a minute.' });
    }
  });

  app.post('/api/profile/resume', requireRole('dev'), async (req, res) => {
    let buf = Buffer.from(String(req.body?.data || ''), 'base64');
    const image = imageKind(buf);
    if (!image && (buf.length < 100 || buf.subarray(0, 4).toString() !== '%PDF')) return res.status(400).json({ error: 'Upload your resume as a PDF or an image (PNG or JPG)' });
    if (image ? buf.length > 12 * 1024 * 1024 : buf.length > 4 * 1024 * 1024) return res.status(400).json({ error: `That ${image ? 'image' : 'PDF'} is over ${image ? 12 : 4} MB` });
    if (req.body?.parse && auth.limited(`resume:${req.user.id}`, 20, 24 * 3600_000))
      return res.status(429).json({ error: 'That’s a lot of resumes today. Try again tomorrow.' });
    if (image) {
      // Job forms take PDFs, and applicant systems need text: the picture becomes a PDF of itself with a text layer.
      const tmp = mkdtempSync(path.join(tmpdir(), 'hireme-img-'));
      try {
        writeFileSync(path.join(tmp, `in.${image}`), buf);
        await pdfFromImage(path.join(tmp, `in.${image}`), path.join(tmp, 'out.pdf'));
        buf = readFileSync(path.join(tmp, 'out.pdf'));
      } catch (e) {
        log.warn?.(`resume image failed: ${e.message}`);
        return res.status(400).json({ error: 'Couldn’t read that image. Try a clearer screenshot, or upload the PDF.' });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
    db.prepare('INSERT OR IGNORE INTO dev_profiles (user_id) VALUES (?)').run(req.user.id);
    const file = `${req.user.id}-${Date.now()}.pdf`;
    const old = db.prepare('SELECT resume_file FROM dev_profiles WHERE user_id = ?').get(req.user.id)?.resume_file;
    writeFileSync(path.join(applier.resumesDir, file), buf);
    if (old) rmSync(path.join(applier.resumesDir, old), { force: true });
    const raw = str(req.body?.name, 120).replace(/[^\w .()-]/g, '').replace(/(\.(pdf|png|jpe?g|webp))+$/i, '').trim();
    const name = `${raw || 'Resume'}.pdf`;
    db.prepare('UPDATE dev_profiles SET resume_file = ?, resume_name = ? WHERE user_id = ?').run(file, name, req.user.id);
    if (!req.body?.parse) return res.json({ resume_name: name });
    const parsed = await parseResume(buf, { log, hints: { fileName: req.body?.name, email: req.user.email } });
    res.json({ resume_name: name, parsed: parsed.fields, unreadable: parsed.empty });
  });
  // Reads the resume they've uploaded and suggests profile fields from it (the app fills them in for review).
  app.post('/api/profile/resume/fill', requireRole('dev'), async (req, res) => {
    const p = db.prepare('SELECT resume_file, resume_name FROM dev_profiles WHERE user_id = ?').get(req.user.id);
    if (!p?.resume_file) return res.status(404).json({ error: 'Upload your resume first' });
    if (auth.limited(`resume:${req.user.id}`, 20, 24 * 3600_000)) return res.status(429).json({ error: 'That’s a lot of resumes today. Try again tomorrow.' });
    let buf;
    try {
      buf = readFileSync(path.join(applier.resumesDir, p.resume_file));
    } catch {
      return res.status(404).json({ error: 'Your resume file is missing. Upload it again.' });
    }
    const parsed = await parseResume(buf, { log, hints: { fileName: p.resume_name, email: req.user.email } });
    res.json({ resume_name: p.resume_name, parsed: parsed.fields, unreadable: parsed.empty });
  });

  app.get('/api/profile/resume', requireRole('dev'), (req, res) => {
    const p = db.prepare('SELECT resume_file, resume_name FROM dev_profiles WHERE user_id = ?').get(req.user.id);
    if (!p?.resume_file) return res.status(404).json({ error: 'No resume uploaded' });
    res.type('application/pdf').set('Content-Disposition', `inline; filename="${p.resume_name || 'Resume.pdf'}"`).sendFile(path.join(applier.resumesDir, p.resume_file));
  });
  /** A document a form asked for (transcript, portfolio…): kept for every later form that asks for the same kind. */
  app.post('/api/profile/documents', requireRole('dev'), (req, res) => {
    const kind = docKind(req.body?.question) || docKind(`upload ${str(req.body?.question, 200)}`);
    if (!kind) return res.status(400).json({ error: 'Say which document this is' });
    const buf = Buffer.from(String(req.body?.data || ''), 'base64');
    if (buf.length > 8 * 1024 * 1024) return res.status(400).json({ error: 'That file is over 8 MB' });
    const fileName = str(req.body?.name, 120).replace(/[^\w .()-]/g, '').trim();
    const sniff = buf.length >= 20 ? sniffDoc(buf, fileName) : null;
    if (!sniff) return res.status(400).json({ error: 'Upload a PDF, Word document, image or text file' });
    db.prepare('INSERT OR IGNORE INTO dev_profiles (user_id) VALUES (?)').run(req.user.id);
    const docs = parse(db.prepare('SELECT documents FROM dev_profiles WHERE user_id = ?').get(req.user.id)?.documents, []);
    for (const d of docs.filter((d) => d.kind === kind)) rmSync(path.join(applier.resumesDir, d.file), { force: true });
    const file = `doc-${req.user.id}-${Date.now()}.${sniff.ext}`;
    writeFileSync(path.join(applier.resumesDir, file), buf);
    const name = /\.\w{2,4}$/.test(fileName) ? fileName : `${fileName || kind}.${sniff.ext}`;
    const next = [...docs.filter((d) => d.kind !== kind), { kind, name, type: sniff.type, file }];
    db.prepare('UPDATE dev_profiles SET documents = ? WHERE user_id = ?').run(JSON.stringify(next), req.user.id);
    res.json({ kind, name, requeued: requeueAnswered(req.user.id) });
  });

  app.delete('/api/profile/resume', requireRole('dev'), (req, res) => {
    const p = db.prepare('SELECT resume_file FROM dev_profiles WHERE user_id = ?').get(req.user.id);
    if (p?.resume_file) rmSync(path.join(applier.resumesDir, p.resume_file), { force: true });
    db.prepare('UPDATE dev_profiles SET resume_file = NULL, resume_name = NULL WHERE user_id = ?').run(req.user.id);
    res.status(204).end();
  });

  // ---------- the deck: open engineering roles at startups with 50 or fewer people ----------
  // A role is in the deck if its company is listed (not hidden or removed) and it has an application page.
  const LIVE = "r.status = 'open' AND r.apply_url IS NOT NULL AND s.status IN ('listed', 'approved') AND s.headcount <= @max";

  // Roles in the deck: startups that take applications by email (always), plus the form systems that are on.
  // All are on unless an admin switches one off; a form HireMe can't get through fails quietly.
  const FORM_SYSTEMS = ['ashby', 'greenhouse', 'lever', 'workable', 'other'];
  // A form system added after an admin saved their choices starts on (they never had the chance to switch it off).
  const ADDED_LATER = ['workable'];
  const formSystems = () => {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'form_ats'").get();
    if (!row) return FORM_SYSTEMS;
    const v = parse(row.value, []);
    const seen = parse(db.prepare("SELECT value FROM settings WHERE key = 'form_ats_seen'").get()?.value, []);
    const on = Array.isArray(v) ? v.filter((x) => FORM_SYSTEMS.includes(x)) : [];
    return [...on, ...ADDED_LATER.filter((x) => !seen.includes(x) && !on.includes(x))];
  };
  const systemOf = "COALESCE(NULLIF(s.ats, 'none'), 'other')";
  const SENDABLE = () => {
    const on = formSystems();
    // A startup that connected its applicant system: its board's roles always go through, form systems on or off.
    const viaApi = "(s.ats_api IS NOT NULL AND s.ats_api_error IS NULL AND r.source = 'ats' AND r.external_id LIKE s.ats_api || ':%')";
    return `(r.apply_email IS NOT NULL OR ${viaApi}${on.length ? ` OR ${systemOf} IN (${on.map((x) => `'${x}'`).join(', ')})` : ''})`;
  };

  /**
   * Where the live roles went, for one developer: { live, liked, passed, sameJob, reported, otherLanguage,
   * otherRegion, otherMode, left }. Shown when their deck runs out, so "1,000 roles, none for me" explains itself.
   */
  app.get('/api/deck/summary', requireRole('dev'), (req, res) => {
    const me = getProfile(req.user.id);
    const base = `FROM roles r JOIN startups s ON s.id = r.startup_id WHERE ${LIVE} AND ${SENDABLE()}`;
    const max = maxFor(req.user.id);
    const n = (extra) => db.prepare(`SELECT COUNT(*) n ${base} AND ${extra}`).get({ max, me: req.user.id }).n;
    const swiped = (liked) => `EXISTS (SELECT 1 FROM dev_swipes d WHERE d.role_id = r.id AND d.dev_id = @me AND d.liked = ${liked})`;
    const notSwiped = 'NOT EXISTS (SELECT 1 FROM dev_swipes d WHERE d.role_id = r.id AND d.dev_id = @me)';
    const reported = "EXISTS (SELECT 1 FROM reports x WHERE x.reporter_id = @me AND x.target_type = 'startup' AND x.target_id = s.id)";
    const sameJob = SAME_JOB_APPLIED.replace('@dev', '@me');
    const out = {
      live: db.prepare(`SELECT COUNT(*) n ${base}`).get({ max }).n,
      liked: n(swiped(1)),
      passed: n(swiped(0)),
      sameJob: n(`${notSwiped} AND ${sameJob}`),
      reported: n(`${notSwiped} AND NOT ${sameJob} AND ${reported}`),
      otherLanguage: 0,
      otherRegion: 0,
      otherMode: 0,
      otherType: 0,
      left: 0,
    };
    const rows = db
      .prepare(`SELECT r.title, r.description, r.location, r.work_mode, r.lang, r.employment ${base} AND ${notSwiped} AND NOT ${sameJob} AND NOT ${reported}`)
      .all({ max, me: req.user.id });
    const modes = new Set(me?.work_modes || []);
    const types = new Set(me?.job_types || JOB_TYPES);
    for (const r of rows) {
      if (r.lang && r.lang !== 'en') out.otherLanguage++;
      else if (!livesInRegion(me?.location, regionLimit(r))) out.otherRegion++;
      else if (!modes.has(r.work_mode)) out.otherMode++;
      else if (!types.has(typeOf(r.employment))) out.otherType++;
      else out.left++;
    }
    res.json(out);
  });

  app.get('/api/deck', requireRole('dev'), (req, res) => {
    const me = getProfile(req.user.id);
    if (!profileComplete(me)) return res.status(409).json({ error: 'Finish your profile first', needsProfile: true });
    const mine = new Set(skillList(me.skills));
    const declinedKeys = new Set(parse(db.prepare('SELECT declined_skills FROM dev_profiles WHERE user_id = ?').get(req.user.id)?.declined_skills, []).map((k) => String(k).toLowerCase()));
    const rows = db
      .prepare(
        `SELECT r.*, s.name AS s_name, s.website AS s_website, s.domain AS s_domain, s.headcount AS s_headcount, s.stage AS s_stage,
                s.one_liner AS s_one_liner, s.about AS s_about, s.location AS s_location
         FROM roles r JOIN startups s ON s.id = r.startup_id
         WHERE ${LIVE} AND ${SENDABLE()}
           AND NOT EXISTS (SELECT 1 FROM dev_swipes d WHERE d.role_id = r.id AND d.dev_id = @me)
           AND NOT ${SAME_JOB_APPLIED.replace('@dev', '@me')}
           AND NOT EXISTS (SELECT 1 FROM reports x WHERE x.reporter_id = @me AND x.target_type = 'startup' AND x.target_id = s.id)
         ORDER BY COALESCE(r.posted_at, r.created_at) DESC LIMIT 2000`,
      )
      .all({ me: req.user.id, max: maxFor(req.user.id) });
    // English postings only: HireMe applies in English. Each role's language is worked out once and kept.
    const setLang = db.prepare('UPDATE roles SET lang = ? WHERE id = ?');
    for (const r of rows)
      if (r.lang == null) {
        r.lang = languageOf([r.title, r.description, r.s_one_liner, r.s_about].filter(Boolean).join('\n'));
        setLang.run(r.lang, r.id);
      }
    // Roles for another part of the world ("- Latam", "Remote (EMEA)", "only Chile-based engineers") are skipped
    // unless the developer is based there.
    // Only the kinds of jobs they asked for (Remote / Hybrid / On-site, on their profile).
    const modes = new Set(me.work_modes);
    const types = new Set(me.job_types); // full-time and/or contract & part-time
    const scored = rows.filter((r) => modes.has(r.work_mode) && types.has(typeOf(r.employment)) && (!r.lang || r.lang === 'en') && livesInRegion(me.location, regionLimit(r))).map((r) => {
      const overlap = skillList(r.skills).filter((k) => mine.has(k));
      const underpays = me.salary_min && r.salary_max && r.salary_max < me.salary_min ? 1 : 0;
      return { r, overlap, score: overlap.length * 3 - underpays * 6 };
    });
    scored.sort((a, b) => b.score - a.score);
    res.json(
      scored.slice(0, 30).map(({ r, overlap }) => ({
        id: r.id,
        title: r.title,
        description: r.description,
        location: r.location,
        work_mode: r.work_mode,
        employment: r.employment || '',
        salary_min: r.salary_min,
        salary_max: r.salary_max,
        equity: r.equity,
        skills: r.skills,
        created_at: r.created_at,
        posted_at: r.posted_at,
        apply_url: r.apply_url,
        sharedSkills: overlap,
        notUsed: String(r.skills || '').split(',').map((x) => x.trim()).filter((k) => k && declinedKeys.has(k.toLowerCase())),
        startup: { id: r.startup_id, name: r.s_name, website: r.s_website, domain: r.s_domain, headcount: r.s_headcount, stage: r.s_stage, one_liner: r.s_one_liner, about: r.s_about, location: r.s_location },
      })),
    );
  });

  /** A right swipe's skills: the role's skills, less the ones they marked "haven't used", become theirs. */
  function confirmSkills(userId, roleId, notUsedRaw) {
    const role = db.prepare('SELECT skills FROM roles WHERE id = ?').get(roleId);
    const p = db.prepare('SELECT skills, declined_skills FROM dev_profiles WHERE user_id = ?').get(userId);
    if (!role || !p) return;
    const key = (x) => String(x).trim().toLowerCase();
    const roleSkills = String(role.skills || '').split(',').map((x) => x.trim()).filter(Boolean);
    const notUsed = new Set((Array.isArray(notUsedRaw) ? notUsedRaw : []).map(key));
    const used = roleSkills.filter((k) => !notUsed.has(key(k)));
    const have = new Set(String(p.skills || '').split(/[,;]/).map(key).filter(Boolean));
    const add = used.filter((k) => !have.has(key(k)));
    const skills = [String(p.skills || '').trim(), ...add].filter(Boolean).join(', ');
    const usedKeys = new Set(used.map(key));
    const declined = [...new Set([...parse(p.declined_skills, []).filter((k) => !usedKeys.has(key(k))), ...roleSkills.filter((k) => notUsed.has(key(k)))])];
    db.prepare('UPDATE dev_profiles SET skills = ?, declined_skills = ? WHERE user_id = ?').run(skills, JSON.stringify(declined), userId);
  }

  /** Swipe right: HireMe applies (or asks for what it still needs). Swipe left: skip. */
  app.post('/api/deck/:roleId', requireRole('dev'), (req, res) => {
    const roleId = int(req.params.roleId);
    const role = db.prepare(`SELECT r.id, r.apply_url FROM roles r JOIN startups s ON s.id = r.startup_id WHERE r.id = @id AND ${LIVE}`).get({ id: roleId, max: maxFor(req.user.id) });
    if (!role) return res.status(404).json({ error: 'That role isn’t open anymore' });
    const liked = req.body?.liked ? 1 : 0;
    // Swiping right says "I've used the skills on this card" (the card says so): they join the profile and go on
    // the resume for this job. Any the developer tapped off ("haven't used") are remembered and left off.
    if (liked && !req.user.isGuest) confirmSkills(req.user.id, roleId, req.body?.not_used);
    db.prepare(
      `INSERT INTO dev_swipes (dev_id, role_id, liked) VALUES (?, ?, ?)
       ON CONFLICT (dev_id, role_id) DO UPDATE SET liked = excluded.liked, created_at = datetime('now')`,
    ).run(req.user.id, roleId, liked);
    // Swiping right applies. If HireMe can't yet (email not confirmed, or a detail missing), the swipe
    // is kept and goes out as soon as it can (claimGuest, PUT /api/profile) — nothing to fill in here.
    const out = { apply_url: role.apply_url, application: null, waiting: null };
    if (liked && req.user.isGuest) out.waiting = 'email';
    else if (liked) {
      const missing = applyReadiness(applier.profileFor(req.user.id));
      if (!missing.length) out.application = publicApplication(enqueueOnce(req.user.id, roleId));
      else out.waiting = 'profile';
    }
    res.json(out);
  });

  /** Undo the last swipe (only before HireMe has started applying). */
  app.delete('/api/deck/:roleId', requireRole('dev'), (req, res) => {
    const roleId = int(req.params.roleId);
    const a = db.prepare("SELECT * FROM applications WHERE dev_id = ? AND role_id = ? AND state != 'canceled'").get(req.user.id, roleId);
    if (a && a.state !== 'queued') return res.status(409).json({ error: 'HireMe already started that application — find it in Applications' });
    if (a) db.prepare("UPDATE applications SET state = 'canceled', updated_at = datetime('now') WHERE id = ?").run(a.id);
    db.prepare('DELETE FROM dev_swipes WHERE dev_id = ? AND role_id = ?').run(req.user.id, roleId);
    res.status(204).end();
  });

  // ---------- applications HireMe makes for developers ----------
  const publicApplication = (a) =>
    a && {
      id: a.id,
      role_id: a.role_id,
      state: a.state,
      error: a.error,
      missing: parse(a.missing, []),
      answers: parse(a.answers, []),
      cover_note: a.cover_note,
      has_screenshot: !!a.screenshot,
      has_resume: !!a.resume_pdf,
      has_resume_shot: !!a.resume_shot,
      skill_suggestions: a.state === 'review' ? parse(a.skill_suggestions, []) : [],
      human_check: humanCheckable(a), // blocked by an "are you human?" check the developer can do
      created_at: a.created_at,
      updated_at: a.updated_at,
      submitted_at: a.submitted_at,
    };
  const ownApplication = (req, res) => {
    const a = db.prepare('SELECT * FROM applications WHERE id = ? AND dev_id = ?').get(int(req.params.id), req.user.id);
    if (!a) res.status(404).json({ error: 'Application not found' });
    return a;
  };

  app.post('/api/applications', requireRole('dev'), (req, res) => {
    if (req.user.isGuest) return res.status(403).json({ error: 'Add your email first, so companies can reply to you', needsAccount: true });
    const roleId = int(req.body?.roleId);
    const role = db.prepare(`SELECT r.id FROM roles r JOIN startups s ON s.id = r.startup_id WHERE r.id = @id AND ${LIVE}`).get({ id: roleId, max: maxFor(req.user.id) });
    if (!role) return res.status(404).json({ error: 'That role isn’t open anymore' });
    const p = applier.profileFor(req.user.id);
    const missing = applyReadiness(p);
    if (missing.length) return res.status(400).json({ error: 'Finish your application details first', missing });
    db.prepare(
      `INSERT INTO dev_swipes (dev_id, role_id, liked) VALUES (?, ?, 1) ON CONFLICT (dev_id, role_id) DO UPDATE SET liked = 1`,
    ).run(req.user.id, roleId);
    res.status(201).json(publicApplication(enqueueOnce(req.user.id, roleId)));
  });

  app.get('/api/applications', requireRole('dev'), (req, res) => {
    const rows = db
      .prepare(
        `SELECT a.*, r.title, r.apply_url, r.status AS role_status, s.name AS startup_name, s.domain, s.headcount
         FROM applications a JOIN roles r ON r.id = a.role_id JOIN startups s ON s.id = r.startup_id
         WHERE a.dev_id = ? AND a.state != 'canceled' AND (a.cleared = 0 OR a.state NOT IN ('failed', 'canceled'))
         ORDER BY a.state = 'needs_you' DESC, a.updated_at DESC LIMIT 300`,
      )
      .all(req.user.id);
    res.json(rows.map((a) => ({ ...publicApplication(a), title: a.title, apply_url: a.apply_url, role_status: a.role_status, startup_name: a.startup_name, domain: a.domain, headcount: a.headcount })));
  });

  // The daily limit: how many went out in the last 24 hours, and when the next one can go once it's reached.
  app.get('/api/applications/limit', requireRole('dev'), (req, res) => res.json(applier.limitFor(req.user.id)));

  /**
   * Clear the list of ones that didn't go through: hidden but kept, so the same job is never applied to twice.
   * Sent applications always stay (with when they went and what the form looked like).
   */
  app.post('/api/applications/clear', requireRole('dev'), (req, res) => {
    const n = db
      .prepare("UPDATE applications SET cleared = 1 WHERE dev_id = ? AND cleared = 0 AND state IN ('failed', 'canceled')")
      .run(req.user.id).changes;
    res.json({ cleared: n });
  });

  // The resume HireMe sent with this application: the PDF itself, and a picture of it.
  app.get('/api/applications/:id/resume', requireRole('dev'), (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    if (!a.resume_pdf) return res.status(404).json({ error: 'No resume saved for this application' });
    res.type('application/pdf').set('Content-Disposition', 'inline; filename="resume.pdf"').sendFile(path.join(applier.shotsDir, a.resume_pdf));
  });
  app.get('/api/applications/:id/resume-shot', requireRole('dev'), (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    if (!a.resume_shot) return res.status(404).json({ error: 'No picture of the resume' });
    res.type('image/jpeg').sendFile(path.join(applier.shotsDir, a.resume_shot));
  });

  app.get('/api/applications/:id/screenshot', requireRole('dev'), (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    if (!a.screenshot) return res.status(404).json({ error: 'No screenshot' });
    res.type('image/jpeg').sendFile(path.join(applier.shotsDir, a.screenshot));
  });

  const normQ = (q) => q.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const givenAnswers = (body) =>
    (Array.isArray(body?.answers) ? body.answers : [])
      .map((x) => ({ question: str(x?.question, 300), answer: str(x?.answer, 2000) }))
      .filter((x) => x.question && x.answer);

  /**
   * Saves answers for reuse on every form that asks the same question. Answers that are really profile
   * facts (LinkedIn, GitHub, website, phone) go into the profile too, so differently worded questions get them.
   */
  function saveAnswers(userId, given) {
    const p = db.prepare('SELECT saved_answers, links, phone FROM dev_profiles WHERE user_id = ?').get(userId);
    if (!p) return;
    const saved = parse(p.saved_answers, []).filter((s) => !given.some((g) => normQ(g.question) === normQ(s.question)));
    const links = parse(p.links, {});
    let phone = p.phone;
    for (const g of given) {
      const q = g.question.toLowerCase();
      if (/linkedin/.test(q) && !links.linkedin) links.linkedin = cleanUrl(g.answer);
      else if (/github/.test(q) && !links.github) links.github = cleanUrl(g.answer);
      else if (/portfolio|website|personal site/.test(q) && !links.portfolio) links.portfolio = cleanUrl(g.answer);
      else if (/phone|mobile/.test(q) && !phone) phone = g.answer;
    }
    db.prepare('UPDATE dev_profiles SET saved_answers = ?, links = ?, phone = ? WHERE user_id = ?').run(JSON.stringify([...given, ...saved].slice(0, 100)), JSON.stringify(links), phone, userId);
  }

  /**
   * Applications waiting on questions that can now all be answered go back in the queue: a saved answer, or
   * the profile (citizenship or location filled in since, say).
   */
  // An upload asked for by its button text alone ("Attach"): older versions of the filler couldn't tell a
  // resume field from any other. It reads the field's heading now, so these get another try.
  const UPLOAD_BUTTON = /^(attach|attach file|upload|upload file|choose( a)? file|browse|select( a)? file|add( a)? file)$/i;
  function requeueAnswered(userId) {
    const saved = new Set(parse(db.prepare('SELECT saved_answers FROM dev_profiles WHERE user_id = ?').get(userId)?.saved_answers, []).map((a) => normQ(a.question)));
    const profile = applier.profileFor(userId);
    const docKinds = new Set(parse(profile?.documents, []).map((d) => d.kind));
    const fromProfile = (q) => {
      if (docKinds.size && (docKinds.has(docKind(q)) || docKinds.has(docKind(`upload ${q}`)))) return true; // a document they uploaded
      try {
        // A yes/no question only counts when the profile can actually pick Yes or No.
        const options = /^(are|do|does|did|have|has|can|will|would|is)\b/i.test(q.trim()) ? ['Yes', 'No'] : [];
        return !!profile && !!autoAnswer({ question: q, options, short: true, profile, defaults: formDefaults(profile), job: {} });
      } catch {
        return false;
      }
    };
    const waiting = db.prepare("SELECT * FROM applications WHERE dev_id = ? AND state = 'needs_you'").all(userId);
    let n = 0;
    for (const a of waiting) {
      const missing = parse(a.missing, []);
      if (missing.length && missing.every((q) => saved.has(normQ(q)) || fromProfile(q) || UPLOAD_BUTTON.test(String(q).trim()))) {
        applier.enqueue(userId, a.role_id);
        n++;
      }
    }
    return n;
  }

  /**
   * On start, applications waiting on the developer get another look under the current rules: ones for a role
   * limited to another region are dropped, and ones whose questions can now all be answered go back in the queue.
   */
  function sweepWaiting() {
    const waiting = db
      .prepare(
        `SELECT a.id, r.title, r.location, r.description, p.location AS dev_location FROM applications a
         JOIN roles r ON r.id = a.role_id LEFT JOIN dev_profiles p ON p.user_id = a.dev_id WHERE a.state IN ('needs_you', 'queued')`,
      )
      .all();
    const cancel = db.prepare("UPDATE applications SET state = 'canceled', error = ?, updated_at = datetime('now') WHERE id = ?");
    for (const a of waiting) {
      const limit = regionLimit(a);
      if (limit && !livesInRegion(a.dev_location, limit)) cancel.run(`This role is only for people based in ${regionName(limit)}, so HireMe skipped it`, a.id);
    }
    for (const { dev_id } of db.prepare("SELECT DISTINCT dev_id FROM applications WHERE state = 'needs_you'").all()) requeueAnswered(dev_id);
    // Failures from a bug in HireMe itself (not the site) get another try once the fix is deployed.
    const crashed = db
      .prepare(
        `SELECT dev_id, role_id FROM applications WHERE state = 'failed' AND updated_at > datetime('now', '-3 days')
           AND (error LIKE '%is not defined%' OR error LIKE '%is not a function%' OR error LIKE '%Cannot read properties%')`,
      )
      .all();
    for (const a of crashed) applier.enqueue(a.dev_id, a.role_id);
  }
  app.locals.sweepWaiting = sweepWaiting;
  try {
    sweepWaiting();
  } catch (e) {
    log.warn?.(`sweep of waiting applications failed: ${e.message}`);
  }

  /** Brief answers to open questions, written up by the language model (what they said, plus their profile). */
  const aiEnv = applierOptions.env || process.env;
  async function enhanced(userId, given) {
    const p = applier.profileFor(userId);
    if (!p) return given;
    return Promise.all(given.map(async (g) => ({ ...g, answer: await enhanceAnswer(aiEnv, p, p.email, g.question, g.answer) })));
  }

  /** The developer answers the questions HireMe couldn't, then it tries again. Answers are saved for next time. */
  app.post('/api/applications/:id/answers', requireRole('dev'), async (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    const given = givenAnswers(req.body);
    if (!given.length) return res.status(400).json({ error: 'Answer the questions first' });
    saveAnswers(req.user.id, await enhanced(req.user.id, given));
    const app1 = publicApplication(applier.enqueue(req.user.id, a.role_id));
    requeueAnswered(req.user.id); // others waiting on the same questions go too
    res.json(app1);
  });

  /** Answer each waiting question once; every application that was waiting on them goes back in the queue. */
  app.post('/api/applications/answers', requireRole('dev'), async (req, res) => {
    const given = givenAnswers(req.body);
    if (!given.length) return res.status(400).json({ error: 'Answer the questions first' });
    saveAnswers(req.user.id, await enhanced(req.user.id, given));
    res.json({ requeued: requeueAnswered(req.user.id) });
  });

  /** "Review before sending": the developer checked it (and maybe edited answers); send it for real. */
  /**
   * The check screen's resume with the posting's skills they've ticked so far, as a picture to show while they
   * tick: { image: data URL | null, placed, left } ("left": no room for these on the page).
   */
  app.post('/api/applications/:id/resume-preview', requireRole('dev'), async (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    if (a.state !== 'review') return res.status(409).json({ error: 'That application isn’t waiting for review' });
    const offered = parse(a.skill_suggestions, []);
    const skills = (Array.isArray(req.body?.skills) ? req.body.skills : []).map(String).filter((x) => offered.includes(x));
    try {
      const r = await applier.resumeWithSkills(a, skills);
      if (!r) return res.status(404).json({ error: 'No resume saved for this application' });
      const image = r.jpg && existsSync(r.jpg) ? `data:image/jpeg;base64,${readFileSync(r.jpg).toString('base64')}` : null;
      res.json({ image, placed: r.placed, left: r.left });
    } catch (e) {
      req.log?.warn?.(`resume preview failed: ${e.message}`);
      res.status(500).json({ error: 'Couldn’t update the resume picture' });
    }
  });

  app.post('/api/applications/:id/send', requireRole('dev'), async (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    if (a.state !== 'review') return res.status(409).json({ error: 'That application isn’t waiting for review' });
    const given = givenAnswers(req.body);
    if (given.length) saveAnswers(req.user.id, given); // edits are used word for word when it's filled again
    // The posting's skills they checked: theirs from now on (on every resume that fits). The rest: not asked again.
    const offered = parse(a.skill_suggestions, []);
    const pick = (list) => (Array.isArray(list) ? list.map(String).filter((x) => offered.includes(x)) : []);
    const confirmed = pick(req.body?.skills);
    const declined = pick(req.body?.declined).filter((x) => !confirmed.includes(x));
    if (confirmed.length || declined.length) {
      const p = db.prepare('SELECT skills, declined_skills FROM dev_profiles WHERE user_id = ?').get(req.user.id);
      const skills = [String(p?.skills || '').trim(), ...confirmed].filter(Boolean).join(', ');
      const no = [...new Set([...parse(p?.declined_skills, []), ...declined])];
      db.prepare('UPDATE dev_profiles SET skills = ?, declined_skills = ? WHERE user_id = ?').run(skills, JSON.stringify(no), req.user.id);
    }
    await applier.approveResume(a, confirmed); // what they looked at is what goes
    db.prepare('UPDATE applications SET approved = 1 WHERE id = ?').run(a.id);
    res.json(publicApplication(applier.enqueue(req.user.id, a.role_id)));
  });

  // ---------- "Prove you're human" ----------
  // An application blocked by a site's "are you human?" check can be sent with the developer doing that check
  // themselves: HireMe fills the form again while they watch, shows them just the site's check, and passes
  // their taps to it. One session per application, a few at a time, gone a few minutes after it ends.
  const checks = new Map(); // application id → session
  const MAX_CHECKS = 3;
  function newCheck(appId, devId) {
    const s = {
      appId,
      devId,
      seq: 0,
      image: null,
      w: 0,
      h: 0,
      message: 'Starting…',
      taps: [],
      doneTapped: false,
      cancelled: false,
      finished: false,
      result: null,
      lastSeen: Date.now(),
      status(m) {
        s.message = m;
      },
      frame(buf, w = 0, h = 0) {
        s.image = buf ? buf.toString('base64') : null;
        s.w = w;
        s.h = h;
        s.seq++;
      },
      takeTaps() {
        return s.taps.splice(0);
      },
    };
    return s;
  }
  setInterval(() => {
    for (const [id, s] of checks) {
      if (!s.finished && Date.now() - s.lastSeen > 90_000) s.cancelled = true; // they left
      if (s.finished && Date.now() - s.lastSeen > 5 * 60_000) checks.delete(id);
    }
  }, 30_000).unref();

  app.post('/api/applications/:id/check', requireRole('dev'), (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    const running = checks.get(a.id);
    if (running && !running.finished) return res.json({ ok: true });
    if (!humanCheckable(a)) return res.status(409).json({ error: 'That application isn’t waiting on a human check' });
    if ([...checks.values()].filter((s) => !s.finished).length >= MAX_CHECKS) return res.status(503).json({ error: 'A few people are doing this right now. Try again in a minute.' });
    const s = newCheck(a.id, req.user.id);
    checks.set(a.id, s);
    applier
      .liveApply(a.id, s)
      .then((r) => (s.result = { state: r.state, error: r.error || '' }))
      .catch((e) => (s.result = { state: 'failed', error: String(e.message || e).slice(0, 200) }))
      .finally(() => {
        s.finished = true;
        s.frame(null);
      });
    res.json({ ok: true });
  });

  /** Poll: the latest picture of the check (only when it changed since `since`), the status and the result. */
  app.get('/api/applications/:id/check', requireRole('dev'), (req, res) => {
    const s = checks.get(Number(req.params.id));
    if (!s || s.devId !== req.user.id) return res.status(404).json({ error: 'Not found' });
    s.lastSeen = Date.now();
    const since = Number(req.query.since) || 0;
    res.json({ seq: s.seq, message: s.message, image: s.seq > since ? s.image : undefined, w: s.w, h: s.h, finished: s.finished, result: s.result });
  });

  app.post('/api/applications/:id/check/input', requireRole('dev'), (req, res) => {
    const s = checks.get(Number(req.params.id));
    if (!s || s.devId !== req.user.id || s.finished) return res.status(404).json({ error: 'Not found' });
    s.lastSeen = Date.now();
    const { x, y, done, cancel } = req.body || {};
    if (cancel) s.cancelled = true;
    else if (done) s.doneTapped = true;
    else if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1 && s.taps.length < 20) s.taps.push({ x, y });
    res.json({ ok: true });
  });

  app.post('/api/applications/:id/retry', requireRole('dev'), (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    res.json(publicApplication(applier.enqueue(req.user.id, a.role_id)));
  });

  /** "I finished it myself on their site." */
  app.post('/api/applications/:id/self', requireRole('dev'), (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    db.prepare("UPDATE applications SET state = 'self_applied', updated_at = datetime('now') WHERE id = ?").run(a.id);
    res.status(204).end();
  });

  /** "It went through": the site confirmed it (the screenshot shows it) though HireMe didn't recognize the confirmation. */
  app.post('/api/applications/:id/sent', requireRole('dev'), (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    if (!['failed', 'needs_you'].includes(a.state)) return res.status(409).json({ error: 'Only an application that didn’t go through can be marked sent' });
    db.prepare("UPDATE applications SET state = 'submitted', error = '', missing = '[]', submitted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(a.id);
    res.status(204).end();
  });

  app.delete('/api/applications/:id', requireRole('dev'), (req, res) => {
    const a = ownApplication(req, res);
    if (!a) return;
    if (!['queued', 'needs_you', 'failed', 'review'].includes(a.state)) return res.status(409).json({ error: 'That application was already sent' });
    db.prepare("UPDATE applications SET state = 'canceled', updated_at = datetime('now') WHERE id = ?").run(a.id);
    res.status(204).end();
  });

  // Roles a developer swiped right on that HireMe hasn't applied to yet (setup wasn't finished).
  app.get('/api/saved', requireRole('dev'), (req, res) => {
    res.json(
      db
        .prepare(
          `SELECT r.id, r.title, r.apply_url, r.status, d.created_at AS liked_at, s.name AS startup_name, s.domain, s.headcount
           FROM dev_swipes d JOIN roles r ON r.id = d.role_id JOIN startups s ON s.id = r.startup_id
           WHERE d.dev_id = ? AND d.liked = 1
             AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.dev_id = d.dev_id AND a.role_id = d.role_id AND a.state != 'canceled')
           ORDER BY d.created_at DESC LIMIT 200`,
        )
        .all(req.user.id),
    );
  });

  // ---------- reports ----------
  app.post('/api/reports', requireUser, (req, res) => {
    const reason = oneOf(req.body?.reason, REPORT_REASONS, '');
    const targetId = int(req.body?.id);
    if (!reason || !targetId) return res.status(400).json({ error: 'Pick why you’re reporting this company' });
    const s = db.prepare('SELECT * FROM startups WHERE id = ?').get(targetId);
    if (!s) return res.status(404).json({ error: 'Not found' });
    db.prepare(
      `INSERT INTO reports (reporter_id, target_type, target_id, reason, detail) VALUES (?, 'startup', ?, ?, ?)
       ON CONFLICT (reporter_id, target_type, target_id) DO UPDATE SET reason = excluded.reason, detail = excluded.detail, resolved = 0`,
    ).run(req.user.id, targetId, reason, str(req.body?.detail, 1000));

    // Enough people saying "recruiter" or "too big" hides the company until an admin looks.
    let hidden = false;
    if (['approved', 'listed'].includes(s.status)) {
      const n = db.prepare("SELECT COUNT(DISTINCT reporter_id) n FROM reports WHERE target_type = 'startup' AND target_id = ? AND resolved = 0 AND reason IN ('recruiter','too_big')").get(targetId).n;
      if (n >= HIDE_AFTER_REPORTS) {
        db.prepare("UPDATE startups SET status = 'pending', flags = trim(flags || '; Hidden after reports', '; ') WHERE id = ?").run(targetId);
        hidden = true;
      }
    }
    for (const to of adminEmails.filter(Boolean))
      notify(to.trim(), `Report: ${s.name} (${reason})${hidden ? ' — now hidden' : ''}`, `${req.user.email} reported “${s.name}” for ${reason}.\n${str(req.body?.detail, 1000)}\n\n${link(req, 'admin')}`);
    res.status(201).json({ ok: true });
  });

  // ---------- one-time repair: headlines and LinkedIn links cut off by the old resume reader ----------
  // PDFs that left a gap where a ligature was ("So ware") cut titles short ("Senior So"). The resume
  // is on file, so read it again and take the new value only when the saved one is a cut-off start of it.
  (async () => {
    if (db.prepare("SELECT 1 FROM settings WHERE key = 'repair_cut_fields_2'").get()) return;
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('repair_cut_fields_2', datetime('now'))").run();
    let fixed = 0;
    const rows = db.prepare("SELECT p.*, u.email FROM dev_profiles p JOIN users u ON u.id = p.user_id WHERE p.resume_file IS NOT NULL AND p.resume_file != ''").all();
    for (const p of rows) {
      try {
        const { fields = {} } = await parseResume(readFileSync(path.join(applier.resumesDir, p.resume_file)), { log, env: {}, hints: { email: p.email } });
        const cut = (oldV, newV) => !!oldV && !!newV && newV.length > oldV.length && newV.toLowerCase().startsWith(oldV.toLowerCase());
        const headline = (fields.headline || '').split(' · ')[0];
        if (cut(p.headline, headline) || cut(p.headline, fields.headline)) {
          db.prepare('UPDATE dev_profiles SET headline = ? WHERE user_id = ?').run(cut(p.headline, headline) ? headline : fields.headline, p.user_id);
          fixed++;
        }
        const links = parse(p.links, {});
        if (cut(links.linkedin, fields.links?.linkedin)) {
          db.prepare('UPDATE dev_profiles SET links = ? WHERE user_id = ?').run(JSON.stringify({ ...links, linkedin: fields.links.linkedin }), p.user_id);
          fixed++;
        }
      } catch {
        /* resume missing or unreadable: leave it */
      }
    }
    if (rows.length) log.info?.(`[repair] re-read ${rows.length} resumes, fixed ${fixed} cut-off fields`);
  })();

  // ---------- startups listing their own roles ----------
  hiringRoutes(app, {
    db,
    secrets,
    atsApi,
    syncBoard: (id, ats, slug) => importer.syncBoard(id, ats, slug),
    requireUser,
    maxHeadcount: MAX_HEADCOUNT,
    log,
    notifyAdmins: (subject, text) => adminEmails.filter(Boolean).forEach((to) => notify(to.trim(), subject, `${text}\n\n${publicUrl || ''}/#/admin`)),
  });

  // ---------- admin ----------
  app.get('/api/admin/queue', requireAdmin, (_req, res) => {
    const reports = db
      .prepare(
        `SELECT x.*, u.email AS reporter, s.name AS target_name, s.domain, s.website, s.status AS target_status
         FROM reports x LEFT JOIN users u ON u.id = x.reporter_id JOIN startups s ON s.id = x.target_id
         WHERE x.resolved = 0 AND x.target_type = 'startup' ORDER BY x.created_at DESC`,
      )
      .all();
    // Hidden after reports ('pending') or removed by an admin ('rejected').
    const hidden = db.prepare("SELECT id, name, domain, website, status, flags, headcount FROM startups WHERE status IN ('pending', 'rejected') ORDER BY status, name LIMIT 300").all();
    const stats = {
      devs: db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'dev' AND is_guest = 0").get().n,
      guests: db.prepare('SELECT COUNT(*) n FROM users WHERE is_guest = 1').get().n,
      openRoles: db.prepare(`SELECT COUNT(*) n FROM roles r JOIN startups s ON s.id = r.startup_id WHERE ${LIVE} AND ${SENDABLE()}`).get({ max: MAX_HEADCOUNT }).n,
      openRolesLarger: db.prepare(`SELECT COUNT(*) n FROM roles r JOIN startups s ON s.id = r.startup_id WHERE ${LIVE} AND ${SENDABLE()} AND s.headcount > ${MAX_HEADCOUNT}`).get({ max: LARGE_HEADCOUNT }).n,
      listed: db.prepare("SELECT COUNT(*) n FROM startups WHERE status IN ('listed', 'approved')").get().n,
      submitted: db.prepare("SELECT COUNT(*) n FROM applications WHERE state = 'submitted'").get().n,
    };
    res.json({ reports, hidden, stats });
  });

  /** Hide a company ('rejected': the importer leaves it alone) or put it back ('listed'). */
  app.post('/api/admin/startups/:id', requireAdmin, (req, res) => {
    const s = db.prepare('SELECT * FROM startups WHERE id = ?').get(int(req.params.id));
    if (!s) return res.status(404).json({ error: 'Company not found' });
    const status = oneOf(req.body?.status, ['listed', 'rejected'], '');
    if (!status) return res.status(400).json({ error: 'Pick show or remove' });
    db.prepare("UPDATE startups SET status = ?, review_note = ?, reviewed_at = datetime('now') WHERE id = ?").run(status, str(req.body?.note, 500), s.id);
    db.prepare("UPDATE reports SET resolved = 1 WHERE target_type = 'startup' AND target_id = ?").run(s.id);
    res.json(db.prepare('SELECT * FROM startups WHERE id = ?').get(s.id));
  });

  app.get('/api/admin/import', requireAdmin, (_req, res) => {
    const runs = db.prepare('SELECT * FROM import_runs ORDER BY id DESC LIMIT 5').all().map((r) => ({ ...r, errors: parse(r.errors, []) }));
    res.json({ running: importer.running, runs });
  });

  app.post('/api/admin/import', requireAdmin, (_req, res) => {
    const already = importer.running;
    importer.start().catch((e) => log.error?.('import failed', e));
    res.status(202).json({ running: true, already });
  });

  /** How each way of applying is doing, and which form systems are in the deck. */
  app.get('/api/admin/apply-methods', requireAdmin, (_req, res) => {
    const on = formSystems();
    const methods = [
      { id: 'email', label: 'Email (posted on HireMe, Hacker News)', always: true },
      ...FORM_SYSTEMS.map((id) => ({ id, label: id === 'other' ? 'Other forms' : id[0].toUpperCase() + id.slice(1), enabled: on.includes(id) })),
    ];
    for (const m of methods) {
      const where = m.id === 'email' ? 'r.apply_email IS NOT NULL' : `r.apply_email IS NULL AND ${systemOf} = '${m.id}'`;
      m.openRoles = db.prepare(`SELECT COUNT(*) n FROM roles r JOIN startups s ON s.id = r.startup_id WHERE ${LIVE} AND ${where}`).get({ max: MAX_HEADCOUNT }).n;
      const a = db
        .prepare(
          `SELECT COUNT(*) tried, SUM(a.state = 'submitted') sent, SUM(a.state IN ('needs_you', 'failed')) stuck
           FROM applications a JOIN roles r ON r.id = a.role_id JOIN startups s ON s.id = r.startup_id
           WHERE ${where} AND a.state IN ('submitted', 'needs_you', 'failed')`,
        )
        .get();
      Object.assign(m, { tried: a.tried, sent: a.sent || 0, stuck: a.stuck || 0 });
    }
    res.json(methods);
  });

  app.post('/api/admin/apply-methods', requireAdmin, (req, res) => {
    const on = (Array.isArray(req.body?.enabled) ? req.body.enabled : []).filter((x) => FORM_SYSTEMS.includes(x));
    db.prepare("INSERT INTO settings (key, value) VALUES ('form_ats', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(JSON.stringify(on));
    db.prepare("INSERT INTO settings (key, value) VALUES ('form_ats_seen', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(JSON.stringify(FORM_SYSTEMS));
    res.json({ enabled: on });
  });

  app.get('/api/admin/applier', requireAdmin, (_req, res) => {
    const counts = Object.fromEntries(db.prepare('SELECT state, COUNT(*) n FROM applications GROUP BY state').all().map((r) => [r.state, r.n]));
    res.json({ ...applier.status(), counts, ai: !!process.env.ANTHROPIC_API_KEY });
  });

  /** Fills a real imported role's form with a made-up applicant and reports what happened. Never submits. */
  app.post('/api/admin/applier-test', requireAdmin, async (req, res) => {
    const role =
      (int(req.body?.roleId) && db.prepare('SELECT r.*, s.name AS s_name, s.ats, s.ats_slug FROM roles r JOIN startups s ON s.id = r.startup_id WHERE r.id = ?').get(int(req.body.roleId))) ||
      db
        .prepare("SELECT r.*, s.name AS s_name, s.ats, s.ats_slug FROM roles r JOIN startups s ON s.id = r.startup_id WHERE r.status = 'open' AND s.status = 'listed' AND r.apply_url IS NOT NULL ORDER BY RANDOM() LIMIT 1")
        .get();
    if (!role) return res.status(404).json({ error: 'No imported roles to test with yet — run the import first' });
    const url = role.external_id?.startsWith('greenhouse:') && role.ats_slug ? `https://job-boards.greenhouse.io/${role.ats_slug}/jobs/${role.external_id.split(':')[1]}` : role.apply_url;
    try {
      const r = await applier.testRun(url, { company: role.s_name, title: role.title, description: role.description });
      res.json({ role: { id: role.id, title: role.title, startup: role.s_name, url }, state: r.state, error: r.error, missing: r.missing, answers: r.answers, fieldsFilled: r.fieldsFilled, screenshot: r.screenshot });
    } catch (e) {
      res.status(500).json({ error: `The test browser failed: ${String(e.message).split('\n')[0]}` });
    }
  });

  app.post('/api/admin/reports/:id/resolve', requireAdmin, (req, res) => {
    db.prepare('UPDATE reports SET resolved = 1 WHERE id = ?').run(int(req.params.id));
    res.status(204).end();
  });

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  // ---------- the web app (built) ----------
  if (existsSync(WEB_DIST)) {
    app.use(express.static(WEB_DIST, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(WEB_DIST, 'index.html')));
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    log.error?.(err);
    res.status(500).json({ error: 'Something went wrong on our side' });
  });

  return app;
}

export { siteDomain };
