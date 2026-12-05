export const ADMIN_PERMISSIONS = [
	"manage_projects",
	"manage_challenges",
	"manage_users",
	"manage_community",
	"manage_points",
	"view_analytics",
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];
