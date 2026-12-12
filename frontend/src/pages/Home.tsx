import { lazy, Suspense, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { GoArrowRight, GoCommentDiscussion, GoGitBranch, GoGraph, GoPlay, GoPlus, GoSquare } from 'react-icons/go';
import { api } from '../api/client';
import type { AIStatus, Decision } from '../api/types';
import { DecisionStatus } from '../components/WorkspaceUI';
import { formatDate, formatDecisionAmount } from '../lib/format';
import waveArtwork from '../assets/ledger-waves.webp';

const FloatingLines = lazy(() => import('../components/react-bits/FloatingLines'));
const WAVE_COLORS = ['#e945f5', '#ffffff'] as const;
const ACTIVE_WAVES = ['top', 'middle', 'bottom'] as const;
const MOTION_QUERY = '(min-width: 768px) and (prefers-reduced-motion: no-preference)';

const WORKFLOWS = [
  { title: 'Control room', description: 'Run reconciliation and review exceptions.', to: '/finance-control-room', icon: GoGraph },
  { title: 'Audit trail', description: 'Verify ledger integrity and inspect linked records.', to: '/audit', icon: GoGitBranch },
  { title: 'Support center', description: 'Ask about a settlement, payment, or exception.', to: '/finance-support-center', icon: GoCommentDiscussion },
];

export default function Home() {
  const [animationChoice, setAnimationChoice] = useState(false);
  const [canAnimate, setCanAnimate] = useState(() => window.matchMedia(MOTION_QUERY).matches);
  const [ai, setAi] = useState<AIStatus | null>();
  const [recent, setRecent] = useState<{ items: Decision[]; total: number } | null>();

  useEffect(() => {
    const media = window.matchMedia(MOTION_QUERY);
    const onChange = () => {
      setCanAnimate(media.matches);
      if (!media.matches) setAnimationChoice(false);
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    let active = true;
    api.getAIStatus().then(data => { if (active) setAi(data); }).catch(() => { if (active) setAi(null); });
    api.getDecisions({ pageSize: 4 }).then(data => { if (active) setRecent(data); }).catch(() => { if (active) setRecent(null); });
    return () => { active = false; };
  }, []);

  const animate = canAnimate && animationChoice;
  return (
    <div className="workspace-home">
      <section className="home-hero" aria-labelledby="overview-title">
        <div aria-hidden="true" className="ledger-wave-backdrop home-art">
          <img src={waveArtwork} alt="" decoding="async" className="ledger-waves" />
          {animate && (
            <Suspense fallback={null}>
              <FloatingLines linesGradient={WAVE_COLORS} enabledWaves={ACTIVE_WAVES} lineCount={10}
                lineDistance={6} bendStrength={-0.5} interactive clickSwirl lineStyle="solid"
                lineWidth={1} glow={1} brightness={1} animationSpeed={1} amplitude={1}
                depthOfField={0.5} edgeFade={0} bendRadius={5} parallax parallaxStrength={0.2} intro />
            </Suspense>
          )}
        </div>
        <div className="home-hero-copy">
          <p className="home-overline">Settlement workspace</p>
          <h1 id="overview-title">Know why every<br className="hero-break" /> settlement changed.</h1>
          <p>Review seller payouts, trace deductions to evidence, and verify the ledger.</p>
          <div className="home-hero-actions">
            <Link className="home-primary" to="/analyze"><GoPlus aria-hidden="true" /> New decision</Link>
            <Link className="home-secondary" to="/decisions">Open ledger <GoArrowRight aria-hidden="true" /></Link>
          </div>
        </div>
        {canAnimate && (
          <button className="wave-toggle" type="button" aria-pressed={animate} onClick={() => setAnimationChoice(value => !value)}>
            {animate ? <GoSquare aria-hidden="true" /> : <GoPlay aria-hidden="true" />}
            {animate ? 'Stop waves' : 'Play waves'}
          </button>
        )}
      </section>

      <dl className="home-metrics">
        <div><dt>Ledger decisions</dt><dd>{recent?.total ?? (recent === null ? 'Unavailable' : '…')}</dd></div>
        <div><dt>Ledger integrity</dt><dd><Link to="/audit" className="workspace-link">Verify ledger <GoArrowRight aria-hidden="true" /></Link></dd></div>
        <div><dt>AI analysis</dt><dd data-tone={ai?.available ? 'good' : undefined} title={ai?.model ?? undefined}>
          {ai ? (ai.available ? 'Groq available' : 'Manual review available') : ai === null ? 'Unavailable' : 'Checking…'}
        </dd></div>
      </dl>

      <section className="home-section" aria-labelledby="workflow-title">
        <h2 id="workflow-title">Tools</h2>
        <div className="home-workflows">
          {WORKFLOWS.map(({ title, description, to, icon: Icon }) => (
            <Link className="surface home-tool" key={to} to={to}>
              <span className="tool-icon"><Icon aria-hidden="true" /></span>
              <span><strong>{title}</strong><small>{description}</small></span>
              <GoArrowRight aria-hidden="true" className="tool-arrow" />
            </Link>
          ))}
        </div>
      </section>

      <section className="surface home-recent" aria-labelledby="recent-title">
        <div className="home-section-head">
          <h2 id="recent-title">Recent decisions</h2>
          <Link to="/decisions" className="workspace-link">View all <GoArrowRight aria-hidden="true" /></Link>
        </div>
        {!recent?.items.length && <p className="list-message">{recent === null ? 'Could not load recent decisions.' : recent ? 'No decisions yet.' : 'Loading decisions…'}</p>}
        {recent?.items.map(decision => (
          <Link key={decision.decision_id} className="recent-row" to={`/decisions/${encodeURIComponent(decision.decision_id)}`}>
            <span><strong>{decision.decision_id}</strong><small>{decision.entity_id}</small></span>
            <DecisionStatus status={decision.status} />
            <span className="recent-date">{formatDate(decision.created_at)}</span>
            <strong className="amount">{formatDecisionAmount(decision.final_amount, decision.model_output)}</strong>
            <GoArrowRight aria-hidden="true" />
          </Link>
        ))}
      </section>
    </div>
  );
}
