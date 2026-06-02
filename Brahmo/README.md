# Brahmo Capture Dashboard

**A clinical knowledge pipeline that turns doctor voice notes into structured, AI-verified knowledge — with a human doctor checking every step.**

---

## What Is This Project?

When a doctor finishes seeing a patient, they often dictate a quick voice note or type a short summary. That note contains valuable medical knowledge — things like "this patient must never take ibuprofen" or "we started tramadol today" — but it's just raw, unstructured text sitting in a file. It never gets properly saved, organized, or checked against what's already known about the patient.

**Brahmo Capture Dashboard** solves that problem. It takes the doctor's transcript, uses an AI to extract the important medical facts from it, checks those facts against the existing patient knowledge base for conflicts, and then asks the doctor to review and approve everything before anything is saved. The result is a clean, structured, conflict-checked "knowledge node" stored in the database — building up a reliable knowledge graph about every patient over time.

Think of it as a smart clinical secretary that reads the doctor's notes, pulls out the important bits, double-checks them, and files them properly — but always asks the doctor before putting anything away.

---

## The Problem It Solves

In a busy hospital like Supra Multi-Specialty Hospital (the fictional hospital used in this demo), doctors accumulate critical patient-specific knowledge over dozens of visits — things like:

- "Mr. Ramaiah has a cardiac stent and must never take NSAIDs under any circumstances"
- "Little Aadhya had a severe allergic reaction to penicillin at 18 months"
- "The patient keeps asking for ibuprofen even though we've refused 8 times"

This knowledge exists only in the doctor's head or buried in old clinic notes. If Dr. Sharma is on leave and another doctor sees Ramaiah, they might not know about the stent — with potentially fatal consequences.

Brahmo Capture turns that informal knowledge into a searchable, permanent, structured record.

---

## How the Project Is Structured

The project has two main parts that work together:

**Backend (Python / FastAPI)** — the server-side brain. It receives requests from the browser, talks to the AI, and reads/writes to the database.

**Frontend (HTML / CSS / JavaScript)** — the dashboard the doctor sees and interacts with in their browser.

**Database (Supabase / PostgreSQL)** — stores all the patient information, knowledge nodes, and audit logs.

```
brahmo-capture/
│
├── backend/
│   ├── main.py        ← The server. Handles all API routes.
│   ├── services.py    ← AI logic: extraction, conflict detection, embeddings.
│   ├── database.py    ← Connects to Supabase.
│   ├── schemas.py     ← Data shapes (what a "knowledge node" looks like).
│   ├── config.py      ← Reads secrets from .env file.
│   └── .env           ← Your secret API keys (not shared publicly).
│
├── frontend/
│   ├── index.html     ← The dashboard web page.
│   ├── style.css      ← Visual styling (dark theme, color-coded cards).
│   └── app.js         ← All the interactive behavior in the browser.
│
└── supabase/
    ├── schema.sql     ← Creates all the database tables.
    └── seed.sql       ← Fills the database with starter data (20 knowledge nodes, 2 patients).
```

---

## Step-by-Step: What Happens When a Doctor Uses This

Here is the complete journey from doctor's voice note to saved knowledge node, in plain English:

### Step 1 — The Doctor Enters the Transcript

The doctor opens the dashboard in their browser. They either:
- Type their post-consultation notes directly into the text box, or
- Click the microphone button and speak — the browser converts speech to text automatically using the Web Speech API.

The raw transcript might look like:

> *"Ramaiah gari ki molli noppi undi. Patient is asking for ibuprofen again. This is the ninth time. We refused again, explained the stent situation. Continuing paracetamol 650mg QDS."*

(The system handles mixed Telugu-English naturally — the AI understands both.)

### Step 2 — Checkpoint 1: The Doctor Reviews the Transcript (Human-in-the-Loop #1)

A warning banner appears reminding the doctor they must review the text before it goes to the AI. The doctor reads it, corrects any transcription mistakes, and clicks **"Approve & Advance Stage"**.

This is intentional — the system will NOT send anything to the AI until the doctor personally approves it. If the transcript has a wrong drug name or mistranscribed word, the AI would extract wrong knowledge. This step prevents "garbage in, garbage out."

Once approved, the transcript is copied into a second editable review area and an **"Execute Intelligent Knowledge Processing"** button appears.

### Step 3 — The AI Extracts Knowledge Candidates

When the doctor clicks the processing button, the backend:

**3a. Fetches patient context from the database** — it loads all the knowledge nodes already saved for this patient (e.g., the existing NSAID contraindication for Ramaiah). These are sent to the AI alongside the transcript so the AI knows what's already recorded and doesn't duplicate it.

