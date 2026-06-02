// ============================================================
// BRAHMO CAPTURE DASHBOARD — app.js
// ============================================================
//
// HOW THIS FILE WORKS (simple explanation):
//
// 1. When the page loads → fetch patients from the backend → fill the dropdown
// 2. Doctor picks a patient → we save their ID in currentPatientId
// 3. Doctor types/speaks a transcript in the top textarea
// 4. Doctor clicks "Approve" → text is copied to the review textarea (editable)
// 5. Doctor reads/edits the review textarea, then clicks "Extract"
// 6. We send the transcript to the backend → get back knowledge candidates
// 7. We display those candidates in 3 coloured tiers (green / yellow / red)
// ============================================================

// These two variables are shared across all functions below.
// Think of them like "sticky notes" that remember the current state.
let currentPatientId = "";   // which patient is selected right now
let processedItems = [];     // the list of knowledge candidates the backend gave us

// ── When the page finishes loading, run this setup block ─────────────────────
document.addEventListener("DOMContentLoaded", () => {

    // ── STEP 1: Load patients from the backend and fill the dropdown ──────────
    //
    // We call GET /patients on our FastAPI backend.
    // The backend talks to Supabase and returns an array like:
    //   [ { id: "PAT-RAMAIAH", name: "Mr. Ramaiah", gender: "M", age: 68 }, ... ]
    //
    // BUG FIX: The old HTML had id="patient-select" (hyphen) but this code
    // uses getElementById("patientSelect") (camelCase). They didn't match,
    // so this whole block was finding null and crashing silently.
    // The fix was in index.html — we renamed the element to id="patientSelect".
    fetch("http://localhost:8000/patients")
        .then(res => res.json())
        .then(data => {
            const select = document.getElementById("patientSelect");

            // Clear the "Loading patients..." placeholder
            select.innerHTML = "";

            // If no patients came back, show a helpful empty option
            if (!data || data.length === 0) {
                const emptyOpt = document.createElement("option");
                emptyOpt.value = "";
                emptyOpt.innerText = "No patients found — check Supabase seed data";
                select.appendChild(emptyOpt);
                return;
            }

            // Add a blank "please choose" option at the top
            const blankOpt = document.createElement("option");
            blankOpt.value = "";
            blankOpt.innerText = "-- Select a Patient --";
            select.appendChild(blankOpt);

            // Add one <option> for every patient returned by the backend
            data.forEach(patient => {
                const opt = document.createElement("option");
                opt.value = patient.id;  // e.g. "PAT-RAMAIAH"
                opt.innerText = `${patient.name} (${patient.gender}, Age ${patient.age})`;
                select.appendChild(opt);
            });

            // Pre-select the first real patient automatically
            // This sets currentPatientId so the form works right away
            if (data.length > 0) {
                select.value = data[0].id;
                currentPatientId = data[0].id;
            }
        })
        .catch(err => {
            // If the backend is not running or Supabase is unreachable, show this
            console.error("Failed to load patients:", err);
            const select = document.getElementById("patientSelect");
            select.innerHTML = "";
            const errOpt = document.createElement("option");
            errOpt.value = "";
            errOpt.innerText = "⚠️ Backend unreachable — is the server running?";
            select.appendChild(errOpt);
        });

    // ── STEP 2: When the doctor changes the patient dropdown ─────────────────
    // Save the newly selected patient ID into our "sticky note" variable.
    document.getElementById("patientSelect").addEventListener("change", (e) => {
        currentPatientId = e.target.value;
        console.log("Patient selected:", currentPatientId);
    });

    // ── STEP 3: "Approve & Advance Stage" button ─────────────────────────────
    //
    // What this does (simply):
    //   - Takes whatever the doctor typed in the TOP textarea (transcriptInput)
    //   - Copies it to the BOTTOM textarea (reviewedTranscript) so the doctor
    //     can read and edit it one more time before sending to AI
    //   - Hides the Approve button and shows the Extract button
    //
    // Why two textareas? This is the "human-in-the-loop checkpoint".
    // Medical transcripts can have errors. The doctor must consciously
    // review/approve before the AI processes anything.
    document.getElementById("approveBtn").addEventListener("click", () => {
        const rawText = document.getElementById("transcriptInput").value;

        // Guard: don't let an empty transcript through
        if (!rawText.trim()) {
            alert("Please enter a transcript in the text box above before approving.");
            return;
        }

        // Copy the raw text into the review area and enable editing
        const reviewArea = document.getElementById("reviewedTranscript");
        reviewArea.value = rawText;
        reviewArea.disabled = false;  // now the doctor can edit it

        // Swap buttons: hide Approve, show Extract
        document.getElementById("approveBtn").style.display = "none";
        document.getElementById("extractBtn").style.display = "block";

        console.log("Transcript approved. Doctor may now edit and then extract.");
    });

    // ── STEP 4: "Execute Intelligent Knowledge Processing" button ─────────────
    // Calls the main extraction pipeline function defined below.
    document.getElementById("extractBtn").addEventListener("click", runExtractionPipeline);

    // ── MICROPHONE button — Full clinical voice engine ───────────────────────
    //
    // FIX SUMMARY (5 bugs addressed):
    //
    //  FIX 1 — continuous = true
    //    Old code stopped after the first pause. Now it keeps listening until
    //    the doctor clicks the button again to stop. No more lost sentences.
    //
    //  FIX 2 — Visual feedback (red button + live interim text)
    //    Old button always showed "🎙️ Dictate via Microphone" regardless of state.
    //    Now: turns red + "🔴 Recording… (click to stop)" while active.
    //    A live preview line below the textarea shows words streaming in real-time.
    //
    //  FIX 3 — interimResults = true
    //    Old code only showed text after a long pause (browser decides "sentence done").
    //    Now words stream in character-by-character as the doctor speaks —
    //    so they always know it's working.
    //
    //  FIX 4 — Single recognizer with toggle (no double-start crash)
    //    Old code called new SpeechRecognition() on every click.
    //    Clicking twice created two recognizers running in parallel → garbled text
    //    and "recognition already started" errors.
    //    Now: one recognizer, tracked by `isListening`. Click = toggle on/off.
    //
    //  FIX 5 — Clinical term correction map (post-processing)
    //    Web Speech has no medical dictionary. "metformin" → "met foreman",
    //    "CKD" → "CKED", "mg" → "milligrams", etc.
    //    After each final result we run correctClinicalTerms() which maps
    //    common mis-transcriptions back to the correct medical spelling.

    // ── State variables for the voice engine ─────────────────────────────────
    let isListening   = false;    // is the recognizer currently running?
    let voiceRecognizer = null;   // the single SpeechRecognition instance

    // ── Clinical term correction map ─────────────────────────────────────────
    // Keys  = what the browser mis-hears (lowercase, regex-safe)
    // Values= the correct clinical spelling
    //
    // Pattern: whole-word match using \b…\b so "stage" doesn't accidentally
    // match inside other words. All replacements run on the FINAL result only
    // (not interim) so the live preview stays raw and snappy.
    const CLINICAL_CORRECTIONS = [
        // Drug names
        [/\bmet foreman\b/gi,       "metformin"],
        [/\bmetformin\b/gi,         "metformin"],        // keep if correct
        [/\bglip iz ide\b/gi,       "glipizide"],
        [/\bglip i zide\b/gi,       "glipizide"],
        [/\bam low d[ei]pine\b/gi,  "amlodipine"],
        [/\blisin o pril\b/gi,      "lisinopril"],
        [/\bator va stat in\b/gi,   "atorvastatin"],
        [/\bwarf arin\b/gi,         "warfarin"],
        [/\bclop i dog rel\b/gi,    "clopidogrel"],
        [/\ben ox a parin\b/gi,     "enoxaparin"],
        [/\btra ma doll?\b/gi,      "tramadol"],
        [/\bpar a ceta mol\b/gi,    "paracetamol"],
        [/\bdiclo fen ac\b/gi,      "diclofenac"],
        [/\baz ith ro my cin\b/gi,  "azithromycin"],
        [/\bam ox i cillin\b/gi,    "amoxicillin"],
        // Conditions & abbreviations
        [/\bc\.?k\.?d\.?\b/gi,           "CKD"],
        [/\bc\.?k\.?d\b/gi,              "CKD"],
        [/\bCKED\b/g,                    "CKD"],
        [/\bt\.?k\.?r\.?\b/gi,           "TKR"],
        [/\bt\.?h\.?r\.?\b/gi,           "THR"],
        [/\bd\.?v\.?t\.?\b/gi,           "DVT"],
        [/\bn\.?s\.?a\.?i\.?d\.?s?\b/gi, "NSAIDs"],
        [/\bins aids?\b/gi,              "NSAIDs"],
        [/\ba\.?f\.?\b(?= |\.|,|$)/gi,   "AF"],
        [/\bi\.?n\.?r\.?\b/gi,           "INR"],
        [/\bv\.?a\.?s\.?\b/gi,           "VAS"],
        [/\bb\.?g\.?\b/gi,               "BG"],
        // Units — keep numeric form
        [/\b(\d+)\s*milligrams?\b/gi,  "$1mg"],
        [/\b(\d+)\s*micrograms?\b/gi,  "$1mcg"],
        [/\b(\d+)\s*millilitres?\b/gi, "$1ml"],
        [/\bonce daily\b/gi,   "OD"],
        [/\btwice daily\b/gi,  "BD"],
        [/\bthrice daily\b/gi, "TDS"],
        [/\bfour times daily\b/gi, "QDS"],
        // Numbers often mis-spoken
        [/\bstage three\b/gi, "stage 3"],
        [/\bstage four\b/gi,  "stage 4"],
        [/\bstage five\b/gi,  "stage 5"],
        [/\bone thousand\b/gi, "1000"],
        [/\bfive hundred\b/gi, "500"],
        [/\btwo fifty\b/gi,    "250"],
    ];

    function correctClinicalTerms(text) {
        let out = text;
        for (const [pattern, replacement] of CLINICAL_CORRECTIONS) {
            out = out.replace(pattern, replacement);
        }
        return out;
    }

    // ── Create the live-preview element (shown below the textarea) ────────────
    // This shows greyed-out interim text while the doctor is mid-sentence.
    const transcriptInput = document.getElementById("transcriptInput");
    const livePreview = document.createElement("div");
    livePreview.id = "voiceLivePreview";
    livePreview.style.cssText = [
        "font-size:13px",
        "color:#64748b",
        "font-style:italic",
        "min-height:18px",
        "margin:-6px 0 8px 0",
        "padding:4px 8px",
        "border-left:3px solid #334155",
        "display:none",
    ].join(";");
    livePreview.textContent = "";
    transcriptInput.insertAdjacentElement("afterend", livePreview);

    // ── Button click handler ──────────────────────────────────────────────────
    document.getElementById("micBtn").addEventListener("click", () => {
        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognition) {
            alert("Voice input is not supported in this browser. Please use Chrome.");
            return;
        }

        // ── TOGGLE OFF: if already listening, stop ────────────────────────
        if (isListening && voiceRecognizer) {
            isListening = false;   // signal onend that this was intentional (not auto-timeout)
            voiceRecognizer.stop();
            // UI reset happens in onend below
            return;
        }

        // ── TOGGLE ON: create a fresh recognizer and start ────────────────
        voiceRecognizer = new SpeechRecognition();
        voiceRecognizer.lang           = "en-IN";   // Indian English accent
        voiceRecognizer.continuous     = true;       // FIX 1: keep going after pauses
        voiceRecognizer.interimResults = true;       // FIX 3: stream words as spoken

        isListening = true;

        // FIX 2: Visual feedback — turn button red
        const micBtn = document.getElementById("micBtn");
        micBtn.textContent  = "🔴 Recording… (click to stop)";
        micBtn.style.background = "#7f1d1d";
        micBtn.style.color      = "#fca5a5";
        livePreview.style.display = "block";
        livePreview.textContent   = "Listening…";

        voiceRecognizer.onresult = (event) => {
            let interimText = "";

            // Loop over every result the browser has accumulated this session
            for (let i = event.resultIndex; i < event.results.length; i++) {
                const result     = event.results[i];
                const transcript = result[0].transcript;

                if (result.isFinal) {
                    // FIX 5: Apply clinical term correction on the final text
                    const corrected = correctClinicalTerms(transcript);

                    // Append to the main textarea (with a space separator)
                    const current = document.getElementById("transcriptInput").value;
                    document.getElementById("transcriptInput").value =
                        current + (current.trim() ? " " : "") + corrected.trim();

                    // Clear the live preview now that this chunk is committed
                    livePreview.textContent = "";
                } else {
                    // FIX 3: Show raw interim text in the preview as it streams in
                    interimText += transcript;
                }
            }

            // Update preview with any still-in-progress words
            if (interimText) {
                livePreview.textContent = "⏳ " + interimText;
            }
        };

        voiceRecognizer.onerror = (event) => {
            // "no-speech" is not an error worth alerting — doctor just paused
            if (event.error === "no-speech") return;
            console.warn("[MIC] Speech recognition error:", event.error);
            if (event.error === "not-allowed") {
                alert("Microphone access was denied. Please allow microphone access in your browser settings.");
            }
        };

        voiceRecognizer.onend = () => {
            // If we're still supposed to be listening (e.g. browser timed out
            // automatically), restart automatically to keep the session going.
            // If the doctor clicked Stop, isListening will already be false.
            if (isListening) {
                // Browser ended on its own — restart to maintain continuous mode
                try { voiceRecognizer.start(); } catch (_) { /* ignore if already restarting */ }
                return;
            }

            // Doctor clicked stop — reset UI
            const micBtn = document.getElementById("micBtn");
            micBtn.textContent        = "🎙️ Dictate via Microphone (Web Speech)";
            micBtn.style.background   = "";
            micBtn.style.color        = "";
            livePreview.style.display = "none";
            livePreview.textContent   = "";
        };

        voiceRecognizer.onstart = () => {
            isListening = true;
        };

        voiceRecognizer.start();
    });

}); // end DOMContentLoaded


