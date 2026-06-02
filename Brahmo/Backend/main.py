# ============================================================
# BRAHMO CAPTURE DASHBOARD — main.py  (FastAPI Backend)
# ============================================================
#
# HOW THIS FILE WORKS (simple explanation):
#
# This is the "brain" of the server. It listens for requests
# from the browser and handles them one at a time.
#
# Three main routes:
#   GET  /patients  — return list of patients from Supabase
#   POST /extract   — send transcript to Gemini AI, get candidates back
#   POST /confirm   — save a confirmed node (or log a dismissal)
#
# The frontend also serves static files (HTML/CSS/JS) from the
# /frontend folder so you only need ONE terminal running.
# ============================================================

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
import os
import uuid

from schemas import TranscriptInput, ProcessedResponse, RoutedCandidate, ConfirmationPayload
from services import AIService, VectorEngine
from database import supabase_client

# Create the FastAPI application
app = FastAPI(title="Brahmo Production Pipeline", version="1.0.0")

# ── CORS Middleware ────────────────────────────────────────────────────────────
# CORS = Cross-Origin Resource Sharing.
# Browsers block JavaScript from calling an API on a different domain/port
# unless the API explicitly says "that's okay".
# Since our frontend is on port 8000 and calls localhost:8000, this is fine,
# but we keep it open for development flexibility.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],      # Allow any origin (fine for local development)
    allow_credentials=True,
    allow_methods=["*"],      # Allow GET, POST, etc.
    allow_headers=["*"],      # Allow any headers
)


# ── ROUTE 1: GET /patients ─────────────────────────────────────────────────────
# Returns all patients from the Supabase "patients" table.
# The browser calls this when the page first loads to fill the dropdown.
#
# BUG FIX: The old code returned an empty list silently if Supabase failed.
# Now we also handle the case where Supabase returns no rows at all,
# and we print a clear error message so you can debug it in the terminal.
@app.get("/patients")
def get_patients():
    try:
        response = supabase_client.table("patients").select("*").execute()

        if not response or not hasattr(response, "data"):
            print("[PATIENTS] Supabase returned an unexpected response.")
            return []

        if not response.data:
            print("[PATIENTS] No patients found in the database.")
            print("[PATIENTS] Did you run seed.sql in your Supabase SQL editor?")
            return []

        print(f"[PATIENTS] Loaded {len(response.data)} patients successfully.")
        return response.data

    except Exception as e:
        # Print the full error in the terminal so you can diagnose it
        print(f"[PATIENTS ERROR] {str(e)}")
        return []


