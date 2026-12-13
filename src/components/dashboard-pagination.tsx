"use client";

export default function DashboardPagination({
  resource, page, pageSize, total, loading = false, onPageChange,
}: {
  resource: "archives" | "history" | "hall" | "rankings";
  page: number;
  pageSize: number;
  total: number;
  loading?: boolean;
  onPageChange: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <nav aria-label={`${resource} pages`} className="auction-pagination dashboard-pagination">
      <button type="button" disabled={loading || page <= 1}
        onClick={() => onPageChange(page - 1)}>
        <i aria-hidden="true" className="fa fa-caret-left" /> Previous
      </button>
      <span> Page {page} of {pages} ({total.toLocaleString()} {resource === "rankings" ? "players" : "entries"}) </span>
      <button type="button" disabled={loading || page >= pages}
        onClick={() => onPageChange(page + 1)}>
        Next <i aria-hidden="true" className="fa fa-caret-right" />
      </button>
    </nav>
  );
}