// ============================================================
// MAIN EXTRACTION PIPELINE
// ============================================================
//
// This function:
// 1. Takes the reviewed transcript
// 2. Sends it to the backend API (POST /extract)
// 3. Gets back a list of knowledge candidates with confidence scores
// 4. Displays them in colour-coded tiers
// ============================================================
async function runExtractionPipeline() {
    const reviewedText = document.getElementById("reviewedTranscript").value;
    const resultsBox = document.getElementById("resultsWrapper");

    // Show a loading message while we wait for the backend
    resultsBox.innerHTML = "<p class='placeholder-text'>⏳ Analyzing transcript and checking knowledge graph for conflicts...</p>";

    // Guard: must have a patient selected
    if (!currentPatientId) {
        resultsBox.innerHTML = "<p style='color:#f87171;'>⚠️ No patient selected. Please choose a patient from the dropdown at the top right.</p>";
        return;
    }

    // Guard: reviewed transcript must not be empty
    if (!reviewedText.trim()) {
        resultsBox.innerHTML = "<p style='color:#f87171;'>⚠️ The review area is empty. Please approve a transcript first.</p>";
        return;
    }

    try {
        // ── Send the transcript to the FastAPI backend ────────────────────────
        // POST /extract expects: { patient_id: "...", transcript_text: "..." }
        // Returns: { items: [ { candidate: {...}, route_tier: "HIGH"|"MEDIUM"|"LOW", conflict: {...} }, ... ] }
        const response = await fetch("http://localhost:8000/extract", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                patient_id: currentPatientId,
                transcript_text: reviewedText
            })
        });

        // Handle HTTP errors (e.g. 500 server crash, 503 API quota exceeded)
        if (!response.ok) {
            let errorMessage = `Server returned error code ${response.status}`;
            try {
                const errData = await response.json();
                errorMessage = errData.detail || errorMessage;
            } catch (_) { /* response wasn't JSON, keep the generic message */ }
            resultsBox.innerHTML = `<p style='color:#f87171;'>❌ Pipeline error: ${errorMessage}</p>`;
            return;
        }

        const data = await response.json();

        // Handle unexpected response shape
        if (!data || !Array.isArray(data.items)) {
            resultsBox.innerHTML = "<p style='color:#f87171;'>⚠️ Unexpected response from server — no items returned.</p>";
            return;
        }

        // Handle case where the AI found nothing worth capturing
        if (data.items.length === 0) {
            resultsBox.innerHTML = "<p style='color:#94a3b8;'>ℹ️ No knowledge candidates were found in this transcript. This may be a routine check-in with no new clinical decisions.</p>";
            return;
        }

        // ── Store results and render the three-tier display ───────────────────
        processedItems = data.items;
        renderTiers();

    } catch (networkError) {
        // This happens if the backend server is not running at all
        resultsBox.innerHTML = `<p style='color:#f87171;'>❌ Cannot reach backend server: ${networkError.message}<br>Make sure you ran: <code>uvicorn main:app --reload</code></p>`;
    }
}


