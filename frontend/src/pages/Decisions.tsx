import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { GoArrowLeft, GoArrowRight, GoPlus, GoSearch } from 'react-icons/go';
import { api } from '../api/client';
import type { Decision } from '../api/types';
import { formatDecisionAmount, formatDate } from '../lib/format';
import { DecisionStatus, PageHeader, SkeletonTable } from '../components/WorkspaceUI';
import { DECISION_STATUS } from '../lib/decisionStatus';

const PAGE_SIZE = 20;
const isDecisionStatus = (value: string): value is Decision['status'] => Object.hasOwn(DECISION_STATUS, value);

export default function Decisions() {
  const [params, setParams] = useSearchParams();
  const query = (params.get('q') ?? '').slice(0, 160).trim();
  const statusParam = params.get('status') ?? '';
  const status = isDecisionStatus(statusParam) ? statusParam : undefined;
  const pageParam = Number(params.get('page'));
  const page = Number.isSafeInteger(pageParam) && pageParam > 0 && pageParam <= 1_000_000 ? pageParam : 1;
  const [request, setRequest] = useState<{ key: string; data?: Awaited<ReturnType<typeof api.getDecisions>>; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([page, query, status, attempt]);
  const current = key === request?.key ? request : undefined;

  useEffect(() => {
    let active = true;
    api.getDecisions({ page, pageSize: PAGE_SIZE, q: query, status }).then(data => {
      if (active) setRequest({ key, data });
    }).catch((error: unknown) => {
      if (active) setRequest({ key, error: error instanceof Error ? error.message : 'Could not load decisions.' });
    });
    return () => { active = false; };
  }, [key, page, query, status]);

  const setFilters = (nextQuery: string, nextStatus?: string, nextPage = 1) => {
    const next = new URLSearchParams();
    if (nextQuery.trim()) next.set('q', nextQuery.trim());
    if (nextStatus) next.set('status', nextStatus);
    if (nextPage > 1) next.set('page', String(nextPage));
    setParams(next);
  };

  const data = current?.data;
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;
  const outOfRange = data && page > pages;
  return (
    <div className="workspace-page">
      <PageHeader title="Decisions" description="Find a settlement by decision ID, seller, or review status."
        actions={<Link to="/analyze" className="action-primary"><GoPlus aria-hidden="true" /> New decision</Link>} />
      <section className="surface decision-list" aria-label="Decision ledger" aria-busy={!current}>
        <form key={query} className="list-filters" onSubmit={event => {
          event.preventDefault();
          const filters = new FormData(event.currentTarget);
          setFilters(String(filters.get('q') ?? ''), String(filters.get('status') ?? ''));
        }}>
          <label><span>Decision or seller ID</span><input name="q" type="search" defaultValue={query} maxLength={160} placeholder="Search by ID" /></label>
          <label><span>Status</span><select name="status" value={status ?? ''} onChange={event => {
            const form = event.currentTarget.form;
            const search = form && new FormData(form).get('q');
            setFilters(String(search ?? query), event.currentTarget.value);
          }}>
            <option value="">All statuses</option>
            {Object.entries(DECISION_STATUS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <button className="action-secondary" type="submit"><GoSearch aria-hidden="true" /> Search</button>
          {(query || status) && <button type="button" className="workspace-link" onClick={() => setFilters('')}>Clear filters</button>}
        </form>
        {!current && <><p className="sr-only" role="status">Loading decisions</p><SkeletonTable rows={4} /></>}
        {current?.error && <div className="list-message" role="alert"><p>{current.error}</p><button className="action-secondary mt-3" onClick={() => setAttempt(value => value + 1)}>Retry</button></div>}
        {data && <>
          <p className="list-count" role="status">{data.total} {data.total === 1 ? 'decision' : 'decisions'}{(query || status) ? ' found' : ''}</p>
          {data.items.length ? <>
            <div className="decision-columns" aria-hidden="true"><span>Decision / Seller</span><span>Status</span><span>Created</span><span>Gross</span><span>Settlement</span><span /></div>
            <ul className="decision-rows">
              {data.items.map(decision => (
                <li key={decision.decision_id}>
                  <Link className="decision-row" to={`/decisions/${encodeURIComponent(decision.decision_id)}`}>
                    <span className="decision-identifier"><strong>{decision.decision_id}</strong><small>{decision.entity_id}</small></span>
                    <DecisionStatus status={decision.status} />
                    <span className="decision-created">{formatDate(decision.created_at)}</span>
                    <span className="decision-gross"><small>Gross</small>{formatDecisionAmount(decision.gross_amount, decision.model_output)}</span>
                    <strong className="decision-net"><small>Settlement</small>{formatDecisionAmount(decision.final_amount, decision.model_output)}</strong>
                    <GoArrowRight aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          </> : <div className="list-message">
            {outOfRange ? <button type="button" className="action-secondary" onClick={() => setFilters(query, status, pages)}>Go to page {pages}</button>
              : (query || status) ? 'No decisions match these filters.' : <><p>No decisions yet.</p><Link className="workspace-link mt-2" to="/analyze">Create your first decision <GoArrowRight aria-hidden="true" /></Link></>}
          </div>}
          {pages > 1 && !outOfRange && (
            <nav className="list-pagination" aria-label="Decision pages">
              <button className="action-secondary" type="button" disabled={page === 1} onClick={() => setFilters(query, status, page - 1)}><GoArrowLeft aria-hidden="true" /> Previous</button>
              <span>Page {page} of {pages}</span>
              <button className="action-secondary" type="button" disabled={!data.has_more} onClick={() => setFilters(query, status, page + 1)}>Next <GoArrowRight aria-hidden="true" /></button>
            </nav>
          )}
        </>}
      </section>
    </div>
  );
}