**3b. Sends everything to the Groq AI (Llama 3.1 model)** — the AI reads the transcript plus the existing patient context and extracts structured "knowledge candidates." Each candidate has:

- **Type** — one of four categories: CONSTRAINT (a hard rule like "no NSAIDs"), DECISION (a treatment choice), ANTI_PATTERN (a repeated mistake or bad behavior), or FACT (a plain piece of information)
- **Title** — a short summary
- **Content** — the full knowledge statement
- **Importance score** — how critical this knowledge is (0.0 to 1.0)
- **Confidence score** — how sure the AI is about this extraction (0.0 to 1.0)
- **Rationale** — the AI's explanation for why it extracted this

For the Ramaiah transcript above, the AI might extract:
- A FACT candidate: "Ramaiah: NSAID Refusal #9 — patient again requested ibuprofen, again refused"

Importantly, it does NOT re-extract "Ramaiah has a cardiac stent and can't take NSAIDs" because that's already in the knowledge graph.

**3c. Checks every candidate for conflicts against the existing knowledge base** — the system uses the AI itself as a "judge" to compare each new candidate against all 20+ existing knowledge nodes. It looks for:
- **DUPLICATE** (>90% similarity) — this is basically the same node already in the system
- **UPDATE** (80-90%) — this is new information about an existing topic
- **COEXIST** (65-80%) — related but different enough to keep separately
- **NEW** (<65%) — no similar node exists, brand new knowledge

All conflict checks for all candidates run simultaneously (in parallel) to save time.

### Step 4 — Confidence Routing: Sorting Candidates by Color

Based on the confidence score, each candidate is sorted into one of three tiers, shown as color-coded cards:

**GREEN card — HIGH confidence (≥ 0.85)**
The AI is very sure about this extraction. The node is automatically saved to the database right away. The doctor sees a 60-second countdown timer. If the doctor spots a mistake, they can click "Undo" within those 60 seconds — otherwise it's locked in permanently.

**YELLOW card — MEDIUM confidence (0.60–0.85)**
The AI thinks this is probably correct but isn't fully sure. The doctor must actively click Confirm, "Save as Update," or Dismiss. The title and content are editable — the doctor can correct them before saving.

**RED card — LOW confidence (< 0.60)**
The AI is uncertain. The doctor must read everything carefully, edit any wrong details (the type, title, and content are all editable), and then explicitly confirm before anything is saved.

### Step 5 — Checkpoint 2: The Doctor Acts on Every Card (Human-in-the-Loop #2)

For each candidate card, the doctor has three choices:

- **Confirm / Save** — the knowledge node is written to the database with a full embedding vector, ready for future conflict detection
- **Update** — same as confirm, but flagged as updating something previously known
- **Dismiss** — the candidate is rejected and NOT saved, but the rejection is logged in the audit trail (so there's a record that the doctor reviewed and rejected it)

Every action — save, update, or dismiss — is recorded in the event log table with the doctor's ID and a timestamp.

### The Result

After the session, the database contains new, clean, structured knowledge nodes like:

> **"Ramaiah: NSAID Refusal #9"** — FACT | importance: 0.72 | created by Dr. Sharma | timestamp: [now]

Over hundreds of visits, this builds a rich, reliable, conflict-checked knowledge graph for every patient.

---

## Key Technical Features

### AI Extraction (Groq / Llama 3.1)

The project uses Groq's free-tier API running the Llama 3.1 8B model. This is fast (sub-second responses), free, and handles mixed-language text well. The AI is given a carefully designed system prompt that defines all four knowledge types with their importance ranges, instructs it not to duplicate existing knowledge, and requires it to return clean JSON.

### LLM-as-Judge Conflict Detection

Rather than using mathematical vector comparison (which wouldn't work well because the seed data uses placeholder zero-vectors), the system asks the AI to read all existing node summaries and judge how similar the new candidate is. This catches paraphrases and language variations — the AI understands that "NSAID," "ibuprofen," and "aspirin" are related concepts, which pure math would miss.

### Parallel Processing

All database lookups and conflict checks run simultaneously using Python's `ThreadPoolExecutor`. Instead of waiting 3 seconds for 3 database calls to finish one by one, they all run at the same time and finish in about 1 second total. The same applies to conflict detection — if there are 4 candidates, all 4 conflict checks fire at once.

### Hash-Based Embeddings

When a confirmed node is saved, it needs a 1536-dimensional vector (a list of numbers representing its meaning) stored in the database for future similarity searches. Rather than paying for an embedding API, the system generates a deterministic hash-based vector from the text using SHA-256. It's not semantically meaningful, but it fills the required column and keeps costs at zero for this demo.

### Full Audit Trail

Every action is recorded in the `event_log` table — confirmations, updates, and dismissals alike. No knowledge is ever hard-deleted. This is important for clinical systems where you need to know not just what was saved, but what was reviewed and rejected, and by whom.

---

## Technology Stack

| Part | Technology | Why |
|---|---|---|
| Backend server | FastAPI (Python) | Fast, modern, great for APIs |
| AI / LLM | Groq (Llama 3.1 8B) | Free tier, fast, handles mixed Telugu-English |
| Database | Supabase (PostgreSQL + pgvector) | Free tier, built-in vector support |
| Frontend | Vanilla HTML / CSS / JavaScript | No build step, runs in any browser |
| Voice input | Web Speech API (built into Chrome) | Free, no API needed |
| Parallelism | Python ThreadPoolExecutor | Cuts multi-call latency significantly |

---

## Setting Up and Running the Project

### What You Need Before You Start

- Python 3.10 or newer
- A free Supabase account (supabase.com)
- A free Groq account (console.groq.com)
- A modern browser (Chrome recommended for voice input)

### Step 1 — Set Up the Database

Log into your Supabase project and open the SQL editor. Paste and run `schema.sql` first — this creates all the tables. Then paste and run `seed.sql` — this fills the database with the 20 starting knowledge nodes and 2 patient profiles.

### Step 2 — Configure Your Secrets

In the `backend/` folder, create a file called `.env` with these three lines:

```
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_KEY=your-anon-key-here
GROQ_API_KEY=your-groq-api-key-here
```

You'll find your Supabase URL and key in your Supabase project settings under "API." Your Groq key is in your Groq console.

### Step 3 — Install Python Dependencies

Open a terminal in the `backend/` folder and run:

```bash
pip install fastapi uvicorn supabase groq pydantic-settings
```

### Step 4 — Start the Server

```bash
uvicorn main:app --reload --port 8000
```

### Step 5 — Open the Dashboard

Open your browser and go to `http://localhost:8000`. The dashboard should load and the patient dropdown should populate with Mr. Ramaiah and Aadhya.

---

## Demo Transcripts to Try

**Transcript 1 — Ramaiah (Telugu-English mix):**
> Ramaiah gari ki molli noppi undi. Patient is asking for ibuprofen again, ninth time. We refused. Continuing paracetamol 650mg QDS. Considering intra-articular injection if pain persists next visit.

**Transcript 2 — Aadhya (surprise scenario):**
> Patient Aadhya, 3.5 years, brought in with ear infection again. Mother requesting amoxicillin as it "worked before the allergy." Refused. Prescribed azithromycin 10mg/kg for 3 days. Fifth ear infection this year — considering ENT referral.

**Transcript 3 — Empty session:**
> Ramaiah is doing well today. No new complaints. Continue current medications. Review in 4 weeks.

(Transcript 3 should produce zero candidates — the system will display "No knowledge candidates found.")

---

## Known Limitations

The project is a working proof-of-concept built for a technical assessment. A few things are intentionally simplified:

- **Authentication is hardcoded** — all actions are attributed to "U-SHARMA." A real system would have login with role-based access.
- **Single hospital only** — everything is hardcoded to `org_id = "supra"`. Multi-tenant support would require passing the org through every query.
- **Seed embeddings are zero-vectors** — the 20 seed nodes were inserted with placeholder vectors. The LLM-as-judge approach compensates fully for this demo, but a production system would generate real semantic embeddings.
- **No concurrent session handling** — if two doctors process the same patient simultaneously, the 60-second undo window could produce conflicts. Not handled.
- **Hierarchy placement is defaulted** — new nodes are assigned to the "medicine" hierarchy level rather than auto-determining the correct level in the knowledge tree.

---

## Data Sources and Disclaimer

All patient profiles (Mr. Ramaiah, Aadhya), seed knowledge nodes, and test transcripts used in this project were provided by Astroum AI as part of an assessment setup guide, or composed by the developer using only the clinical scenarios described in that guide. They represent a fictional hospital and fictional patients created solely for demonstration purposes.

The clinical knowledge nodes (drug interactions, dosing protocols, allergy rules) are not intended for use in any real clinical setting. Real deployment would require review and sign-off by qualified medical professionals.

No real patient data is used or stored at any point.

---

## Author Notes

This project demonstrates a full-stack AI pipeline with a focus on **human-in-the-loop design** — the idea that AI should assist clinicians, not replace their judgment. Every piece of AI-generated knowledge must pass through at least one human checkpoint before it enters the knowledge graph. The 60-second undo window for high-confidence auto-saves, the full audit trail of dismissals, and the three-tier confidence routing are all expressions of that philosophy.