// ============================================================
// RENDER THE THREE TIERS
// ============================================================
//
// Each knowledge candidate is shown differently based on how
// confident the AI is about it:
//
//  🟢 GREEN  (HIGH, >85% confidence)  — Auto-saved, 10s undo timer
//  🟡 YELLOW (MEDIUM, 60-85%)         — Doctor must click Confirm/Edit/Dismiss
//  🔴 RED    (LOW, <60%)              — Doctor must type/edit before saving
// ============================================================
function renderTiers() {
    const resultsBox = document.getElementById("resultsWrapper");
    resultsBox.innerHTML = "";  // clear loading message

    // Count how many items are in each tier (for the summary at top)
    const highCount   = processedItems.filter(i => i.route_tier === "HIGH").length;
    const medCount    = processedItems.filter(i => i.route_tier === "MEDIUM").length;
    const lowCount    = processedItems.filter(i => i.route_tier === "LOW").length;
    const conflictCount = processedItems.filter(i => i.conflict && i.conflict.status !== "NEW").length;

    // Show a summary header
    const summaryDiv = document.createElement("div");
    summaryDiv.style.cssText = "background:#1e293b; border:1px solid #334155; padding:12px 16px; border-radius:8px; margin-bottom:20px; font-size:14px;";
    summaryDiv.innerHTML = `
        <strong>📊 Extraction Summary:</strong>
        &nbsp;&nbsp;🟢 ${highCount} auto-saved
        &nbsp;&nbsp;🟡 ${medCount} need review
        &nbsp;&nbsp;🔴 ${lowCount} need your input
        &nbsp;&nbsp;⚠️ ${conflictCount} conflicts found
    `;
    resultsBox.appendChild(summaryDiv);

    // Now render each candidate card
    processedItems.forEach((item, index) => {
        const candidate = item.candidate;
        const confidencePercent = Math.round(candidate.confidence * 100);
        const card = document.createElement("div");

        // ── 🟢 HIGH CONFIDENCE: Auto-save with undo timer ─────────────────
        if (item.route_tier === "HIGH") {
            card.className = "tier-high";
            card.innerHTML = `
                <h3>🟢 High Confidence — Auto-Saved (${confidencePercent}% sure)</h3>
                <p>
                    <strong>[${candidate.type}]</strong> — ${candidate.title}
                </p>
                <p style="font-size:14px; line-height:1.5;">${candidate.content}</p>
                <p style="font-size:12px; color:#94a3b8;">
                    <em>Why extracted: ${candidate.rationale}</em>
                </p>
                ${renderConflictBox(item.conflict)}
                <div class="actions-row" id="undoZone-${index}">
                    <span class="undo-txt">
                        ✅ Saved automatically. You have <span id="timer-${index}">60</span>s to undo.
                    </span>
                    <button type="button"
                        style="background:#ef4444; color:white; padding:6px 14px;"
                        onclick="undoAutoSave(${index})">
                        ↩ Undo Save
                    </button>
                </div>
            `;
            // Auto-save this candidate to the database right now
            saveToDatabase(candidate, "CREATE");
            // Start the 60-second undo countdown (BRAHMO spec)
            startUndoCountdown(index);
        }

        // ── 🟡 MEDIUM CONFIDENCE: Review card ─────────────────────────────
        else if (item.route_tier === "MEDIUM") {
            card.className = "tier-medium";
            card.innerHTML = `
                <h3>🟡 Medium Confidence — Needs Your Review (${confidencePercent}% sure)</h3>
                <p style="font-size:13px; color:#fbbf24; margin:0 0 8px 0;">
                    The AI is moderately confident. Please check the details and confirm or dismiss.
                </p>
                <label>Node Title (you can edit):</label>
                <input type="text" id="title-${index}" value="${escapeHtml(candidate.title)}"
                    style="width:100%; margin-bottom:6px;">
                <label>Content Description (you can edit):</label>
                <textarea id="content-${index}" style="height:75px;">${escapeHtml(candidate.content)}</textarea>
                ${renderConflictBox(item.conflict)}
                <div class="actions-row" style="justify-content:flex-end; gap:8px; margin-top:10px;">
                    <button type="button" style="background:#16a34a; color:white;"
                        onclick="confirmMediumCard(${index}, 'CREATE')">
                        ✅ Confirm &amp; Save
                    </button>
                    <button type="button" style="background:#2563eb; color:white;"
                        onclick="confirmMediumCard(${index}, 'UPDATE')">
                        ✏️ Save as Update
                    </button>
                    <button type="button" style="background:#64748b; color:white;"
                        onclick="dismissCard(${index})">
                        ✖ Dismiss
                    </button>
                </div>
            `;
        }

        // ── 🔴 LOW CONFIDENCE: Manual input required ──────────────────────
        else if (item.route_tier === "LOW") {
            card.className = "tier-low";
            card.innerHTML = `
                <h3>🔴 Low Confidence — Needs Your Input (${confidencePercent}% sure)</h3>
                <p style="font-size:13px; color:#fca5a5; margin:0 0 10px 0;">
                    The AI is uncertain. Please verify and correct the details before saving.
                </p>
                <label>Verify the Type of Knowledge:</label>
                <select id="type-${index}" style="width:100%; margin-bottom:6px;">
                    <option value="CONSTRAINT"   ${candidate.type === 'CONSTRAINT'   ? 'selected' : ''}>CONSTRAINT — A rule that must always be followed</option>
                    <option value="DECISION"     ${candidate.type === 'DECISION'     ? 'selected' : ''}>DECISION — A clinical decision that was made</option>
                    <option value="ANTI_PATTERN" ${candidate.type === 'ANTI_PATTERN' ? 'selected' : ''}>ANTI_PATTERN — Something that should NOT be done</option>
                    <option value="FACT"         ${candidate.type === 'FACT'         ? 'selected' : ''}>FACT — An observed fact or note</option>
                </select>
                <label>Check &amp; Correct the Title:</label>
                <input type="text" id="title-${index}" value="${escapeHtml(candidate.title)}"
                    style="width:100%; margin-bottom:6px;">
                <label>Check &amp; Correct the Content:</label>
                <textarea id="content-${index}" style="height:80px;">${escapeHtml(candidate.content)}</textarea>
                ${renderConflictBox(item.conflict)}
                <div class="actions-row" style="margin-top:10px;">
                    <button type="button"
                        style="background:#ef4444; color:white; width:100%;"
                        onclick="confirmLowCard(${index})">
                        ✅ I've Reviewed This — Save Node
                    </button>
                </div>
                <div style="text-align:center; margin-top:6px;">
                    <button type="button"
                        style="background:transparent; color:#94a3b8; border:1px solid #475569; font-size:12px;"
                        onclick="dismissCard(${index})">
                        ✖ Dismiss — don't save this
                    </button>
                </div>
            `;
        }

        resultsBox.appendChild(card);
    });
}


