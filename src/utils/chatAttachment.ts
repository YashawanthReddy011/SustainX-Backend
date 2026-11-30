import { cloudinary, isCloudinaryConfigured } from "../config/cloudinary";

type ChatAssetResourceType = "image" | "raw";

export function createChatAttachmentUrl(publicId: string, format: string, resourceType: ChatAssetResourceType) {
	if (!isCloudinaryConfigured || !publicId || !format) return "";
	return cloudinary.utils.private_download_url(publicId, format, {
		resource_type: resourceType,
		type: "authenticated",
		expires_at: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
		attachment: resourceType === "raw",
	});
}
