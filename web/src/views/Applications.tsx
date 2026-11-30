import { HumanCheck } from '../components/HumanCheck'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, uploadDocumentFile } from '../api'
import type { Application, ApplyLimit } from '../types'
import { Sheet, Toast } from '../components/ui'
import { ago, useToast } from '../lib'

/** Everything HireMe applied to for you, what needs your answer, and right swipes it hasn't sent yet. */
export function Applications({ onChange }: { onChange: () => void }) {
  const [apps, setApps] = useState<Application[] | null>(null)
  const [openApp, setOpenApp] = useState<Application | null>(null)
  const [limit, setLimit] = useState<ApplyLimit | null>(null)
  const [toast, setToast] = useToast()

  const load = useCallback(() => {
    api.applications().then(setApps, (e: Error) => setToast(e.message))
    api.applicationLimit().then(setLimit, () => {})
  }, [setToast])
  useEffect(() => {
    load()
    // Keep in-progress applications fresh
    const t = setInterval(() => document.visibilityState === 'visible' && load(), 8000)
    return () => clearInterval(t)
  }, [load])

  async function remove(a: Application) {
    try {
      await api.cancelApplication(a.id)
      setToast(`Removed ${a.startup_name}`)
      load()
      onChange()
    } catch (e) {
      setToast((e as Error).message)
    }
  }

  const needsYou = apps?.filter((a) => a.state === 'needs_you') ?? []
  const toReview = apps?.filter((a) => a.state === 'review') ?? []
  const rest = apps?.filter((a) => a.state !== 'needs_you' && a.state !== 'review') ?? []
  // Each question once, however many applications are waiting on it.
  const questions = [...new Map(needsYou.flatMap((a) => a.missing).map((q) => [q.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(), q])).values()]
  const sent = apps?.filter((a) => a.state === 'submitted' || a.state === 'self_applied').length ?? 0

  return (
    <section className="view narrow applications">
      <header className="view-head compact">
        <h1>Applications</h1>
        {apps && apps.length > 0 && (
          <p className="lede">
            {sent} sent{toReview.length ? ` · ${toReview.length} ready to check` : ''}{needsYou.length ? ` · ${needsYou.length} need${needsYou.length === 1 ? 's' : ''} you` : ''}
          </p>
        )}
      </header>

      {limit?.nextAt && limit.queued > 0 && <LimitTimer limit={limit} onOver={load} />}

      {apps === null ? (
        <p className="muted">Loading…</p>
      ) : !apps.length ? (
        <div className="empty-box">
          <p>
            <strong>No applications yet.</strong>
          </p>
          <p className="muted">Swipe right on a role and HireMe fills out and sends the application. You’ll see every one here.</p>
          <a className="btn ghost small" href="#/discover">
            Start swiping
          </a>
        </div>
      ) : null}

      {questions.length > 0 && (
        <AnswerOnce
          questions={questions}
          waiting={needsYou}
          onDone={(n) => {
            setToast(n ? `Sending ${n} application${n === 1 ? '' : 's'}` : 'Saved')
            load()
            onChange()
          }}
          onFile={(msg) => {
            setToast(msg)
            load()
            onChange()
          }}
        />
      )}
      {toReview.length > 0 && <AppList title="Ready to check" note="HireMe filled these out. Check each one and send it." apps={toReview} onOpen={setOpenApp} onRemove={remove} />}
      {needsYou.length > 0 && (
        <AppList
          title={questions.length ? 'Waiting on you' : 'Needs you'}
          note={questions.length ? 'These go out once the questions above are answered.' : 'Tap one to see what happened.'}
          apps={needsYou}
          onOpen={setOpenApp}
          onRemove={remove}
        />
      )}
      {rest.length > 0 && <AppList title={needsYou.length || toReview.length ? 'Everything else' : ''} apps={rest} onOpen={setOpenApp} onRemove={remove} />}
      {rest.some((a) => a.state === 'failed') && (
        <p className="clear-row">
          <button
            type="button"
            className="btn ghost small"
            onClick={async () => {
              if (!window.confirm('Clear the applications that didn’t go through? Sent ones stay, and HireMe keeps a record so it never applies to the same job twice.')) return
              try {
                const r = await api.clearApplications()
                setToast(`Cleared ${r.cleared} application${r.cleared === 1 ? '' : 's'}`)
                load()
                onChange()
              } catch (e) {
                setToast((e as Error).message)
              }
            }}
          >
            Clear ones that didn’t go through
          </button>
          <small className="muted"> Sent and waiting ones stay.</small>
        </p>
      )}

      <ApplicationSheet
        app={openApp}
        onClose={() => setOpenApp(null)}
        onChanged={() => {
          load()
          onChange()
        }}
      />
      <Toast msg={toast} />
    </section>
  )
}