// ============================================================
// HELPER: Render the conflict detection box
// ============================================================
//
// Before any candidate is saved, the backend checks the existing
// knowledge graph using vector similarity (pgvector).
// This box shows the doctor what was found.
//
// Statuses:
//   NEW      — nothing similar exists, safe to create fresh
//   COEXIST  — something similar exists but they don't contradict
//   UPDATE   — very similar, probably an update to existing info
//   DUPLICATE — almost identical, probably a duplicate
// ============================================================
function renderConflictBox(conflict) {
    // If no conflict data or it's a clean new entry, show green checkmark
    if (!conflict || conflict.status === "NEW") {
        return `<p style="color:#6ee7b7; font-size:12px; font-weight:bold; margin:8px 0 0 0;">
            ✅ No conflicts found — this is new knowledge.
        </p>`;
    }

    // Map status to a plain-English explanation
    const explanations = {
        "COEXIST":   "A related entry exists but they cover different aspects. Both can coexist.",
        "UPDATE":    "A very similar entry already exists. This might be an update to it.",
        "DUPLICATE": "An almost identical entry already exists. This might be a duplicate."
    };

    const similarityPercent = Math.round(conflict.similarity_score * 100);
    const existingContent = conflict.existing_node?.content
        ? escapeHtml(conflict.existing_node.content.substring(0, 120)) + "..."
        : "N/A";
    const explanation = explanations[conflict.status] || "Conflict detected.";

    return `
        <div class="conflict-box">
            <span style="color:#f87171; font-weight:bold;">
                ⚠️ Conflict: [${conflict.status}] — ${similarityPercent}% similar to existing entry
            </span>
            <p style="margin:4px 0 2px 0; font-size:12px; color:#94a3b8;">${explanation}</p>
            <p style="margin:4px 0 0 0; color:#cbd5e1; font-style:italic; font-size:12px;">
                Existing entry: "${existingContent}"
            </p>
        </div>
    `;
}


