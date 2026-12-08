import type { Request, Response } from "express";
import { getCollection, toApiDocument } from "../config/db";
import { getApiPagination, setApiPaginationTotal } from "../middleware/apiV1";
import { recordAdminAction } from "../services/adminAudit.service";
import { activeChallengeFilter, publishedProjectFilter } from "../services/impactMetrics.service";
import { sdgs as officialSdgs } from "../data/sdgs";

type SdgTranslationContent = {
	title: string;
	shortDescription: string;
	overview: string;
	problems: string[];
	examples: string[];
	causes: string[];
	affectedGroups: string[];
	consequences: string[];
	whyItMatters: string;
	solutions: string[];
	projectIdeas: string[];
	targets: string[];
	references: string[];
};

type SdgContent = SdgTranslationContent & {
	bannerImageUrl: string;
	language: "en";
	kannadaContent?: SdgTranslationContent;
};

const categoryByGoal: Record<number, string> = {
	1: "People", 2: "People", 3: "People", 4: "People", 5: "People",
	6: "Planet", 7: "Prosperity", 8: "Prosperity", 9: "Prosperity", 10: "Prosperity", 11: "Prosperity",
	12: "Planet", 13: "Planet", 14: "Planet", 15: "Planet", 16: "Peace", 17: "Partnership",
};

const asStringArray = (value: unknown): string[] => Array.isArray(value)
	? value.filter((item): item is string => typeof item === "string")
	: [];

function localizedContent(value: Record<string, any>): SdgTranslationContent {
	return {
		title: String(value.title ?? ""),
		shortDescription: String(value.shortDescription ?? ""),
		overview: String(value.overview ?? ""),
		problems: asStringArray(value.problems),
		examples: asStringArray(value.examples),
		causes: asStringArray(value.causes),
		affectedGroups: asStringArray(value.affectedGroups),
		consequences: asStringArray(value.consequences),
		whyItMatters: String(value.whyItMatters ?? ""),
		solutions: asStringArray(value.solutions),
		projectIdeas: asStringArray(value.projectIdeas),
		targets: asStringArray(value.targets),
		references: asStringArray(value.references),
	};
}

function publicContent(document: Record<string, any>): SdgContent {
	const solutions = asStringArray(document.solutions ?? document.actions);
	const translation = document.translations?.kn && typeof document.translations.kn === "object"
		? localizedContent(document.translations.kn)
		: undefined;
	return {
		title: String(document.name ?? `Sustainable Development Goal ${document._id}`),
		shortDescription: String(document.description ?? ""),
		bannerImageUrl: String(document.bannerImageUrl ?? ""),
		overview: String(document.longDescription ?? document.description ?? ""),
		problems: asStringArray(document.problems),
		examples: asStringArray(document.examples),
		causes: asStringArray(document.causes),
		affectedGroups: asStringArray(document.affectedGroups),
		consequences: asStringArray(document.consequences),
		whyItMatters: String(document.whyItMatters ?? ""),
		solutions,
		projectIdeas: asStringArray(document.projectIdeas),
		targets: asStringArray(document.targets),
		references: asStringArray(document.references),
		language: "en",
		...(translation ? { kannadaContent: translation } : {}),
	};
}

function normalizeDraft(value: Record<string, any>, fallback: SdgContent): SdgContent {
	const kannadaContent = value.kannadaContent && typeof value.kannadaContent === "object"
		? localizedContent({ ...(fallback.kannadaContent ?? localizedContent({})), ...value.kannadaContent })
		: fallback.kannadaContent;
	return {
		title: String(value.title ?? fallback.title),
		shortDescription: String(value.shortDescription ?? fallback.shortDescription),
		bannerImageUrl: String(value.bannerImageUrl ?? fallback.bannerImageUrl),
		overview: String(value.overview ?? value.description ?? fallback.overview),
		problems: asStringArray(value.problems ?? fallback.problems),
		examples: asStringArray(value.examples ?? fallback.examples),
		causes: asStringArray(value.causes ?? fallback.causes),
		affectedGroups: asStringArray(value.affectedGroups ?? fallback.affectedGroups),
		consequences: asStringArray(value.consequences ?? fallback.consequences),
		whyItMatters: String(value.whyItMatters ?? fallback.whyItMatters),
		solutions: asStringArray(value.solutions ?? value.actions ?? fallback.solutions),
		projectIdeas: asStringArray(value.projectIdeas ?? fallback.projectIdeas),
		targets: asStringArray(value.targets ?? fallback.targets),
		references: asStringArray(value.references ?? fallback.references),
		language: "en",
		...(kannadaContent ? { kannadaContent } : {}),
	};
}

