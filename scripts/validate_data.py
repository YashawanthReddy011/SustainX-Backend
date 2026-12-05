"""Validate stored SustainX document shapes, role/status values, uniqueness and references."""

from __future__ import annotations

import argparse
from datetime import datetime
from typing import Any

from common import connect_database


REQUIRED_COLLECTIONS = [
	"User", "Sdg", "Project", "ProjectMembership", "ProjectMilestone", "ProjectEvidence",
	"Challenge", "ChallengeParticipation", "Activity", "CommunityReport", "activitySubmissions",
	"environmentalActivities", "Conversation", "ConversationMember", "Message", "Notification",
	"PointsTransaction", "Badge", "UserBadge", "AdminAuditLog",
]

SCHEMAS: dict[str, dict[str, type | tuple[type, ...]]] = {
	"User": {"name": str, "email": str, "role": str, "passwordHash": str, "createdAt": datetime},
	"Sdg": {"name": str, "description": str},
	"Project": {"title": str, "description": str, "ownerId": str, "status": str, "sdgNumbers": list, "createdAt": datetime},
	"ProjectMembership": {"projectId": str, "userId": str, "status": str},
	"ProjectMilestone": {"projectId": str, "title": str, "status": str},
	"ProjectEvidence": {"projectId": str, "submittedBy": str, "description": str, "status": str},
	"Challenge": {"title": str, "description": str, "status": str},
	"ChallengeParticipation": {"challengeId": str, "userId": str, "status": str},
	"Activity": {"title": str, "description": str, "userId": str, "status": str, "quantity": (int, float), "sdgId": int},
	"CommunityReport": {"title": str, "description": str, "createdBy": str, "status": str, "location": str},
	"activitySubmissions": {"userId": str, "type": str, "title": str, "status": str, "quantity": (int, float), "evidenceUrls": list},
	"environmentalActivities": {"userId": str, "type": str, "title": str, "quantity": (int, float), "verifiedAt": datetime},
	"Conversation": {"type": str, "createdAt": datetime},
	"ConversationMember": {"conversationId": str, "userId": str},
	"Message": {"conversationId": str, "userId": str, "content": str, "createdAt": datetime},
	"Notification": {"userId": str, "title": str, "createdAt": datetime},
	"PointsTransaction": {"userId": str, "points": int, "reason": str, "sourceType": str, "sourceId": str, "createdAt": datetime},
	"Badge": {"name": str, "description": str, "criteria": dict, "pointsRequired": int},
	"UserBadge": {"userId": str, "badgeId": str, "awardedAt": datetime},
	"AdminAuditLog": {"actorId": str, "action": str, "targetType": str, "targetId": str, "createdAt": datetime},
}

ENUMS: dict[tuple[str, str], set[str]] = {
	("User", "role"): {"STUDENT", "COMMUNITY", "ADMIN"},
	("Project", "status"): {"DRAFT", "PENDING", "PUBLISHED", "REJECTED", "ACTIVE", "COMPLETED", "ARCHIVED"},
	("ProjectMembership", "status"): {"PENDING", "APPROVED", "REJECTED", "REMOVED", "INVITED"},
	("ProjectMilestone", "status"): {"PENDING", "IN_PROGRESS", "COMPLETED"},
	("ProjectEvidence", "status"): {"PENDING", "REVIEWING", "APPROVED", "REJECTED"},
	("Challenge", "status"): {"DRAFT", "ACTIVE", "ARCHIVED", "COMPLETED"},
	("ChallengeParticipation", "status"): {"JOINED", "IN_PROGRESS", "COMPLETED", "WITHDRAWN"},
	("Activity", "status"): {"PENDING", "VERIFIED", "REJECTED", "NEEDS_INFO"},
	("CommunityReport", "status"): {"SUBMITTED", "REPORTED", "UNDER_REVIEW", "INVESTIGATING", "IN_PROGRESS", "RESOLVED", "REJECTED"},
	("activitySubmissions", "status"): {"PENDING", "VERIFIED", "REJECTED"},
	("environmentalActivities", "type"): {"TREE_PLANTATION", "TREE_SURVIVAL", "WATER_CONSERVATION", "RENEWABLE_ENERGY", "WASTE_REDUCTION", "CLIMATE_ACTION", "MARINE_PROTECTION", "BIODIVERSITY"},
}

UNIQUE_FIELDS = {
	"User": [("email",)], "Project": [("slug",)], "Challenge": [("slug",)],
	"activitySubmissions": [("userId", "idempotencyKey"), ("userId", "dedupeFingerprint")],
	"PointsTransaction": [("userId", "sourceType", "sourceId")], "UserBadge": [("userId", "badgeId")],
	"ChallengeParticipation": [("challengeId", "userId")], "ProjectMembership": [("projectId", "userId")],
}


def valid_type(value: Any, expected: type | tuple[type, ...]) -> bool:
	if expected in (int, (int, float)) and isinstance(value, bool):
		return False
	return isinstance(value, expected)


