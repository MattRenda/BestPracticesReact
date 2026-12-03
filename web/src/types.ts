export type Role = 'dev'
export type WorkPref = 'remote' | 'hybrid' | 'onsite' | 'any'
export type WorkMode = 'remote' | 'hybrid' | 'onsite'

export interface User {
  id: number
  email: string
  role: Role
  isAdmin: boolean
  /** Started without signing up; email is '' until they confirm one. */
  isGuest: boolean
  /** A guest's email, waiting for them to tap the confirmation link. */
  pendingEmail: string
}

export interface Links {
  github?: string
  linkedin?: string
  portfolio?: string
}

export interface DevProfile {
  name?: string
  headline?: string
  location?: string
  work_pref?: WorkPref
  work_modes?: WorkMode[] // the kinds of jobs in their deck
  include_larger?: boolean // deck includes companies over 50 people (up to 1,000)
  job_types?: ('fulltime' | 'contract')[] // full-time and/or contract & part-time jobs in their deck
  years?: number | null
  skills?: string
  bio?: string
  experience?: string
  links?: Links
  salary_min?: number | null
  complete?: boolean
  // Applying for you
  phone?: string
  work_authorized?: '' | 'yes' | 'no'
  needs_sponsorship?: '' | 'yes' | 'no'
  us_citizen?: '' | 'yes' | 'no'
  has_resume?: boolean
  resume_name?: string | null
  saved_answers?: { question: string; answer: string }[]
  // Answers HireMe gives on common form questions ('' = use the default shown in form_defaults)
  form_salary?: string
  form_notice?: string
  form_relocate?: '' | 'yes' | 'no'
  form_onsite?: '' | 'yes' | 'no'
  form_defaults?: { salary: string; notice: string; startDate: string; relocate: 'yes' | 'no'; onsite: 'yes' | 'no' }
  /** Fill each application, then wait for the developer to send it. */
  tailor_resume?: boolean
  applyMissing?: ApplyField[]
  /** After saving: startups HireMe started applying to because the profile became ready. */
  sent?: string[]
}

export type ApplyField = 'name' | 'phone' | 'work_authorized' | 'needs_sponsorship' | 'us_citizen' | 'resume'

export type ApplicationState = 'queued' | 'running' | 'review' | 'submitted' | 'needs_you' | 'failed' | 'canceled' | 'self_applied'

export interface Application {
  id: number
  role_id: number
  state: ApplicationState
  error: string
  missing: string[]
  answers: { question: string; answer: string; source: 'saved' | 'drafted' | 'ai' | 'resume' }[]
  cover_note: string
  has_screenshot: boolean
  has_resume?: boolean
  has_resume_shot?: boolean
  skill_suggestions?: string[]
  /** Blocked by an "are you human?" check the developer can do themselves */
  human_check?: boolean
  created_at: string
  updated_at: string
  submitted_at: string | null
  // list only
  title?: string
  apply_url?: string
  role_status?: 'open' | 'closed'
  startup_name?: string
  domain?: string
  headcount?: number
}

/** 'listed' is shown; 'pending' was hidden after reports; 'rejected' was removed by an admin. */
export type StartupStatus = 'listed' | 'retired' | 'pending' | 'rejected' | 'approved'

export interface Startup {
  id: number
  name: string
  website: string
  domain: string
  headcount: number
  stage: string
  one_liner: string
  about: string
  location: string
}

export interface Me {
  user: User | null
  counts?: { needsYou: number; toReview: number; openReports?: number }
  profile?: DevProfile | null
  profileComplete?: boolean
}

/** A job in the deck: an open engineering role at a startup with 50 or fewer people. */
export interface RoleCard {
  id: number
  title: string
  description: string
  location: string
  work_mode: WorkMode
  employment?: string // 'contract' | 'parttime' | 'internship' | 'fulltime' | '' (not said)
  salary_min: number | null
  salary_max: number | null
  equity: string
  skills: string
  created_at: string
  posted_at: string | null
  apply_url: string
  sharedSkills: string[]
  notUsed?: string[] // the job's skills they've said they haven't used (left off when they swipe right)
  startup: Startup
}

export interface SwipeResult {
  apply_url: string
  application: Application | null
  /** Kept, not sent yet: waiting on a confirmed email, or on details missing from the profile. */
  waiting: 'email' | 'profile' | null
}

export interface SavedRole {
  id: number
  title: string
  apply_url: string
  status: 'open' | 'closed'
  liked_at: string
  startup_name: string
  domain: string
  headcount: number
}

export interface ImportRun {
  id: number
  started_at: string
  finished_at: string | null
  companies: number | null
  startups_added: number | null
  boards: number | null
  roles_added: number | null
  roles_updated: number | null
  roles_closed: number | null
  errors: string[]
}

export interface Report {
  id: number
  reporter: string | null
  target_id: number
  target_name: string
  target_status: StartupStatus
  domain: string
  website: string
  reason: string
  detail: string
  created_at: string
}

export interface HiddenStartup {
  id: number
  name: string
  domain: string
  website: string
  status: StartupStatus
  flags: string
  headcount: number
}

export interface ApplyMethod {
  id: string
  label: string
  always?: boolean
  enabled?: boolean
  openRoles: number
  tried: number
  sent: number
  stuck: number
}

export interface AdminQueue {
  reports: Report[]
  hidden: HiddenStartup[]
  stats: { devs: number; openRoles: number; openRolesLarger?: number; listed: number; submitted: number }
}

export interface HiringRole {
  id: number
  title: string
  description: string
  location: string
  work_mode: WorkMode
  salary_min: number | null
  salary_max: number | null
  equity: string
  status: 'open' | 'closed'
  created_at: string
  applications: number
}

export interface HiringCompany {
  id: number
  name: string
  website: string
  domain: string
  headcount: number
  location: string
  one_liner: string
  about: string
  apply_email: string
  status: 'live' | 'hidden' | 'too_big'
}

export interface Hiring {
  email: string
  workEmail: boolean
  suggestedWebsite: string
  startup: HiringCompany | null
  existing?: { name: string; website: string; headcount: number } | null
  roles?: HiringRole[]
  imported?: number
  ats?: { system: AtsSystem; board: string; connected_at: string; error: string } | null
  atsFound?: { system: AtsSystem; board: string } | null
}

export type AtsSystem = 'greenhouse' | 'lever' | 'ashby'

/** A GitHub account "Find me" thinks may be the developer's. */
export interface FoundAccount {
  login: string
  name: string
  avatar: string
  url: string
  location: string
  bio: string
  repos: number
  website: string
  linkedin: string
  why: string[]
  strong: boolean
}

/** A LinkedIn profile from web search results that may be the developer's. */
export interface FoundLinkedin {
  url: string
  name: string
  headline: string
  location: string
  snippet: string
  why: string[]
  strong: boolean
}

/** The daily cap on applications sent for one developer. `nextAt` is set once the cap is reached. */
export interface ApplyLimit {
  cap: number | null // null: no daily limit
  used: number
  queued: number
  nextAt: string | null
}
