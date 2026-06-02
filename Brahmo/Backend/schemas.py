from pydantic import BaseModel
from typing import Optional, List, Dict, Any

class TranscriptInput(BaseModel):
    patient_id: str
    transcript_text: str

class KnowledgeCandidate(BaseModel):
    id: Optional[str] = None
    # FIX (session 2): patient_id added — main.py sets this on each candidate.
    # Without it Pydantic raises "object has no field patient_id".
    patient_id: Optional[str] = None
    type: str
    title: str
    content: str
    importance: float
    confidence: float
    suggested_level: str
    department: Optional[str] = None
    rationale: str

class ConflictDetails(BaseModel):
    status: str
    similarity_score: float
    existing_node: Optional[Dict[str, Any]] = None

class RoutedCandidate(BaseModel):
    candidate: KnowledgeCandidate
    route_tier: str
    conflict: ConflictDetails

class ProcessedResponse(BaseModel):
    items: List[RoutedCandidate]

class ConfirmationPayload(BaseModel):
    patient_id: str
    candidate: KnowledgeCandidate
    action_taken: str