def validate_database(database: Any) -> dict[str, Any]:
	collections = set(database.list_collection_names())
	missing_collections = sorted(set(REQUIRED_COLLECTIONS) - collections)
	missing_fields: dict[str, int] = {}
	invalid_types: dict[str, int] = {}
	invalid_values: dict[str, int] = {}
	document_counts: dict[str, int] = {}
	duplicate_groups: dict[str, int] = {}
	ids: dict[str, set[str]] = {}
	foreign_keys: list[tuple[str, str, str, str]] = []

	for collection_name in sorted(collections.intersection(SCHEMAS)):
		collection = database[collection_name]
		document_counts[collection_name] = collection.count_documents({})
		ids[collection_name] = {str(item["_id"]) for item in collection.find({}, {"_id": 1})}
		for document in collection.find({}):
			for field, expected in SCHEMAS[collection_name].items():
				if field not in document or document[field] is None:
					key = f"{collection_name}.{field}"
					missing_fields[key] = missing_fields.get(key, 0) + 1
				elif not valid_type(document[field], expected):
					key = f"{collection_name}.{field}"
					invalid_types[key] = invalid_types.get(key, 0) + 1
			for (enum_collection, field), allowed in ENUMS.items():
				if enum_collection == collection_name and field in document and str(document[field]) not in allowed:
					key = f"{collection_name}.{field}"
					invalid_values[key] = invalid_values.get(key, 0) + 1

		for fields in UNIQUE_FIELDS.get(collection_name, []):
			match = {field: {"$exists": True, "$ne": None} for field in fields}
			group_id: Any = f"${fields[0]}" if len(fields) == 1 else {field: f"${field}" for field in fields}
			pipeline = [
				{"$match": match},
				{"$group": {"_id": group_id, "count": {"$sum": 1}}},
				{"$match": {"count": {"$gt": 1}}},
				{"$count": "duplicates"},
			]
			duplicates = list(collection.aggregate(pipeline))
			if duplicates:
				duplicate_groups[f"{collection_name}.{','.join(fields)}"] = int(duplicates[0]["duplicates"])

	# Reference types follow the backend's string IDs. The verifier stringifies Mongo ObjectIds too.
	for collection, field, target, target_field in [
		("Project", "ownerId", "User", "_id"),
		("ProjectMembership", "projectId", "Project", "_id"), ("ProjectMembership", "userId", "User", "_id"),
		("ProjectMilestone", "projectId", "Project", "_id"), ("ProjectEvidence", "projectId", "Project", "_id"),
		("ProjectEvidence", "submittedBy", "User", "_id"),
		("ChallengeParticipation", "challengeId", "Challenge", "_id"), ("ChallengeParticipation", "userId", "User", "_id"),
		("Activity", "userId", "User", "_id"), ("Activity", "challengeId", "Challenge", "_id"),
		("Activity", "projectId", "Project", "_id"),
		("CommunityReport", "createdBy", "User", "_id"),
		("activitySubmissions", "userId", "User", "_id"),
		("environmentalActivities", "userId", "User", "_id"),
		("ConversationMember", "conversationId", "Conversation", "_id"), ("ConversationMember", "userId", "User", "_id"),
		("Message", "conversationId", "Conversation", "_id"), ("Message", "userId", "User", "_id"),
		("Notification", "userId", "User", "_id"),
		("PointsTransaction", "userId", "User", "_id"), ("UserBadge", "userId", "User", "_id"),
		("UserBadge", "badgeId", "Badge", "_id"), ("AdminAuditLog", "actorId", "User", "_id"),
	]:
		if collection not in collections or target not in collections:
			continue
		known = ids.get(target)
		if known is None:
			known = {str(item[target_field]) for item in database[target].find({}, {target_field: 1}) if target_field in item}
			ids[target] = known
		for document in database[collection].find({field: {"$exists": True, "$ne": None}}, {field: 1}):
			value = document.get(field)
			if isinstance(value, list):
				values = value
			else:
				values = [value]
			for reference in values:
				if str(reference) not in known:
					foreign_keys.append((collection, str(document.get("_id", "")), field, target))

	return {
		"missingCollections": missing_collections,
		"documentCounts": document_counts,
		"missingFields": missing_fields,
		"invalidTypes": invalid_types,
		"invalidValues": invalid_values,
		"duplicateGroups": duplicate_groups,
		"invalidReferences": foreign_keys,
		"relationshipPassed": len(foreign_keys) == 0,
		"dataPassed": not (missing_fields or invalid_types or invalid_values or duplicate_groups or missing_collections),
	}


def main() -> int:
	parser = argparse.ArgumentParser(description="Validate SustainX MongoDB records without creating or changing records.")
	parser.add_argument("--env-file", help="Optional env file (defaults to backend/.env).")
	args = parser.parse_args()
	client = None
	try:
		client, database = connect_database(args.env_file)
		result = validate_database(database)
		print(f"DATABASE: {database.name}")
		print(f"DATA VALIDATION: {'PASSED' if result['dataPassed'] else 'FAILED'}")
		print(f"RELATIONSHIP VALIDATION: {'PASSED' if result['relationshipPassed'] else 'FAILED'}")
		for key in ("missingCollections", "missingFields", "invalidTypes", "invalidValues", "duplicateGroups"):
			if result[key]:
				print(f"{key}: {result[key]}")
		if result["invalidReferences"]:
			print(f"INVALID REFERENCES: {len(result['invalidReferences'])}")
			for collection, record_id, field, target in result["invalidReferences"][:50]:
				print(f"  {collection}/{record_id}: {field} does not reference {target}")
		return 0 if result["dataPassed"] and result["relationshipPassed"] else 1
	except Exception as exc:
		# Driver errors can include a connection URI; print only the exception type.
		print(f"DATABASE CONNECTION: FAILED ({type(exc).__name__})")
		return 2
	finally:
		if client is not None:
			client.close()


if __name__ == "__main__":
	raise SystemExit(main())
