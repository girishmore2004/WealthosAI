"use client";

import { useCallback, useEffect, useState } from "react";
import type { CategoryDTO, OwnCategoryDTO } from "@wealthos/types";
import { api, ApiError } from "@/lib/api-client";
import { emitFinancialChange } from "@/lib/financial-events";
import { Modal } from "@/components/ui/Modal";

const errText = (e: unknown, f: string) => (e instanceof ApiError ? e.message : f);

/**
 * Your own expense categories: add, rename, switch Need ↔ Want, hide, merge or delete (only when
 * unused). Built-in categories are shared and are not changed here. Expenses point at the category
 * by id, so a rename never moves money between totals.
 */
export function ManageCategoriesDialog({ open, onClose, allCategories, onChanged }: { open: boolean; onClose: () => void; allCategories: CategoryDTO[]; onChanged: () => void }) {
  const [rows, setRows] = useState<OwnCategoryDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newType, setNewType] = useState<"NEED" | "WANT">("WANT");
  const [editing, setEditing] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [mergeFrom, setMergeFrom] = useState<string | null>(null);
  const [mergeInto, setMergeInto] = useState("");

  const load = useCallback(() => {
    api.expenses
      .myCategories()
      .then(setRows)
      .catch((e) => {
        setRows([]);
        setError(errText(e, "Could not load your categories."));
      });
  }, []);

  useEffect(() => {
    if (open) load();
  }, [open, load]);

  const run = async (fn: () => Promise<unknown>, fallback: string) => {
    setError(null);
    try {
      await fn();
      load();
      onChanged();
      emitFinancialChange("expense");
    } catch (e) {
      setError(errText(e, fallback));
    }
  };

  const targets = allCategories.filter((c) => c.type !== "SAVINGS" && c.id !== mergeFrom);

  return (
    <Modal open={open} onClose={onClose} title="Your categories">
      <div className="space-y-4">
        <p className="text-sm text-ink-soft">Add categories that fit your life. Only you see them, and they stay in the expense list.</p>
        <div className="flex flex-wrap items-center gap-2">
          <input value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={60} placeholder="New category name" aria-label="New category name" className="input min-w-0 flex-1" />
          <div className="segmented" role="group" aria-label="Category type">
            <button type="button" aria-pressed={newType === "NEED"} onClick={() => setNewType("NEED")}>
              Need
            </button>
            <button type="button" aria-pressed={newType === "WANT"} onClick={() => setNewType("WANT")}>
              Want
            </button>
          </div>
          <button
            type="button"
            onClick={() =>
              void run(async () => {
                if (!newName.trim()) throw new Error("Give the category a name.");
                await api.expenses.createCategory({ name: newName.trim(), type: newType });
                setNewName("");
              }, "Could not add the category.")
            }
            className="rounded-md bg-marigold-500 px-3 py-2 text-sm font-medium text-onaccent hover:bg-marigold-600"
          >
            Add
          </button>
        </div>
        {error && (
          <p role="alert" className="text-sm text-loss">
            {error}
          </p>
        )}
        {!rows ? (
          <p className="text-sm text-ink-faint">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-ink-faint">No personal categories yet. You can also add one from the expense form with “Other — add your own”.</p>
        ) : (
          <ul className="divide-y divide-line rounded-lg border border-line">
            {rows.map((c) => (
              <li key={c.id} className={`px-3 py-2.5 text-sm ${c.isArchived ? "opacity-60" : ""}`}>
                {editing === c.id ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <input value={editName} onChange={(e) => setEditName(e.target.value)} className="input min-w-0 flex-1 py-1.5" aria-label="Category name" />
                    <button type="button" onClick={() => void run(() => api.expenses.renameCategory(c.id, { name: editName }).then(() => setEditing(null)), "Could not rename.")} className="rounded-md bg-marigold-500 px-3 py-1.5 text-xs font-medium text-onaccent">
                      Save
                    </button>
                    <button type="button" onClick={() => setEditing(null)} className="text-xs text-ink-faint">
                      Cancel
                    </button>
                  </div>
                ) : mergeFrom === c.id ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-ink-soft">Move its {c.expenseCount} expense(s) into</span>
                    <select value={mergeInto} onChange={(e) => setMergeInto(e.target.value)} className="input w-auto py-1.5 text-sm" aria-label="Merge into">
                      <option value="">Choose…</option>
                      {targets.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!mergeInto}
                      onClick={() => void run(() => api.expenses.mergeCategory(c.id, mergeInto).then(() => setMergeFrom(null)), "Could not merge.")}
                      className="rounded-md bg-marigold-500 px-3 py-1.5 text-xs font-medium text-onaccent disabled:opacity-50"
                    >
                      Merge
                    </button>
                    <button type="button" onClick={() => setMergeFrom(null)} className="text-xs text-ink-faint">
                      Cancel
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="text-ink">{c.name}</span>{" "}
                      <span className="badge badge-info">{c.type === "NEED" ? "Need" : "Want"}</span>
                      {c.isArchived && <span className="ml-1 text-xs text-ink-faint">hidden</span>}
                      <p className="text-xs text-ink-faint">{c.expenseCount} expense(s)</p>
                    </div>
                    <div className="flex flex-wrap gap-1.5 text-xs">
                      <button type="button" onClick={() => (setEditing(c.id), setEditName(c.name))} className="rounded px-2 py-1 text-ink-soft hover:bg-surface-muted">
                        Rename
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const to = c.type === "NEED" ? "WANT" : "NEED";
                          if (c.expenseCount > 0 && !window.confirm(`Your ${c.expenseCount} past expense(s) in ${c.name} will count as ${to === "NEED" ? "Need" : "Want"}. Continue?`)) return;
                          void run(() => api.expenses.renameCategory(c.id, { name: c.name, type: to }), "Could not change the type.");
                        }}
                        className="rounded px-2 py-1 text-ink-soft hover:bg-surface-muted"
                      >
                        Make {c.type === "NEED" ? "Want" : "Need"}
                      </button>
                      <button type="button" onClick={() => void run(() => api.expenses.archiveCategory(c.id, !c.isArchived), "Could not update.")} className="rounded px-2 py-1 text-ink-soft hover:bg-surface-muted">
                        {c.isArchived ? "Show" : "Hide"}
                      </button>
                      {c.expenseCount > 0 ? (
                        <button type="button" onClick={() => (setMergeFrom(c.id), setMergeInto(""))} className="rounded px-2 py-1 text-ink-soft hover:bg-surface-muted">
                          Merge…
                        </button>
                      ) : (
                        <button type="button" onClick={() => void run(() => api.expenses.deleteCategory(c.id), "Could not delete.")} className="rounded px-2 py-1 text-loss hover:bg-loss/10">
                          Delete
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
