import type { Request, Response } from "express";
import { z } from "zod";
import { getCollection } from "../config/db";
import { recordAdminAction } from "../services/adminAudit.service";
import { activeChallengeFilter, publishedProjectFilter } from "../services/impactMetrics.service";

const HOME_PAGE_ID = "home-page-content";
const CACHE_TTL_MS = 60_000;
const isHttpUrl = (value: string) => {
	try {
		return ["http:", "https:"].includes(new URL(value).protocol);
	} catch {
		return false;
	}
};
const highlightSchema = z.object({
	title: z.string().trim().min(2).max(120),
	description: z.string().trim().min(2).max(1000),
	imageUrl: z.string().url().max(2000).refine(isHttpUrl).optional().or(z.literal("")),
	href: z.string().max(300).refine((value) => value.startsWith("/") && !value.startsWith("//")).optional().or(z.literal("")),
});

export const homePageContentSchema = z.object({
	hero: z.object({
		title: z.string().trim().min(2).max(160),
		subtitle: z.string().trim().min(2).max(600),
		backgroundImageUrl: z.string().url().max(2000).refine(isHttpUrl).optional().or(z.literal("")),
	}),
	featuredSdgNumbers: z.array(z.number().int().min(1).max(17)).max(6),
	featuredProjectIds: z.array(z.string().trim().min(1).max(120)).max(6),
	featuredChallengeIds: z.array(z.string().trim().min(1).max(120)).max(6),
	communityHighlights: z.array(highlightSchema).max(8),
	ecoGuardHighlights: z.array(highlightSchema).max(8),
	announcements: z.array(z.object({
		title: z.string().trim().min(2).max(120),
		body: z.string().trim().min(2).max(1000),
		published: z.boolean(),
	})).max(12),
	impactStatistics: z.array(z.object({
		key: z.enum(["sdgsCovered", "activeChallenges", "verifiedActions", "impactProjects", "resolvedIssues", "participants", "impactPoints"]),
		label: z.string().trim().min(2).max(80),
		visible: z.boolean(),
		order: z.number().int().min(0).max(30),
	})).max(7),
	sections: z.array(z.object({
		key: z.enum(["hero", "announcements", "impactStatistics", "featuredSdgs", "featuredProjects", "featuredChallenges", "communityHighlights", "ecoGuardHighlights", "modules", "impactOverview", "workflow", "callToAction"]),
		visible: z.boolean(),
		order: z.number().int().min(0).max(30),
	})).length(12),
	seo: z.object({
		title: z.string().trim().min(2).max(160),
		description: z.string().trim().min(2).max(320),
		socialImageUrl: z.string().url().max(2000).refine(isHttpUrl).optional().or(z.literal("")),
	}),
});

export type HomePageContent = z.infer<typeof homePageContentSchema>;

export const DEFAULT_HOME_PAGE_CONTENT: HomePageContent = {
	hero: {
		title: "Students. Society. Earth.",
		subtitle: "SustainX transforms SDG learning into real-world action. Learn, collaborate, create activities, measure impact and build a stronger future.",
		backgroundImageUrl: "",
	},
	featuredSdgNumbers: [],
	featuredProjectIds: [],
	featuredChallengeIds: [],
	communityHighlights: [],
	ecoGuardHighlights: [],
	announcements: [],
	impactStatistics: [
		{ key: "sdgsCovered", label: "SDGs with verified impact", visible: true, order: 0 },
		{ key: "activeChallenges", label: "Active challenges", visible: true, order: 1 },
		{ key: "verifiedActions", label: "Verified actions", visible: true, order: 2 },
		{ key: "impactProjects", label: "Impact projects", visible: true, order: 3 },
		{ key: "resolvedIssues", label: "Resolved issues", visible: true, order: 4 },
		{ key: "participants", label: "Project participants", visible: true, order: 5 },
		{ key: "impactPoints", label: "Impact points awarded", visible: true, order: 6 },
	],
	sections: [
		{ key: "hero", visible: true, order: 0 },
		{ key: "announcements", visible: true, order: 1 },
		{ key: "impactStatistics", visible: true, order: 2 },
		{ key: "featuredSdgs", visible: true, order: 3 },
		{ key: "featuredProjects", visible: true, order: 4 },
		{ key: "featuredChallenges", visible: true, order: 5 },
		{ key: "communityHighlights", visible: true, order: 6 },
		{ key: "ecoGuardHighlights", visible: true, order: 7 },
		{ key: "modules", visible: true, order: 8 },
		{ key: "impactOverview", visible: true, order: 9 },
		{ key: "workflow", visible: true, order: 10 },
		{ key: "callToAction", visible: true, order: 11 },
	],
	seo: {
		title: "SustainX — Students, Society & Earth",
		description: "Learn. Act. Connect. Create Impact. A student-driven SDG platform for education, community and environmental action.",
		socialImageUrl: "",
	},
};

let publicContentCache: { content: HomePageContent; expiresAt: number } | undefined;

function invalidatePublicContentCache() {
	publicContentCache = undefined;
}

function publishedContentProjectFilter() {
	const filter: Record<string, unknown> = { ...publishedProjectFilter() };
	if (process.env.NODE_ENV !== "production") delete filter.isDemo;
	return filter;
}

function activeContentChallengeFilter() {
	const filter: Record<string, unknown> = { ...activeChallengeFilter() };
	if (process.env.NODE_ENV !== "production") delete filter.isDemo;
	return filter;
}

async function getStoredHomePage() {
	return (await getCollection("SiteSetting")).findOne({ _id: HOME_PAGE_ID });
}

