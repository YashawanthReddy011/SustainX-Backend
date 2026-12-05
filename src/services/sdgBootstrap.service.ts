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
			color: sdg.color,
			number: sdg.id,
			category: sdg.category,
			targetCount: sdg.targetCount,
			isActive: true,
			createdAt: now,
		} },
		{ upsert: true },
	)));
}
