# Brahmo Capture Pipeline — Architecture Notes

## Overview

A Knowledge Capture pipeline that transforms unstructured doctor voice notes into
typed, validated, conflict-checked knowledge nodes stored in a hierarchical knowledge
graph. Human-in-the-loop at two critical checkpoints prevents bad knowledge from
entering the graph.

---

## Data Flow

```
Doctor speaks / types transcript
        │
        ▼
┌─────────────────────────────┐
│  CHECKPOINT 1               │  ← Human-in-loop #1
│  Transcript Review          │
│  Doctor reads, edits,       │
│  then clicks Approve        │
└────────────┬────────────────┘
             │ reviewed transcript
             ▼
┌─────────────────────────────┐
│  Patient Context Fetch      │
│  Supabase → existing nodes  │
│  for this patient           │
└────────────┬────────────────┘
             │ transcript + context
             ▼
┌─────────────────────────────┐
│  Groq LLM Extraction        │
│  llama-3.1-8b-instant       │
│  Returns typed candidates   │
└────────────┬────────────────┘
             │ list[KnowledgeCandidate]
             ▼
┌─────────────────────────────┐
│  Conflict Detection         │
│  LLM-as-judge approach      │
│  (see section below)        │
└────────────┬────────────────┘
             │ ConflictDetails per candidate
             ▼
┌─────────────────────────────┐
│  Confidence Router          │
│  HIGH  ≥ 0.85 → AUTO-SAVE  │
│  MED   ≥ 0.60 → REVIEW     │
│  LOW   < 0.60 → EXPLICIT   │
└────────────┬────────────────┘
             │
             ▼
┌─────────────────────────────┐
│  CHECKPOINT 2               │  ← Human-in-loop #2
│  Doctor confirms / edits /  │
│  dismisses each candidate   │
└────────────┬────────────────┘
             │
             ▼
      knowledge_nodes table
      + event_log audit trail
```

---

## Extraction Prompt Design

### System prompt strategy
The system prompt gives the LLM four type definitions with importance ranges
and decay rules (from the BRAHMO spec). This prevents the common failure mode
where every candidate is classified as FACT.

| Type | Importance | Decay | Example |
|---|---|---|---|
| CONSTRAINT | 0.8–1.0 | Never | NSAID contraindication |
| DECISION | 0.5–0.8 | 24 months | Tramadol trial initiated |
| ANTI_PATTERN | 0.7–0.9 | 36 months | Patient keeps requesting NSAIDs |
| FACT | 0.3–0.6 | 12 months | Dizziness monitoring required |

### Critical rule: no re-extraction
The user message template injects the existing patient nodes fetched from
Supabase. The LLM is instructed:
- Do NOT re-extract knowledge that already exists in the context
- If a constraint already exists, extract a REINFORCEMENT note (FACT type)
  e.g. "NSAID refusal #9 — patient requesting Ibuprofen again"

This prevents duplicate pollution without needing a real embedding comparison.

### Telugu-English handling
The system prompt explicitly instructs the model to handle mixed Telugu-English
(code-switched) transcripts. The model processes "Ramaiah gari ki molli noppi undi"
correctly by semantic understanding rather than keyword matching.

---

## Conflict Detection Strategy

### Why not Python cosine similarity?
The seed knowledge nodes are stored with zero-vector embeddings
(`array_fill(0.0::float, array[1536])`). Cosine similarity between a
hash-vector (new candidate) and a zero-vector is always ~0, meaning every
candidate would appear as NEW regardless of semantic similarity.

### LLM-as-judge approach
Instead of vector math, we send the candidate text + all active node summaries
to the LLM and ask it to identify the most semantically similar node.

```
Candidate: "Patient requesting Ibuprofen again (refusal #9)"
     ↓
Groq LLM reads all 20 node summaries
     ↓
Returns: { matched_id: "N-089", similarity_score: 0.88, status: "UPDATE" }
```

**Advantages:**
- Catches paraphrases and Telugu-English variations
- Understands clinical semantics ("NSAID" = "Ibuprofen" = "Aspirin")
- Works with zero-vector seed data (no embedding API needed)
- Free via Groq

**Tradeoffs:**
- One extra LLM call per candidate (~100ms latency)
- Non-deterministic — same input may get slightly different scores
- Not suitable for graph sizes > ~500 nodes without batching

### Conflict thresholds

