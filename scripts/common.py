"""Shared MongoDB connection helpers for the SustainX verification scripts."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any


BACKEND_DIR = Path(__file__).resolve().parents[1]


def load_env_file(path: str | None = None) -> None:
	"""Load KEY=VALUE entries without printing any configured credentials."""
	env_path = Path(path).expanduser().resolve() if path else BACKEND_DIR / ".env"
	if not env_path.is_file():
		return

	for raw_line in env_path.read_text(encoding="utf-8").splitlines():
		line = raw_line.strip()
		if not line or line.startswith("#") or "=" not in line:
			continue
		key, value = line.split("=", 1)
		key = key.strip()
		value = value.strip()
		if value.startswith(("\"", "'")) and value.endswith(("\"", "'")) and len(value) >= 2:
			value = value[1:-1]
		if key and key not in os.environ:
			os.environ[key] = value


def connect_database(env_file: str | None = None) -> tuple[Any, Any]:
	"""Return a connected MongoClient and the database configured for the API."""
	load_env_file(env_file)
	uri = os.environ.get("DATABASE_URL", "").strip()
	if not uri:
		raise RuntimeError("DATABASE_URL is not configured in the environment or backend/.env.")

	try:
		from pymongo import MongoClient
	except ImportError as exc:
		raise RuntimeError("Install the script dependencies with: py -m pip install -r backend/scripts/requirements.txt") from exc

	client = MongoClient(uri, serverSelectionTimeoutMS=8000, connectTimeoutMS=8000)
	client.admin.command("ping")
	database_name = os.environ.get("MONGODB_DATABASE", "").strip()
	if database_name:
		database = client[database_name]
	else:
		database = client.get_default_database()
		if database is None:
			database = client["sustainx"]
	return client, database

