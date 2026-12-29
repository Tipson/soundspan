"""Run one in-network HTTP process with a bounded in-memory job registry."""

import uvicorn
from app import create_app

if __name__ == "__main__":
    uvicorn.run(
        create_app(),
        host="0.0.0.0",  # noqa: S104 -- internal container only
        port=8000,
        workers=1,
        ws="none",
        access_log=False,
        limit_concurrency=32,
    )