const pad = (n: number) => String(n).padStart(2, '0')
/** "2h 05m", "14m 09s", "45s": how long until a time. */
/** HireMe's "Tailored to …" line: a note about the resume it attaches, not a form answer to edit. */
const resumeNote = (a: { question: string; answer: string; source: string }) => a.source === 'resume' || (a.question === 'Resume' && a.answer.startsWith('Tailored to '));

function untilText(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h) return `${h}h ${pad(m)}m`
  if (m) return `${m}m ${pad(s % 60)}s`
  return `${s}s`
}

/** The daily limit is reached: when the next queued application can go out, counting down. */
function LimitTimer({ limit, onOver }: { limit: ApplyLimit; onOver: () => void }) {
  const at = new Date(limit.nextAt as string).getTime()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const left = at - now
  useEffect(() => {
    if (left <= 0) onOver()
  }, [left <= 0]) // eslint-disable-line react-hooks/exhaustive-deps
  const when = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return (
    <p className="banner limit-timer" role="status">
      <strong>Daily limit reached:</strong> {limit.used} of {limit.cap} sent in the last 24 hours.{' '}
      {left > 0 ? (
        <>
          The next of your {limit.queued} queued application{limit.queued === 1 ? '' : 's'} goes out in <strong className="countdown">{untilText(left)}</strong> (around {when}).
        </>
      ) : (
        <>Sending the next one now.</>
      )}
    </p>
  )
}

/** A question that's really a link to the company's other form (Typeform, Google Forms…). */
const OUTSIDE_FORM = /^https?:\/\/\S*(typeform\.com|forms\.gle|docs\.google\.com\/forms|jotform|tally\.so|airtable\.com|forms\.office\.com|surveymonkey\.com)\S*$/i

/** A question that wants a file (a transcript, a portfolio…) rather than words. */
const WANTS_FILE = /transcript|writing sample|portfolio (pdf|file)|work sample|certificat|licen[cs]e|recommendation letter|letter of (recommendation|reference)|\b(upload|attach)|\bfile\b|\.pdf\b|\bdocument\b/i
const wantsFile = (q: string) => WANTS_FILE.test(q) && !OUTSIDE_FORM.test(q.trim())

/** Upload the file a question asks for; it's kept for every form that asks for the same kind. */
function FileAnswer({ question, onDone }: { question: string; onDone: (msg: string) => void }) {
  const [busy, setBusy] = useState(false)
  return (
    <span className="file-answer">
      <input
        type="file"
        accept=".pdf,.doc,.docx,.png,.jpg,.jpeg,.txt"
        disabled={busy}
        onChange={async (e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (!file) return
          setBusy(true)
          try {
            const r = await uploadDocumentFile(question, file)
            onDone(r.requeued ? `Saved ${r.name}. Sending ${r.requeued} application${r.requeued === 1 ? '' : 's'}` : `Saved ${r.name}`)
          } catch (err) {
            onDone((err as Error).message)
          } finally {
            setBusy(false)
          }
        }}
      />
      <small className="muted">{busy ? 'Uploading…' : 'PDF, Word or image. Kept for every form that asks for this.'}</small>
    </span>
  )
}

/** The label for a question box; an outside-form link becomes a link with what to do. */
function QuestionLabel({ q }: { q: string }) {
  if (!OUTSIDE_FORM.test(q.trim())) return <>{q}</>
  return (
    <>
      They want a separate form filled out:{' '}
      <a href={q.trim()} target="_blank" rel="noreferrer">
        open their form
      </a>
      <small className="muted"> Fill it in there, then paste that form’s link here.</small>
    </>
  )
}