function sdgToApi(document: Record<string, any>, admin = false) {
	const id = Number(document._id);
	const published = publicContent(document);
	const draft = document.draftContent && typeof document.draftContent === "object"
		? normalizeDraft(document.draftContent, published)
		: undefined;
	const content = admin && draft ? draft : published;
	const hasPublishedContent = Boolean(document.publishedAt) || document.status === "PUBLISHED";
	return {
		id,
		code: document.shortName ?? `SDG ${id}`,
		...content,
		description: content.overview,
		actions: content.solutions,
		color: document.color,
		icon: document.icon,
		category: document.category ?? categoryByGoal[id],
		targetCount: Number.isInteger(document.targetCount) ? document.targetCount : undefined,
		status: admin ? document.status ?? "PUBLISHED" : "PUBLISHED",
		isActive: admin ? document.isActive !== false : true,
		hasPublishedContent,
		createdAt: document.createdAt,
		updatedAt: document.updatedAt ?? document.createdAt ?? document.publishedAt,
		publishedAt: document.publishedAt,
		submittedAt: document.submittedAt,
		reviewedAt: document.reviewedAt,
		reviewNote: admin ? document.reviewNote : undefined,
		...(admin ? { draftContent: draft, publishedContent: hasPublishedContent ? published : undefined } : {}),
	};
}

function publicSdgFilter() {
	return {
		isActive: { $ne: false },
		status: { $ne: "ARCHIVED" },
		$or: [{ publishedAt: { $ne: null } }, { status: "PUBLISHED" }],
	};
}

function isPubliclyVisible(document: Record<string, any>) {
	return document.isActive !== false && document.status !== "ARCHIVED" && (Boolean(document.publishedAt) || document.status === "PUBLISHED");
}

function contentToDocument(content: SdgContent) {
	const { kannadaContent, ...english } = content;
	return {
		name: english.title,
		description: english.shortDescription,
		longDescription: english.overview,
		bannerImageUrl: english.bannerImageUrl,
		problems: english.problems,
		examples: english.examples,
		causes: english.causes,
		affectedGroups: english.affectedGroups,
		consequences: english.consequences,
		whyItMatters: english.whyItMatters,
		solutions: english.solutions,
		actions: english.solutions,
		projectIdeas: english.projectIdeas,
		targets: english.targets,
		references: english.references,
		language: "en",
		...(kannadaContent ? { translations: { kn: kannadaContent } } : {}),
	};
}

function emitPublishedSdg(req: Request, id: number, updatedAt: Date) {
	const event = { id, updatedAt: updatedAt.toISOString() };
	const io = req.app.get("io");
	if (!io) return;
	io.emit("sdg:published", event);
	const publicNamespace = req.app.get("sdgPublicNamespace") ?? io.of("/public");
	publicNamespace.emit("sdg:published", event);
}

function readGoalNumber(value: unknown) {
	const id = Number(value);
	return Number.isInteger(id) && id >= 1 && id <= 17 ? id : null;
}