// ============================================================
// COUNTDOWN TIMER for auto-saved (HIGH confidence) nodes
// ============================================================
// Counts down from 60 to 0. When it hits 0, the undo button
// disappears and the save is permanent.
// FIX 3: changed from 10s to 60s per BRAHMO spec (PENDING_CONFIRMATION window).
function startUndoCountdown(cardIndex) {
    let secondsLeft = 60;

    const loop = setInterval(() => {
        secondsLeft--;

        // Update the timer display
        const timerEl = document.getElementById(`timer-${cardIndex}`);
        if (timerEl) timerEl.innerText = secondsLeft;

        // When time is up, lock the save
        if (secondsLeft <= 0) {
            clearInterval(loop);
            const undoZone = document.getElementById(`undoZone-${cardIndex}`);
            if (undoZone) {
                undoZone.innerHTML = "<span style='color:#34d399; font-weight:bold;'>🔒 Saved permanently to the knowledge graph.</span>";
            }
        }
    }, 1000); // runs every 1000ms = every 1 second
}


// ============================================================
// ACTION HANDLERS — called when the doctor clicks buttons
// ============================================================

// Called when doctor clicks "Undo Save" on a HIGH confidence card
function undoAutoSave(cardIndex) {
    saveToDatabase(processedItems[cardIndex].candidate, "DISMISS");
    const undoZone = document.getElementById(`undoZone-${cardIndex}`);
    if (undoZone) {
        undoZone.innerHTML = "<span style='color:#f87171; font-weight:bold;'>↩ Save reversed. Node was dismissed.</span>";
    }
}

