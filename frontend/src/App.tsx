import { BrowserRouter, Routes, Route, Link, NavLink, useNavigate, useLocation, Navigate } from 'react-router-dom';
import { lazy, Suspense, useEffect, useState, useRef } from 'react';
import {
  GoBeaker, GoCreditCard, GoGitBranch, GoGraph, GoHome, GoListUnordered,
  GoPlus, GoSearch, GoCommentDiscussion, GoRows, GoX, GoSignOut,
} from 'react-icons/go';
import { AuthProvider, useAuth } from './auth/AuthContext';
import ErrorBoundary from './components/ErrorBoundary';
import { BrandMark, PageHeader } from './components/WorkspaceUI';
const Home = lazy(() => import('./pages/Home'));
const DecisionDetail = lazy(() => import('./pages/DecisionDetail'));
const AuditTrail = lazy(() => import('./pages/AuditTrail'));
const SellerProfile = lazy(() => import('./pages/SellerProfile'));
const EvidenceView = lazy(() => import('./pages/EvidenceView'));
const DefensePacket = lazy(() => import('./pages/DefensePacket'));
const RazorpayEvents = lazy(() => import('./pages/RazorpayEvents'));
const Scenarios = lazy(() => import('./pages/Scenarios'));
const AnalyzeDecision = lazy(() => import('./pages/AnalyzeDecision'));
const Decisions = lazy(() => import('./pages/Decisions'));
const Login = lazy(() => import('./pages/Login'));
const FinanceControlRoom = lazy(() => import('./pages/FinanceControlRoom'));
const FinanceSupportCenter = lazy(() => import('./pages/FinanceSupportCenter'));

const NAV_SECTIONS = [
  { title: 'Workspace', items: [
    { label: 'Overview', to: '/', icon: GoHome },
    { label: 'Decisions', to: '/decisions', icon: GoListUnordered },
    { label: 'Audit trail', to: '/audit', icon: GoGitBranch },
  ] },
  { title: 'Finance', items: [
    { label: 'Control room', to: '/finance-control-room', icon: GoGraph },
    { label: 'Support center', to: '/finance-support-center', icon: GoCommentDiscussion },
  ] },
  { title: 'Operations', items: [
    { label: 'Payment events', to: '/razorpay', icon: GoCreditCard },
    { label: 'Scenario lab', to: '/scenarios', icon: GoBeaker },
  ] },
];

function GlobalSearch() {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  return (
    <form className="workspace-search" role="search" onSubmit={(event) => {
      event.preventDefault();
      const value = query.trim();
      navigate(value ? `/decisions?q=${encodeURIComponent(value)}` : '/decisions');
      setQuery('');
      inputRef.current?.blur();
    }}>
      <input ref={inputRef} type="search" maxLength={160} value={query} onChange={event => setQuery(event.target.value)}
        aria-label="Find a decision or seller" placeholder="Find a decision or seller" />
      <button type="submit" aria-label="Search the ledger"><GoSearch aria-hidden="true" /></button>
      <kbd aria-hidden="true">{shortcut}</kbd>
    </form>
  );
}

function Navigation({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <nav className="workspace-nav" aria-label="Workspace">
      <NavLink to="/analyze" className="workspace-create" onClick={onNavigate}><GoPlus aria-hidden="true" /> New decision</NavLink>
      {NAV_SECTIONS.map(section => (
        <div className="workspace-nav-group" key={section.title}>
          <p>{section.title}</p>
          {section.items.map(({ label, to, icon: Icon }) => (
            <NavLink key={to} to={to} end={to === '/'} onClick={onNavigate}>
              <Icon aria-hidden="true" /> {label}
            </NavLink>
          ))}
        </div>
      ))}
    </nav>
  );
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <div className="workspace-loading" role="status">Loading workspace…</div>;
  if (!user) return <Navigate to="/login" state={{ from: location.pathname + location.search }} replace />;
  return <>{children}</>;
}

function AppShell() {
  const location = useLocation();
  const { user, logout } = useAuth();
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    dialogRef.current?.close();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [location.pathname]);

  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 64rem)');
    const closeOnDesktop = () => { if (desktop.matches) dialogRef.current?.close(); };
    desktop.addEventListener('change', closeOnDesktop);
    return () => desktop.removeEventListener('change', closeOnDesktop);
  }, []);

  if (!user) return null;
  return (
    <div className="workspace-app">
      <a href="#workspace-content" className="workspace-skip">Skip to content</a>
      <aside className="workspace-side">
        <Link to="/" className="workspace-brand"><BrandMark />EntitlementLedger</Link>
        <Navigation />
      </aside>
      <dialog ref={dialogRef} className="workspace-drawer" aria-labelledby="navigation-title" onClick={event => {
        if (event.target === event.currentTarget) dialogRef.current?.close();
      }}>
        <div className="workspace-drawer-inner">
          <div className="workspace-drawer-heading">
            <span className="workspace-brand" id="navigation-title"><BrandMark />EntitlementLedger</span>
            <button type="button" aria-label="Close navigation" onClick={() => dialogRef.current?.close()}><GoX /></button>
          </div>
          <Navigation onNavigate={() => dialogRef.current?.close()} />
        </div>
      </dialog>
      <div className="workspace-main">
        <header className="workspace-topbar">
          <button type="button" className="workspace-menu" aria-label="Open navigation"
            aria-haspopup="dialog" onClick={() => dialogRef.current?.showModal()}><GoRows /></button>
          <Link to="/" className="workspace-brand workspace-mobile-brand"><BrandMark />EntitlementLedger</Link>
          <GlobalSearch />
          <div className="workspace-account">
            <span className="workspace-avatar" aria-hidden="true">{(user.display_name || user.email).slice(0, 2).toUpperCase()}</span>
            <span className="workspace-account-name">{user.display_name || user.email}<small>{user.role}</small></span>
            <button type="button" onClick={logout} aria-label="Sign out" title="Sign out"><GoSignOut aria-hidden="true" /></button>
          </div>
        </header>
        <main id="workspace-content" className="ledger-content" tabIndex={-1}>
          <Suspense fallback={<p className="workspace-loading" role="status">Loading page…</p>}>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/analyze" element={<AnalyzeDecision />} />
            <Route path="/decisions" element={<Decisions />} />
            <Route path="/decisions/:id" element={<DecisionDetail />} />
            <Route path="/decisions/:id/evidence" element={<EvidenceView />} />
            <Route path="/decisions/:id/defense" element={<DefensePacket />} />
            <Route path="/audit" element={<AuditTrail />} />
            <Route path="/sellers/:entityId" element={<SellerProfile />} />
            <Route path="/scenarios" element={<Scenarios />} />
            <Route path="/razorpay" element={<RazorpayEvents />} />
            <Route path="/finance-control-room" element={<FinanceControlRoom />} />
            <Route path="/finance-support-center" element={<FinanceSupportCenter />} />
            <Route path="*" element={<PageHeader title="Page not found" actions={<Link className="action-primary" to="/">Back to overview</Link>} />} />
          </Routes>
          </Suspense>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <AuthProvider>
          <Suspense fallback={<p className="workspace-loading" role="status">Loading page…</p>}>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="/*" element={<ProtectedRoute><AppShell /></ProtectedRoute>} />
          </Routes>
          </Suspense>
        </AuthProvider>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