export async function listSdgs(req: Request, res: Response) {
	res.set("Cache-Control", "no-store, max-age=0");
	const conditions: Record<string, unknown>[] = [publicSdgFilter()];
	if (typeof req.query.category === "string" && req.query.category !== "All") {
		const categoryIds: Record<string, number[]> = {
			People: [1, 2, 3, 4, 5], Prosperity: [7, 8, 9, 10, 11], Planet: [6, 12, 13, 14, 15], Peace: [16], Partnership: [17],
		};
		const ids = categoryIds[req.query.category];
		if (!ids) return res.status(400).json({ error: "category is not a supported SDG category." });
		conditions.push({ _id: { $in: ids } });
	}
	const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
	if (search.length > 100) return res.status(400).json({ error: "search must be 100 characters or fewer." });
	if (search) {
		const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const numericId = Number(search);
		conditions.push({ $or: /^\d+$/.test(search) && Number.isInteger(numericId) && numericId >= 1 && numericId <= 17
			? [{ _id: numericId }]
			: [{ name: { $regex: escaped, $options: "i" } }, { description: { $regex: escaped, $options: "i" } }, { category: { $regex: escaped, $options: "i" } }] });
	}
	const collection = await getCollection("Sdg");
	const filter = { $and: conditions };
	const pagination = getApiPagination(req);
	const query = collection.find(filter).sort({ _id: 1 });
	if (pagination.enabled) query.skip(pagination.skip).limit(pagination.limit);
	const documents = await query.toArray();
	if (pagination.enabled) setApiPaginationTotal(req, res, await collection.countDocuments(filter));
	return res.json(documents.map((document) => sdgToApi(document)));
}

export async function getSdgStats(_req: Request, res: Response) {
	res.set("Cache-Control", "no-store, max-age=0");
	const documents = await (await getCollection("Sdg")).find(publicSdgFilter(), { projection: { _id: 1, category: 1, targetCount: 1 } }).toArray();
	const categories = new Set(documents.map((document) => document.category ?? categoryByGoal[Number(document._id)]).filter(Boolean));
	const totalTargets = documents.reduce((sum, document) => sum + (Number.isInteger(document.targetCount) ? document.targetCount : 0), 0);
	return res.json({ totalGoals: documents.length, totalPillars: categories.size, totalTargets });
}

export async function listAdminSdgs(_req: Request, res: Response) {
	const documents = await (await getCollection("Sdg")).find().sort({ _id: 1 }).toArray();
	const lastUpdated = documents.reduce<Date | null>((latest, document) => {
		const value = document.updatedAt ?? document.createdAt ?? document.publishedAt;
		const date = value ? new Date(value) : null;
		return date && !Number.isNaN(date.getTime()) && (!latest || date.getTime() > latest.getTime()) ? date : latest;
	}, null);
	const publiclyAvailable = documents.filter((document) => isPubliclyVisible(document));
	const stats = {
		total: documents.length,
		published: publiclyAvailable.length,
		drafts: documents.filter((document) => document.status === "DRAFT").length,
		pendingReview: documents.filter((document) => document.status === "PENDING").length,
		lastUpdated: lastUpdated?.toISOString() ?? null,
	};
	const existing = new Set(documents.map((document) => Number(document._id)));
	const availableGoals = officialSdgs.filter((sdg) => !existing.has(sdg.id)).map((sdg) => ({
		id: sdg.id, code: sdg.code, title: sdg.title, shortDescription: sdg.shortDescription, color: sdg.color, category: sdg.category, targetCount: sdg.targetCount,
	}));
	return res.json({ sdgs: documents.map((document) => sdgToApi(document, true)), stats, availableGoals });
}