/** One box per question, however many applications asked it. Answers are saved and reused on later forms. */
function AnswerOnce({ questions, waiting, onDone, onFile }: { questions: string[]; waiting: Application[]; onDone: (requeued: number) => void; onFile: (msg: string) => void }) {
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const count = (q: string) => waiting.filter((a) => a.missing.includes(q)).length
  const given = questions.filter((q) => !wantsFile(q) && answers[q]?.trim())

  return (
    <form
      className="answer-once"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setError('')
        try {
          const r = await api.answerAll(given.map((q) => ({ question: q, answer: answers[q].trim() })))
          setAnswers({})
          onDone(r.requeued)
        } catch (err) {
          setError((err as Error).message)
        } finally {
          setBusy(false)
        }
      }}
    >
      <h2>
        {questions.length === 1 ? 'One question' : `${questions.length} questions`} and HireMe sends {waiting.length === 1 ? 'your application' : `${waiting.length} applications`}
      </h2>
      <p className="muted small">Answer once; HireMe remembers it for every form that asks.</p>
      {questions.map((q) => (
        <label key={q} className="field">
          <span>
            <QuestionLabel q={q} /> {count(q) > 1 && <em className="muted">· {count(q)} applications</em>}
          </span>
          {wantsFile(q) ? <FileAnswer question={q} onDone={onFile} /> : <input value={answers[q] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [q]: e.target.value }))} />}
        </label>
      ))}
      {error && <p className="error">{error}</p>}
      {questions.some((q) => !wantsFile(q)) && (
        <button className="btn primary" disabled={busy || !given.length}>
          {busy ? 'Sending…' : 'Save and send'}
        </button>
      )}
    </form>
  )
}

/** Not sent yet, so it can be taken off the list (the record stays, so it isn't applied to later). */
const REMOVABLE: Application['state'][] = ['queued', 'needs_you', 'failed', 'review']

