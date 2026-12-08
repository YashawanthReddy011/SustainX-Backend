import { randomUUID } from "node:crypto";
import type { ClientSession } from "mongodb";
import { getCollection } from "../config/db";

export type RewardRules = {
	activityVerification: { pointsPerUnit: number; minimum: number; maximum: number };
	ecoGuardVerification: number;
	challengeCompletion: number;
	projectParticipation: number;
	communityReportResolved: number;
	sdgLearningCompletion: number;
};

export const DEFAULT_REWARD_RULES: RewardRules = {
	activityVerification: { pointsPerUnit: 10, minimum: 10, maximum: 10000 },
	ecoGuardVerification: 25,
	challengeCompletion: 50,
	projectParticipation: 10,
	communityReportResolved: 15,
	sdgLearningCompletion: 10,
};

const DEFAULT_BADGES = [
	{ slug: "sdg-explorer", name: "SDG Explorer", description: "Earned 50 verified impact points.", pointsRequired: 50, icon: "compass" },
	{ slug: "green-starter", name: "Green Starter", description: "Earned 100 verified impact points.", pointsRequired: 100, icon: "leaf" },
	{ slug: "eco-warrior", name: "Eco Warrior", description: "Earned 250 verified impact points.", pointsRequired: 250, icon: "shield" },
	{ slug: "tree-planter", name: "Tree Planter", description: "Earned 500 verified impact points.", pointsRequired: 500, icon: "tree" },
	{ slug: "water-saver", name: "Water Saver", description: "Earned 750 verified impact points.", pointsRequired: 750, icon: "droplet" },
	{ slug: "waste-reducer", name: "Waste Reducer", description: "Earned 1000 verified impact points.", pointsRequired: 1000, icon: "recycle" },
	{ slug: "community-hero", name: "Community Hero", description: "Earned 1500 verified impact points.", pointsRequired: 1500, icon: "users" },
	{ slug: "sustainability-champion", name: "Sustainability Champion", description: "Earned 2500 verified impact points.", pointsRequired: 2500, icon: "award" },
];

export async function ensureRewardIndexes() {
	const transactions = await getCollection("PointsTransaction");
	const userBadges = await getCollection("UserBadge");
	const badges = await getCollection("Badge");
	const settings = await getCollection("RewardSettings");
	await Promise.all([
		transactions.createIndex({ userId: 1, sourceType: 1, sourceId: 1 }, { unique: true, name: "points_source_unique" }),
		transactions.createIndex({ userId: 1, createdAt: -1 }, { name: "points_user_timeline" }),
		userBadges.createIndex({ userId: 1, badgeId: 1 }, { unique: true, name: "user_badge_unique" }),
		userBadges.createIndex({ userId: 1, awardedAt: -1 }, { name: "user_badge_timeline" }),
		badges.createIndex({ slug: 1 }, { unique: true, name: "badge_slug_unique" }),
		settings.createIndex({ updatedAt: -1 }, { name: "reward_settings_updated" }),
	]);
	await settings.updateOne(
		{ _id: "default" },
		{ $setOnInsert: { rules: DEFAULT_REWARD_RULES, updatedAt: new Date() } },
		{ upsert: true },
	);
	for (const badge of DEFAULT_BADGES) {
		await badges.updateOne(
			{ slug: badge.slug },
			{ $setOnInsert: { _id: badge.slug, ...badge, criteria: { type: "POINTS", pointsRequired: badge.pointsRequired }, isActive: true, createdAt: new Date() } },
			{ upsert: true },
		);
	}
}

export async function getRewardRules(session?: ClientSession): Promise<RewardRules> {
	const row = await (await getCollection("RewardSettings")).findOne({ _id: "default" }, { session });
	const stored = row?.rules as Partial<RewardRules> | undefined;
	return {
		...DEFAULT_REWARD_RULES,
		...(stored ?? {}),
		activityVerification: { ...DEFAULT_REWARD_RULES.activityVerification, ...(stored?.activityVerification ?? {}) },
	};
}

