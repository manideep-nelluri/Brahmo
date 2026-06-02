# Data Sources

This document describes the origin of every piece of clinical data used in the
Brahmo Capture Pipeline assessment, as required by the submission guidelines.

---

## Seed Knowledge Nodes (20 nodes in `supabase/seed.sql`)

All seed data was provided directly by Astroum AI in the assessment setup guide
(`ASSESSMENT_05_SETUP_GUIDE.md`). The nodes represent a fictional multi-specialty
hospital (Supra Hospital) and are used solely for demonstration purposes.

| Node ID | Type | Content Origin |
|---|---|---|
| N-G01 | CONSTRAINT | Provided by Astroum — Warfarin-NSAID interaction |
| N-G02 | CONSTRAINT | Provided by Astroum — Penicillin allergy cross-reactivity |
| N-G03 | ANTI_PATTERN | Provided by Astroum — Verbal orders policy |
| N-O01 | DECISION | Provided by Astroum — Paracetamol first-line post-TKR |
| N-O02 | CONSTRAINT | Provided by Astroum — DVT prophylaxis protocol |
| N-O03 | ANTI_PATTERN | Provided by Astroum — TKR early discharge risk |
| N-045 | CONSTRAINT | Provided by Astroum — Ramaiah NSAID contraindication |
| N-046 | FACT | Provided by Astroum — Ramaiah medication profile |
| N-047 | DECISION | Provided by Astroum — Ramaiah pain management strategy |
| N-089 | FACT | Provided by Astroum — Ramaiah behavioral note (NSAID requests) |
| N-060 | CONSTRAINT | Provided by Astroum — Aadhya penicillin allergy |
| N-061 | FACT | Provided by Astroum — Aadhya infection history |
| N-M01 | DECISION | Provided by Astroum — Sepsis Protocol v3 |
| N-M02 | CONSTRAINT | Provided by Astroum — Diabetic fasting protocol |
| N-D01 | FACT | Provided by Astroum — Osteoarthritis definition |
| N-D02 | FACT | Provided by Astroum — Tramadol mechanism |
| N-070 | DECISION | Provided by Astroum — Post-surgical pain escalation ladder |
| N-071 | FACT | Provided by Astroum — Supra ortho implant preferences |
| N-072 | CONSTRAINT | Provided by Astroum — Fall risk assessment protocol |
| N-073 | CONSTRAINT | Provided by Astroum — Antibiotic stewardship 72-hour review |

---

## Patient Profiles

Both patient profiles (`PAT-RAMAIAH`, `PAT-AADHYA`) were provided by Astroum AI
in the assessment setup guide. They are fictional characters created for the
purpose of this technical assessment.

---

## Test Transcripts

All test transcripts used during development and demo were either:

1. **Provided by Astroum AI** in the setup guide:
   - Transcript 1: Ramaiah Telugu-English transcript
     (*"Ramaiah gari ki molli noppi undi..."*)
   - Transcript 2: Aadhya surprise transcript
     (*"Patient Aadhya, 3.5 years, penicillin allergy confirmed..."*)
   - Transcript 3: Empty session (*"Ramaiah is doing well today..."*)

2. **Composed by the developer** for additional testing, drawing on the
   clinical scenarios described in the assessment document. These transcripts
   use only the patient profiles and medication names already present in the
   seed data.

---

## Clinical Accuracy Disclaimer

The clinical knowledge nodes (drug interactions, dosing protocols, allergy
cross-reactivity rates) are based on content provided by Astroum AI for this
assessment. They are not intended for use in any real clinical setting.
Real clinical deployment would require review and sign-off by qualified
medical professionals.

---

## Third-Party APIs

| Service | Use | Data Sent |
|---|---|---|
| Groq (llama-3.1-8b-instant) | LLM knowledge extraction + conflict detection | Transcript text + existing node summaries |
| Supabase | Database (PostgreSQL + pgvector) | Knowledge nodes, patient records, event log |

No patient data from real patients is used or stored at any point.
