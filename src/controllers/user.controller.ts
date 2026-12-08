import type { Request, Response } from "express";
import { getCollection, toApiDocument } from "../config/db";

export async function getMyProfile(req: Request, res: Response) {
	const user = await (await getCollection("User")).findOne(
		{ _id: req.user!.id },
		{ projection: { name: 1, email: 1, role: 1, avatarUrl: 1, createdAt: 1, impactPoints: 1, isDemo: 1, studentProfile: 1 } },
	);
	return res.json(user ? toApiDocument(user) : null);
}

export async function updateMyProfile(req: Request, res: Response) {
	const fields: Record<string, unknown> = { updatedAt: new Date() };
	if (typeof req.body.name === "string") fields.name = req.body.name.trim();
	if (typeof req.body.avatarUrl === "string") fields.avatarUrl = req.body.avatarUrl.trim();
	const users = await getCollection("User");
	const result = await users.updateOne({ _id: req.user!.id, status: "ACTIVE" }, { $set: fields });
	if (!result.matchedCount) return res.status(404).json({ error: "Your active account could not be found." });
	const user = await users.findOne(
		{ _id: req.user!.id },
		{ projection: { name: 1, email: 1, role: 1, avatarUrl: 1, createdAt: 1, impactPoints: 1, isDemo: 1, studentProfile: 1 } },
	);
	return res.json(user ? toApiDocument(user) : null);
}
