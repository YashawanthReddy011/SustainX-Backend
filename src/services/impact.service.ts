import { randomUUID } from "node:crypto";
import type { Document } from "mongodb";
import { getCollection, getMongoClient, toApiDocument } from "../config/db";
import { updateProjectProgress } from "./projectMetrics.service";
import { activityRewardPoints, awardPointsInTransaction, getRewardRules } from "./reward.service";

interface ActivityReviewHistoryEntry {
	status: string;
	note: string;
	reviewedBy?: string;
	createdAt: Date;
}

interface ActivityDocument extends Document {
	_id: string;
	status?: string;
	projectId?: string;
	userId?: string;
	title?: string;
	quantity?: number;
	challengeId?: string;
	reviewHistory?: ActivityReviewHistoryEntry[];
}

export async function verifyActivity(
  activityId: string,
  reviewNote?: string,
  reviewedBy?: string,
) {
  const activities = await getCollection<ActivityDocument>("Activity");
  const activity = await activities.findOne({ _id: activityId });

  if (!activity) {
    throw new Error("Activity not found");
  }

  if (activity.status === "VERIFIED") {
		if (activity.projectId) await updateProjectProgress(String(activity.projectId));
    return activity;
  }

  const client = await getMongoClient();
  const session = client.startSession();
  let result: Record<string, any> | null = null;

  try {
    await session.withTransaction(async () => {
      const current = await activities.findOne({ _id: activityId }, { session });
      if (!current) throw new Error("Activity not found");
      if (current.status === "VERIFIED") {
        result = toApiDocument(current);
        return;
      }

      const now = new Date();
      const rules = await getRewardRules(session);
      const points = activityRewardPoints(Number(current.quantity ?? 1), rules);
      const historyEntry: ActivityReviewHistoryEntry = { status: "VERIFIED", note: reviewNote ?? "", ...(reviewedBy ? { reviewedBy } : {}), createdAt: now };
      const update = await activities.updateOne(
        { _id: activityId, status: { $ne: "VERIFIED" } },
        [{
          $set: {
            status: "VERIFIED",
            points,
            reviewedAt: now,
            reviewNote: { $literal: reviewNote ?? null },
            reviewHistory: { $concatArrays: [{ $ifNull: ["$reviewHistory", []] }, [{ $literal: historyEntry }]] },
          },
        }],
        { session }
      );
      if (update.modifiedCount === 0) {
        const alreadyVerified = await activities.findOne({ _id: activityId }, { session });
        result = alreadyVerified ? toApiDocument(alreadyVerified) : null;
        return;
      }

      await awardPointsInTransaction({
        userId: String(current.userId), points, reason: `Verified activity: ${String(current.title ?? "Environmental action")}`,
        sourceType: "ACTIVITY_VERIFIED", sourceId: String(current._id), session, isDemo: current.isDemo === true,
      });

      if (current.challengeId) {
				const challenge = await (await getCollection("Challenge")).findOne({ _id: current.challengeId }, { session });
				const verifiedSubmissions = await activities.countDocuments({ userId: current.userId, challengeId: current.challengeId, status: "VERIFIED" }, { session });
				const requiredSubmissions = Math.max(1, Number(challenge?.requiredSubmissions ?? 1));
				const progress = Math.min(100, Math.round((verifiedSubmissions / requiredSubmissions) * 100));
				const participations = await getCollection("ChallengeParticipation");
				const participation = await participations.findOne({ challengeId: current.challengeId, userId: current.userId }, { session });
				await participations.updateOne(
					{ challengeId: current.challengeId, userId: current.userId },
					{ $set: { status: progress >= 100 ? "COMPLETED" : "IN_PROGRESS", progress, updatedAt: now, ...(progress >= 100 ? { completedAt: now } : {}) } },
					{ session },
				);
				if (progress >= 100 && participation?.status !== "COMPLETED") {
					const configuredChallengePoints = challenge?.points == null ? null : Number(challenge.points);
					await awardPointsInTransaction({
						userId: String(current.userId), points: configuredChallengePoints !== null && Number.isFinite(configuredChallengePoints) && configuredChallengePoints >= 0 ? configuredChallengePoints : rules.challengeCompletion,
						reason: `Completed challenge: ${String(challenge?.title ?? current.challengeId)}`,
						sourceType: "CHALLENGE_COMPLETED", sourceId: String(current.challengeId), session, isDemo: current.isDemo === true || challenge?.isDemo === true,
					});
				}
			}

      const certificates = await getCollection("Certificate");
      const existingCertificate = await certificates.findOne({ activityId }, { session });
      if (!existingCertificate) {
        const year = now.getUTCFullYear();
        await certificates.insertOne({
          _id: randomUUID(),
          certificateNumber: `SX-${year}-${randomUUID().slice(0, 8).toUpperCase()}`,
          userId: activity.userId,
          activityId,
          title: `${activity.title} Impact Certificate`,
          issuedAt: now,
          status: "PENDING",
          ...(current.isDemo === true ? { isDemo: true } : {}),
          createdAt: now,
        }, { session });
      }

      await (await getCollection("Notification")).insertOne(
        {
          _id: randomUUID(),
          userId: activity.userId,
          title: "Activity verified",
          message: `${activity.title} was verified and ${points} impact points were added. A certificate request is awaiting administrator approval.`,
          read: false,
          ...(current.isDemo === true ? { isDemo: true } : {}),
          createdAt: now,
        },
        { session }
      );

      const updated = await activities.findOne({ _id: activityId }, { session });
      result = updated ? toApiDocument(updated) : null;
    });
  } finally {
    await session.endSession();
  }

  if (activity.projectId) await updateProjectProgress(String(activity.projectId));
  return result;
}

