import { Request, Response } from "express";
import { getCollection } from "../config/db";
import { recordAdminAction } from "../services/adminAudit.service";

export const FRONTEND_PAGES = [
  { id: "home", label: "Home", path: "/", description: "Main landing page and impact overview." },
  { id: "sdgs", label: "SDGs", path: "/sdgs", description: "Sustainable Development Goal directory and detail pages." },
  { id: "challenges", label: "Challenges", path: "/challenges", description: "Public challenges and challenge details." },
  { id: "projects", label: "Projects", path: "/projects", description: "Published impact projects and project details." },
  { id: "community", label: "Community", path: "/community", description: "Community information and public reports." },
  { id: "ecoguard", label: "EcoGuard", path: "/ecoguard", description: "Environmental activities and submissions." },
  { id: "student", label: "Student", path: "/student", description: "Student learning and action area." },
  { id: "earth", label: "Earth", path: "/earth", description: "Earth and sustainability information." },
  { id: "impact-map", label: "Impact map", path: "/impact-map", description: "Map of recorded community impact." },
] as const;

const CONFIG_ID = "frontend-page-visibility";

async function listPages() {
  const settings = await getCollection("SiteSetting");
  const config = await settings.findOne({ _id: CONFIG_ID });
  const visiblePages = config?.pages && typeof config.pages === "object" ? config.pages as Record<string, unknown> : {};
  return FRONTEND_PAGES.map((page) => ({ ...page, visible: visiblePages[page.id] !== false }));
}

export async function getPublicFrontendPages(_req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  return res.json({ pages: await listPages() });
}

export async function getAdminFrontendPages(_req: Request, res: Response) {
  return res.json({ pages: await listPages() });
}

export async function setFrontendPageVisibility(req: Request, res: Response) {
  const page = FRONTEND_PAGES.find((item) => item.id === req.params.pageId);
  if (!page) return res.status(404).json({ error: "Frontend page not found." });

  const currentPages = await listPages();
  if (req.body.visible === false && currentPages.filter((item) => item.id !== page.id && item.visible).length === 0) {
    return res.status(400).json({ error: "At least one frontend page must remain visible." });
  }

  const updatedAt = new Date();
  await (await getCollection("SiteSetting")).updateOne(
    { _id: CONFIG_ID },
    {
      $set: {
        [`pages.${page.id}`]: req.body.visible,
        updatedAt,
        updatedBy: req.user!.id,
      },
    },
    { upsert: true }
  );
  await recordAdminAction(
    req.user!.id,
    "FRONTEND_PAGE_VISIBILITY_UPDATED",
    "FRONTEND_PAGE",
    page.id,
    `${page.label} page ${req.body.visible ? "made visible" : "hidden"}.`
  );

  return res.json({ ...page, visible: req.body.visible, updatedAt });
}
