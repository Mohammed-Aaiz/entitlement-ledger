import type { Decision } from '../api/types';

export const DECISION_STATUS: Record<Decision['status'], string> = {
  DRAFT: 'Draft',
  REVIEW_REQUIRED: 'Review required',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
};
