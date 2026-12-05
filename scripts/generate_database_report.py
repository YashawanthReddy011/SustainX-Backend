"""Generate a Markdown report from the currently stored SustainX database records."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
from pathlib import Path

from common import BACKEND_DIR, connect_database
from validate_data import REQUIRED_COLLECTIONS, validate_database


REPORT_COUNTS = [
	("Users", "User"), ("SDGs", "Sdg"), ("Projects", "Project"), ("Project memberships", "ProjectMembership"),
	("Challenges", "Challenge"), ("Challenge participation", "ChallengeParticipation"),
	("Activities", "Activity"), ("Community reports", "CommunityReport"),
	("EcoGuard submissions", "activitySubmissions"), ("Verified EcoGuard activities", "environmentalActivities"),
	("Conversations", "Conversation"), ("Chat messages", "Message"), ("Notifications", "Notification"),
	("Points transactions", "PointsTransaction"), ("Badge definitions", "Badge"), ("Badges earned", "UserBadge"),
	("Admin audit records", "AdminAuditLog"),
]


def main() -> int:
	parser = argparse.ArgumentParser(description="Write an integrity report using actual SustainX database contents.")
	parser.add_argument("--env-file", help="Optional env file (defaults to backend/.env).")
	parser.add_argument("--output", default=str(BACKEND_DIR / "database-verification-report.md"), help="Report path (default: backend/database-verification-report.md).")
	args = parser.parse_args()
	client = None
	try:
		client, database = connect_database(args.env_file)
		collections = set(database.list_collection_names())
		validation = validate_database(database)
		lines = [
			"# SustainX database verification report", "",
			f"Generated: {datetime.now(timezone.utc).isoformat(timespec='seconds')}",
			f"Database: `{database.name}`", "", "## Stored record counts", "",
			"| Entity | Actual records |", "|---|---:|",
		]
		for label, collection in REPORT_COUNTS:
			count = database[collection].count_documents({}) if collection in collections else 0
			lines.append(f"| {label} | {count} |")

		lines.extend(["", "## Validation", "", f"- Required collections: {'passed' if not validation['missingCollections'] else 'failed'}"])
		lines.append(f"- Data validation: {'passed' if validation['dataPassed'] else 'failed'}")
		lines.append(f"- Relationship validation: {'passed' if validation['relationshipPassed'] else 'failed'}")
		lines.append(f"- Database storage: {'verified' if not validation['missingCollections'] and validation['dataPassed'] and validation['relationshipPassed'] else 'not verified'}")
		for key, title in [("missingCollections", "Missing collections"), ("missingFields", "Missing required fields"), ("invalidTypes", "Invalid field types"), ("invalidValues", "Invalid enum values"), ("duplicateGroups", "Duplicate records")]:
			if validation[key]:
				lines.extend(["", f"### {title}", "", "```text", str(validation[key]), "```"])
		if validation["invalidReferences"]:
			lines.extend(["", "### Invalid references", "", "| Collection | Record ID | Field | Expected target |", "|---|---|---|---|"])
			for collection, record_id, field, target in validation["invalidReferences"]:
				lines.append(f"| {collection} | `{record_id}` | `{field}` | {target} |")
		lines.extend(["", "This report reads database records and does not insert sample or synthetic records.", ""])
		output_path = Path(args.output).expanduser().resolve()
		output_path.parent.mkdir(parents=True, exist_ok=True)
		output_path.write_text("\n".join(lines), encoding="utf-8")
		print(f"Report written to {output_path}")
		return 0 if not validation["missingCollections"] and validation["dataPassed"] and validation["relationshipPassed"] else 1
	except Exception as exc:
		# Driver errors can include a connection URI; print only the exception type.
		print(f"Unable to generate database report ({type(exc).__name__}).")
		return 2
	finally:
		if client is not None:
			client.close()


if __name__ == "__main__":
	raise SystemExit(main())
