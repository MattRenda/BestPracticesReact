import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, salaryRange, WORK_LABEL } from '../api'
import type { Me, RoleCard } from '../types'
import { Deck } from '../components/Deck'
import { ReportButton, Sheet, Toast } from '../components/ui'
import { ago, useToast } from '../lib'

function paragraphs(text: string, max = 2400) {
  return text
    .slice(0, max)
    .split(/\n{2,}/)
    .filter((p) => p.trim())
    .map((p, i) => <p key={i}>{p}</p>)
}

const FIELD_LABEL: Record<string, string> = { name: 'your full name', phone: 'your phone', work_authorized: 'US work authorization', needs_sponsorship: 'sponsorship', us_citizen: 'US citizenship' }

/** Swipe right and HireMe applies for you. Swipe left to skip. Nothing to fill in here. */
export function Discover({ me, onChange }: { me: Me; onChange: () => void }) {
  const [deck, setDeck] = useState<RoleCard[] | null>(null)
  const [needsProfile, setNeedsProfile] = useState(false)
  const [missing, setMissing] = useState<string[]>([])
  const [waiting, setWaiting] = useState(0)
  const [resent, setResent] = useState(false)
  const [toast, setToast] = useToast()
  const pendingEmail = me.user?.pendingEmail ?? ''
  const [larger, setLarger] = useState(false) // "Include companies over 50 people" is on

  const load = useCallback(() => {
    api.roleDeck().then(setDeck, (e: ApiError) => (e.data?.needsProfile ? setNeedsProfile(true) : setToast(e.message)))
    api.profile().then(
      (p) => {
        setMissing(p.applyMissing ?? [])
        setLarger(!!p.include_larger)
      },
      () => {},
    )
  }, [setToast])
  useEffect(load, [load])

  // Per card: the job's skills they've tapped as "haven't used" (starting from ones they've said so before).
  const [notUsed, setNotUsed] = useState<Record<number, string[]>>({})
  const notUsedRef = useRef(notUsed)
  useEffect(() => {
    notUsedRef.current = notUsed
  }, [notUsed])
  const skipsFor = (c: RoleCard) => notUsed[c.id] ?? c.notUsed ?? []
  const toggleSkill = (c: RoleCard, skill: string) =>
    setNotUsed((cur) => {
      const now = cur[c.id] ?? c.notUsed ?? []
      return { ...cur, [c.id]: now.includes(skill) ? now.filter((x) => x !== skill) : [...now, skill] }
    })

  const onSwipe = useCallback(
    async (card: RoleCard, liked: boolean) => {
      try {
        const r = await api.swipeRole(card.id, liked, notUsedRef.current[card.id] ?? card.notUsed ?? [])
        if (r.application) setToast(`Applying to ${card.startup.name}`)
        else if (r.waiting) setWaiting((n) => n + 1)
        onChange()
      } catch (e) {
        setToast((e as Error).message)
        throw e
      }
    },
    [onChange, setToast],
  )

  if (needsProfile)
    return (
      <section className="view swipe-view">
        <div className="deck-empty static">
          <h2>Finish your profile first</h2>
          <p>HireMe fills out every application from your profile.</p>
          <a className="btn primary" href="#/profile">
            Set up your profile
          </a>
        </div>
      </section>
    )

  // A quiet note, never a form: why right swipes haven't gone out yet, if they haven't.
  let note: ReactNode = null
  if (me.user?.isGuest && pendingEmail)
    note = (
      <>
        Tap the link we sent to <strong>{pendingEmail}</strong> and your applications go out.{' '}
        {resent ? (
          'Sent again.'
        ) : (
          <button type="button" className="link-btn" onClick={() => api.startSignIn(pendingEmail).then(() => setResent(true), (e: Error) => setToast(e.message))}>
            Resend
          </button>
        )}
      </>
    )
  else if (me.user?.isGuest)
    note = (
      <>
        Add your email so HireMe can send your applications. <a href="#/profile">Add it</a>
      </>
    )
  else if (missing.length)
    note = (
      <>
        Add {missing.map((m) => FIELD_LABEL[m] ?? m).join(' and ')} and HireMe sends your right swipes. <a href="#/profile">Add {missing.length === 1 ? 'it' : 'them'}</a>
      </>
    )

  return (
    <section className="view swipe-view">
      <div className="status-strip">
        <span>
          {larger ? (
            <>
              <strong>Startups</strong> · including companies up to 1,000 people
            </>
          ) : (
            <>
              <strong>Startups only</strong> · every company has 50 people or fewer
            </>
          )}
        </span>
        <span className="muted">Swipe right and HireMe applies for you</span>
      </div>
      {note && (
        <p className={`swipe-note${waiting ? ' lit' : ''}`} role="status">
          {waiting > 0 && <strong>{waiting} waiting. </strong>}
          {note}
        </p>
      )}
      <Deck
        items={deck}
        onSwipe={onSwipe}
        onUndo={async (c) => {
          try {
            await api.undoRole(c.id)
            onChange()
          } catch (e) {
            setToast((e as Error).message)
            throw e
          }
        }}
        yesLabel="Apply"
        behindLabel={(c) => c.startup.name}
        cardLabel={(c) => `${c.title} at ${c.startup.name}`}
        renderCard={(c) => <RoleCardView c={c} onReported={load} notUsed={skipsFor(c)} onToggle={(k) => toggleSkill(c, k)} />}
        empty={
          <>
            <h2>You’ve seen every open role</h2>
            <p>HireMe checks startup job boards twice a day, so new roles show up often. Check back soon.</p>
            <DeckSummary />
            <button className="btn ghost" onClick={load}>
              Refresh
            </button>
          </>
        }
      />
      <Toast msg={toast} />
    </section>
  )
}