| Score | Status | UI Action |
|---|---|---|
| > 0.90 | DUPLICATE | "Matches existing node X. Merge?" |
| 0.80–0.90 | UPDATE | "Similar to X. Update with new info?" |
| 0.65–0.80 | COEXIST | "Related to X but different aspect. Keep both?" |
| < 0.65 | NEW | "No conflict. Create as new node." |

### Why these thresholds?
- 0.90 for DUPLICATE: two nodes at 93% similarity might be genuinely different
  (e.g. "Warfarin+NSAIDs" vs "Warfarin+Aspirin specifically"). We err toward
  keeping both rather than merging incorrectly.
- 0.65 minimum: below this, the LLM considers them unrelated topics.

---

## Three-Tier Confidence Routing

Three visually and functionally distinct experiences:

### GREEN tier — HIGH confidence (≥ 0.85)
- Node is auto-saved to `knowledge_nodes` immediately on render
- Doctor sees 60-second countdown undo timer
- If undone: node marked `DISMISSED` with `event_log` entry
- After 60s: locked as `ACTIVE`

### YELLOW tier — MEDIUM confidence (0.60–0.85)
- Doctor must actively click Confirm, Save as Update, or Dismiss
- Title and content are editable before confirming
- Dismiss: logs to `event_log` with action `CAPTURE_DISMISSED`

### RED tier — LOW confidence (< 0.60)
- Doctor must read and correct all fields before saving
- Type dropdown allows reclassification
- Title and content both editable
- Save only enabled after doctor explicitly clicks confirm

---

## Undo Strategy for Auto-Captured Nodes

The graph is append-only — nodes are never hard-deleted. Undo works by:
1. Doctor clicks "Undo Save" within the 60-second window
2. Frontend calls `POST /confirm` with `action_taken: "DISMISS"`
3. Backend inserts an `event_log` entry with action `CAPTURE_DISMISSED`
4. In a production system, the node's `status` would be updated to
   `DISMISSED` — currently the event_log entry serves as the audit record

If a node was already read by another doctor's session in those 60 seconds,
the dismiss is still logged. The next session would need to check for
DISMISSED status before injecting context (not yet implemented — flagged as
a known limitation).

---

## Human-in-the-Loop Checkpoints

### Checkpoint 1 — Transcript Review
- Extraction is blocked until the doctor clicks "Approve & Advance Stage"
- The approved text is copied to a second editable textarea
- Doctor can correct transcription errors before the LLM sees the text
- Prevents "garbage in → garbage out" — a wrong medical term in the
  transcript would produce a wrong knowledge node

### Checkpoint 2 — Node Confirmation
- Every candidate must be acted on (Confirm, Update, or Dismiss)
- HIGH confidence nodes auto-save but have the 60-second undo window
- Dismissed candidates are logged, not silently dropped

---

## Session Classification (EPHEMERAL vs GENERATING)

When the LLM returns zero candidates, the session is EPHEMERAL — the doctor
spoke but no new knowledge was generated. Examples: "Ramaiah is doing well,
no changes." The UI shows "No knowledge candidates were found in this
transcript."

Sessions that produce candidates are GENERATING. Future enhancement:
CONSUMING sessions (used context, no new generation) could be tracked
separately for analytics.

---

## Known Limitations

1. **Real embeddings** — seed nodes have zero-vector embeddings. Real
   pgvector similarity search (using `embedding <=> $1::vector`) is not
   active. The LLM-as-judge approach compensates but is not identical.

2. **Hierarchy placement** — candidates are assigned a default hierarchy
   level (`medicine`) rather than auto-determining the correct level.
   A doctor override dropdown is not yet implemented.

3. **Single org** — hardcoded to `org_id = "supra"`. Multi-tenant support
   would require passing org_id through all queries.

4. **Concurrent undo** — if two doctors process the same patient simultaneously,
   the 60-second undo window could conflict. Not handled.

---

## Technology Choices

| Component | Choice | Reason |
|---|---|---|
| Backend | FastAPI (Python) | Async, fast, pydantic models match schema |
| Database | Supabase (PostgreSQL + pgvector) | Free tier, vector support built-in |
| LLM | Groq (llama-3.1-8b-instant) | Free tier, fast inference, handles Telugu-English |
| Embeddings | Hash-based (sha256) | No API cost; LLM-as-judge used for semantics |
| Frontend | Vanilla HTML/CSS/JS | Zero build step, runs anywhere |
| Auth | None (demo) | Hardcoded to U-SHARMA for assessment |
