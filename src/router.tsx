import { lazy, Suspense, useEffect } from 'react'
import { createBrowserRouter, Navigate, useRouteError } from 'react-router-dom'
import DashboardLayout from './layouts/DashboardLayout'
import WorkerLayout from './layouts/WorkerLayout'
import { ErrorBoundary, ErrorFallback } from './components/ui/error-boundary'
import RequireAuth from './components/RequireAuth'
import { PageSkeleton } from './components/ui/skeleton'
import { reportPageBroken } from './lib/fe-rum'
import { closePdfPreview } from './lib/pdf-preview'
import { isStaleChunkError } from './lib/missing-file'
import { loadAhead } from './lib/reload-hold'
import { historyIdx, recordEntry } from './lib/nav-trail'

// The frame around the pages crashed (menu, header): the router catches it, not an ErrorBoundary.
function FrameBroken() {
  const error = useRouteError()
  useEffect(() => reportPageBroken('Something went wrong', error), [error])
  // The error is passed on only for a missing file, which the screen then fetches.
  return <ErrorFallback error={isStaleChunkError(error) ? (error as Error) : null} />
}

// ── Standalone / non-dashboard lazy pages ─────────────────────────────────

// Public tracking (standalone, no auth)
const Track = lazy(() => import('./pages/track'))

// Public QR dispatch/deliver page (standalone, no auth — the unguessable
// token in /d/:token is the credential; see routes/public-do-qr.ts)
const DoScan = lazy(() => import('./pages/do-scan'))

// Public rack stock-in page (standalone, no auth — the rack id in /r/:rackId
// is the entry point; staff scan a rack QR then scan items into it. Backend
// /api/public/rack-qr only performs the forward stock-in. See routes/public-rack-qr.ts)
const RackScan = lazy(() => import('./pages/rack-scan'))

// Public packing-sticker → rack assignment page (standalone, no auth — the
// unguessable 64-hex token in /p/:token is the credential; a storekeeper scans
// the Packing sticker QR and sets the rack for THAT piece. Backend
// /api/public/rack-write only sets/clears that one card's rack. See
// routes/public-rack-write.ts)
const StickerRack = lazy(() => import('./pages/sticker-rack'))

// Public customer satisfaction survey page (standalone, no auth — the
// unguessable 64-hex token in /s/:token is the credential; the office sends a
// customer the link and the customer rates five questions on their own phone.
// Backend /api/public/survey serves the questions + named 1-5 scale and takes
// exactly one reply per link. See routes/public-kpi-survey.ts)
const CustomerSurvey = lazy(() => import('./pages/survey'))

// Auth
const Login = lazy(() => import('./pages/login'))
const InviteAccept = lazy(() => import('./pages/InviteAccept'))
// Self-service password reset (2026-05-27). Both pages are public — they
// run before the user has any session. The token in the URL is the only
// credential needed for /reset-password.
const ForgotPassword = lazy(() => import('./pages/forgot-password'))
// A guest's booking link: no login (routes/meetings.ts publicMeetings).
const MeetingBook = lazy(() => import('./pages/meeting-book').then((m) => ({ default: m.MeetingBook })))
const ResetPassword = lazy(() => import('./pages/reset-password'))
const ChangePassword = lazy(() => import('./pages/change-password'))

// Mobile (phone) app — NEW additive UI shell mounted at /m. Reuses the SAME
// cookie session as the dashboard (gated by RequireAuth below); renders its own
// phone shell + nested routes. Does not touch the desktop dashboard routes.
const MobileLayout = lazy(() => import('./pages/m/MobileLayout'))

// Worker Portal (mobile, shop floor — uses its own PIN token, not hookka_auth)
const WorkerLogin = lazy(() => import('./pages/worker/login'))
const WorkerHome = lazy(() => import('./pages/worker'))
const WorkerScan = lazy(() => import('./pages/worker/scan'))
const WorkerTasks = lazy(() => import('./pages/worker/tasks'))
const WorkerIssue = lazy(() => import('./pages/worker/issue'))
const WorkerQc = lazy(() => import('./pages/worker/qc'))
const WorkerHistory = lazy(() => import('./pages/worker/history'))
const WorkerPay = lazy(() => import('./pages/worker/pay'))
const WorkerMe = lazy(() => import('./pages/worker/me'))
const WorkerTeam = lazy(() => import('./pages/worker/team'))

// Floor phones open /worker/* from a sticker QR with no home visit first:
// grab every worker chunk NOW, while this page's connection is warm
// (prefetch-routes.ts, owner 2026-12-26 stuck-board).
if (typeof window !== 'undefined' && window.location.pathname.startsWith('/worker')) {
  void loadAhead(() => import('./lib/prefetch-routes')).then((m) => m.prefetchWorkerShell()).catch(() => {})
}

// ── Loading fallback ──────────────────────────────────────────────────────
// Layout-shaped skeleton shown while a lazy route chunk downloads — matches
// the loading UX used by the dashboard route table. The visually-hidden
// "Loading..." span keeps the state announced to screen readers.

function PageLoading() {
  return (
    <>
      <span className="sr-only" role="status" data-page-loading>Loading...</span>
      <PageSkeleton />
    </>
  )
}

// S() = Suspense + per-page ErrorBoundary. A crash in one page only blanks
// that route; login / worker portal / other tabs stay functional.
function S({ children }: { children: React.ReactNode }) {
  return (
    <ErrorBoundary>
      <Suspense fallback={<PageLoading />}>{children}</Suspense>
    </ErrorBoundary>
  )
}