/** Where the live roles went: swiped, or left out by one of the deck's filters (with the profile one to change). */
function DeckSummary() {
  const [d, setD] = useState<Awaited<ReturnType<typeof api.deckSummary>> | null>(null)
  useEffect(() => {
    api.deckSummary().then(setD).catch(() => {})
  }, [])
  if (!d) return null
  const n = (x: number) => x.toLocaleString()
  const rows: [number, string][] = [
    [d.liked, 'you swiped right on'],
    [d.passed, 'you passed on'],
    [d.sameJob, 'are the same job as one you applied to (listed twice)'],
    [d.otherMode, 'don’t match Remote / Hybrid / On-site on your profile'],
    [d.otherType ?? 0, 'are full-time or contract, which your profile leaves out'],
    [d.otherRegion, 'are only for people based in another country or region'],
    [d.otherLanguage, 'aren’t in English'],
    [d.reported, 'are at companies you reported'],
  ]
  return (
    <div className="deck-summary">
      <p className="small">
        <strong>{n(d.live)} live roles</strong>
        {d.left > 0 ? ` · ${n(d.left)} still to show (tap Refresh)` : ''}
      </p>
      <ul className="small muted">
        {rows
          .filter(([v]) => v > 0)
          .map(([v, what]) => (
            <li key={what}>
              {n(v)} {what}
            </li>
          ))}
      </ul>
    </div>
  )
}

// Shown on a card only when it isn't a regular full-time job
const EMPLOYMENT_LABEL: Record<string, string> = { contract: 'Contract', parttime: 'Part-time', internship: 'Internship' }

// "REMOTE (PT to ET overlap preferred)" → "Remote (PT to ET overlap preferred)"
const tidyPlace = (x: string) => x.replace(/\b(REMOTE|HYBRID|ONSITE|ON-SITE)\b/g, (w) => w[0] + w.slice(1).toLowerCase())
const norm = (x?: string | null) => (x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
/** The company's location says nothing new when the role's location already says it. */
const samePlace = (company: string, role?: string | null) => !!norm(role) && (norm(role) === norm(company) || norm(role).includes(norm(company)))
/** "Remote · New York City", or just "Remote (PT to ET overlap preferred)" when the location already says remote. */
function placeParts(c: RoleCard): string[] {
  const label = WORK_LABEL[c.work_mode]
  const place = c.location ? tidyPlace(c.location) : ''
  const word = norm(label).replace(' ', '')
  if (place && norm(place).replace(/ /g, '').includes(word)) return [place]
  return [label, norm(place) !== norm(label) && place].filter(Boolean) as string[]
}

/**
 * The job's skills as chips, never cut off: the ones you have first, and whatever doesn't fit in the space the
 * card leaves folds into "+N more" (all of them are in Show details).
 */
function FitChips({ list, highlight, notUsed, onToggle }: { list: string; highlight: string[]; notUsed: string[]; onToggle: (skill: string) => void }) {
  const hi = new Set(highlight.map((h) => h.toLowerCase()))
  const all = list.split(',').map((x) => x.trim()).filter(Boolean)
  const items = [...all.filter((x) => hi.has(x.toLowerCase())), ...all.filter((x) => !hi.has(x.toLowerCase()))]
  const ref = useRef<HTMLUListElement>(null)
  const [shown, setShown] = useState(items.length)
  const [size, setSize] = useState(0)
  // Measure with every chip in place, then keep the ones whose row fits (one fewer to make room for "+N more").
  useLayoutEffect(() => {
    const ul = ref.current
    const box = ul?.parentElement
    if (!ul || !box) return
    const bottom = box.getBoundingClientRect().bottom - parseFloat(getComputedStyle(box).paddingBottom || '0')
    const lis = [...ul.children] as HTMLElement[]
    const over = (el: HTMLElement) => el.getBoundingClientRect().bottom > bottom + 0.5
    if (shown === items.length) {
      const fit = lis.findIndex(over)
      if (fit >= 0) setShown(Math.max(0, fit - 1))
    } else if (shown > 0 && lis.length && over(lis[lis.length - 1])) setShown(shown - 1) // "+N more" itself wrapped
  }, [shown, items.length, size])
  // When the card changes size, measure again from scratch.
  useEffect(() => {
    const box = ref.current?.parentElement
    if (!box || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      setShown(items.length)
      setSize((n) => n + 1)
    })
    ro.observe(box)
    return () => ro.disconnect()
  }, [items.length])
  if (!items.length) return null
  const more = items.length - shown
  return (
    <ul className="chips" ref={ref}>
      {items.slice(0, shown).map((x) => (
        <SkillChip key={x} skill={x} have={hi.has(x.toLowerCase())} off={notUsed.includes(x)} onToggle={onToggle} />
      ))}
      {more > 0 && <li className="more">+{more} more</li>}
    </ul>
  )
}

