"""Thin entrypoint that re-exports the FastAPI app from app.py."""
from app import HOST, PORT, app

if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host=HOST, port=PORT, reload=True)