export function activityRewardPoints(quantity: number, rules: RewardRules) {
	return Math.min(rules.activityVerification.maximum, Math.max(rules.activityVerification.minimum, Math.round(quantity * rules.activityVerification.pointsPerUnit)));
}

export async function awardPointsInTransaction(input: {
	userId: string;
	points: number;
	reason: string;
	sourceType: string;
	sourceId: string;
	session: ClientSession;
	isDemo?: boolean;
}) {
	const points = Math.floor(input.points);
	if (!Number.isSafeInteger(points) || points <= 0) return { awarded: false, points: 0, totalPoints: 0 };
	const transactions = await getCollection("PointsTransaction");
	const existing = await transactions.findOne(
		{ userId: input.userId, sourceType: input.sourceType, sourceId: input.sourceId },
		{ session: input.session, projection: { points: 1 } },
	);
	if (existing) return { awarded: false, points: Number(existing.points ?? 0), totalPoints: null as number | null };

	const now = new Date();
	await transactions.insertOne({
		_id: randomUUID(), userId: input.userId, points, reason: input.reason.slice(0, 240),
		sourceType: input.sourceType, sourceId: input.sourceId, ...(input.isDemo ? { isDemo: true } : {}), createdAt: now,
	}, { session: input.session });
	const users = await getCollection("User");
	const update = await users.updateOne({ _id: input.userId }, { $inc: { impactPoints: points }, $set: { updatedAt: now } }, { session: input.session });
	if (!update.matchedCount) throw new Error("Points recipient was not found.");
	const user = await users.findOne({ _id: input.userId }, { session: input.session, projection: { impactPoints: 1 } });
	const totalPoints = Number(user?.impactPoints ?? 0);
	await awardThresholdBadges(input.userId, totalPoints, input.session, now, input.isDemo === true);
	return { awarded: true, points, totalPoints };
}

async function awardThresholdBadges(userId: string, totalPoints: number, session: ClientSession, now: Date, isDemo = false) {
	const definitions = await (await getCollection("Badge")).find({ isActive: { $ne: false }, pointsRequired: { $lte: totalPoints } }, { session }).toArray();
	const userBadges = await getCollection("UserBadge");
	for (const badge of definitions) {
		await userBadges.updateOne(
			{ userId, badgeId: String(badge._id) },
			{ $setOnInsert: { _id: randomUUID(), userId, badgeId: String(badge._id), ...(isDemo ? { isDemo: true } : {}), awardedAt: now, pointsAtAward: totalPoints, criteriaSnapshot: badge.criteria ?? { type: "POINTS", pointsRequired: badge.pointsRequired } } },
			{ upsert: true, session },
		);
	}
}

export async function getUserRewards(userId: string) {
	const [transactions, earned, definitions, user] = await Promise.all([
		(await getCollection("PointsTransaction")).find({ userId }).sort({ createdAt: -1 }).limit(20).toArray(),
		(await getCollection("UserBadge")).find({ userId }).sort({ awardedAt: -1 }).toArray(),
		(await getCollection("Badge")).find({ isActive: { $ne: false } }).sort({ pointsRequired: 1 }).toArray(),
		(await getCollection("User")).findOne({ _id: userId }, { projection: { impactPoints: 1 } }),
	]);
	const earnedById = new Map(earned.map((item) => [String(item.badgeId), item]));
	return {
		totalPoints: Number(user?.impactPoints ?? 0),
		transactions: transactions.map((item) => ({ id: String(item._id), points: Number(item.points ?? 0), reason: String(item.reason ?? ""), sourceType: String(item.sourceType ?? ""), sourceId: String(item.sourceId ?? ""), createdAt: item.createdAt })),
		badges: definitions.map((badge) => {
			const achievement = earnedById.get(String(badge._id));
			return { id: String(badge._id), name: String(badge.name ?? "Badge"), description: String(badge.description ?? ""), icon: String(badge.icon ?? "award"), pointsRequired: Number(badge.pointsRequired ?? 0), earned: Boolean(achievement), awardedAt: achievement?.awardedAt ?? null };
		}),
	};
}
