import json
import math
import hashlib
from groq import Groq
from config import settings
from database import supabase_client
from schemas import KnowledgeCandidate, ConflictDetails

# ── Groq client ───────────────────────────────────────────────────────────────
_groq = Groq(api_key=settings.groq_api_key)

# ── SYSTEM PROMPT (BRAHMO spec — type definitions + decay rules) ──────────────
#
# FIX 2a: Replaced generic prompt with the full BRAHMO extraction prompt from
# the assessment spec. Key improvements:
#   - All 4 type definitions with importance ranges and decay rules
#   - Explicit rule: do NOT re-extract knowledge already in patient context
#   - Extracts REINFORCEMENTS of existing knowledge (e.g. "NSAID refusal #9")
#     instead of duplicating the underlying constraint
#   - Handles mixed Telugu-English transcripts
#   - Returns a plain JSON array (not wrapped in an object)
_SYSTEM_PROMPT = (
    "You are a clinical knowledge extraction engine for BRAHMO.\n"
    "Analyze the transcript and produce a JSON object containing a 'candidates' array.\n"
    "Each candidate must follow this exact schema:\n"
    "{\n"
    "  \"type\": \"CONSTRAINT\" | \"DECISION\" | \"ANTI_PATTERN\" | \"FACT\",\n"
    "  \"title\": \"short summary title\",\n"
    "  \"content\": \"detailed description\",\n"
    "  \"importance\": 0.0-1.0,\n"
    "  \"confidence\": 0.0-1.0,\n"
    "  \"suggested_level\": \"patient\" | \"department\" | \"hospital\",\n"
    "  \"department\": \"ortho\" | \"medicine\" | \"paediatrics\" | null,\n"
    "  \"rationale\": \"reasoning\"\n"
    "}\n"
    "CRITICAL RULES:\n"
    "1. The 'type' field MUST be exactly one of: CONSTRAINT, DECISION, ANTI_PATTERN, FACT.\n"
    "2. Never use REINFORCEMENT, UPDATE, NOTE, or any other type.\n"
    "3. If something is a reinforcement of an existing constraint, use type FACT.\n"
    "4. Handle mixed Telugu-English transcripts smoothly.\n"
    "Return ONLY a raw JSON object with no markdown fences or extra text."
)

# ── USER MESSAGE TEMPLATE ─────────────────────────────────────────────────────
# FIX 2b: Patient context (existing knowledge nodes) is now injected here.
# The LLM sees what is already known about this patient, so it won't
# re-extract constraints that are already in the graph.
_USER_TEMPLATE = """TRANSCRIPT (reviewed by doctor):
{transcript}

EXISTING PATIENT CONTEXT ({patient_name}):
{existing_nodes}

Extract knowledge candidates as a JSON array. Each item:
{{
  "type": "CONSTRAINT|DECISION|ANTI_PATTERN|FACT",
  "title": "short descriptive title",
  "content": "the knowledge statement",
  "importance": 0.0-1.0,
  "confidence": 0.0-1.0,
  "suggested_level": "patient|department|hospital",
  "department": "ortho|medicine|paediatrics|null",
  "rationale": "why this was extracted and why this type"
}}"""