export async function getSdg(req: Request, res: Response) {
	res.set("Cache-Control", "no-store, max-age=0");
	const id = readGoalNumber(req.params.id);
	if (!id) return res.status(400).json({ error: "SDG id must be an integer between 1 and 17." });
	const sdg = await (await getCollection("Sdg")).findOne({ _id: id });
	if (!sdg || !isPubliclyVisible(sdg)) return res.status(404).json({ error: "SDG not found" });
	const relatedChallengeFilter: Record<string, unknown> = { ...activeChallengeFilter() };
	const relatedProjectFilter: Record<string, unknown> = { ...publishedProjectFilter() };
	if (process.env.NODE_ENV !== "production") {
		delete relatedChallengeFilter.isDemo;
		delete relatedProjectFilter.isDemo;
	}

	const [challenges, projects, activities, ecoActivities, allActivities, ecoSubmissions, ecoVerifiedCount] = await Promise.all([
		(await getCollection("Challenge")).find({ ...relatedChallengeFilter, $or: [{ sdgId: id }, { sdgNumbers: id }] }).sort({ createdAt: -1 }).limit(6).toArray(),
		(await getCollection("Project")).find({ ...relatedProjectFilter, $or: [{ sdgId: id }, { sdgNumbers: id }] }).sort({ createdAt: -1 }).limit(6).toArray(),
		(await getCollection("Activity")).find({ sdgId: id, status: "VERIFIED", isDemo: { $ne: true } }).sort({ reviewedAt: -1, createdAt: -1 }).limit(6).toArray(),
		(await getCollection("environmentalActivities")).find({ sdgNumbers: id, isDemo: { $ne: true } }).sort({ verifiedAt: -1 }).limit(6).toArray(),
		(await getCollection("Activity")).find({ sdgId: id, isDemo: { $ne: true } }).toArray(),
		(await getCollection("activitySubmissions")).countDocuments({ sdgNumbers: id, isDemo: { $ne: true } }),
		(await getCollection("environmentalActivities")).countDocuments({ sdgNumbers: id, isDemo: { $ne: true } }),
	]);
	const completed = allActivities.filter((item) => item.status === "VERIFIED").length + ecoVerifiedCount;
	const totalActions = allActivities.length + ecoSubmissions;
	return res.json({
		...sdgToApi(sdg),
		progress: totalActions ? Math.min(100, Math.round((completed / totalActions) * 100)) : 0,
		completedActions: completed,
		totalActions,
		relatedChallenges: challenges.map(toApiDocument),
		relatedProjects: projects.map(toApiDocument),
		relatedActivities: [...activities, ...ecoActivities].map(toApiDocument),
	});
}

export async function createSdg(req: Request, res: Response) {
	const id = readGoalNumber(req.body.goalNumber);
	if (!id) return res.status(400).json({ error: "Goal number must be between 1 and 17." });
	const collection = await getCollection("Sdg");
	if (await collection.findOne({ _id: id }, { projection: { _id: 1 } })) return res.status(409).json({ error: `SDG ${id} already exists. Edit the existing official goal instead of creating a duplicate.` });
	const official = officialSdgs.find((sdg) => sdg.id === id)!;
	const now = new Date();
	const content = normalizeDraft(req.body.content, {
		title: official.title, shortDescription: official.shortDescription, bannerImageUrl: "", overview: official.shortDescription,
		problems: [], examples: [], causes: [], affectedGroups: [], consequences: [], whyItMatters: "", solutions: [], projectIdeas: [], targets: [], references: [], language: "en",
	});
	try {
		await collection.insertOne({
		_id: id, number: id, shortName: official.code, color: official.color, category: official.category, targetCount: official.targetCount,
		draftContent: content, status: "DRAFT", isActive: false, createdAt: now, updatedAt: now, updatedBy: req.user!.id,
		});
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
			return res.status(409).json({ error: `SDG ${id} already exists. Edit the existing official goal instead of creating a duplicate.` });
		}
		throw error;
	}
	await recordAdminAction(req.user!.id, "SDG_CREATED", "SDG", String(id), `Created the draft record for SDG ${id}.`);
	const created = await collection.findOne({ _id: id });
	if (!created) return res.status(404).json({ error: "SDG record could not be loaded after creation." });
	return res.status(201).json(sdgToApi(created, true));
}