# ── ROUTE 2: POST /extract ─────────────────────────────────────────────────────
# This is the main pipeline route.
# It receives the reviewed transcript and patient ID from the browser,
# then:
#   1. Sends the transcript to Gemini AI to extract knowledge candidates
#   2. For each candidate, uses vector similarity to check for conflicts
#   3. Assigns each candidate to a confidence tier (HIGH / MEDIUM / LOW)
#   4. Returns everything back to the browser for display
@app.post("/extract", response_model=ProcessedResponse)
def extract_pipeline(payload: TranscriptInput):
    try:
        # ── Validate input ─────────────────────────────────────────────────
        transcript = payload.transcript_text.strip() if payload.transcript_text else ""
        if not transcript:
            raise ValueError("Transcript text cannot be empty.")

        print(f"[EXTRACT] Processing transcript for patient: {payload.patient_id}")
        print(f"[EXTRACT] Transcript preview: {transcript[:80]}...")

        # ── Step 1: Extract candidates + fetch active nodes in one shot ──
        # PERF FIX: extract_from_transcript now returns (candidates, active_nodes).
        # The 3 Supabase context calls run in parallel inside fetch_patient_context,
        # and the active-nodes fetch is piggy-backed into that same parallel block —
        # so by the time the Groq extraction call returns, nodes are already in RAM.
        # No separate VectorEngine.fetch_all_active_nodes() call needed here.
        result_tuple = AIService.extract_from_transcript(transcript, payload.patient_id)
        candidates, active_nodes = result_tuple if result_tuple else ([], [])

        if not candidates:
            candidates = []

        print(f"[EXTRACT] AI extracted {len(candidates)} candidates. "
              f"Active nodes available: {len(active_nodes)}")

        # ── Step 2: Assign IDs and patient_id to every candidate ──────────
        for candidate in candidates:
            candidate.id = str(uuid.uuid4())
            if not candidate.patient_id:
                candidate.patient_id = payload.patient_id or "PAT-RAMAIAH"

        # ── Step 2a: Run ALL conflict checks simultaneously ───────────────
        # All Groq conflict calls fire in parallel via ThreadPoolExecutor.
        # Total time ≈ slowest single call (~1s) regardless of candidate count.
        conflicts = VectorEngine.check_conflicts_parallel(candidates, active_nodes)

        # ── Step 2c: Assign confidence tier and build results ─────────────
        results = []
        for candidate, conflict in zip(candidates, conflicts):
            # The tier determines what the doctor sees in the UI:
            #   HIGH   (>= 0.85) = green card, auto-saved with undo timer
            #   MEDIUM (>= 0.60) = yellow card, needs doctor confirmation
            #   LOW    (< 0.60)  = red card, doctor must review and edit
            if candidate.confidence >= 0.85:
                tier = "HIGH"
            elif candidate.confidence >= 0.60:
                tier = "MEDIUM"
            else:
                tier = "LOW"

            print(f"[EXTRACT] Candidate: '{candidate.title}' | Tier: {tier} | Conflict: {conflict.status}")

            results.append(RoutedCandidate(
                candidate=candidate,
                route_tier=tier,
                conflict=conflict
            ))

        return ProcessedResponse(items=results)

    except RuntimeError as e:
        # RuntimeError = a clean, expected error (e.g. API quota exceeded)
        print(f"[EXTRACT ERROR] {str(e)}")
        raise HTTPException(status_code=503, detail=str(e))

    except Exception as e:
        # Any other unexpected crash — print full details for debugging
        print(f"[EXTRACT CRASH] Unexpected error: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))


# ── ROUTE 3: POST /confirm ─────────────────────────────────────────────────────
# Called when the doctor confirms, updates, or dismisses a candidate.
#
# action_taken can be:
#   "CREATE"  — insert this as a brand new knowledge node
#   "UPDATE"  — similar to CREATE but flagged as an update to existing info
#   "DISMISS" — don't save it, but log that it was rejected (for audit trail)
@app.post("/confirm")
def confirm_node(payload: ConfirmationPayload):
    try:
        candidate = payload.candidate

        print(f"[CONFIRM] Action: {payload.action_taken} | Node: '{candidate.title}'")

        # ── DISMISS: Log to event_log but don't create a node ─────────────
        # We still log dismissals so there's an audit trail.
        # Important for clinical systems: you need to know what was rejected and when.
        if payload.action_taken == "DISMISS":
            supabase_client.table("event_log").insert({
                "entity_type": "capture_candidate",
                "entity_id": candidate.id or "unknown",
                "action": "CAPTURE_DISMISSED",
                "actor_id": "U-SHARMA",    # TODO: use the actual logged-in user
                "org_id": "supra"
            }).execute()

            print(f"[CONFIRM] Dismissal logged for: '{candidate.title}'")
            return {"status": "dismissed", "message": "Candidate dismissed and logged."}

        # ── CREATE or UPDATE: Save as a knowledge node ─────────────────────
        # Step 1: Generate a vector embedding for this node's text.
        # An "embedding" is a list of numbers that represents the meaning of the text.
        # pgvector uses these numbers to find similar nodes in the future.
        embedding_vector = AIService.generate_embedding(f"{candidate.title}: {candidate.content}")

       # Step 2: Build the data object to insert into knowledge_nodes table
        # Fix: the AI sometimes returns invalid types like "REINFORCEMENT".
        # We map anything invalid back to a valid database type.
        VALID_TYPES = {"CONSTRAINT", "DECISION", "ANTI_PATTERN", "FACT"}
        safe_type = candidate.type if candidate.type in VALID_TYPES else "FACT"

        node_data = {
            "org_id": "supra",
            "type": safe_type,
            "title": candidate.title,
            "content": candidate.content,
            "importance": candidate.importance,
            "department": candidate.department if candidate.department else "medicine",
            "created_by": "U-SHARMA",      # TODO: use the actual logged-in user
            "embedding": embedding_vector  # stored as a vector for future conflict checks
        }

        # Step 3: Insert the node into Supabase
        supabase_client.table("knowledge_nodes").insert(node_data).execute()

        # Step 4: Log this action in the event_log (audit trail)
        supabase_client.table("event_log").insert({
            "entity_type": "knowledge_node",
            "entity_id": candidate.id or "unknown",
            "action": f"CAPTURE_{payload.action_taken}",
            "actor_id": "U-SHARMA",
            "org_id": "supra"
        }).execute()

        print(f"[CONFIRM] Node saved: '{candidate.title}' (type: {candidate.type})")
        return {"status": "success", "message": f"Node '{candidate.title}' saved to knowledge graph."}

    except RuntimeError as e:
        print(f"[CONFIRM ERROR] {str(e)}")
        raise HTTPException(status_code=503, detail=str(e))

    except Exception as e:
        print(f"[CONFIRM CRASH] Unexpected error: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))


# ── SERVE FRONTEND FILES ────────────────────────────────────────────────────────
# This makes the server also serve the HTML, CSS, and JS files directly.
# So instead of needing a separate web server for the frontend,
# you can just open http://localhost:8000 in your browser.
frontend_path = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "../frontend")
)

if os.path.isdir(frontend_path):
    # Mount the /static route to serve CSS, JS, images etc.
    app.mount("/static", StaticFiles(directory=frontend_path), name="static")

    # Serve index.html at the root URL "/"
    @app.get("/")
    def serve_homepage():
        return FileResponse(os.path.join(frontend_path, "index.html"))
else:
    print(f"[STARTUP] Frontend directory not found at: {frontend_path}")
    print("[STARTUP] Skipping static file serving.")