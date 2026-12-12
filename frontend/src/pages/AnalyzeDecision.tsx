import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { GoArrowRight, GoFile, GoPlus, GoTrash } from 'react-icons/go';
import { api } from '../api/client';
import type { AnalyzeResult } from '../api/types';
import { formatPaise, parseRupees } from '../lib/format';

const SOURCES = {
  order: ['Order', '{"order_id":"ORD-123","seller_id":"seller_abc","amount_rupees":"1250.75"}'],
  delivery: ['Delivery', '{"order_id":"ORD-123","delay_business_days":2}'],
  complaint: ['Complaint', 'Describe the complaint and reference the order.'],
  refund_record: ['Refund', '{"refund_id":"REF-123","status":"processed","within_return_window":true,"amount_rupees":"125.50"}'],
  seller_agreement: ['Seller agreement', 'Paste the applicable text.'],
  policy_doc: ['Policy', 'Paste the policy excerpt and cite its source.'],
} as const;

type Source = keyof typeof SOURCES;
type Mode = 'groq' | 'manual';
type Evidence = { id: number; source: Source; content: string };
const currencyLabel = 'Enter rupees with up to two decimal places.';
const initialEvidence: Evidence[] = [{ id: 0, source: 'order', content: '' }];

export default function AnalyzeDecision() {
  const [mode, setMode] = useState<Mode>('groq');
  const [entityId, setEntityId] = useState('');
  const [gross, setGross] = useState('');
  const [penalty, setPenalty] = useState('');
  const [reserve, setReserve] = useState('');
  const [records, setRecords] = useState(initialEvidence);
  const [nextId, setNextId] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<AnalyzeResult | null>(null);
  const [error, setError] = useState('');
  const grossPaise = parseRupees(gross);

  const updateRecord = (id: number, patch: Partial<Evidence>) => {
    setRecords(previous => previous.map(record => record.id === id ? { ...record, ...patch } : record));
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    const seller = entityId.trim();
    const sla = mode === 'manual' && penalty ? parseRupees(penalty) : 0;
    const returns = mode === 'manual' && reserve ? parseRupees(reserve) : 0;
    if (!seller) { setError('Enter a seller or entity ID.'); return; }
    if (!grossPaise || sla === null || returns === null) { setError(`Enter a positive gross amount. ${currencyLabel}`); return; }
    if (!records.length || records.some(record => !record.content.trim())) {
      setError('Add content to every evidence record or remove the empty record.');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      setResult(await api.analyzeDecision({
        analysis_mode: mode,
        currency_unit: 'paise',
        entity_id: seller,
        gross_amount: grossPaise,
        evidence_items: records.map(record => ({source_type: record.source, raw_content: record.content})),
        has_sla_breach: sla > 0,
        sla_penalty_amount: sla,
        has_returns: returns > 0,
        return_reserve_amount: returns,
      }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to create the draft.');
    } finally {
      setSubmitting(false);
    }
  };

  if (result) return (
    <div className="workbench">
      <header className="workbench-title">
        <div><h1>Decision ready for review</h1><p>{result.decision_id}</p></div>
        <button type="button" className="action-secondary" onClick={() => {
          setResult(null); setEntityId(''); setGross(''); setPenalty(''); setReserve(''); setRecords(initialEvidence);
        }}>New draft</button>
      </header>
      <div className="workbench-grid">
        <section className="workbench-panel">
          <div className="settlement-total">
            <span>Proposed settlement</span>
            <strong>{formatPaise(result.final_amount)}</strong>
            <span>Gross {formatPaise(result.gross_amount)}</span>
          </div>
          <dl className="workbench-rows">
            {result.line_items.map((line, index) => (
              <div key={index}><dt>{line.label}<small>{line.policy_clause_id}</small></dt><dd>−{formatPaise(line.amount)}</dd></div>
            ))}
          </dl>
        </section>
        <aside className="workbench-panel workbench-summary">
          <h2>{result.analysis_mode === 'groq' ? 'Groq findings' : 'Manual review'}</h2>
          <p>{result.reasoning_summary}</p>
          {result.review_notes.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm text-amber-800">
            {[...new Set(result.review_notes)].map(note => <li key={note}>{note}</li>)}
          </ul>}
          <dl className="workbench-rows">
            <div><dt>Evidence records</dt><dd>{result.evidence_count}</dd></div>
            <div><dt>Extracted facts</dt><dd>{result.extracted_facts_count}</dd></div>
            <div><dt>Claims</dt><dd>{result.claims.length}</dd></div>
          </dl>
          {result.claims.length > 0 && <details className="rounded-lg border border-indigo-100 p-3">
            <summary className="cursor-pointer text-sm font-semibold">Policy and evidence citations</summary>
            <ul className="mt-2 space-y-2 text-sm">
              {result.claims.map((claim, index) => <li key={index} className="rounded-md bg-indigo-50 p-2">
                <strong className="capitalize">{(claim.claim_type ?? claim.type ?? 'Observation').replaceAll('_', ' ')}</strong>
                <small className="block">{claim.policy_clause_id} · {claim.evidence_ids.length} cited records</small>
                {claim.reasoning && <p className="mt-1">{claim.reasoning}</p>}
              </li>)}
            </ul>
          </details>}
          <Link className="action-primary" to={`/decisions/${result.decision_id}`}>Open ledger record <GoArrowRight /></Link>
        </aside>
      </div>
    </div>
  );

  return (
    <div className="workbench">
      <header className="workbench-title">
        <div>
          <Link to="/decisions" className="workspace-link mb-2">← Decisions</Link>
          <h1>New decision</h1>
          <p>Enter the seller and amount, attach evidence, then choose how to prepare the settlement draft.</p>
        </div>
      </header>
      <form className="workbench-grid" onSubmit={submit}>
        <div className="workbench-stack">
          <fieldset className="workbench-panel" disabled={submitting}>
            <legend>Transaction</legend>
            <div className="workbench-fields">
              <label>Seller or entity ID<input className="workbench-input" value={entityId} onChange={event => setEntityId(event.target.value)} placeholder="seller_abc" maxLength={128} required /></label>
              <label>Gross amount (₹)<input className="workbench-input" value={gross} onChange={event => setGross(event.target.value)} inputMode="decimal" placeholder="1,250.75" required /></label>
            </div>
          </fieldset>
          <fieldset className="workbench-panel workbench-stack" disabled={submitting}>
            <legend>Evidence</legend>
            <p>Paste a document excerpt or a JSON record. Use amount_rupees for decimals or amount_paise for integer paise.</p>
            {records.map((record, index) => (
              <div className="evidence-editor" key={record.id}>
                <div className="flex items-center gap-2">
                  <GoFile aria-hidden="true" />
                  <select aria-label={`Evidence ${index + 1} source`} value={record.source} className="workbench-input"
                    onChange={event => updateRecord(record.id, {source: event.target.value as Source})}>
                    {Object.entries(SOURCES).map(([value, [label]]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                  <button type="button" className="action-secondary" aria-label={`Remove evidence ${index + 1}`} onClick={() => setRecords(previous => previous.filter(item => item.id !== record.id))}><GoTrash /></button>
                </div>
                <textarea className="workbench-input" aria-label={`Evidence ${index + 1} content`} rows={4} maxLength={6000}
                  value={record.content} onChange={event => updateRecord(record.id, {content: event.target.value})} placeholder={SOURCES[record.source][1]} required />
              </div>
            ))}
            <button type="button" className="action-secondary justify-self-start" disabled={records.length >= 8} onClick={() => {
              setRecords(previous => [...previous, {id: nextId, source: 'delivery', content: ''}]); setNextId(nextId + 1);
            }}><GoPlus /> Add evidence</button>
          </fieldset>
        </div>
        <aside className="workbench-panel workbench-summary">
          <fieldset disabled={submitting} className="workbench-stack">
            <legend>Analysis method</legend>
            <label className="method-option"><input type="radio" name="mode" checked={mode === 'groq'} onChange={() => setMode('groq')} /><span><strong>Groq analysis</strong><small>Extract facts and match policy. The ledger calculates the draft amounts.</small></span></label>
            <label className="method-option"><input type="radio" name="mode" checked={mode === 'manual'} onChange={() => setMode('manual')} /><span><strong>Manual review</strong><small>Enter agreed deductions for review.</small></span></label>
            {mode === 'manual' && <>
              <label>SLA penalty (₹)<input className="workbench-input" inputMode="decimal" value={penalty} placeholder="0.00" onChange={event => setPenalty(event.target.value)} /></label>
              <label>Return reserve (₹)<input className="workbench-input" inputMode="decimal" value={reserve} placeholder="0.00" onChange={event => setReserve(event.target.value)} /></label>
            </>}
          </fieldset>
          {error && <p role="alert" className="workbench-error">{error}</p>}
          <button className="action-primary" type="submit" disabled={submitting}>{submitting ? 'Creating draft…' : mode === 'groq' ? 'Analyze evidence' : 'Create draft'}<GoArrowRight /></button>
          {submitting && <p role="status">Keep this page open while your draft is prepared.</p>}
        </aside>
      </form>
    </div>
  );
}