// The phone app's own fallback: a plain page, not the desktop table skeleton,
// which flashed a desktop layout on every phone load (mobile QA SO polish 6,
// BUG-2026-12-01-657).
function MobileLoading() {
  return (
    <div style={{ minHeight: '100dvh', background: 'var(--m-paper, #F6F3EE)' }}>
      <span className="sr-only" role="status" data-page-loading>Loading...</span>
    </div>
  )
}

function SM({ children }: { children: React.ReactNode }) {
  return (
    <ErrorBoundary>
      <Suspense fallback={<MobileLoading />}>{children}</Suspense>
    </ErrorBoundary>
  )
}

// ── Router ────────────────────────────────────────────────────────────────

export const router = createBrowserRouter([
  // Root redirect
  { path: '/', element: <Navigate to="/dashboard" replace /> },

  // Auth (standalone, no layout — PUBLIC)
  { path: '/login', element: <S><Login /></S> },
  // Self-service password reset — PUBLIC (no session required, token is in URL)
  { path: '/forgot-password', element: <S><ForgotPassword /></S> },
  { path: '/book/:code', element: <S><MeetingBook /></S> },
  { path: '/reset-password', element: <S><ResetPassword /></S> },
  // Signed in only; one screen for desktop and phone (Profile, and after a password someone else set).
  { path: '/change-password', element: <RequireAuth><S><ChangePassword /></S></RequireAuth> },

  // Invite acceptance (standalone, no auth — the token IS the credential)
  { path: '/invite/:token', element: <S><InviteAccept /></S> },

  // Public FG unit tracking (standalone, no auth, mobile-friendly)
  { path: '/track', element: <S><Track /></S> },

  // Public DO/PL QR scan page (standalone, no auth, mobile-friendly —
  // drivers mark Dispatched/Delivered here; token is the credential)
  { path: '/d/:token', element: <S><DoScan /></S> },

  // Rack stock-in page (standalone, mobile-friendly — staff scan a physical
  // rack's QR to open /r/:rackId; reading is open, stocking in needs a sign-in)
  { path: '/r/:rackId', element: <S><RackScan /></S> },

  // Public packing-sticker rack-assignment page (standalone, no auth,
  // mobile-friendly — a storekeeper scans a Packing sticker's QR to open
  // /p/:token and set the rack for THAT piece; the token is the credential)
  { path: '/p/:token', element: <S><StickerRack /></S> },

  // Public customer satisfaction survey (standalone, no auth, mobile-first —
  // a customer opens /s/:token from the link the office sent, rates the five
  // questions once, and sees a thank-you; the token is the credential and is
  // single-use)
  { path: '/s/:token', element: <S><CustomerSurvey /></S> },

  // Mobile (phone) app — additive shell at /m/*. Gated by the SAME RequireAuth
  // cookie session as the dashboard. MobileLayout renders its own nested
  // <Routes>, so a single splat child is used here (same pattern as the
  // dashboard route below). The "/m" base is more specific than the dashboard
  // catch-all, so React Router matches it first.
  {
    path: '/m',
    element: (
      <RequireAuth>
        <SM><MobileLayout /></SM>
      </RequireAuth>
    ),
    errorElement: <FrameBroken />,
    children: [{ path: '*', element: null }],
  },

  // Dashboard layout — gated behind RequireAuth. All dashboard routes share
  // the one `TabbedOutlet` inside DashboardLayout, which renders its own
  // <Routes> with the full DASHBOARD_ROUTES list. We use a single splat
  // child route here so:
  //   1. Every URL not handled by the standalone routes above mounts
  //      DashboardLayout (preserves bookmarks, refresh, browser back/forward).
  //   2. The parent route ends in `*`, which silences React Router v7's
  //      "<Routes> rendered under a parent route with no trailing *" warning
  //      that fires because TabbedOutlet renders nested <Routes> internally.
  // The element is intentionally null — TabbedOutlet does the per-URL match.
  {
    element: (
      <RequireAuth>
        <DashboardLayout />
      </RequireAuth>
    ),
    errorElement: <FrameBroken />,
    children: [{ path: '*', element: null }],
  },

  // Worker portal (mobile PIN auth — intentionally NOT behind RequireAuth;
  // uses its own /api/worker-auth token flow).
  {
    element: <WorkerLayout />,
    errorElement: <FrameBroken />,
    children: [
      { path: '/worker', element: <S><WorkerHome /></S> },
      { path: '/worker/login', element: <S><WorkerLogin /></S> },
      { path: '/worker/scan', element: <S><WorkerScan /></S> },
      { path: '/worker/tasks', element: <S><WorkerTasks /></S> },
      { path: '/worker/issue', element: <S><WorkerIssue /></S> },
      { path: '/worker/qc', element: <S><WorkerQc /></S> },
      { path: '/worker/history', element: <S><WorkerHistory /></S> },
      { path: '/worker/pay', element: <S><WorkerPay /></S> },
      { path: '/worker/me', element: <S><WorkerMe /></S> },
      { path: '/worker/team', element: <S><WorkerTeam /></S> },
    ],
  },
])

// A PDF preview belongs to the page it was opened on: any route change closes
// it, so it never stays over the next page (review B7, Houzs#5402). Back is
// handled inside the preview itself (its own history entry).
let lastPreviewPath = router.state.location.pathname
router.subscribe((state) => {
  const path = state.location.pathname
  if (path === lastPreviewPath) return
  lastPreviewPath = path
  closePdfPreview('route')
})

// Remember which path each history entry showed, so a phone "Back" button can tell a real in-app previous page
// from a cold start, a shared link or a desktop path that bounced here (Phase 12 B12-10, src/lib/nav-trail.ts).
recordEntry(historyIdx(window.history.state), router.state.location.pathname)
router.subscribe((state) => {
  recordEntry(historyIdx(window.history.state), state.location.pathname)
})
