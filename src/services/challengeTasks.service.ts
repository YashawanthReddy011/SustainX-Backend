export type ChallengeTaskData = {
	id: string;
	title: string;
	instructions: string;
	evidenceType: string;
};

export function getChallengeTasks(challenge: Record<string, any>): ChallengeTaskData[] {
	const configured = Array.isArray(challenge.tasks) && challenge.tasks.length
		? challenge.tasks
		: (Array.isArray(challenge.instructions) ? challenge.instructions : []).map((instruction: unknown, index: number) => ({
			id: `instruction-${index + 1}`,
			title: `Step ${index + 1}`,
			instructions: String(instruction ?? ""),
		}));

	return configured.map((task: Record<string, unknown>, index: number) => ({
		id: String(task.id ?? task._id ?? `task-${index + 1}`),
		title: String(task.title ?? `Step ${index + 1}`),
		instructions: String(task.instructions ?? task.description ?? ""),
		evidenceType: String(task.evidenceType ?? challenge.evidenceType ?? "PHOTO_AND_DESCRIPTION"),
	}));
}