async function getPublishedContent() {
	if (publicContentCache && publicContentCache.expiresAt > Date.now()) return publicContentCache.content;
	const stored = await getStoredHomePage();
	const candidate = process.env.NODE_ENV === "production" && stored?.isDemo === true
		? DEFAULT_HOME_PAGE_CONTENT
		: stored?.published ?? DEFAULT_HOME_PAGE_CONTENT;
	const parsed = homePageContentSchema.safeParse(candidate);
	if (!parsed.success) throw new Error("Stored published homepage content is invalid.");
	publicContentCache = { content: parsed.data, expiresAt: Date.now() + CACHE_TTL_MS };
	return parsed.data;
}

async function resolveFeaturedContent(content: HomePageContent) {
	const [sdgs, projects, challenges] = await Promise.all([
		content.featuredSdgNumbers.length
			? (await getCollection("Sdg")).find({
				_id: { $in: content.featuredSdgNumbers },
				isActive: { $ne: false },
				status: { $ne: "ARCHIVED" },
				$or: [{ publishedAt: { $ne: null } }, { status: "PUBLISHED" }],
			}, { projection: { name: 1, title: 1, description: 1, shortDescription: 1, color: 1 } }).toArray()
			: [],
		content.featuredProjectIds.length
			? (await getCollection("Project")).find({ _id: { $in: content.featuredProjectIds }, ...publishedContentProjectFilter() }, { projection: { title: 1, description: 1, imageUrl: 1, sdgId: 1, sdgNumbers: 1, isDemo: 1 } }).toArray()
			: [],
		content.featuredChallengeIds.length
			? (await getCollection("Challenge")).find({ _id: { $in: content.featuredChallengeIds }, ...activeContentChallengeFilter() }, { projection: { title: 1, description: 1, coverImageUrl: 1, sdgNumbers: 1, isDemo: 1 } }).toArray()
			: [],
	]);
	const orderBy = <T extends { _id: unknown }>(items: T[], ids: unknown[]) => {
		const byId = new Map(items.map((item) => [String(item._id), item]));
		return ids.flatMap((id) => {
			const item = byId.get(String(id));
			if (!item) return [];
			const { _id, ...fields } = item;
			return [{ id: String(_id), ...fields }];
		});
	};
	return {
		sdgs: orderBy(sdgs, content.featuredSdgNumbers),
		projects: orderBy(projects, content.featuredProjectIds),
		challenges: orderBy(challenges, content.featuredChallengeIds),
	};
}

export async function getPublicHomePage(_req: Request, res: Response) {
	const content = await getPublishedContent();
	const featured = await resolveFeaturedContent(content);
	res.set("Cache-Control", "private, max-age=0, must-revalidate");
	return res.json({ ...content, ...featured });
}

export async function getAdminHomePage(_req: Request, res: Response) {
	const stored = await getStoredHomePage();
	const usableStoredContent = process.env.NODE_ENV === "production" && stored?.isDemo === true ? null : stored;
	return res.json({
		draft: usableStoredContent?.draft ?? DEFAULT_HOME_PAGE_CONTENT,
		published: usableStoredContent?.published ?? DEFAULT_HOME_PAGE_CONTENT,
		updatedAt: usableStoredContent?.draftUpdatedAt ?? null,
		publishedAt: usableStoredContent?.publishedAt ?? null,
		choices: await resolveHomePageChoices(),
	});
}

async function resolveHomePageChoices() {
	const [sdgs, projects, challenges] = await Promise.all([
		(await getCollection("Sdg")).find({
			isActive: { $ne: false },
			status: { $ne: "ARCHIVED" },
			$or: [{ publishedAt: { $ne: null } }, { status: "PUBLISHED" }],
		}, { projection: { name: 1, title: 1 } }).limit(17).toArray(),
		(await getCollection("Project")).find(publishedContentProjectFilter(), { projection: { title: 1 } }).sort({ createdAt: -1 }).limit(100).toArray(),
		(await getCollection("Challenge")).find(activeContentChallengeFilter(), { projection: { title: 1 } }).sort({ createdAt: -1 }).limit(100).toArray(),
	]);
	return {
		sdgs: sdgs.map((item) => ({ id: Number(item._id), title: String(item.title ?? item.name ?? `SDG ${item._id}`) })),
		projects: projects.map((item) => ({ id: String(item._id), title: String(item.title ?? "Untitled project") })),
		challenges: challenges.map((item) => ({ id: String(item._id), title: String(item.title ?? "Untitled challenge") })),
	};
}

export async function saveHomePageDraft(req: Request, res: Response) {
	const content = homePageContentSchema.parse(req.body);
	const updatedAt = new Date();
	await (await getCollection("SiteSetting")).updateOne(
		{ _id: HOME_PAGE_ID },
		{ $set: { draft: content, draftUpdatedAt: updatedAt, updatedBy: req.user!.id, isDemo: false } },
		{ upsert: true },
	);
	await recordAdminAction(req.user!.id, "HOME_PAGE_DRAFT_SAVED", "HOME_PAGE", HOME_PAGE_ID, "Saved homepage content draft.");
	return res.json({ draft: content, updatedAt });
}

export async function publishHomePage(req: Request, res: Response) {
	const settings = await getCollection("SiteSetting");
	const stored = await settings.findOne({ _id: HOME_PAGE_ID });
	const draft = homePageContentSchema.parse(stored?.draft ?? DEFAULT_HOME_PAGE_CONTENT);
	const publishedAt = new Date();
	await settings.updateOne(
		{ _id: HOME_PAGE_ID },
		{ $set: { draft, published: draft, publishedAt, publishedBy: req.user!.id, isDemo: false } },
		{ upsert: true },
	);
	invalidatePublicContentCache();
	await recordAdminAction(req.user!.id, "HOME_PAGE_PUBLISHED", "HOME_PAGE", HOME_PAGE_ID, "Published homepage content.");
	return res.json({ published: draft, publishedAt });
}
