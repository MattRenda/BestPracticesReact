// Injected by the HireMe applying agent into each frame of an application page.
// Maps every form field to your profile, fills what it can, and reports what's left.
// It does not click Submit — the agent decides that after checking the result.
//
// The agent exposes window.__hiremeSend(type, payload) → { ok, data } for:
//   'answer' { question, short, options?, date? }  → { answer, source }
(() => {
  if (window.__hireme) return;

  const DECLINE = /decline|prefer not|don.?t wish|do not wish|not to (say|answer|disclose|self)|choose not/i;
  const send = (type, payload) => window.__hiremeSend(type, payload);
  const clean = (t) => String(t || '').replace(/\s+/g, ' ').replace(/[*✱]/g, '').trim();
  const textOf = (el) => clean(el?.innerText ?? el?.textContent);

  // ---------- reading the question for a field ----------

  function idsText(ids) {
    return clean(ids.split(/\s+/).map((id) => textOf(document.getElementById(id))).join(' '));
  }

  function containerQuestion(el) {
    let node = el.parentElement;
    for (let depth = 0; node && depth < 5; depth++, node = node.parentElement) {
      const label = node.querySelector('label, legend, .label, [class*="label"], [class*="question"], .application-label');
      if (label && !label.contains(el) && textOf(label)) return textOf(label);
    }
    return '';
  }

  /** The field's own block on forms that group a question title with its input (Ashby). */
  const entryOf = (el) => el.closest('.ashby-application-form-field-entry, [class*="fieldEntry"], fieldset');
  /** The question title of that block: a label that isn't one of the options' own labels. */
  function titleOf(el) {
    const entry = entryOf(el);
    if (!entry) return null;
    const t = entry.querySelector('.ashby-application-form-question-title');
    if (t) return t;
    return [...entry.querySelectorAll(':scope > label, :scope > div > label')].find((l) => !l.control || !entry.contains(l.control) || l.control === el) || null;
  }

  function questionFor(el) {
    if (el.type === 'radio' || el.type === 'checkbox') {
      const group = el.closest('fieldset, [role="radiogroup"], [role="group"]');
      const legend = group?.querySelector('legend');
      if (legend) return textOf(legend);
      // Ashby: the group's title is a <label> beside the options, not a <legend>.
      const title = titleOf(el);
      if (title && textOf(title) && !title.contains(el) && title.control !== el) return textOf(title);
      if (group?.getAttribute('aria-labelledby')) return idsText(group.getAttribute('aria-labelledby'));
      if (group?.getAttribute('aria-label')) return clean(group.getAttribute('aria-label'));
      if (el.type === 'checkbox' && el.labels?.length) return textOf(el.labels[0]);
      return containerQuestion(el) || clean(el.name);
    }
    if (el.labels?.length && textOf(el.labels[0])) return textOf(el.labels[0]);
    if (el.getAttribute('aria-labelledby')) {
      const t = idsText(el.getAttribute('aria-labelledby'));
      if (t) return t;
    }
    if (el.getAttribute('aria-label')) return clean(el.getAttribute('aria-label'));
    return containerQuestion(el) || clean(el.placeholder) || clean((el.name || el.id || '').replace(/[_\-[\]]+/g, ' '));
  }

  // ---------- profile rules ----------

  const yn = (v) => (v === 'yes' ? 'Yes' : v === 'no' ? 'No' : null);

  // Ordered: first match wins. `q` is the lowercased question.
  const RULES = [
    { test: (q, el) => el.type === 'email' || /e-?mail/.test(q), value: (p) => p.email },
    { test: (q) => /(first|given|preferred) name|^first$/.test(q), value: (p) => p.firstName },
    { test: (q) => /(last|family) name|surname|^last$/.test(q), value: (p) => p.lastName },
    { test: (q) => /^(full |legal |your )?name$|full name|legal name/.test(q), value: (p) => [p.firstName, p.lastName].filter(Boolean).join(' ') },
    { test: (q, el) => el.type === 'tel' || /phone|mobile|cell/.test(q), value: (p) => p.phone },
    { test: (q) => /linkedin/.test(q), value: (p) => p.linkedin },
    { test: (q) => /github/.test(q), value: (p) => p.github },
    { test: (q) => /portfolio|personal (web)?site|^website|other (website|url|link)/.test(q), value: (p) => p.portfolio },
    { test: (q) => /zip|postal/.test(q), value: (p) => p.zip },
    { test: (q) => /^state$|state\/province|^province/.test(q), value: (p) => p.state },
    { test: (q) => /^city$/.test(q), value: (p) => p.city },
    { test: (q) => /^country$/.test(q), value: (p) => p.country || 'United States' },
    // Yes/no about being somewhere: answered from where they're based, never guessed.
    { test: (q, el) => (el.tagName === 'SELECT' || el.type === 'radio') && /^(are|do) you (currently )?(located|based|living|live|reside|residing) (in|near|within)/.test(q), value: (p, q) => (livesIn(p, q) ? 'Yes' : 'No') },
    { test: (q) => /in[- ]?(the )?office|on[- ]?site|onsite|in[- ]person|hybrid|commut|days (a|per|each) week/.test(q), value: (p) => yn(p.openToOnsite) },
    { test: (q) => /location|where are you (currently )?(based|located)|where do you (currently )?(live|reside)|place of residence|current (city|address|residence)|^address|city, state/.test(q), value: (p) => p.location },
    { test: (q) => /current (company|employer)|^(company|employer)( name)?$|most recent (company|employer)/.test(q), value: (p) => p.currentCompany },
    { test: (q) => /current (title|role|position)|^(job )?title$|most recent (title|role)/.test(q), value: (p) => p.currentTitle },
    { test: (q) => /sponsor/.test(q), value: (p) => yn(p.requireSponsorship) },
    { test: (q) => /(authori[sz]ed|eligible|right|legally able) to work/.test(q), value: (p) => yn(p.workAuthorized) },
    { test: (q) => /relocat/.test(q), value: (p) => yn(p.willingToRelocate) },
    { test: (q) => /years.{0,30}experience|experience.{0,15}years/.test(q), value: (p) => p.yearsExperience },
    { test: (q) => /salary|compensation|desired pay/.test(q), value: (p) => p.salaryExpectation },
    { test: (q, el) => el.type === 'date' && /start|available|earliest/.test(q), value: (p) => p.startDate },
    { test: (q) => /notice period|start date|when can you start|available to start|earliest (start|date)/.test(q), value: (p) => p.noticePeriod },
    { test: (q) => /how did you (hear|find|learn)|where did you (hear|find)/.test(q), value: (p) => p.referralSource || 'Job board' },
    { test: (q) => /gender|\bsex\b/.test(q), value: (p) => p.eeoGender || 'decline', eeo: true },
    { test: (q) => /race|ethnic|hispanic|latino/.test(q), value: (p) => p.eeoRace || 'decline', eeo: true },
    { test: (q) => /veteran/.test(q), value: (p) => p.eeoVeteran || 'decline', eeo: true },
    { test: (q) => /disabilit/.test(q), value: (p) => p.eeoDisability || 'decline', eeo: true },
  ];
  // Questions about another person (a referrer, a reference, a manager) never get the developer's own details.
  const SOMEONE_ELSE = /referr?er|referred by|\breference|emergency contact|manager|supervisor|recruiter/;
  const ruleFor = (q, el) => {
    if (SOMEONE_ELSE.test(q)) return null;
    const r = RULES.find((x) => x.test(q, el));
    return r && { ...r, value: (p) => r.value(p, q) };
  };

  const US_STATES = { al: 'alabama', ak: 'alaska', az: 'arizona', ar: 'arkansas', ca: 'california', co: 'colorado', ct: 'connecticut', de: 'delaware', fl: 'florida', ga: 'georgia', hi: 'hawaii', id: 'idaho', il: 'illinois', in: 'indiana', ia: 'iowa', ks: 'kansas', ky: 'kentucky', la: 'louisiana', me: 'maine', md: 'maryland', ma: 'massachusetts', mi: 'michigan', mn: 'minnesota', ms: 'mississippi', mo: 'missouri', mt: 'montana', ne: 'nebraska', nv: 'nevada', nh: 'new hampshire', nj: 'new jersey', nm: 'new mexico', ny: 'new york', nc: 'north carolina', nd: 'north dakota', oh: 'ohio', ok: 'oklahoma', or: 'oregon', pa: 'pennsylvania', ri: 'rhode island', sc: 'south carolina', sd: 'south dakota', tn: 'tennessee', tx: 'texas', ut: 'utah', vt: 'vermont', va: 'virginia', wa: 'washington', wv: 'west virginia', wi: 'wisconsin', wy: 'wyoming' };
  /** "Are you located in the Bay Area / California / the US?" against where they're based. */
  function livesIn(p, q) {
    const city = String(p.city || '').toLowerCase();
    const st = String(p.state || '').toLowerCase();
    const stateName = US_STATES[st] || (Object.values(US_STATES).includes(st) ? st : '');
    if (city && q.includes(city)) return true;
    if (stateName && q.includes(stateName)) return true;
    if (st.length === 2 && new RegExp(`\\b${st}\\b`).test(q.replace(/\b(in|or)\b/g, ''))) return true;
    if (/\b(the )?(us|u\.s\.?|usa|united states|america)\b/.test(q) && (p.country || 'United States') === 'United States' && (stateName || st)) return true;
    return false;
  }

  // Consent boxes the applicant agrees to by using auto-apply.
  // The kind of document an upload box asks for; the same rules as the server's documents.js.
  function docKind(q) {
    if (/transcript/.test(q)) return 'transcript';
    if (/writing sample/.test(q)) return 'writing sample';
    if (/portfolio|work sample|samples? of (your )?work|case stud/.test(q)) return 'portfolio';
    if (/certificat|licen[cs]e/.test(q)) return 'certificate';
    if (/recommendation|reference letter|letter of reference/.test(q)) return 'recommendation letter';
    if (/\b(upload|attach)\b|\bfile\b|\.pdf\b|\bdocument\b/.test(q)) return q.replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 80);
    return '';
  }

  // A file input's own label is often just its button ("Attach", "Upload", "Choose file"), as on Greenhouse,
  // where the real question ("Resume/CV") is a separate heading for the whole upload block.
  const GENERIC_FILE = /^(attach|attach file|upload|upload file|choose( a)? file|browse|select( a)? file|add( a)? file|drop .*|dropbox|google drive|enter manually)?$/i;
  function fileQuestion(el, question) {
    if (!GENERIC_FILE.test(clean(question))) return question;
    // Greenhouse names the inputs themselves: id="resume", id="cover_letter".
    const own = clean(`${el.id || ''} ${el.name || ''}`.replace(/[_\-[\]]+/g, ' '));
    if (/resume|\bcv\b|cover/i.test(own)) return /cover/i.test(own) ? 'Cover Letter' : 'Resume/CV';
    for (let node = el.parentElement, depth = 0; node && depth < 6; node = node.parentElement, depth++) {
      // Stop before a block that holds another upload: its heading would belong to both.
      if ([...node.querySelectorAll('input[type=file]')].some((f) => f !== el)) break;
      const heads = [...node.querySelectorAll('label, legend, [class*="label"], [id*="label"], h3, h4')].map(textOf).filter((t) => t && !GENERIC_FILE.test(t));
      if (heads.length) return heads[0];
    }
    return question;
  }

  const CONSENT = /i (agree|acknowledge|certify|consent|confirm|have read)|privacy (policy|notice)|terms|accurate and complete/i;

  // ---------- writing ----------

  function setNative(el, value) {
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
      // A real click toggles state and fires the events frameworks listen for.
      if (el.checked !== Boolean(value)) el.click();
      return;
    }
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  /** Choose the option whose text best fits `wanted` (handles yes/no and "decline"). */
  function pickOption(options, wanted) {
    let w = clean(wanted).toLowerCase();
    if (!w) return null;
    const opts = options.filter((o) => clean(o.text) && !/^(select|choose|--|please)/i.test(clean(o.text)));
    if (w === 'decline' || DECLINE.test(w)) return opts.find((o) => DECLINE.test(o.text)) || null;
    const yesNo = w.match(/^(yes|no)\b/);
    if (yesNo) w = yesNo[1];
    if (w === 'yes' || w === 'no') return opts.find((o) => new RegExp(`^${w}\\b`, 'i').test(clean(o.text))) || null;
    const t = (o) => clean(o.text).toLowerCase();
    return opts.find((o) => t(o) === w) || opts.find((o) => t(o).startsWith(w)) || opts.find((o) => w.length > 2 && t(o).includes(w)) || null;
  }

  function attachFile(input, { name, type, data }) {
    const bin = atob(data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], name, { type }));
    input.files = dt.files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // ---------- main ----------

  function usable(el) {
    if (el.disabled || el.readOnly) return false;
    if (el instanceof HTMLInputElement && /^(hidden|submit|button|reset|image|password|search)$/.test(el.type)) return false;
    if (el.closest('[aria-hidden="true"]') && el.type !== 'file') return false;
    if (el.type === 'file' || el.type === 'radio' || el.type === 'checkbox') return true; // often visually hidden behind custom UI
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  const isCombo = (el) =>
    el instanceof HTMLInputElement && (el.getAttribute('role') === 'combobox' || el.getAttribute('aria-autocomplete') === 'list' || /select__input/.test(el.className));

  const isRequired = (el) =>
    el.required ||
    el.getAttribute('aria-required') === 'true' ||
    /\*\s*$/.test(textOf(el.labels?.[0])) ||
    /\*/.test(el.closest('label, .field, [class*="question"]')?.querySelector('label')?.textContent || '') ||
    // Ashby marks required questions with a class on the title (the asterisk is drawn by CSS).
    /(^|[\s_-])required/i.test(String(titleOf(el)?.className || ''));

  /** Ashby's Yes/No questions: two buttons and a hidden checkbox. Clicks the answer; true if it did. */
  function answerYesNo(el, want) {
    const box = el.closest('[class*="yesno"]');
    const w = String(want || '').trim().match(/^(yes|no)\b/i)?.[1]?.toLowerCase();
    const btn = w && (box.querySelector(`button[data-option="${w}"]`) || [...box.querySelectorAll('button')].find((b) => textOf(b).toLowerCase() === w));
    if (!btn) return false;
    btn.click();
    return true;
  }

  // Date pickers that look like text boxes (Ashby's react-datepicker: "Pick date..."). Typing words like
  // "Immediately" into one gets cleared, so they get a real date in the format they read.
  const isDateLike = (el) =>
    el.type === 'date' || /\bdate\b|datepicker|date-input/i.test(String(el.className)) || !!el.closest('.react-datepicker-wrapper, [class*="datepicker"], [class*="date-picker"]') || /pick (a )?date|mm\s*\/\s*dd|dd\s*\/\s*mm|yyyy/i.test(el.placeholder || '');
  function dateFor(el, iso) {
    if (el.type === 'date') return iso;
    const [y, m, d] = iso.split('-');
    return /dd\s*[\/.-]\s*mm/i.test(el.placeholder || '') ? `${d}/${m}/${y}` : `${m}/${d}/${y}`;
  }

  // A question that's really "go fill out our other form": a link to Typeform, Google Forms and the like.
  const OUTSIDE_FORM = /https?:\/\/(?:[\w-]+\.)?(?:typeform\.com|forms\.gle|docs\.google\.com\/forms|jotform\.com|form\.jotform\.com|tally\.so|airtable\.com\/(?:shr|app)\w*|forms\.office\.com|surveymonkey\.com)[^\s"'<>)]*/i;
  const outsideForm = (el, question) => (question.match(OUTSIDE_FORM) || textOf(entryOf(el)).match(OUTSIDE_FORM) || [])[0] || '';

  let seq = 0;

  /**
   * @param ctx.profile         your profile (with resumeFile / coverLetterFile as {name,type,data})
   * @param ctx.coverLetter     cover letter text for "enter manually" boxes
   * @param ctx.all             answer every empty box, not only those marked required
   * @returns {{filled, combos, missing, frame}}
   *   combos: custom dropdowns for the agent to drive with real clicks
   *   missing: required questions still empty after filling
   */
  async function run({ profile, coverLetter, all = false }) {
    const wanted = (el) => all || isRequired(el);
    const fields = [...document.querySelectorAll('input, textarea, select')].filter(usable);
    if (!fields.filter((f) => f.type !== 'hidden').length) return null;

    const out = { filled: 0, combos: [], missing: [], outside: [], frame: location.href };
    const doneGroups = new Set();
    const fill = (el, v) => {
      setNative(el, v);
      out.filled++;
    };

    for (const el of fields) {
      el.dataset.hiremeId ||= `s${++seq}`;
      const question = questionFor(el);
      const q = question.toLowerCase();

      if (el.type === 'file') {
        if (el.files?.length) continue;
        const fq = fileQuestion(el, question);
        const fl = fq.toLowerCase();
        if (/cover/.test(fl) && profile.coverLetterFile) attachFile(el, profile.coverLetterFile), out.filled++;
        else if (/resume|cv\b|curriculum/.test(fl) && profile.resumeFile) attachFile(el, profile.resumeFile), out.filled++;
        else if (fl && !/autofill/.test(fl)) {
          // Another document (transcript, portfolio…): theirs if they've uploaded that kind; else, if required, ask.
          const kind = docKind(fl) || docKind(`upload ${fl}`);
          const doc = (profile.documents || []).find((d) => d.kind === kind);
          if (doc) attachFile(el, doc), out.filled++;
          else if (isRequired(el)) out.missing.push(fq);
        }
        continue;
      }

      if (el.type === 'radio') {
        if (doneGroups.has(el.name)) continue;
        doneGroups.add(el.name);
        const group = fields.filter((f) => f.type === 'radio' && f.name === el.name);
        if (group.some((g) => g.checked)) continue;
        const opts = group.map((g) => ({ el: g, text: g.labels?.[0] ? textOf(g.labels[0]) : g.value }));
        let want = ruleFor(q, el)?.value(profile);
        if (!want || !pickOption(opts, want)) want = (await send('answer', { question, short: true, options: opts.map((o) => o.text) }))?.data?.answer;
        const choice = want && pickOption(opts, want);
        if (choice) fill(choice.el, true);
        else if (group.some(isRequired)) out.missing.push(question);
        continue;
      }

      if (el.type === 'checkbox' && el.closest('[class*="yesno"]')?.querySelector('button')) {
        const box = el.closest('[class*="yesno"]');
        if (box.querySelector('button[aria-pressed="true"]')) continue;
        let want = ruleFor(q, el)?.value(profile);
        if (!/^(yes|no)\b/i.test(String(want || ''))) want = (await send('answer', { question, short: true, options: ['Yes', 'No'] }))?.data?.answer;
        if (answerYesNo(el, want)) out.filled++;
        else if (isRequired(el)) out.missing.push(question);
        continue;
      }

      if (el.type === 'checkbox') {
        if (!el.checked && isRequired(el) && CONSENT.test(question)) fill(el, true);
        else if (!el.checked && isRequired(el) && !el.closest('fieldset')?.querySelector('input:checked')) {
          // A required "pick any that apply": let HireMe choose from the labels
          const box = el.closest('fieldset, [role="group"]');
          const boxes = box ? [...box.querySelectorAll('input[type=checkbox]')] : [el];
          const labels = boxes.map((b) => (b.labels?.[0] ? textOf(b.labels[0]) : b.value));
          const ans = (await send('answer', { question, short: true, options: labels }))?.data?.answer;
          const hit = ans && pickOption(boxes.map((b, i) => ({ el: b, text: labels[i] })), ans);
          if (hit) fill(hit.el, true);
          else out.missing.push(question);
        }
        continue;
      }

      if (el instanceof HTMLSelectElement) {
        if (el.selectedIndex > 0 && el.value) continue;
        const opts = [...el.options].map((o) => ({ el: o, text: o.text }));
        let want = ruleFor(q, el)?.value(profile);
        if (!want || !pickOption(opts, want)) want = (await send('answer', { question, short: true, options: opts.map((o) => o.text) }))?.data?.answer;
        const choice = want && pickOption(opts, want);
        if (choice) fill(el, choice.el.value);
        else if (isRequired(el)) out.missing.push(question);
        continue;
      }

      if (isCombo(el)) {
        if (el.value.trim() && !/select|choose|start typing/i.test(el.value)) continue; // already picked (Ashby shows the choice in the box)
        let want = ruleFor(q, el)?.value(profile);
        if (!want) want = (await send('answer', { question, short: true }))?.data?.answer;
        out.combos.push({ id: el.dataset.hiremeId, question, want: want || '', required: isRequired(el) });
        continue;
      }

      if (el.value) continue;

      if (isDateLike(el)) {
        // A start date: as soon as possible (or the notice period they set). Any other date is theirs to give.
        let iso = /start|availab|earliest|join|begin/.test(q) && profile.startDate ? profile.startDate : '';
        // Any other date (graduation, say): from the resume and facts, when they have it.
        if (!iso && wanted(el) && q.length > 3) iso = String((await send('answer', { question, short: true, date: true }))?.data?.answer || '').match(/^\d{4}-\d{2}-\d{2}$/)?.[0] || '';
        if (iso) {
          el.focus();
          fill(el, dateFor(el, iso));
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); // close the calendar
        } else if (isRequired(el)) out.missing.push(question);
        continue;
      }

      // "Complete this other form": nothing HireMe can answer here; the developer is told what's wanted.
      const elsewhere = outsideForm(el, question);
      if (elsewhere) {
        if (isRequired(el)) out.missing.push(question), out.outside.push(elsewhere);
        continue;
      }

      if (/cover letter/.test(q) && el instanceof HTMLTextAreaElement) {
        if (coverLetter) fill(el, coverLetter);
        else if (isRequired(el)) out.missing.push(question);
        continue;
      }

      const rule = ruleFor(q, el);
      const value = rule?.value(profile);
      if (value) {
        fill(el, rule.eeo && value === 'decline' ? 'Decline to self-identify' : value);
        continue;
      }

      // Any other question: saved answer, profile, or an AI draft grounded in your resume.
      if (q.length > 3 && (el instanceof HTMLTextAreaElement || wanted(el))) {
        const r = await send('answer', { question, short: !(el instanceof HTMLTextAreaElement) });
        if (r?.ok && r.data.answer) {
          fill(el, r.data.answer);
          continue;
        }
      }
      if (isRequired(el)) out.missing.push(question);
    }
    return out;
  }

  window.__hireme = { run, questionFor, pickOption };
})();