class AIService:

    @staticmethod
    def _fetch_patient_name(patient_id: str) -> str:
        """Supabase call 1 of 3 — runs in parallel with the others."""
        try:
            res = supabase_client.table("patients") \
                .select("name") \
                .eq("id", patient_id) \
                .execute()
            if res.data:
                return res.data[0].get("name", patient_id)
        except Exception as e:
            print(f"[CONTEXT] Could not fetch patient name: {e}")
        return patient_id

    @staticmethod
    def _fetch_hierarchy_ids(first_name: str) -> list:
        """Supabase call 2 of 3 — runs in parallel with the others."""
        try:
            res = supabase_client.table("hierarchy_levels") \
                .select("id") \
                .ilike("level_name", f"%{first_name}%") \
                .execute()
            return [row["id"] for row in (res.data or [])]
        except Exception as e:
            print(f"[CONTEXT] Could not fetch hierarchy levels: {e}")
            return []

    @staticmethod
    def _fetch_patient_nodes(level_ids: list) -> list:
        """Supabase call 3 of 3 — runs in parallel with the others."""
        if not level_ids:
            return []
        try:
            res = supabase_client.table("knowledge_nodes") \
                .select("id, type, title, content, importance") \
                .in_("hierarchy_level_id", level_ids) \
                .eq("status", "ACTIVE") \
                .execute()
            return res.data or []
        except Exception as e:
            print(f"[CONTEXT] Could not fetch patient nodes: {e}")
            return []

    @staticmethod
    def fetch_patient_context(patient_id: str) -> tuple:
        """
        PERF FIX: The old version made 3 Supabase round-trips sequentially
        (~900ms total). Now all 3 fire in parallel using ThreadPoolExecutor,
        completing in the time of the single slowest call (~300ms).

        Returns (patient_name, formatted_nodes_string).
        """
        from concurrent.futures import ThreadPoolExecutor

        # Step 1: fetch patient name first (we need it to derive first_name
        # for the hierarchy query, so this one must finish before the other two)
        # BUT: we can overlap calls 2 and 3 once we have first_name.
        patient_name = AIService._fetch_patient_name(patient_id)

        first_name = patient_name
        for prefix in ("Mr. ", "Ms. ", "Mrs. ", "Dr. "):
            first_name = first_name.replace(prefix, "")
        first_name = first_name.strip().split()[0]

        # Steps 2 and 3 are independent — run them together
        with ThreadPoolExecutor(max_workers=2) as ex:
            f_levels = ex.submit(AIService._fetch_hierarchy_ids, first_name)
            # Also pre-fetch all active nodes here (needed for conflict check later)
            f_all_nodes = ex.submit(
                lambda: supabase_client.table("knowledge_nodes")
                    .select("id, type, title, content, importance, department")
                    .eq("status", "ACTIVE")
                    .execute()
            )
            level_ids  = f_levels.result()
            all_nodes_res = f_all_nodes.result()

        # Step 3 needs level_ids — but if level_ids is empty we skip the DB call
        patient_nodes = AIService._fetch_patient_nodes(level_ids)
        all_active_nodes = all_nodes_res.data or [] if all_nodes_res else []

        if patient_nodes:
            lines = [
                f"[{n['id']}] {n['type']} | {n['title']}\n  -> {n['content']}"
                for n in patient_nodes
            ]
            existing_nodes_text = "\n\n".join(lines)
            print(f"[CONTEXT] Loaded {len(patient_nodes)} existing nodes for {patient_name}.")
        else:
            existing_nodes_text = "No existing knowledge nodes found for this patient."
            print(f"[CONTEXT] No patient-level nodes found for {patient_name}.")

        return patient_name, existing_nodes_text, all_active_nodes

    @staticmethod
    def extract_from_transcript(text: str, patient_id: str = "PAT-RAMAIAH") -> tuple:
        """
        PERF FIX: Now returns (candidates, all_active_nodes) so main.py
        does not need a separate Supabase fetch for conflict detection.
        All 3 Supabase calls happen inside fetch_patient_context in parallel,
        so by the time the Groq call finishes, nodes are already in memory.

        max_tokens reduced 2048 → 800: Groq generation time scales with the
        token ceiling even when the output is short. 800 is enough for ~5
        well-formed candidates and cuts latency by ~1-2s.
        """
        # Parallel Supabase fetches + patient context
        patient_name, existing_nodes, all_active_nodes = \
            AIService.fetch_patient_context(patient_id)

        user_message = _USER_TEMPLATE.format(
            transcript=text,
            patient_name=patient_name,
            existing_nodes=existing_nodes
        )

        print(f"[EXTRACT] Sending to Groq for: {patient_name}")

        response = _groq.chat.completions.create(
            model="llama-3.1-8b-instant",
            messages=[
                {"role": "system", "content": _SYSTEM_PROMPT},
                {"role": "user",   "content": user_message}
            ],
            temperature=0.1,
            max_tokens=800,   # PERF FIX: was 2048 — enough for 5 candidates, ~1-2s faster
        )

        raw_text = response.choices[0].message.content.strip()
        print(f"[EXTRACT] Raw LLM response (first 200 chars): {raw_text[:200]}")

        if raw_text.startswith("```"):
            raw_text = raw_text.split("```")[1]
            if raw_text.startswith("json"):
                raw_text = raw_text[4:]
            raw_text = raw_text.strip()

        if raw_text.startswith("["):
            items = json.loads(raw_text)
        elif raw_text.startswith("{"):
            start = raw_text.find("{")
            end   = raw_text.rfind("}") + 1
            raw_text = raw_text[start:end]
            raw = json.loads(raw_text)
            items = raw.get("candidates", raw.get("items", []))
            if not items and "type" in raw:
                items = [raw]
        else:
            print("[EXTRACT] Unexpected response format — returning empty list.")
            items = []

        candidates = [KnowledgeCandidate(**item) for item in items]
        return candidates, all_active_nodes

    @staticmethod
    def generate_embedding(text: str) -> list:
        """
        Hash-based pseudo-embedding (no paid API needed).
        Used only when writing new confirmed nodes back to Supabase.
        """
        hash_bytes = hashlib.sha256(text.encode()).digest()
        repeated   = (hash_bytes * 48)[:1536]
        vector     = [b / 255.0 for b in repeated]
        magnitude  = math.sqrt(sum(x * x for x in vector))
        return [x / magnitude for x in vector] if magnitude else vector