// Called when doctor clicks Confirm or "Save as Update" on a MEDIUM card
function confirmMediumCard(cardIndex, actionType) {
    const candidate = processedItems[cardIndex].candidate;

    // Apply any edits the doctor made in the text fields
    candidate.title   = document.getElementById(`title-${cardIndex}`).value;
    candidate.content = document.getElementById(`content-${cardIndex}`).value;

    saveToDatabase(candidate, actionType);
    alert(`✅ Saved as: ${actionType}. The knowledge node has been added to the graph.`);

    // Disable the buttons so the doctor can't accidentally click twice
    const card = document.getElementById(`title-${cardIndex}`)?.closest(".tier-medium");
    if (card) {
        const buttons = card.querySelectorAll("button");
        buttons.forEach(btn => { btn.disabled = true; btn.style.opacity = "0.5"; });
    }
}

// Called when doctor clicks "I've Reviewed This — Save Node" on a LOW card
function confirmLowCard(cardIndex) {
    const candidate = processedItems[cardIndex].candidate;

    // Apply all edits + type override
    candidate.type    = document.getElementById(`type-${cardIndex}`).value;
    candidate.title   = document.getElementById(`title-${cardIndex}`).value;
    candidate.content = document.getElementById(`content-${cardIndex}`).value;

    saveToDatabase(candidate, "CREATE");
    alert("✅ Node saved after manual review. It's now in the knowledge graph.");
}

// Called when doctor clicks "Dismiss" on any card
function dismissCard(cardIndex) {
    // Still call the backend so the dismissal is logged in event_log
    // (audit trail — important for clinical systems)
    saveToDatabase(processedItems[cardIndex].candidate, "DISMISS");
    alert("✖ Candidate dismissed. The dismissal has been logged.");
}


// ============================================================
// SAVE TO DATABASE
// ============================================================
// Sends a POST /confirm request to the backend.
// The backend either:
//   - Inserts a new knowledge_node (if action is CREATE or UPDATE)
//   - Logs a DISMISS event (if action is DISMISS)
async function saveToDatabase(candidate, action) {
    try {
        await fetch("http://localhost:8000/confirm", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                patient_id: currentPatientId,
                candidate: candidate,
                action_taken: action
            })
        });
        console.log(`[DB] Action '${action}' saved for candidate: ${candidate.title}`);
    } catch (err) {
        console.error(`[DB] Failed to save action '${action}':`, err);
    }
}


// ============================================================
// UTILITY: Escape HTML special characters
// ============================================================
// Prevents XSS — if a candidate's content contains < > & characters,
// they won't break the HTML layout or inject scripts.
function escapeHtml(text) {
    if (!text) return "";
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}