function AppList({ title, note, apps, onOpen, onRemove }: { title: string; note?: string; apps: Application[]; onOpen: (a: Application) => void; onRemove: (a: Application) => void }) {
  return (
    <section className="saved">
      {title && <h2>{title}</h2>}
      {note && <p className="muted small">{note}</p>}
      <ul className="threads">
        {apps.map((a) => (
          <li key={a.id}>
            <button type="button" className="thread-btn" onClick={() => onOpen(a)}>
              <span className="t-top">
                <strong>{a.startup_name}</strong>
                <time>{ago(a.submitted_at || a.updated_at)}</time>
              </span>
              <span className="t-role">{a.title}</span>
              <span className="t-last">
                <StateChip state={a.state} />
                {a.human_check && <span className="pill wait">Prove you’re human</span>}
              </span>
            </button>
            {REMOVABLE.includes(a.state) && (
              <button type="button" className="link-btn row-remove" onClick={() => onRemove(a)} aria-label={`Remove the application to ${a.startup_name}`}>
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

const STATE_LABEL: Record<Application['state'], string> = {
  queued: 'Waiting to apply',
  running: 'Applying now…',
  review: 'Ready to check',
  submitted: 'Applied',
  needs_you: 'Needs you',
  failed: 'Didn’t go through',
  canceled: 'Canceled',
  self_applied: 'You applied',
}
function StateChip({ state }: { state: Application['state'] }) {
  const tone = state === 'submitted' || state === 'self_applied' ? 'ok' : state === 'needs_you' || state === 'review' ? 'wait' : state === 'failed' ? 'bad' : ''
  return <span className={`pill ${tone}`}>{STATE_LABEL[state]}</span>
}

/**
 * The resume waiting to be sent, redrawn a moment after each skill they tick (the server adds the ticked skills
 * to the PDF's own skills lines). What's shown is what Send sends.
 */
function LiveResume({ app, skills }: { app: Application; skills: string[] }) {
  const key = [...skills].sort().join('|')
  const [shown, setShown] = useState<{ key: string; image: string | null; left: string[] }>({ key: '', image: null, left: [] })
  const [error, setError] = useState('')
  const latest = useRef(key)
  useEffect(() => {
    latest.current = key
    if (!key) return
    const t = setTimeout(() => {
      api
        .resumePreview(app.id, key.split('|'))
        .then((r) => {
          if (latest.current !== key) return // they've ticked again since
          setShown({ key, image: r.image, left: r.left })
          setError('')
        })
        .catch((e: Error) => latest.current === key && setError(e.message))
    }, 350)
    return () => clearTimeout(t)
  }, [app.id, key])
  const original = `/api/applications/${app.id}/resume-shot?v=${encodeURIComponent(app.updated_at)}`
  const fresh = !key || shown.key === key
  const src = key && shown.key && shown.image ? shown.image : original
  return (
    <div className="live-resume">
      <p className="small muted">
        {!key ? 'The resume that will go out.' : fresh ? 'The resume that will go out, with the skills you ticked.' : 'Updating the resume…'}
      </p>
      {app.has_resume_shot && <img src={src} alt="The resume HireMe will send" className={fresh ? '' : 'stale'} />}
      {key && fresh && shown.left.length > 0 && (
        <p className="small muted">
          {shown.left.join(', ')} didn’t fit on this resume’s skills lines. They still go on your profile for other resumes.
        </p>
      )}
      {error && <p className="small error">{error}</p>}
      <p className="small">
        <a href={`/api/applications/${app.id}/resume?v=${encodeURIComponent(app.updated_at)}`} target="_blank" rel="noopener">
          Open the PDF
        </a>
        {key && <span className="muted"> (before your ticks)</span>}
      </p>
    </div>
  )
}

function ApplicationSheet({ app, onClose, onChanged }: { app: Application | null; onClose: () => void; onChanged: () => void }) {
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [current, setCurrent] = useState<Application | null>(app)
  const [checking, setChecking] = useState(false)
  if (current?.id !== app?.id) {
    setCurrent(app)
    setAnswers({})
    setPicked(new Set())
    setError('')
    setChecking(false)
  }
  if (!app) return null

  const act = async (fn: () => Promise<unknown>, close = true) => {
    setBusy(true)
    setError('')
    try {
      await fn()
      onChanged()
      if (close) onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const textQs = app.missing.filter((q) => !wantsFile(q))
  const unanswered = textQs.filter((q) => !answers[q]?.trim())

  return (
    <Sheet open={!!app} onClose={onClose} label={`Application to ${app.startup_name}`}>
      <div className="role-form">
        <h2>{app.startup_name}</h2>
        <p className="sheet-sub">
          {app.title} · <StateChip state={app.state} />
          {app.submitted_at && ` on ${new Date(`${app.submitted_at.replace(' ', 'T')}Z`).toLocaleDateString()}`}
        </p>
        {app.error && app.state !== 'submitted' && !checking && !app.human_check && <p className="callout small">{app.error}</p>}

        {(app.human_check || checking) && (
          <section className="human-box">
            {checking ? (
              <HumanCheck appId={app.id} onFinished={() => onChanged()} />
            ) : (
              <>
                <p className="small">This site checks that a person is applying. Do its check yourself and HireMe sends the application.</p>
                <button className="btn primary" onClick={() => setChecking(true)}>
                  Prove you’re human and send
                </button>
              </>
            )}
          </section>
        )}

        {app.state === 'needs_you' && app.missing.length > 0 && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              act(() => api.answerApplication(app.id, textQs.map((q) => ({ question: q, answer: answers[q].trim() }))))
            }}
          >
            <p className="small">Answer these and HireMe will finish the application. Your answers are saved for other forms that ask the same thing.</p>
            {app.missing.map((q) => (
              <label key={q} className="field">
                <span>
                  <QuestionLabel q={q} />
                </span>
                {wantsFile(q) ? (
                  <FileAnswer
                    question={q}
                    onDone={(msg) => {
                      setError(msg)
                      onChanged()
                    }}
                  />
                ) : (
                  <input value={answers[q] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [q]: e.target.value }))} required />
                )}
              </label>
            ))}
            {textQs.length > 0 && (
              <div className="sheet-actions">
                <button className="btn primary" disabled={busy || unanswered.length > 0}>
                  Answer and apply
                </button>
              </div>
            )}
          </form>
        )}

        {app.state === 'review' && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const edited = app.answers.filter((a) => answers[a.question] !== undefined && answers[a.question].trim() !== a.answer).map((a) => ({ question: a.question, answer: answers[a.question].trim() }))
              const offered = app.skill_suggestions ?? []
              act(() => api.sendApplication(app.id, edited, offered.filter((k) => picked.has(k)), offered.filter((k) => !picked.has(k))))
            }}
          >
            <p className="small">HireMe filled this out and is waiting for your OK. Change any answer, then send it.</p>
            {(app.skill_suggestions?.length ?? 0) > 0 && (
              <fieldset className="field skill-picks">
                <legend>Skills from this posting that aren’t on your resume</legend>
                <p className="small muted">Tick the ones you’ve used and watch them go onto the resume below. They stay on your profile; the rest won’t be suggested again.</p>
                <div className="chips">
                  {app.skill_suggestions!.map((k) => (
                    <label key={k} className={`chip${picked.has(k) ? ' on' : ''}`}>
                      <input type="checkbox" checked={picked.has(k)} onChange={() => setPicked((cur) => { const n = new Set(cur); if (n.has(k)) n.delete(k); else n.add(k); return n })} />
                      {k}
                    </label>
                  ))}
                </div>
                <button type="button" className="link-btn" onClick={() => setPicked(new Set(app.skill_suggestions))}>
                  I’ve used all of these
                </button>
              </fieldset>
            )}
            {app.has_resume && <LiveResume app={app} skills={(app.skill_suggestions ?? []).filter((k) => picked.has(k))} />}
            {app.answers.filter((a) => !resumeNote(a)).map((a) => (
              <label key={a.question} className="field">
                <span>{a.question}</span>
                <textarea rows={Math.min(6, Math.ceil(a.answer.length / 34) + 1)} value={answers[a.question] ?? a.answer} onChange={(e) => setAnswers((x) => ({ ...x, [a.question]: e.target.value }))} />
              </label>
            ))}
            {app.cover_note && (
              <details>
                <summary>Cover note</summary>
                <p className="small pre">{app.cover_note}</p>
              </details>
            )}
            <div className="sheet-actions">
              <button type="button" className="btn ghost" disabled={busy} onClick={() => act(() => api.cancelApplication(app.id))}>
                Don’t send
              </button>
              <button className="btn primary" disabled={busy}>
                Send it
              </button>
            </div>
          </form>
        )}

        {app.has_screenshot && (
          <details className="shot" open={app.state === 'review'}>
            <summary>What the form looked like</summary>
            <img src={`/api/applications/${app.id}/screenshot?v=${encodeURIComponent(app.updated_at)}`} alt="Screenshot of the application form" loading="lazy" />
          </details>
        )}
        {app.has_resume && app.state !== 'review' && (
          <details className="shot">
            <summary>The resume HireMe sent</summary>
            {app.has_resume_shot && (
              <img src={`/api/applications/${app.id}/resume-shot?v=${encodeURIComponent(app.updated_at)}`} alt="The resume sent with this application" loading="lazy" />
            )}
            <p className="small">
              <a href={`/api/applications/${app.id}/resume?v=${encodeURIComponent(app.updated_at)}`} target="_blank" rel="noopener">
                Open the PDF
              </a>
              <span className="muted"> · {app.answers.some((x) => x.question === 'Resume') ? 'reworded for this role' : 'as you wrote it'}</span>
            </p>
          </details>
        )}
        {app.state !== 'review' && (app.answers.length > 0 || app.cover_note) && (
          <details>
            <summary>What HireMe sent</summary>
            {app.answers.map((a, i) => (
              <p key={i} className="small">
                <strong>{a.question}</strong>
                <br />
                {a.answer} <span className="muted">({resumeNote(a) ? 'shown above' : a.source === 'saved' ? 'your saved answer' : a.source === 'ai' ? 'written by AI from your resume' : 'from your profile'})</span>
              </p>
            ))}
            {app.cover_note && <p className="small pre">{app.cover_note}</p>}
          </details>
        )}
        {error && <p className="error">{error}</p>}
        <div className="sheet-actions">
          {app.state === 'failed' && app.has_screenshot && (
            <button className="btn ghost" disabled={busy} onClick={() => act(() => api.markSent(app.id), true)} title="The screenshot shows their confirmation">
              It went through
            </button>
          )}
          <button className="btn primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </Sheet>
  )
}
