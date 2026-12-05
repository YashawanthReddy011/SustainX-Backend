"""Read-only connectivity, collection, count and integrity check for SustainX."""

from __future__ import annotations

import argparse

from common import connect_database
from validate_data import REQUIRED_COLLECTIONS, validate_database


DISPLAY_COLLECTIONS = [
	("USERS", "User"), ("PROJECTS", "Project"), ("CHALLENGES", "Challenge"),
	("SUBMISSIONS", "Activity"), ("COMMUNITY REPORTS", "CommunityReport"),
	("ECOGUARD SUBMISSIONS", "activitySubmissions"), ("VERIFIED ECOGUARD ACTIVITIES", "environmentalActivities"),
	("CHAT MESSAGES", "Message"), ("POINTS TRANSACTIONS", "PointsTransaction"),
	("BADGES EARNED", "UserBadge"),
]


def main() -> int:
	parser = argparse.ArgumentParser(description="Verify the configured SustainX MongoDB database (read-only).")
	parser.add_argument("--env-file", help="Optional env file (defaults to backend/.env).")
	args = parser.parse_args()
	client = None
	try:
		client, database = connect_database(args.env_file)
		print("DATABASE CONNECTION: SUCCESS")
		print(f"DATABASE: {database.name}")
		collections = set(database.list_collection_names())
		result = validate_database(database)
		for label, collection_name in DISPLAY_COLLECTIONS:
			count = database[collection_name].count_documents({}) if collection_name in collections else 0
			print(f"{label}: {count}")
		missing = sorted(set(REQUIRED_COLLECTIONS) - collections)
		print(f"REQUIRED COLLECTIONS: {'PRESENT' if not missing else 'MISSING ' + ', '.join(missing)}")
		print(f"DATA VALIDATION: {'PASSED' if result['dataPassed'] else 'FAILED'}")
		print(f"RELATIONSHIP VALIDATION: {'PASSED' if result['relationshipPassed'] else 'FAILED'}")
		storage_verified = not missing and result["dataPassed"] and result["relationshipPassed"]
		print(f"DATABASE STORAGE: {'VERIFIED' if storage_verified else 'NOT VERIFIED'}")
		if result["missingFields"]:
			print(f"MISSING REQUIRED FIELDS: {result['missingFields']}")
		if result["invalidTypes"]:
			print(f"INVALID FIELD TYPES: {result['invalidTypes']}")
		if result["invalidValues"]:
			print(f"INVALID ENUM VALUES: {result['invalidValues']}")
		if result["duplicateGroups"]:
			print(f"DUPLICATE GROUPS: {result['duplicateGroups']}")
		if result["invalidReferences"]:
			print(f"INVALID REFERENCES: {len(result['invalidReferences'])}")
		return 0 if storage_verified else 1
	except Exception as exc:
		# Driver errors can include a connection URI; print only the exception type.
		print(f"DATABASE CONNECTION: FAILED ({type(exc).__name__})")
		return 2
	finally:
		if client is not None:
			client.close()


if __name__ == "__main__":
	raise SystemExit(main())