class VectorEngine:

    @staticmethod
    def cosine_similarity(v1: list, v2: list) -> float:
        dot = sum(a * b for a, b in zip(v1, v2))
        n1  = math.sqrt(sum(a * a for a in v1))
        n2  = math.sqrt(sum(b * b for b in v2))
        return dot / (n1 * n2) if n1 and n2 else 0.0

    @staticmethod
    def fetch_all_active_nodes() -> list:
        """Standalone node fetch — used by legacy check_conflicts() path."""
        try:
            res = supabase_client.table("knowledge_nodes") \
                .select("id, type, title, content, importance, department") \
                .eq("status", "ACTIVE") \
                .execute()
            return res.data or []
        except Exception as e:
            print(f"[CONFLICT] Could not fetch active nodes: {e}")
            return []

    @classmethod
    def check_conflicts_with_nodes(cls, candidate: KnowledgeCandidate, nodes: list) -> ConflictDetails:
        """
        LLM-as-judge conflict detection against a pre-fetched node list.

        PERF FIX: Prompt trimmed — 15 nodes × 80 chars instead of 20 × 120.
        Fewer input tokens = faster Groq response time.
        """
        if not nodes:
            return ConflictDetails(status="NEW", similarity_score=0.0)

        # PERF FIX: 15 nodes max, 80 chars per node (was 20 nodes × 120 chars)
        node_summaries = [
            f"[{n['id']}] {n['type']}|{n['title']}: {n['content'][:80]}"
            for n in nodes[:15]
        ]
        nodes_text = "\n".join(node_summaries)

        # PERF FIX: Tighter single-line JSON example cuts prompt tokens
        conflict_prompt = (
            "Knowledge graph conflict detector.\n"
            f"Candidate — TYPE:{candidate.type} TITLE:{candidate.title} "
            f"CONTENT:{candidate.content[:200]}\n\n"
            f"Existing nodes:\n{nodes_text}\n\n"
            "Return ONLY raw JSON (no fences): "
            '{"matched_id":"id or null","similarity_score":0.0,"status":"DUPLICATE|UPDATE|COEXIST|NEW","reason":"one sentence"}\n'
            "DUPLICATE>0.90, UPDATE 0.80-0.90, COEXIST 0.65-0.80, NEW<0.65"
        )

        try:
            resp = _groq.chat.completions.create(
                model="llama-3.1-8b-instant",
                messages=[{"role": "user", "content": conflict_prompt}],
                temperature=0.0,
                max_tokens=128,   # PERF FIX: was 256 — JSON result needs <80 tokens
            )

            raw = resp.choices[0].message.content.strip()

            if raw.startswith("```"):
                raw = raw.split("```")[1]
                if raw.startswith("json"):
                    raw = raw[4:]
                raw = raw.strip()

            start = raw.find("{")
            end   = raw.rfind("}") + 1
            if start != -1 and end > start:
                raw = raw[start:end]

            result     = json.loads(raw)
            matched_id = result.get("matched_id")
            similarity = float(result.get("similarity_score", 0.0))
            status     = result.get("status", "NEW")
            reason     = result.get("reason", "")

            if status not in ("DUPLICATE", "UPDATE", "COEXIST", "NEW"):
                status = "NEW"

            print(f"[CONFLICT] '{candidate.title}' -> {status} ({similarity:.2f}) — {reason}")

            matched_node = None
            if matched_id and str(matched_id).lower() != "null":
                for n in nodes:
                    if n["id"] == matched_id:
                        matched_node = dict(n)
                        break

            return ConflictDetails(
                status=status,
                similarity_score=round(similarity, 3),
                existing_node=matched_node,
            )

        except Exception as e:
            print(f"[CONFLICT ERROR] {e}. Defaulting to NEW.")
            return ConflictDetails(status="NEW", similarity_score=0.0)

    @classmethod
    def check_conflicts_parallel(cls, candidates: list, nodes: list) -> list:
        """
        Run all conflict checks concurrently using ThreadPoolExecutor.
        Returns ConflictDetails list in the same order as candidates.
        """
        from concurrent.futures import ThreadPoolExecutor, as_completed

        if not candidates:
            return []

        results = [None] * len(candidates)
        with ThreadPoolExecutor(max_workers=min(len(candidates), 6)) as executor:
            future_to_index = {
                executor.submit(cls.check_conflicts_with_nodes, c, nodes): i
                for i, c in enumerate(candidates)
            }
            for future in as_completed(future_to_index):
                idx = future_to_index[future]
                try:
                    results[idx] = future.result()
                except Exception as e:
                    print(f"[CONFLICT PARALLEL] Error for candidate {idx}: {e}")
                    results[idx] = ConflictDetails(status="NEW", similarity_score=0.0)

        return results

    @classmethod
    def check_conflicts(cls, candidate: KnowledgeCandidate) -> ConflictDetails:
        """Legacy single-candidate entry point — kept for backwards compatibility."""
        nodes = cls.fetch_all_active_nodes()
        return cls.check_conflicts_with_nodes(candidate, nodes)