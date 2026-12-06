export function publishedProjectFilter() {
	return {
		status: { $in: ["PUBLISHED", "ACTIVE", "COMPLETED"] },
		visibility: { $ne: "PRIVATE" },
		isPublished: { $ne: false },
		deletedAt: { $exists: false },
		isDeleted: { $ne: true },
		isDemo: { $ne: true },
	};
}

export function activeChallengeFilter(now = new Date()) {
	const startDate = { $convert: { input: { $ifNull: ["$startDate", "$createdAt"] }, to: "date", onError: null, onNull: null } };
	const endDate = { $convert: { input: { $ifNull: ["$endDate", "$deadline"] }, to: "date", onError: null, onNull: null } };
	const duration = { $convert: { input: { $ifNull: ["$durationDays", 0] }, to: "int", onError: 0, onNull: 0 } };
	const calculatedEndDate = {
		$cond: [{ $gt: [duration, 0] }, { $dateAdd: { startDate, unit: "day", amount: duration } }, null],
	};
	return {
		status: { $in: ["ACTIVE", "PUBLISHED"] },
		isPublished: { $ne: false },
		isDemo: { $ne: true },
		deletedAt: { $exists: false },
		isDeleted: { $ne: true },
		$expr: {
			$and: [
				{ $lte: [startDate, now] },
				{ $or: [{ $eq: [{ $ifNull: [endDate, calculatedEndDate] }, null] }, { $gte: [{ $ifNull: [endDate, calculatedEndDate] }, now] }] },
			],
		},
	};
}
