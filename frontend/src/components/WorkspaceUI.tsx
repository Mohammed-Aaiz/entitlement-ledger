import type { ReactNode } from 'react';
import { GoStack } from 'react-icons/go';
import type { Decision } from '../api/types';
import { DECISION_STATUS } from '../lib/decisionStatus';

export function BrandMark() {
  return <span className="brand-mark" aria-hidden="true"><GoStack /></span>;
}

export function PageHeader({ title, description, actions }: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
      {actions && <div className="page-actions">{actions}</div>}
    </div>
  );
}

export function DecisionStatus({ status }: { status: Decision['status'] }) {
  return <span className="decision-status" data-status={status}>{DECISION_STATUS[status] ?? status}</span>;
}

export function SkeletonLine({ className = '' }: { className?: string }) {
  return <div className={`skeleton h-4 ${className}`} />;
}

export function SkeletonCard({ rows = 3 }: { rows?: number }) {
  return (
    <div className="surface p-5 space-y-3" aria-hidden="true">
      <SkeletonLine className="w-1/3" />
      {Array.from({ length: rows }).map((_, i) => (
        <SkeletonLine key={i} className={i === rows - 1 ? 'w-2/3' : 'w-full'} />
      ))}
    </div>
  );
}

export function SkeletonTable({ rows = 5 }: { rows?: number }) {
  return (
    <div className="surface overflow-hidden" aria-hidden="true">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-4 border-b border-[var(--border)] px-4 py-3">
          <SkeletonLine className="w-20" /><SkeletonLine className="flex-1" /><SkeletonLine className="w-16" />
        </div>
      ))}
    </div>
  );
}
