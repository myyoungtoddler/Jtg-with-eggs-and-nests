import express from "express";
import { login, logout, getMe, getUsers, changePassword, changeUsername, register, googleLogin } from "../controllers/auth.js";
import { requireAuth } from "../middleware/auth.js";
import crypto from "crypto";
import { readJSON, writeJSON } from "../services/db.js";

const router = express.Router();

router.post("/register", register);
router.post("/login", login);
router.post("/google", googleLogin);
router.post("/logout", logout);
router.get("/me", requireAuth, getMe);
router.get("/users", requireAuth, getUsers);
router.put("/password", requireAuth, changePassword);
router.put("/username", requireAuth, changeUsername);

router.get("/discord/status", requireAuth, async (req, res) => {
  const users = await readJSON("users.json") || [];
  const user = users.find((entry: any) => entry.id === (req as any).user.id);
  const settings = await readJSON("settings.json") || {};
  const configured = Boolean(process.env.DISCORD_BOT_TOKEN);
  res.json({
    configured,
    enabled: configured && settings.discordBotEnabled !== false,
    linked: Boolean(user?.discordId)
  });
});

router.post("/discord/link-code", requireAuth, async (req, res) => {
  if (!process.env.DISCORD_BOT_TOKEN) {
    return res.status(503).json({ error: "Discord bot verification is not configured on this panel." });
  }
  const settings = await readJSON("settings.json") || {};
  if (settings.discordBotEnabled === false) {
    return res.status(503).json({ error: "Discord bot verification is currently disabled by the panel administrator." });
  }

  const userId = (req as any).user.id;
  const users = await readJSON("users.json") || [];
  const user = users.find((entry: any) => entry.id === userId);
  if (!user) return res.status(404).json({ error: "Panel account not found." });
  if (user.discordId) return res.status(409).json({ error: "This panel account is already linked to Discord." });

  const code = crypto.randomBytes(12).toString("base64url");
  const codeHash = crypto.createHash("sha256").update(code).digest("hex");
  const codes = await readJSON("discord-link-codes.json") || [];
  const activeCodes = codes.filter((entry: any) =>
    entry.userId !== userId && new Date(entry.expiresAt).getTime() > Date.now()
  );
  activeCodes.push({
    userId,
    codeHash,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
  });
  await writeJSON("discord-link-codes.json", activeCodes);
  res.json({ code, expiresInSeconds: 600 });
});

router.delete("/discord/link", requireAuth, async (req, res) => {
  const userId = (req as any).user.id;
  const users = await readJSON("users.json") || [];
  const user = users.find((entry: any) => entry.id === userId);
  if (!user) return res.status(404).json({ error: "Panel account not found." });
  delete user.discordId;
  await writeJSON("users.json", users);
  const codes = await readJSON("discord-link-codes.json") || [];
  await writeJSON("discord-link-codes.json", codes.filter((entry: any) => entry.userId !== userId));
  res.json({ success: true });
});

export default router;
