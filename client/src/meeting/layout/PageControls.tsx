import type { CSSProperties } from 'react';

export interface PageControlsProps {
  page: number;
  pageCount: number;
  onPageChange: (page: number) => void;
  label: string;
}

export function PageControls({ page, pageCount, onPageChange, label }: PageControlsProps) {
  const totalPages = Math.max(1, pageCount);
  const currentPage = Math.min(Math.max(0, page), totalPages - 1);

  if (totalPages <= 1) {
    return null;
  }

  const buttonStyle: CSSProperties = {
    minHeight: 'var(--cl-touch)',
    padding: 'var(--cl-space-2) var(--cl-space-3)',
    border: '1px solid var(--cl-edge)',
    borderRadius: 'var(--cl-radius-field)',
    background: 'var(--cl-surface)',
    color: 'var(--cl-text)',
    font: 'inherit',
    fontSize: '14px',
    fontWeight: 'var(--cl-weight-semibold)',
    cursor: 'pointer',
    transition: 'background var(--cl-dur-state) var(--cl-ease-state)',
  };

  return (
    <nav
      role="navigation"
      aria-label={label}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 'var(--cl-space-3)',
        padding: 'var(--cl-space-2) var(--cl-space-3)',
      }}
    >
      <button
        type="button"
        onClick={() => onPageChange(currentPage - 1)}
        disabled={currentPage === 0}
        aria-label="Previous page of people"
        style={{
          ...buttonStyle,
          background: currentPage === 0 ? 'transparent' : buttonStyle.background,
          color: currentPage === 0 ? 'var(--cl-text-2)' : buttonStyle.color,
          cursor: currentPage === 0 ? 'not-allowed' : 'pointer',
        }}
      >
        Previous
      </button>
      <span
        style={{
          color: 'var(--cl-text-2)',
          fontSize: '12px',
          lineHeight: '16px',
          whiteSpace: 'nowrap',
        }}
      >
        Page {currentPage + 1} of {totalPages}
      </span>
      <button
        type="button"
        onClick={() => onPageChange(currentPage + 1)}
        disabled={currentPage >= totalPages - 1}
        aria-label="Next page of people"
        style={{
          ...buttonStyle,
          background: currentPage >= totalPages - 1 ? 'transparent' : buttonStyle.background,
          color: currentPage >= totalPages - 1 ? 'var(--cl-text-2)' : buttonStyle.color,
          cursor: currentPage >= totalPages - 1 ? 'not-allowed' : 'pointer',
        }}
      >
        Next
      </button>
    </nav>
  );
}
