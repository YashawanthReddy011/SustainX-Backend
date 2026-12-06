import { randomUUID } from "node:crypto";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import type { UploadApiResponse } from "cloudinary";

import { getCollection } from "../config/db";
import { cloudinary, isCloudinaryConfigured } from "../config/cloudinary";
import { assertChatSendingAllowed, assertConversationMember, ChatServiceError, getChatSettings } from "../services/chat.service";
import { createChatAttachmentUrl } from "../utils/chatAttachment";
import { logger } from "../utils/logger";

const allowedMimeTypes = new Set([
	"image/jpeg", "image/png", "image/webp", "image/gif",
	"application/pdf", "text/plain",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

export async function parseChatAttachmentUpload(req: Request, res: Response, next: NextFunction) {
	try {
		const settings = await getChatSettings();
		const upload = multer({
			storage: multer.memoryStorage(),
			limits: { fileSize: settings.maxAttachmentSizeMb * 1024 * 1024, files: 1 },
			fileFilter: (_req, file, callback) => {
				if (!allowedMimeTypes.has(file.mimetype) || !settings.allowedAttachmentTypes.includes(file.mimetype)) return callback(new Error("This attachment type is not allowed by the communication settings."));
				callback(null, true);
			},
		});
		upload.single("file")(req, res, (error) => {
			if (error instanceof multer.MulterError) {
				const tooLarge = error.code === "LIMIT_FILE_SIZE";
				return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? `Attachments must be ${settings.maxAttachmentSizeMb} MB or smaller.` : "Upload one attachment at a time." });
			}
			if (error) return res.status(400).json({ error: error.message || "Unable to process this attachment." });
			return next();
		});
	} catch (error) {
		return next(error);
	}
}

function matchesFileSignature(buffer: Buffer, mimeType: string) {
	if (mimeType === "image/png") return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
	if (mimeType === "image/jpeg") return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
	if (mimeType === "image/gif") return buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6));
	if (mimeType === "image/webp") return buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
	if (mimeType === "application/pdf") return buffer.subarray(0, 5).toString("ascii") === "%PDF-";
	if (mimeType === "text/plain") {
		if (buffer.includes(0)) return false;
		try { new TextDecoder("utf-8", { fatal: true }).decode(buffer); return true; } catch { return false; }
	}
	if (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
	return false;
}

function extensionMatches(fileName: string, mimeType: string) {
	const extension = path.extname(fileName).toLowerCase();
	const expected: Record<string, string[]> = {
		"image/jpeg": [".jpg", ".jpeg"], "image/png": [".png"], "image/webp": [".webp"], "image/gif": [".gif"],
		"application/pdf": [".pdf"], "text/plain": [".txt"],
		"application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
	};
	return expected[mimeType]?.includes(extension) ?? false;
}

function safeCloudinaryErrorDetails(error: unknown) {
	const outer = typeof error === "object" && error !== null ? error as Record<string, unknown> : {};
	const provider = typeof outer.error === "object" && outer.error !== null
		? outer.error as Record<string, unknown>
		: outer;
	const safeMessage = (value: unknown) => typeof value === "string"
		? value.replace(/(api[_ -]?key|api[_ -]?secret|authorization)(\s*[:=]\s*)\S+/gi, "$1$2[redacted]").slice(0, 240)
		: undefined;
	const causes = Array.isArray(outer.errors)
		? outer.errors.slice(0, 5).map((cause) => {
			const item = typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : {};
			return { name: typeof item.name === "string" ? item.name : undefined, code: typeof item.code === "string" ? item.code : undefined, message: safeMessage(item.message) };
		})
		: undefined;
	return {
		providerErrorName: typeof outer.name === "string" ? outer.name : undefined,
		providerHttpCode: typeof provider.http_code === "number" ? provider.http_code : undefined,
		providerMessage: safeMessage(provider.message) ?? (typeof error === "string" ? safeMessage(error) : undefined),
		providerCauses: causes,
	};
}

function uploadToCloudinary(buffer: Buffer, fileName: string, image: boolean): Promise<UploadApiResponse> {
	return new Promise((resolve, reject) => {
		const extension = path.extname(fileName).toLowerCase();
		const stream = cloudinary.uploader.upload_stream({
			folder: "sustainx/chat",
			resource_type: image ? "image" : "raw",
			type: "authenticated",
			public_id: `${randomUUID()}${image ? "" : extension}`,
			use_filename: false,
			unique_filename: false,
		}, (error, result) => {
			if (error) return reject(error);
			if (!result) return reject(new Error("Cloudinary returned no upload result."));
			return resolve(result);
		});
		stream.end(buffer);
	});
}

export async function uploadChatAttachment(req: Request, res: Response, next: NextFunction) {
	const conversationId = typeof req.body.conversationId === "string" ? req.body.conversationId.trim() : "";
	if (!conversationId || conversationId.length > 120) return res.status(400).json({ error: "Choose a conversation before uploading." });
	if (!req.file) return res.status(400).json({ error: "Choose an image, PDF, DOCX, or TXT file." });
	try {
		await assertConversationMember(req.user!.id, conversationId);
		await assertChatSendingAllowed(req.user!.id, conversationId);
	} catch (error) {
		if (error instanceof ChatServiceError) return res.status(error.status).json({ error: error.message });
		return next(error);
	}
	if (!isCloudinaryConfigured) return res.status(503).json({ error: "Chat uploads are not configured on this server." });
	const safeName = path.basename(req.file.originalname).replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 120) || "attachment";
	if (!extensionMatches(safeName, req.file.mimetype) || !matchesFileSignature(req.file.buffer, req.file.mimetype)) {
		return res.status(400).json({ error: "The file type or extension does not match the uploaded content." });
	}
	let uploaded: UploadApiResponse;
	const isImage = req.file.mimetype.startsWith("image/");
	try {
		uploaded = await uploadToCloudinary(req.file.buffer, safeName, isImage);
	} catch (error) {
		logger.error("Cloudinary chat attachment upload failed.", {
			requestId: req.requestId,
			conversationId,
			...safeCloudinaryErrorDetails(error),
		});
		return res.status(502).json({ error: "Chat file storage is unavailable. Try again later or send a message without the attachment." });
	}

	const resourceType = isImage ? "image" : "raw";
	const format = uploaded.format || path.extname(safeName).slice(1).toLowerCase();
	const record = {
		_id: randomUUID(), userId: req.user!.id, conversationId, category: "CHAT_ATTACHMENT",
		url: createChatAttachmentUrl(uploaded.public_id, format, resourceType), publicId: uploaded.public_id,
		resourceType, format, fileName: safeName, mimeType: req.file.mimetype, size: req.file.size, createdAt: new Date(),
	};
	try {
		await (await getCollection("Media")).insertOne(record);
		return res.status(201).json({ attachment: { id: record._id, url: record.url, fileName: record.fileName, mimeType: record.mimeType, size: record.size } });
	} catch (error) {
		try { await cloudinary.uploader.destroy(uploaded.public_id, { resource_type: resourceType, type: "authenticated" }); } catch { /* Keep the database or URL generation error. */ }
		return next(error);
	}
}
