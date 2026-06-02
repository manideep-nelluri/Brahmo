from supabase import create_client, Client
from config import settings

if not settings.supabase_url:
    raise RuntimeError(
        "SUPABASE_URL is not set. "
        "Make sure your .env file exists in the Backend folder and contains SUPABASE_URL."
    )
if not settings.supabase_key:
    raise RuntimeError(
        "SUPABASE_KEY is not set. "
        "Make sure your .env file exists in the Backend folder and contains SUPABASE_KEY."
    )

supabase_client: Client = create_client(settings.supabase_url, settings.supabase_key)