export async function rejectActivity(
  activityId: string,
  reviewNote?: string,
  reviewedBy?: string,
) {
  const activities = await getCollection<ActivityDocument>("Activity");
  const reviewedAt = new Date();
  const historyEntry: ActivityReviewHistoryEntry = { status: "REJECTED", note: reviewNote ?? "", ...(reviewedBy ? { reviewedBy } : {}), createdAt: reviewedAt };
  const update = await activities.updateOne(
    { _id: activityId },
    [{
      $set: {
        status: "REJECTED",
        reviewedAt,
        reviewNote: { $literal: reviewNote ?? null },
        reviewHistory: { $concatArrays: [{ $ifNull: ["$reviewHistory", []] }, [{ $literal: historyEntry }]] },
      },
    }]
  );
  if (update.matchedCount === 0) throw new Error("Activity not found");
  const activity = await activities.findOne({ _id: activityId });
  if (activity?.projectId) await updateProjectProgress(String(activity.projectId));
  return activity ? toApiDocument(activity) : null;
}

export async function requestActivityChanges(
  activityId: string,
  reviewNote?: string,
  reviewedBy?: string,
) {
  const activities = await getCollection<ActivityDocument>("Activity");
  const reviewedAt = new Date();
  const historyEntry: ActivityReviewHistoryEntry = { status: "NEEDS_INFO", note: reviewNote ?? "", ...(reviewedBy ? { reviewedBy } : {}), createdAt: reviewedAt };
  const update = await activities.updateOne(
    { _id: activityId, status: { $ne: "VERIFIED" } },
    [{
      $set: {
        status: "NEEDS_INFO",
        reviewedAt,
        reviewNote: { $literal: reviewNote ?? null },
        reviewHistory: { $concatArrays: [{ $ifNull: ["$reviewHistory", []] }, [{ $literal: historyEntry }]] },
      },
    }]
  );
  if (update.matchedCount === 0) throw new Error("Activity not found or already verified");
  const activity = await activities.findOne({ _id: activityId });
  if (activity?.projectId) await updateProjectProgress(String(activity.projectId));
  return activity ? toApiDocument(activity) : null;
}
