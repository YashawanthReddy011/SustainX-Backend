import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { getCollection, toApiDocument } from "../config/db";
import { getApiPagination, setApiPaginationTotal } from "../middleware/apiV1";
import { recordAdminAction } from "../services/adminAudit.service";
import { getRewardRules, getUserRewards, type RewardRules } from "../services/reward.service";

export async function myRewards(req: Request, res: Response) {
	const rewards = await getUserRewards(req.user!.id);
	return res.json({ totalPoints: rewards.totalPoints, transactions: rewards.transactions });
}

export async function myBadges(req: Request, res: Response) {
	const rewards = await getUserRewards(req.user!.id);
	return res.json(rewards.badges.filter((badge) => badge.earned));
}

export async function publicBadges(_req: Request, res: Response) {
	const [definitions, counts] = await Promise.all([
		(await getCollection("Badge")).find({ isActive: { $ne: false } }).sort({ pointsRequired: 1 }).toArray(),
		(await getCollection("UserBadge")).aggregate<{ _id: string; count: number }>([
			{ $match: { isDemo: { $ne: true } } },
			{ $group: { _id: "$badgeId", count: { $sum: 1 } } },
		]).toArray(),
	]);
	const countByBadge = new Map(counts.map((item) => [String(item._id), Number(item.count)]));
	return res.json(definitions.map((badge) => ({
		id: String(badge._id), name: String(badge.name ?? "Badge"), description: String(badge.description ?? ""),
		icon: String(badge.icon ?? "award"), pointsRequired: Number(badge.pointsRequired ?? 0),
		earnedCount: countByBadge.get(String(badge._id)) ?? 0,
	})));
}

export async function adminRewardSettings(_req: Request, res: Response) {
	const [rules, badges] = await Promise.all([
		getRewardRules(),
		(await getCollection("Badge")).find().sort({ pointsRequired: 1, name: 1 }).toArray(),
	]);
	return res.json({ rules, badges: badges.map((badge) => ({
		id: String(badge._id), slug: String(badge.slug ?? badge._id), name: String(badge.name ?? ""),
		description: String(badge.description ?? ""), icon: String(badge.icon ?? "award"),
		pointsRequired: Number(badge.pointsRequired ?? 0), isActive: badge.isActive !== false,
	})) });
}

export async function updateAdminRewardSettings(req: Request, res: Response) {
	const rules = req.body.rules as RewardRules;
	const now = new Date();
	await (await getCollection("RewardSettings")).updateOne(
		{ _id: "default" },
		{ $set: { rules, updatedAt: now, updatedBy: req.user!.id }, $setOnInsert: { createdAt: now } },
		{ upsert: true },
	);

	const badgeCollection = await getCollection("Badge");
	const savedSlugs: string[] = [];
	for (const input of req.body.badges as Array<{ slug?: string; name: string; description: string; icon: string; pointsRequired: number; isActive: boolean }>) {
		const slug = (input.slug || input.name).toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
		if (!slug) continue;
		savedSlugs.push(slug);
		await badgeCollection.updateOne(
			{ slug },
			{ $set: {
				name: input.name.trim(), description: input.description.trim(), icon: input.icon.trim(),
				pointsRequired: input.pointsRequired, criteria: { type: "POINTS", pointsRequired: input.pointsRequired },
				isActive: input.isActive, updatedAt: now, updatedBy: req.user!.id,
			}, $setOnInsert: { _id: randomUUID(), slug, createdAt: now } },
			{ upsert: true },
		);
	}
	if (savedSlugs.length) await badgeCollection.updateMany({ slug: { $nin: savedSlugs } }, { $set: { isActive: false, updatedAt: now, updatedBy: req.user!.id } });
	await recordAdminAction(req.user!.id, "REWARD_SETTINGS_UPDATED", "REWARD_SETTINGS", "default", "Updated verified-impact reward rules and badge criteria.");
	return res.json({ rules: await getRewardRules(), badges: (await badgeCollection.find().sort({ pointsRequired: 1 }).toArray()).map(toApiDocument) });
}

export async function adminPointsTransactions(req: Request, res: Response) {
	const filter: Record<string, unknown> = {};
	if (typeof req.query.userId === "string" && req.query.userId.trim()) filter.userId = req.query.userId.trim();
	const collection = await getCollection("PointsTransaction");
	const pagination = getApiPagination(req);
	const query = collection.find(filter).sort({ createdAt: -1 });
	if (pagination.enabled) query.skip(pagination.skip).limit(pagination.limit);
	const rows = await query.toArray();
	if (pagination.enabled) setApiPaginationTotal(req, res, await collection.countDocuments(filter));
	return res.json(rows.map(toApiDocument));
}