/** One skill: yours already (highlighted), or one a right swipe adds unless tapped off ("haven't used"). */
function SkillChip({ skill, have, off, onToggle }: { skill: string; have: boolean; off: boolean; onToggle: (skill: string) => void }) {
  if (have) return <li className="hit">{skill}</li>
  return (
    <li className={off ? 'off' : 'new'}>
      <button type="button" aria-pressed={!off} title={off ? 'You haven’t used this: left off your resume' : 'Tap if you haven’t used this'} onClick={() => onToggle(skill)}>
        {skill}
      </button>
    </li>
  )
}
function SkillChips({ items, highlight, notUsed, onToggle }: { items: string[]; highlight: string[]; notUsed: string[]; onToggle: (skill: string) => void }) {
  const hi = new Set(highlight.map((h) => h.toLowerCase()))
  return (
    <ul className="chips skill-chips">
      {items.map((x) => (
        <SkillChip key={x} skill={x} have={hi.has(x.toLowerCase())} off={notUsed.includes(x)} onToggle={onToggle} />
      ))}
    </ul>
  )
}

function RoleCardView({ c, onReported, notUsed, onToggle }: { c: RoleCard; onReported: () => void; notUsed: string[]; onToggle: (skill: string) => void }) {
  const s = c.startup
  const pay = salaryRange(c.salary_min, c.salary_max)
  const [details, setDetails] = useState(false)
  return (
    <>
      <header className="card-head">
        <h2 className="card-company">{s.name}</h2>
        <p className="card-size">
          {s.headcount > 0 ? `${s.headcount} ${s.headcount === 1 ? 'person' : 'people'}` : s.stage || 'Small team'}
          {s.headcount > 0 && s.stage && ` · ${s.stage}`}
          {s.location && !samePlace(s.location, c.location) && ` · ${tidyPlace(s.location)}`}
        </p>
        <p className="card-title">{c.title}</p>
        <p className="card-meta">{[EMPLOYMENT_LABEL[c.employment ?? ''], ...placeParts(c), pay, c.equity && `${c.equity} equity`].filter(Boolean).join('  ·  ')}</p>
      </header>
      {/* No scrolling text on the card, so a swipe works from anywhere; the full description is a tap away. */}
      <div className="card-body">
        {c.skills ? (
          <>
            <p className="card-sub">Skills for this job</p>
            <FitChips list={c.skills} highlight={c.sharedSkills} notUsed={notUsed} onToggle={onToggle} />
          </>
        ) : (
          <p className="muted small">The posting doesn’t name specific skills. Tap Show details to read it.</p>
        )}
      </div>
      <Sheet open={details} onClose={() => setDetails(false)} label={`${c.title} at ${s.name}`}>
        {details && (
          <div className="details-sheet">
            <h2>{c.title}</h2>
            <p className="muted small">
              {s.name} · {[WORK_LABEL[c.work_mode], c.location, pay, c.equity && `${c.equity} equity`].filter(Boolean).join(' · ')}
            </p>
            {c.skills && (
              <div className="details-skills">
                <h3 className="card-sub">Skills for this job</h3>
                <SkillChips items={c.skills.split(',').map((x) => x.trim()).filter(Boolean)} highlight={c.sharedSkills} notUsed={notUsed} onToggle={onToggle} />
              </div>
            )}
            {c.description ? paragraphs(c.description) : <p className="muted">No description yet.</p>}
            {(s.about || s.one_liner) && (
              <>
                <h3 className="card-sub">About {s.name}</h3>
                {s.one_liner && <p>{s.one_liner}</p>}
                {s.about && paragraphs(s.about, 1200)}
              </>
            )}
            <div className="sheet-actions">
              <button className="btn primary" onClick={() => setDetails(false)}>
                Back to swiping
              </button>
            </div>
          </div>
        )}
      </Sheet>
      <footer className="card-foot">
        <span className="card-links">
          {/* In the links row (outside the clipped body) so it never gets cut off, and the skills get the room. */}
          <button type="button" className="link-btn card-link details-link" onClick={() => setDetails(true)}>
            Show details
          </button>
          <a className="card-link" href={s.website} target="_blank" rel="noreferrer noopener">
            {s.domain}
          </a>
          {c.apply_url ? (
            <a className="card-link" href={c.apply_url} target="_blank" rel="noreferrer noopener">
              Original posting
            </a>
          ) : (
            <span className="muted small">Posted on HireMe</span>
          )}
          {c.posted_at && <span className="muted small">Posted {ago(c.posted_at)}</span>}
        </span>
        <ReportButton id={s.id} name={s.name} onDone={onReported} />
      </footer>
    </>
  )
}
