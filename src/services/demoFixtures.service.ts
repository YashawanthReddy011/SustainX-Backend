import { getCollection } from "../config/db";

const legacyDemoFixtures = [
	{ collection: "User", id: "demo-admin", identity: { email: "admin@sustainx.local" } },
	{ collection: "User", id: "demo-student", identity: { email: "student@sustainx.local" } },
	{ collection: "User", id: "demo-community", identity: { email: "community@sustainx.local" } },
	{ collection: "Challenge", id: "green-campus-30", identity: { title: "30-Day Green Campus" } },
	{ collection: "Challenge", id: "water-saver", identity: { title: "Water Saver Challenge" } },
	{ collection: "Challenge", id: "plastic-free-week", identity: { title: "Plastic-Free Week" } },
	{ collection: "Challenge", id: "biodiversity-hunt", identity: { title: "Campus Biodiversity Hunt" } },
	{ collection: "Project", id: "campus-tree-revival", identity: { title: "Campus Tree Revival" } },
	{ collection: "Project", id: "zero-waste-campus", identity: { title: "Zero Waste Campus" } },
	{ collection: "Project", id: "every-drop-counts", identity: { title: "Every Drop Counts" } },
	{ collection: "Project", id: "climate-learning-lab", identity: { title: "Climate Learning Lab" } },
	{ collection: "CommunityReport", id: "report-open-drainage", identity: { title: "Open drainage near community road" } },
	{ collection: "CommunityReport", id: "report-plastic-park", identity: { title: "Plastic waste accumulation" } },
	{ collection: "CommunityReport", id: "report-street-light", identity: { title: "Broken street lighting" } },
];

export async function markKnownDemoFixtures() {
	await Promise.all(legacyDemoFixtures.map(async ({ collection: collectionName, id, identity }) => {
		const collection = await getCollection(collectionName);
		await collection.updateOne({ _id: id, isDemo: { $ne: true }, ...identity }, { $set: { isDemo: true } });
	}));
}