export async function saveSdgDraft(req: Request, res: Response) {
	const id = readGoalNumber(req.params.id);
	if (!id) return res.status(400).json({ error: "SDG id must be an integer between 1 and 17." });
	const collection = await getCollection("Sdg");
	const existing = await collection.findOne({ _id: id });
	if (!existing) return res.status(404).json({ error: "SDG not found." });
	if (existing.status === "PENDING") return res.status(409).json({ error: "This SDG is awaiting review. Complete or reject the review before editing it." });
	if (existing.status === "ARCHIVED") return res.status(409).json({ error: "Restore this archived SDG before editing it." });
	const now = new Date();
	const published = publicContent(existing);
	const fallback = existing.draftContent && typeof existing.draftContent === "object"
		? normalizeDraft(existing.draftContent, published)
		: published;
	const draftContent = normalizeDraft(req.body, fallback);
	const result = await collection.updateOne(
		{ _id: id, status: { $nin: ["PENDING", "ARCHIVED"] } },
		{ $set: { draftContent, status: "DRAFT", updatedAt: now, updatedBy: req.user!.id }, $unset: { reviewNote: "", submittedAt: "", submittedBy: "", reviewedAt: "", reviewedBy: "" } },
	);
	if (!result.matchedCount) return res.status(409).json({ error: "This SDG changed while you were editing. Refresh before saving again." });
	const updated = await collection.findOne({ _id: id });
	if (!updated) return res.status(404).json({ error: "SDG not found." });
	await recordAdminAction(req.user!.id, "SDG_DRAFT_SAVED", "SDG", String(id), `Saved a draft for SDG ${id}.`);
	return res.json(sdgToApi(updated, true));
}

export async function submitSdgForReview(req: Request, res: Response) {
	const id = readGoalNumber(req.params.id);
	if (!id) return res.status(400).json({ error: "SDG id must be an integer between 1 and 17." });
	const collection = await getCollection("Sdg");
	const existing = await collection.findOne({ _id: id });
	if (!existing) return res.status(404).json({ error: "SDG not found." });
	if (existing.status === "PENDING") return res.status(409).json({ error: "This SDG is already waiting for review." });
	if (existing.status === "ARCHIVED") return res.status(409).json({ error: "Restore this archived SDG before submitting it." });
	const content = existing.draftContent && typeof existing.draftContent === "object" ? existing.draftContent as SdgContent : null;
	if (!content) return res.status(400).json({ error: "Save a draft before submitting this SDG for review." });
	if (asStringArray(content.projectIdeas).length < 4) return res.status(400).json({ error: "Add at least four student project ideas before submitting this SDG for review." });
	const now = new Date();
	const result = await collection.updateOne(
		{ _id: id, status: { $nin: ["PENDING", "ARCHIVED"] } },
		{ $set: { status: "PENDING", submittedAt: now, submittedBy: req.user!.id, updatedAt: now, updatedBy: req.user!.id }, $unset: { reviewNote: "", reviewedAt: "", reviewedBy: "" } },
	);
	if (!result.matchedCount) return res.status(409).json({ error: "This SDG changed while it was being submitted. Refresh and try again." });
	const updated = await collection.findOne({ _id: id });
	if (!updated) return res.status(404).json({ error: "SDG not found." });
	await recordAdminAction(req.user!.id, "SDG_SUBMITTED_FOR_REVIEW", "SDG", String(id), `Submitted SDG ${id} for review.`);
	return res.json(sdgToApi(updated, true));
}

