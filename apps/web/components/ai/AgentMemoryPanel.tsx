"use client";

import { useCallback, useState } from "react";
import { api, ApiError } from "@/lib/api-client";
import type { AgentMemoryDTO } from "@/lib/api-client";
import { Modal } from "@/components/ui/Modal";

const CATEGORY_LABEL: Record<AgentMemoryDTO["category"], string> = {
  SEMANTIC: "Facts & preferences",
  GOAL: "Goals",
  EPISODIC: "Past conversations",
  PROCEDURAL: "How you like answers",
};

/** "What the agent remembers about me": see, correct or forget each saved memory. */
export function AgentMemoryPanel() {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<AgentMemoryDTO[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState("");

  const load = useCallback(() => {
    setError(null);
    api.agent
      .memory()
      .then(setRows)
      .catch((e) => {
        setRows([]);
        setError(e instanceof ApiError ? e.message : "Could not load what the agent remembers.");
      });
  }, []);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "That did not work.");
    }
  };

  return (
    <div className="panel p-4">
      <h2 className="text-sm font-semibold text-ink">What I remember about you</h2>
      <p className="mt-1 text-xs leading-5 text-ink-soft">See, correct or delete anything the agent has saved from your chats.</p>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          load();
        }}
        className="mt-3 rounded-lg border border-line px-3 py-2 text-xs font-medium text-ink-soft hover:bg-surface-muted"
      >
        Review memory
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title="What the agent remembers">
        {error && (
          <p role="alert" className="mb-2 text-sm text-loss">
            {error}
          </p>
        )}
        {!rows ? (
          <p className="text-sm text-ink-faint">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-ink-faint">Nothing saved yet.</p>
        ) : (
          <ul className="divide-y divide-line rounded-lg border border-line">
            {rows.map((m) => (
              <li key={m.id} className="px-3 py-2.5 text-sm">
                <p className="text-[11px] uppercase tracking-wide text-ink-faint">{CATEGORY_LABEL[m.category] ?? m.category}</p>
                {editing === m.id ? (
                  <div className="mt-1 space-y-2">
                    <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} className="input" aria-label="Correct this memory" />
                    <div className="flex gap-2">
                      <button type="button" onClick={() => void act(() => api.agent.correctMemory(m.id, { content: text }).then(() => setEditing(null)))} className="rounded-md bg-marigold-500 px-3 py-1.5 text-xs font-medium text-onaccent">
                        Save
                      </button>
                      <button type="button" onClick={() => setEditing(null)} className="text-xs text-ink-faint">
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="mt-0.5 text-ink">{m.content}</p>
                    <div className="mt-1.5 flex gap-3 text-xs">
                      <button type="button" onClick={() => (setEditing(m.id), setText(m.content))} className="text-marigold-600 hover:underline">
                        Correct
                      </button>
                      <button type="button" onClick={() => void act(() => api.agent.deleteMemory(m.id))} className="text-ink-faint hover:text-loss">
                        Forget
                      </button>
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </div>
  );
}
