import { getCollection } from "../config/db";

export async function getProjectProgress(projectId: string) {
	const [milestones, evidence, activities] = await Promise.all([
		(await getCollection("ProjectMilestone")).find({ projectId }).toArray(),
		(await getCollection("ProjectEvidence")).find({ projectId }).toArray(),
		(await getCollection("Activity")).find({ projectId, isDemo: { $ne: true } }, { projection: { _id: 1, status: 1 } }).toArray(),
	]);
	const linkedActivityIds = new Set(evidence.map((item) => String(item.activityId ?? "")).filter(Boolean));
	const milestoneIds = new Set(milestones.map((item) => String(item._id)));
	const verifiedMilestones = new Set(evidence
		.filter((item) => item.status === "APPROVED" && item.milestoneId && milestoneIds.has(String(item.milestoneId)))
		.map((item) => String(item.milestoneId)));
	const standaloneEvidence = evidence.filter((item) => !item.milestoneId);
	const standaloneActivities = activities.filter((item) => !linkedActivityIds.has(String(item._id)));
	const total = milestones.length + standaloneEvidence.length + standaloneActivities.length;
	const completed = verifiedMilestones.size
		+ standaloneEvidence.filter((item) => item.status === "APPROVED").length
		+ standaloneActivities.filter((item) => item.status === "VERIFIED").length;
	return { progress: total ? Math.min(100, Math.round((completed / total) * 100)) : 0, total, completed };
}

export async function updateProjectProgress(projectId: string) {
	const result = await getProjectProgress(projectId);
	await (await getCollection("Project")).updateOne({ _id: projectId }, { $set: { progress: result.progress, updatedAt: new Date() } });
	return result;
}