export async function reviewSdg(req: Request, res: Response) {
	const id = readGoalNumber(req.params.id);
	if (!id) return res.status(400).json({ error: "SDG id must be an integer between 1 and 17." });
	const collection = await getCollection("Sdg");
	const existing = await collection.findOne({ _id: id });
	if (!existing) return res.status(404).json({ error: "SDG not found." });
	if (existing.status !== "PENDING") return res.status(409).json({ error: "Only SDGs waiting for review can be approved or rejected." });
	const now = new Date();
	const decision = req.body.decision as "APPROVE" | "REJECT";
	if (decision === "APPROVE") {
		const content = existing.draftContent && typeof existing.draftContent === "object" ? existing.draftContent as SdgContent : null;
		if (!content) return res.status(400).json({ error: "The SDG has no saved draft to publish." });
		if (asStringArray(content.projectIdeas).length < 4) return res.status(400).json({ error: "The SDG must include at least four student project ideas before publication." });
		const result = await collection.updateOne(
			{ _id: id, status: "PENDING" },
			{ $set: { ...contentToDocument(content), status: "PUBLISHED", isActive: true, publishedAt: now, publishedBy: req.user!.id, reviewedAt: now, reviewedBy: req.user!.id, updatedAt: now, updatedBy: req.user!.id }, $unset: { draftContent: "", submittedAt: "", submittedBy: "", reviewNote: "" } },
		);
		if (!result.modifiedCount) return res.status(409).json({ error: "This SDG was reviewed by another request. Refresh and try again." });
		const updated = await collection.findOne({ _id: id });
		if (!updated) return res.status(404).json({ error: "SDG not found." });
		emitPublishedSdg(req, id, now);
		void recordAdminAction(req.user!.id, "SDG_PUBLISHED", "SDG", String(id), `Approved and published SDG ${id}.`).catch(() => undefined);
		return res.json(sdgToApi(updated, true));
	}
	const reviewNote = String(req.body.reviewNote ?? "").trim();
	const result = await collection.updateOne(
		{ _id: id, status: "PENDING" },
		{ $set: { status: "REJECTED", reviewNote, reviewedAt: now, reviewedBy: req.user!.id, updatedAt: now, updatedBy: req.user!.id } },
	);
	if (!result.modifiedCount) return res.status(409).json({ error: "This SDG was reviewed by another request. Refresh and try again." });
	const updated = await collection.findOne({ _id: id });
	if (!updated) return res.status(404).json({ error: "SDG not found." });
	await recordAdminAction(req.user!.id, "SDG_REJECTED", "SDG", String(id), `Rejected the draft for SDG ${id}.`);
	return res.json(sdgToApi(updated, true));
}

export async function archiveSdg(req: Request, res: Response) {
	const id = readGoalNumber(req.params.id);
	if (!id) return res.status(400).json({ error: "SDG id must be an integer between 1 and 17." });
	const now = new Date();
	const collection = await getCollection("Sdg");
	const result = await collection.updateOne({ _id: id }, { $set: { status: "ARCHIVED", isActive: false, archivedAt: now, archivedBy: req.user!.id, updatedAt: now, updatedBy: req.user!.id } });
	if (!result.matchedCount) return res.status(404).json({ error: "SDG not found." });
	const updated = await collection.findOne({ _id: id });
	if (!updated) return res.status(404).json({ error: "SDG not found." });
	const io = req.app.get("io");
	const event = { id, updatedAt: now.toISOString() };
	io?.emit("sdg:archived", event);
	(req.app.get("sdgPublicNamespace") ?? io?.of("/public"))?.emit("sdg:archived", event);
	void recordAdminAction(req.user!.id, "SDG_ARCHIVED", "SDG", String(id), `Archived SDG ${id} without deleting its history.`).catch(() => undefined);
	return res.json(sdgToApi(updated, true));
}

export async function restoreSdg(req: Request, res: Response) {
	const id = readGoalNumber(req.params.id);
	if (!id) return res.status(400).json({ error: "SDG id must be an integer between 1 and 17." });
	const collection = await getCollection("Sdg");
	const existing = await collection.findOne({ _id: id });
	if (!existing) return res.status(404).json({ error: "SDG not found." });
	if (existing.status !== "ARCHIVED") return res.status(409).json({ error: "Only archived SDGs can be restored." });
	const now = new Date();
	const draftContent = existing.draftContent && typeof existing.draftContent === "object" ? existing.draftContent : publicContent(existing);
	const result = await collection.updateOne({ _id: id, status: "ARCHIVED" }, { $set: { status: "DRAFT", isActive: false, draftContent, updatedAt: now, updatedBy: req.user!.id }, $unset: { archivedAt: "", archivedBy: "" } });
	if (!result.matchedCount) return res.status(409).json({ error: "This SDG changed while it was being restored. Refresh and try again." });
	const updated = await collection.findOne({ _id: id });
	if (!updated) return res.status(404).json({ error: "SDG not found." });
	await recordAdminAction(req.user!.id, "SDG_RESTORED", "SDG", String(id), `Restored archived SDG ${id} as a draft.`);
	return res.json(sdgToApi(updated, true));
}
