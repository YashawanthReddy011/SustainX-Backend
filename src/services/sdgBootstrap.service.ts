import { getCollection } from "../config/db";
import { sdgs } from "../data/sdgs";

/** Insert missing official goal records without overwriting administrator edits. */
export async function ensureOfficialSdgs() {
	const collection = await getCollection("Sdg");
	const now = new Date();
	await Promise.all(sdgs.map((sdg) => collection.updateOne(
		{ _id: sdg.id },
		{ $setOnInsert: {
			name: sdg.title,
			shortName: sdg.code,
			description: sdg.shortDescription,
			longDescription: sdg.shortDescription,
			color: sdg.color,
			number: sdg.id,
			category: sdg.category,
			targetCount: sdg.targetCount,
			actions: [],
			status: "PUBLISHED",
			isActive: true,
			publishedAt: now,
			createdAt: now,
			updatedAt: now,
		} },
		{ upsert: true },
	)));
	// Existing deployments already have the 17 official documents. Treat those
	// legacy records as published once, without replacing any saved content.
	await collection.updateMany(
		{ status: { $exists: false } },
		{ $set: { status: "PUBLISHED", publishedAt: now, updatedAt: now } },
	);
}
