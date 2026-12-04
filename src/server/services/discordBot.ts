import axios from "axios";
import crypto from "crypto";
import fs from "fs-extra";
import path from "path";
import {
  Client,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Events,
  GatewayIntentBits,
  Partials,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type Message,
  type StringSelectMenuInteraction,
  type SlashCommandOptionsOnlyBuilder,
  type User
} from "discord.js";
import jwt from "jsonwebtoken";
import { readJSON, writeJSON } from "./db.js";
import { getEggNests } from "./eggCatalog.js";
import { panelEvents } from "../events.js";

type PresetType = "minecraft" | "nodejs" | "python";
type ServerChoice = {
  name: string;
  value: string;
  eggId: string;
  nestId: string;
  eggType: string;
  presetType: PresetType;
};
type Preset = { ram: number; disk: number; cpu: number };
type DiscordSettings = {
  discordBotEnabled?: boolean;
  discordServerPresets?: Partial<Record<PresetType, Partial<Preset>>>;
};

export const DEFAULT_DISCORD_PRESETS: Record<PresetType, Preset> = {
  minecraft: { ram: 2, disk: 10, cpu: 1 },
  nodejs: { ram: 1, disk: 5, cpu: 0.5 },
  python: { ram: 1, disk: 5, cpu: 0.5 }
};

const JWT_SECRET = process.env.JWT_SECRET || "jtg-panel-super-secret";
const PORT = Number(process.env.PORT || (process.env.NODE_ENV === "development" ? 3000 : 6767));
const creationLocks = new Set<string>();
let discordClient: Client | null = null;
let discordStarting = false;
let redeemingLinkCode = false;
let discordGeneration = 0;
let activeDiscordToken = "";
let connectingDiscordToken = "";
let discordMonitor: NodeJS.Timeout | null = null;
const liveConsoles = new Map<string, {
  serverId: string;
  message: Message;
  output: string;
  pending: string;
  interval: NodeJS.Timeout;
  listener: (serverId: string, text: string) => void;
}>();
const discordTokenPath = path.join(process.cwd(), ".data", "discord-bot-token");
const discordLogPath = path.join(process.cwd(), ".data", "discord-bot.log");
let discordLogQueue = Promise.resolve();

type DiscordBotStatus = { connected: boolean; error?: string };
type DiscordLogLevel = "INFO" | "WARN" | "ERROR";

const redactDiscordToken = (message: string) =>
  [process.env.DISCORD_BOT_TOKEN, activeDiscordToken, connectingDiscordToken]
    .filter((token): token is string => Boolean(token))
    .reduce((safeMessage, token) => safeMessage.split(token).join("[redacted]"), message);

export const recordDiscordBotLog = (level: DiscordLogLevel, message: string) => {
  const line = `${new Date().toISOString()} [${level}] ${redactDiscordToken(message).replace(/[\r\n]+/g, " ")}`;
  if (level === "ERROR") console.error(`[Discord] ${line}`);
  else if (level === "WARN") console.warn(`[Discord] ${line}`);
  else console.log(`[Discord] ${line}`);

  discordLogQueue = discordLogQueue.then(async () => {
    await fs.ensureDir(path.dirname(discordLogPath));
    try {
      const stat = await fs.stat(discordLogPath);
      if (stat.size > 512 * 1024) {
        const content = await fs.readFile(discordLogPath, "utf8");
        const tail = content.slice(-256 * 1024);
        const firstNewline = tail.indexOf("\n");
        await fs.writeFile(discordLogPath, firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail, { mode: 0o600 });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await fs.appendFile(discordLogPath, `${line}\n`, { mode: 0o600 });
    await fs.chmod(discordLogPath, 0o600);
  }).catch(error => {
    console.error("[Discord] Could not write bot log:", error);
  });
  return discordLogQueue;
};

export const getDiscordBotLogs = async (limit = 150) => {
  try {
    const content = await fs.readFile(discordLogPath, "utf8");
    return content.split(/\r?\n/).filter(Boolean).slice(-limit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
};

const getPresets = (settings: DiscordSettings): Record<PresetType, Preset> => {
  const saved = settings.discordServerPresets || {};
  return Object.fromEntries(
    Object.entries(DEFAULT_DISCORD_PRESETS).map(([type, defaults]) => {
      const preset = saved[type as PresetType] || {};
      return [type, {
        ram: Number(preset.ram ?? defaults.ram),
        disk: Number(preset.disk ?? defaults.disk),
        cpu: Number(preset.cpu ?? defaults.cpu)
      }];
    })
  ) as Record<PresetType, Preset>;
};

const getServerChoices = async (): Promise<ServerChoice[]> => {
  const nests = await getEggNests();
  const eggs = nests.flatMap(nest => nest.eggs);
  const seenMinecraftIds = new Set<string>();
  const minecraftChoices = eggs
    .filter(egg => {
      if (egg.runtime !== "minecraft" || egg.id.length > 90 || seenMinecraftIds.has(egg.id)) return false;
      seenMinecraftIds.add(egg.id);
      return true;
    })
    .slice(0, 23)
    .map(egg => ({
      name: `${egg.name} (Minecraft)`.slice(0, 100),
      value: `minecraft:${egg.id}`,
      eggId: egg.id,
      nestId: egg.nestId,
      eggType: egg.type,
      presetType: "minecraft" as const
    }));
  const runtimeChoices = (["nodejs", "python"] as const).flatMap(id => {
    const egg = eggs.find(item => item.id === id && item.runtime === "generic" && item.type === id);
    if (!egg) return [];
    return [{
      name: egg.name.slice(0, 100),
      value: id,
      eggId: egg.id,
      nestId: egg.nestId,
      eggType: egg.type,
      presetType: id
    }];
  });
  const usedNames = new Set<string>();
  return [...minecraftChoices, ...runtimeChoices].map(choice => {
    if (!usedNames.has(choice.name)) {
      usedNames.add(choice.name);
      return choice;
    }
    const egg = eggs.find(item => item.id === choice.eggId && item.nestId === choice.nestId);
    const uniqueName = `${choice.name.slice(0, 85)} [${egg?.id.slice(0, 10) || choice.eggId.slice(0, 10)}]`;
    usedNames.add(uniqueName);
    return { ...choice, name: uniqueName };
  });
};

const resolveServerChoice = async (value: string): Promise<ServerChoice> => {
  const choices = await getServerChoices();
  const choice = choices.find(item =>
    item.value.toLowerCase() === value.toLowerCase() ||
    item.eggId.toLowerCase() === value.toLowerCase()
  );
  if (!choice) {
    throw new Error("Choose an available Minecraft software type, Node.js, or Python server.");
  }
  return choice;
};

const isDiscordEnabled = async () => {
  if (!await getDiscordToken()) return false;
  const settings = await readJSON("settings.json") as DiscordSettings | null;
  return settings?.discordBotEnabled !== false;
};

const getDiscordToken = async () => {
  try {
    const storedToken = (await fs.readFile(discordTokenPath, "utf8")).trim();
    if (storedToken) return storedToken;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return process.env.DISCORD_BOT_TOKEN || "";
};

export const isDiscordTokenConfigured = async () => Boolean(await getDiscordToken());

const getLinkedPanelUser = async (discordId: string) => {
  const users = await readJSON("users.json") || [];
  return users.find((user: any) => user.discordId === discordId) || null;
};

const getOwnedServers = async (panelUserId: string) => {
  const servers = await readJSON("servers.json") || [];
  return servers.filter((server: any) => server.owner === panelUserId);
};

const getPanelRequestError = (error: unknown, endpoint: string) => {
  if (!axios.isAxiosError(error)) {
    return error instanceof Error ? error.message : "The panel request failed.";
  }
  const status = error.response?.status;
  const body = error.response?.data;
  const detail = typeof body === "string"
    ? body.trimStart().startsWith("<") ? "" : body
    : body && typeof body === "object"
      ? String(body.error || body.message || "")
      : "";
  const safeDetail = detail.replace(/[\r\n]+/g, " ").slice(0, 500);
  if (status) {
    return `Panel ${endpoint} request failed (HTTP ${status})${safeDetail ? `: ${safeDetail}` : "."}`;
  }
  return `Could not reach the panel for ${endpoint}${error.message ? `: ${error.message}` : "."}`;
};

const requestAsPanelUser = async (
  panelUser: any,
  method: "POST" | "DELETE" | "PUT",
  endpoint: string,
  body?: Record<string, number>
) => {
  const token = jwt.sign(
    { id: panelUser.id, role: panelUser.role, passwordVersion: panelUser.passwordVersion || 0 },
    JWT_SECRET,
    { expiresIn: "60s" }
  );
  try {
    const { data } = await axios.request({
      method,
      url: `http://127.0.0.1:${PORT}/api/servers/${endpoint.split("/").map(encodeURIComponent).join("/")}`,
      headers: { Authorization: `Bearer ${token}` },
      data: body,
      timeout: 0
    });
    return data;
  } catch (error) {
    const message = getPanelRequestError(error, endpoint);
    await recordDiscordBotLog("ERROR", message);
    throw new Error(message);
  }
};

const getOwnedServer = async (discordId: string, serverId: string) => {
  const panelUser = await getLinkedPanelUser(discordId);
  if (!panelUser) throw new Error("Link your panel account first with /link.");
  const servers = await getOwnedServers(panelUser.id);
  const server = servers.find((item: any) => item.id === serverId);
  if (!server) throw new Error("That server was not found on your linked panel account.");
  return { panelUser, server };
};

const stopLiveConsole = async (discordId: string, notify = true) => {
  const session = liveConsoles.get(discordId);
  if (!session) return false;
  clearInterval(session.interval);
  panelEvents.off("log", session.listener);
  liveConsoles.delete(discordId);
  if (notify) {
    try {
      await session.message.edit(`Live console for **${session.serverId}** stopped.`);
    } catch (error) {
      await recordDiscordBotLog("WARN", `Could not update stopped console DM for ${discordId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return true;
};

const showManageServer = async (discordUser: User, server: any) => {
  const serverName = String(server.name || "Unnamed server").slice(0, 100);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`manage:start:${server.id}`).setLabel("Start").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`manage:restart:${server.id}`).setLabel("Restart").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`manage:stop:${server.id}`).setLabel("Stop").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`manage:console:${server.id}`).setLabel("Live console").setStyle(ButtonStyle.Secondary)
  );
  await discordUser.send({
    content: `Manage **${serverName}**\nID: \`${server.id}\`\nStatus: **${server.status || "unknown"}**`,
    components: [row]
  });
};

const startManageFlow = async (discordUser: User) => {
  const panelUser = await getLinkedPanelUser(discordUser.id);
  if (!panelUser) throw new Error("Link your panel account first with /link.");
  const servers = await getOwnedServers(panelUser.id);
  if (servers.length === 0) throw new Error("You do not own any servers to manage.");
  if (servers.length === 1) {
    await showManageServer(discordUser, servers[0]);
    return 1;
  }

  const visibleServers = servers.slice(0, 25);
  const select = new StringSelectMenuBuilder()
    .setCustomId("manage:select")
    .setPlaceholder("Choose which server to manage")
    .addOptions(visibleServers.map((server: any) => ({
      label: String(server.name || "Unnamed server").slice(0, 100),
      description: `ID: ${server.id}`.slice(0, 100),
      value: String(server.id)
    })));
  await discordUser.send({
    content: `You have ${servers.length} servers. Which one do you want to manage?${servers.length > 25 ? " Showing the first 25." : ""}`,
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)]
  });
  return servers.length;
};

const requestServerDeletion = async (discordUser: User, serverId: string) => {
  if (!serverId || serverId.length > 100) throw new Error("Provide a valid server ID.");
  const panelUser = await getLinkedPanelUser(discordUser.id);
  if (!panelUser) throw new Error("Link your panel account first with /link.");
  const servers = await readJSON("servers.json") || [];
  const server = servers.find((item: any) => item.id === serverId);
  if (!server) throw new Error("Server not found.");
  if (panelUser.role !== "admin" && panelUser.role !== "owner" && server.owner !== panelUser.id) {
    throw new Error("You can only delete servers you own.");
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`delete:confirm:${server.id}`).setLabel("Confirm delete").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`delete:cancel:${server.id}`).setLabel("Cancel").setStyle(ButtonStyle.Secondary)
  );
  await discordUser.send({
    content: `Permanently delete **${server.name}** (\`${server.id}\`) and its files? This cannot be undone.`,
    components: [row]
  });
};

const listUserServerIds = async (actorDiscordId: string, targetDiscordId: string) => {
  const actor = await getLinkedPanelUser(actorDiscordId);
  if (!actor || (actor.role !== "admin" && actor.role !== "owner")) {
    throw new Error("Only linked panel administrators can look up another user's server IDs.");
  }
  const target = await getLinkedPanelUser(targetDiscordId);
  if (!target) throw new Error("That Discord member has not linked a panel account.");
  const servers = await getOwnedServers(target.id);
  if (!servers.length) return "That user has no servers.";
  return servers.slice(0, 20).map((server: any) =>
    `**${server.name}** — \`${server.id}\` (${server.status || "unknown"})`
  ).join("\n");
};

const upgradeUserServer = async (
  actorDiscordId: string,
  targetDiscordId: string,
  serverId: string,
  resources: Preset
) => {
  const actor = await getLinkedPanelUser(actorDiscordId);
  if (!actor || (actor.role !== "admin" && actor.role !== "owner")) {
    throw new Error("Only linked panel administrators can upgrade another user's server.");
  }
  const target = await getLinkedPanelUser(targetDiscordId);
  if (!target) throw new Error("That Discord member has not linked a panel account.");
  const servers = await getOwnedServers(target.id);
  const server = servers.find((item: any) => item.id === serverId);
  if (!server) throw new Error("That server ID does not belong to the selected user.");
  if (resources.ram < Number(server.ram) ||
      resources.disk < Number(server.disk) ||
      Math.round(resources.cpu * 100) < Number(server.cpu)) {
    throw new Error("An upgrade cannot lower any resource limit. Keep RAM, disk, and CPU at least at their current values.");
  }
  if (resources.ram === Number(server.ram) &&
      resources.disk === Number(server.disk) &&
      Math.round(resources.cpu * 100) === Number(server.cpu)) {
    throw new Error("At least one resource must be increased.");
  }

  const updatedServer = await requestAsPanelUser(actor, "PUT", `${server.id}/resources`, {
    ram: resources.ram,
    disk: resources.disk,
    cpu: Math.round(resources.cpu * 100)
  });
  return updatedServer;
};

const validResources = (resources: Preset) =>
  Number.isFinite(resources.ram) && resources.ram >= 1 && resources.ram <= 128 &&
  Number.isFinite(resources.disk) && resources.disk >= 1 && resources.disk <= 2048 &&
  Number.isFinite(resources.cpu) && resources.cpu >= 0.1 && resources.cpu <= 64;

const readUpgradeArgs = (args: string[]) => {
  const match = args[0]?.match(/^<@!?(\d+)>$/);
  const serverId = args[1];
  const resources = {
    ram: Number(args[2]),
    disk: Number(args[3]),
    cpu: Number(args[4])
  };
  if (!match || !serverId || !validResources(resources)) {
    throw new Error("Usage: !supgrade @user <server-id> <new RAM GB> <new disk GB> <new CPU cores>");
  }
  return { targetDiscordId: match[1], serverId, resources };
};

const startLiveConsole = async (discordUser: User, serverId: string) => {
  const { server } = await getOwnedServer(discordUser.id, serverId);
  const serverName = String(server.name || "Unnamed server").slice(0, 100);
  await stopLiveConsole(discordUser.id, false);
  const message = await discordUser.send(
    `Live console for **${serverName}** (\`${server.id}\`).\n` +
    "Updates appear here; send `!stop` to stop the live console."
  );
  const session = {
    serverId,
    message,
    output: "",
    pending: "",
    interval: undefined as unknown as NodeJS.Timeout,
    listener: (_serverId: string, text: string) => {}
  };
  session.listener = (loggedServerId, text) => {
    if (loggedServerId !== serverId) return;
    session.pending += String(text).replace(/\x1b\[[0-9;]*m/g, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
    if (session.pending.length > 5000) session.pending = session.pending.slice(-5000);
  };
  session.interval = setInterval(() => {
    if (!session.pending) return;
    session.output = `${session.output}${session.pending}`.slice(-1450);
    session.pending = "";
    void message.edit(
      `Live console for **${serverName}** (\`${server.id}\`)\n` +
      "```text\n" + session.output + "\n```\n" +
      "Send `!stop` to stop updates."
    ).catch(error => {
      void recordDiscordBotLog("WARN", `Could not update live console DM for ${discordUser.id}: ${error instanceof Error ? error.message : String(error)}`);
      void stopLiveConsole(discordUser.id, false);
    });
  }, 2000);
  panelEvents.on("log", session.listener);
  liveConsoles.set(discordUser.id, session);
};

const LINK_INSTRUCTIONS =
  "To link your panel account, open its Account page and generate a Discord link code. Then send `!link <code>` here in this DM. The code expires in 10 minutes. Never send your panel password or email in Discord.";

const startAccountLink = async (discordUser: User) => {
  const linkedUser = await getLinkedPanelUser(discordUser.id);
  if (linkedUser) return { linked: true, messaged: false };
  await discordUser.send(LINK_INSTRUCTIONS);
  return { linked: false, messaged: true };
};

export const redeemDiscordLinkCode = async (discordId: string, code: string) => {
  const normalizedCode = String(code || "").trim();
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(normalizedCode)) {
    throw new Error("That link code is invalid or expired. Generate a fresh code in your panel account.");
  }
  if (redeemingLinkCode) throw new Error("Another Discord account link is being processed. Try again in a moment.");

  redeemingLinkCode = true;
  try {
    const codeHash = crypto.createHash("sha256").update(normalizedCode).digest("hex");
    const linkCodes = await readJSON("discord-link-codes.json") || [];
    const codeIndex = linkCodes.findIndex((entry: any) =>
      entry.codeHash === codeHash && new Date(entry.expiresAt).getTime() > Date.now()
    );
    if (codeIndex === -1) {
      throw new Error("That link code is invalid or expired. Generate a fresh code in your panel account.");
    }

    const users = await readJSON("users.json") || [];
    const user = users.find((entry: any) => entry.id === linkCodes[codeIndex].userId);
    if (!user) throw new Error("The panel account for this code no longer exists.");
    if (users.some((entry: any) => entry.id !== user.id && entry.discordId === discordId)) {
      throw new Error("This Discord account is already linked to another panel account.");
    }
    if (user.discordId && user.discordId !== discordId) {
      throw new Error("This panel account is already linked to a different Discord account. Unlink it first.");
    }

    user.discordId = discordId;
    linkCodes.splice(codeIndex, 1);
    await writeJSON("users.json", users);
    await writeJSON("discord-link-codes.json", linkCodes);
    return user.username;
  } finally {
    redeemingLinkCode = false;
  }
};

const getAvailablePort = async () => {
  const servers = await readJSON("servers.json") || [];
  const usedPorts = new Set(servers.map((server: any) => Number(server.port)));
  for (let port = 30000; port <= 60000; port++) {
    if (!usedPorts.has(port)) return port;
  }
  throw new Error("No free server ports are available.");
};

const provisionPanelServer = async (
  owner: any,
  serverChoice: ServerChoice,
  resources: Preset,
  markFreeServer: boolean,
  actingAdmin?: any
) => {
  const users = await readJSON("users.json") || [];
  const admin = actingAdmin || users.find((user: any) => user.role === "owner" || user.role === "admin");
  if (!admin || (admin.role !== "owner" && admin.role !== "admin")) {
    throw new Error("No active panel administrator is available to provision servers.");
  }
  if (!users.some((user: any) => user.id === owner.id)) {
    throw new Error("That Discord member must link an existing panel account first.");
  }

  const port = await getAvailablePort();
  const suffix = Math.random().toString(36).slice(2, 7);
  const safeOwner = String(owner.username || "user").toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 20);
  const typeLabel = serverChoice.presetType === "nodejs"
    ? "node"
    : serverChoice.presetType === "python"
      ? "python"
      : serverChoice.eggId.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 20);
  const name = `${typeLabel}-${safeOwner}-${suffix}`;
  const token = jwt.sign(
    { id: admin.id, role: admin.role, passwordVersion: admin.passwordVersion || 0 },
    JWT_SECRET,
    { expiresIn: "60s" }
  );

  const { data } = await axios.post(`http://127.0.0.1:${PORT}/api/servers`, {
    name,
    ram: resources.ram,
    disk: resources.disk,
    cpu: Math.round(resources.cpu * 100),
    port,
    type: serverChoice.eggType,
    eggId: serverChoice.eggId,
    nestId: serverChoice.nestId,
    ownerId: owner.id,
    discordFreeServer: markFreeServer,
    enforceResourceLimits: true
  }, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 0
  });
  return data;
};

const notifyServerCreated = async (
  discordId: string,
  serverChoice: ServerChoice,
  server: any,
  createdByAdmin: boolean
) => {
  try {
    if (!discordClient) throw new Error("Discord bot client is unavailable.");
    const recipient = await discordClient.users.fetch(discordId);
    const creationMessage = createdByAdmin
      ? "An administrator created a server for you."
      : "Your free server has been created.";
    await recipient.send(
      `${creationMessage}\n` +
      `Type: **${serverChoice.name}**\n` +
      `Server: **${server.name}**\n` +
      `Server ID: \`${server.id}\`\n` +
      "Open your panel to manage it."
    );
    await recordDiscordBotLog("INFO", `Sent server-created DM to Discord user ${discordId} for server ${server.id}.`);
  } catch (error) {
    await recordDiscordBotLog(
      "WARN",
      `Could not DM Discord user ${discordId} about server ${server?.id}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
};

const createFreeServer = async (discordId: string, serverChoice: ServerChoice) => {
  if (!await isDiscordEnabled()) throw new Error("Discord server creation is disabled by the panel administrator.");
  const owner = await getLinkedPanelUser(discordId);
  if (!owner) throw new Error("Link your existing panel account first with /link. Generate a code from your panel account page.");

  if (creationLocks.has(owner.id)) throw new Error("Your server request is already being processed.");
  creationLocks.add(owner.id);
  try {
    const servers = await readJSON("servers.json") || [];
    if (servers.some((server: any) => server.owner === owner.id && server.discordFreeServer)) {
      throw new Error("You have already claimed your free server.");
    }

    const settings = await readJSON("settings.json") as DiscordSettings | null || {};
    const preset = getPresets(settings)[serverChoice.presetType];
    const server = await provisionPanelServer(owner, serverChoice, preset, true);
    await notifyServerCreated(discordId, serverChoice, server, false);
    return server;
  } finally {
    creationLocks.delete(owner.id);
  }
};

const createAdminServer = async (
  actorDiscordId: string,
  targetDiscordId: string,
  serverChoice: ServerChoice,
  resources: Preset
) => {
  if (!await isDiscordEnabled()) throw new Error("Discord server creation is disabled by the panel administrator.");
  const actor = await getLinkedPanelUser(actorDiscordId);
  if (!actor || (actor.role !== "admin" && actor.role !== "owner")) {
    throw new Error("Only linked panel administrators can use this command.");
  }
  const target = await getLinkedPanelUser(targetDiscordId);
  if (!target) throw new Error("That Discord member must link an existing panel account first.");
  const server = await provisionPanelServer(target, serverChoice, resources, false, actor);
  await notifyServerCreated(targetDiscordId, serverChoice, server, true);
  return server;
};

const readAdminServerArgs = async (args: string[]) => {
  const match = args[0]?.match(/^<@!?(\d+)>$/);
  const type = args[1];
  const resources = {
    ram: Number(args[2]),
    disk: Number(args[3]),
    cpu: Number(args[4])
  };
  if (!match || !type || !validResources(resources)) {
    throw new Error("Usage: !screate @member <software> <ram GB> <disk GB> <cpu cores> (for example: paper, spigot, nodejs, python)");
  }
  return { targetDiscordId: match[1], serverChoice: await resolveServerChoice(type), resources };
};

const serverTypeOption = (
  builder: SlashCommandOptionsOnlyBuilder,
  choices: ServerChoice[]
) => builder.addStringOption(option =>
  option.setName("type")
    .setDescription("Minecraft software, Node.js, or Python")
    .setRequired(true)
    .addChoices(...choices.map(({ name, value }) => ({ name, value })))
);

const replyWithError = async (interaction: ChatInputCommandInteraction, error: unknown) => {
  const message = error instanceof Error ? error.message : "The request failed.";
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(message);
  } else {
    await interaction.reply({ content: message, ephemeral: interaction.inGuild() });
  }
};

const handleComponentInteraction = async (interaction: ButtonInteraction | StringSelectMenuInteraction) => {
  const [scope, action, serverId] = interaction.customId.split(":");
  await interaction.deferUpdate();

  try {
    if (interaction.isStringSelectMenu() && scope === "manage" && action === "select") {
      const { server } = await getOwnedServer(interaction.user.id, interaction.values[0]);
      await showManageServer(interaction.user, server);
      return;
    }

    if (!interaction.isButton() || !serverId) return;

    if (scope === "delete") {
      if (action === "cancel") {
        await interaction.message.edit({ content: `Deletion cancelled for server \`${serverId}\`.`, components: [] });
        return;
      }
      if (action === "confirm") {
        const panelUser = await getLinkedPanelUser(interaction.user.id);
        if (!panelUser) throw new Error("Link your panel account first with /link.");
        await requestAsPanelUser(panelUser, "DELETE", serverId);
        for (const [discordId, session] of liveConsoles) {
          if (session.serverId === serverId) await stopLiveConsole(discordId, false);
        }
        await interaction.message.edit({ content: `Server \`${serverId}\` and its files were deleted.`, components: [] });
        return;
      }
    }

    if (scope === "manage" && ["start", "restart", "stop", "console"].includes(action)) {
      const { panelUser, server } = await getOwnedServer(interaction.user.id, serverId);
      if (action === "console") {
        await startLiveConsole(interaction.user, server.id);
        return;
      }
      const result = await requestAsPanelUser(panelUser, "POST", `${server.id}/${action}`);
      if (action === "stop") await stopLiveConsole(interaction.user.id, false);
      const status = result?.message || `Server ${action} request completed.`;
      await interaction.user.send(`**${server.name}**: ${status}`);
      return;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "The request failed.";
    await recordDiscordBotLog("WARN", `Discord component action failed for ${interaction.user.id}: ${message}`);
    try {
      await interaction.user.send(`Could not complete that action: ${message}`);
    } catch (sendError) {
      await recordDiscordBotLog("WARN", `Could not DM component error to ${interaction.user.id}: ${sendError instanceof Error ? sendError.message : String(sendError)}`);
    }
  }
};

const handleInteraction = async (interaction: ChatInputCommandInteraction) => {
  try {
    if (interaction.commandName === "link") {
      if (!interaction.inGuild()) {
        await interaction.reply({ content: LINK_INSTRUCTIONS, ephemeral: true });
        return;
      }
      try {
        const result = await startAccountLink(interaction.user);
        const message = result.linked
          ? "This Discord account is already linked to a panel account. Unlink it from that panel account before linking again."
          : "I sent the secure linking instructions to your DMs.";
        await interaction.reply({ content: message, ephemeral: true });
      } catch (error) {
        console.warn("[Discord] Unable to DM account-link instructions:", error);
        await interaction.reply({
          content: "I could not DM you. Enable direct messages from server members, then run /link again.",
          ephemeral: true
        });
      }
      return;
    }

    if (interaction.commandName === "manage") {
      const count = await startManageFlow(interaction.user);
      if (interaction.inGuild()) {
        await interaction.reply({ content: `I sent your ${count === 1 ? "server controls" : "server list"} to your DMs.`, ephemeral: true });
      } else {
        await interaction.reply({ content: "Your server controls were sent above." });
      }
      return;
    }

    if (interaction.commandName === "delete-server") {
      const serverId = interaction.options.getString("id", true);
      await requestServerDeletion(interaction.user, serverId);
      if (interaction.inGuild()) {
        await interaction.reply({ content: "I sent a deletion confirmation to your DMs.", ephemeral: true });
      } else {
        await interaction.reply({ content: "I sent a deletion confirmation above." });
      }
      return;
    }

    if (interaction.commandName === "supgrade") {
      await interaction.deferReply({ ephemeral: true });
      const target = interaction.options.getUser("member", true);
      const serverId = interaction.options.getString("server-id", true);
      const resources = {
        ram: interaction.options.getNumber("ram", true),
        disk: interaction.options.getNumber("disk", true),
        cpu: interaction.options.getNumber("cpu", true)
      };
      if (!validResources(resources)) {
        throw new Error("RAM must be 1-128 GB, disk 1-2048 GB, and CPU 0.1-64 cores.");
      }
      const server = await upgradeUserServer(interaction.user.id, target.id, serverId, resources);
      await interaction.editReply(
        `Upgraded **${server.name}** for <@${target.id}>: ` +
        `${resources.ram} GB RAM, ${resources.disk} GB disk, ${resources.cpu} CPU cores. ` +
        (server.runtimeType === "local"
          ? "RAM and CPU limits are not enforced in Local runtime."
          : "The server is stopped; start it again to use the new limits.")
      );
      return;
    }

    if (!interaction.inGuild()) {
      await interaction.reply({ content: "Use this command in a Discord server.", ephemeral: true });
      return;
    }

    if (interaction.commandName === "free-server") {
      await interaction.deferReply({ ephemeral: true });
      const type = interaction.options.getString("type", true);
      const serverChoice = await resolveServerChoice(type);
      const server = await createFreeServer(interaction.user.id, serverChoice);
      await interaction.editReply(`Your ${serverChoice.name} server **${server.name}** is ready. Server ID: \`${server.id}\`.`);
      return;
    }

    if (interaction.commandName === "screate") {
      await interaction.deferReply({ ephemeral: true });
      const target = interaction.options.getUser("member", true);
      const type = interaction.options.getString("type", true);
      const serverChoice = await resolveServerChoice(type);
      const resources = {
        ram: interaction.options.getNumber("ram", true),
        disk: interaction.options.getNumber("disk", true),
        cpu: interaction.options.getNumber("cpu", true)
      };
      if (!validResources(resources)) throw new Error("RAM must be 1-128 GB, disk 1-2048 GB, and CPU 0.1-64 cores.");
      const server = await createAdminServer(interaction.user.id, target.id, serverChoice, resources);
      await interaction.editReply(`Created **${server.name}** for <@${target.id}>. Server ID: \`${server.id}\`.`);
    }
  } catch (error) {
    await replyWithError(interaction, error);
  }
};

const handleMessage = async (message: Message) => {
  if (message.author.bot) return;
  const [command, ...args] = message.content.trim().split(/\s+/);
  if (!message.guild) {
    if (command === "!link") {
      try {
        if (!args[0]) {
          if (await getLinkedPanelUser(message.author.id)) {
            await message.reply("This Discord account is already linked. Unlink it from your panel account before linking again.");
            return;
          }
          await message.reply(LINK_INSTRUCTIONS);
          return;
        }
        const username = await redeemDiscordLinkCode(message.author.id, args[0] || "");
        await message.reply(`Discord is now linked to panel account **${username}**.`);
      } catch (error) {
        await message.reply(error instanceof Error ? error.message : "The request failed.");
      }
    } else if (command === "!stop") {
      const stopped = await stopLiveConsole(message.author.id);
      if (!stopped) await message.reply("You do not have an active live console.");
    } else if (command === "!manage") {
      try {
        const count = await startManageFlow(message.author);
        await message.reply(count === 1 ? "Your server controls are ready." : "Choose the server you want to manage above.");
      } catch (error) {
        await message.reply(error instanceof Error ? error.message : "The request failed.");
      }
    } else if (command === "!delete-server") {
      try {
        if (!args[0]) throw new Error("Usage: !delete-server <server-id>");
        await requestServerDeletion(message.author, args[0]);
        await message.reply("Confirm or cancel the deletion using the buttons above.");
      } catch (error) {
        await message.reply(error instanceof Error ? error.message : "The request failed.");
      }
    } else if (command === "!id") {
      try {
        const targetId = args[0]?.match(/^<@!?(\d+)>$/)?.[1] || args[0];
        if (!targetId) throw new Error("Usage: !id @user");
        await message.reply(await listUserServerIds(message.author.id, targetId));
      } catch (error) {
        await message.reply(error instanceof Error ? error.message : "The request failed.");
      }
    } else if (command === "!supgrade") {
      try {
        const { targetDiscordId, serverId, resources } = readUpgradeArgs(args);
        const server = await upgradeUserServer(message.author.id, targetDiscordId, serverId, resources);
        await message.reply(
          `Upgraded **${server.name}** for <@${targetDiscordId}>: ` +
          `${resources.ram} GB RAM, ${resources.disk} GB disk, ${resources.cpu} CPU cores. ` +
          (server.runtimeType === "local"
            ? "RAM and CPU limits are not enforced in Local runtime."
            : "The server is stopped; start it again to use the new limits.")
        );
      } catch (error) {
        await message.reply(error instanceof Error ? error.message : "The request failed.");
      }
    }
    return;
  }
  if (!message.content.startsWith("!")) return;

  try {
    if (command === "!link") {
      try {
        const result = await startAccountLink(message.author);
        await message.reply(result.linked
          ? "This Discord account is already linked. Unlink it from your panel account before linking again."
          : "I sent the secure linking instructions to your DMs.");
      } catch (error) {
        console.warn("[Discord] Unable to DM account-link instructions:", error);
        await message.reply("I could not DM you. Enable direct messages from server members, then run !link again.");
      }
    } else if (command === "!screate") {
      const { targetDiscordId, serverChoice, resources } = await readAdminServerArgs(args);
      const server = await createAdminServer(message.author.id, targetDiscordId, serverChoice, resources);
      await message.reply(`Created **${server.name}** for <@${targetDiscordId}>. Server ID: \`${server.id}\`.`);
    } else if (command === "!free-servers" || command === "!free-server") {
      if (!args[0]) {
        throw new Error("Usage: !free-servers <software-id> (for example: paper, spigot, nodejs, python)");
      }
      const serverChoice = await resolveServerChoice(args[0]);
      const server = await createFreeServer(message.author.id, serverChoice);
      await message.reply(`Your ${serverChoice.name} server **${server.name}** is ready. Server ID: \`${server.id}\`.`);
    } else if (command === "!manage") {
      const count = await startManageFlow(message.author);
      await message.reply(`I sent ${count === 1 ? "your server controls" : "your server list"} to your DMs.`);
    } else if (command === "!delete-server") {
      if (!args[0]) throw new Error("Usage: !delete-server <server-id>");
      await requestServerDeletion(message.author, args[0]);
      await message.reply("I sent a deletion confirmation to your DMs.");
    } else if (command === "!id") {
      const targetId = args[0]?.match(/^<@!?(\d+)>$/)?.[1] || args[0];
      if (!targetId) throw new Error("Usage: !id @user");
      const serverList = await listUserServerIds(message.author.id, targetId);
      await message.author.send(serverList);
      await message.reply("I sent the server IDs to your DMs.");
    }
  } catch (error) {
    await message.reply(error instanceof Error ? error.message : "The request failed.");
  }
};

const buildSlashCommands = async () => {
  const choices = await getServerChoices();
  return [
    new SlashCommandBuilder()
      .setName("link")
      .setDescription("Get private instructions for linking your panel account"),
    new SlashCommandBuilder()
      .setName("manage")
      .setDescription("Get private controls for your linked panel servers"),
    new SlashCommandBuilder()
      .setName("delete-server")
      .setDescription("Delete one of your panel servers")
      .addStringOption(option => option.setName("id").setDescription("Server ID to delete").setRequired(true)),
    new SlashCommandBuilder()
      .setName("supgrade")
      .setDescription("Upgrade a linked user's server resources")
      .addUserOption(option => option.setName("member").setDescription("Discord user who owns the server").setRequired(true))
      .addStringOption(option => option.setName("server-id").setDescription("Server ID").setRequired(true))
      .addNumberOption(option => option.setName("ram").setDescription("New RAM in GB").setMinValue(1).setMaxValue(128).setRequired(true))
      .addNumberOption(option => option.setName("disk").setDescription("New disk in GB").setMinValue(1).setMaxValue(2048).setRequired(true))
      .addNumberOption(option => option.setName("cpu").setDescription("New CPU cores").setMinValue(0.1).setMaxValue(64).setRequired(true)),
    serverTypeOption(new SlashCommandBuilder().setName("free-server").setDescription("Claim your one free server"), choices),
    serverTypeOption(new SlashCommandBuilder()
      .setName("screate")
      .setDescription("Create a server for a linked panel user")
      .addUserOption(option => option.setName("member").setDescription("Discord member who owns the server").setRequired(true)),
    choices)
      .addNumberOption(option => option.setName("ram").setDescription("RAM in GB").setMinValue(1).setMaxValue(128).setRequired(true))
      .addNumberOption(option => option.setName("disk").setDescription("Disk allocation in GB").setMinValue(1).setMaxValue(2048).setRequired(true))
      .addNumberOption(option => option.setName("cpu").setDescription("CPU cores").setMinValue(0.1).setMaxValue(64).setRequired(true))
  ].map(command => command.toJSON());
};

export const refreshDiscordCommands = async () => {
  if (!discordClient?.isReady()) return;
  await discordClient.application.commands.set(await buildSlashCommands());
};

export const refreshDiscordBot = async (restart = false): Promise<DiscordBotStatus> => {
  const token = await getDiscordToken();
  const shouldRun = await isDiscordEnabled();
  if (!shouldRun) {
    for (const discordId of liveConsoles.keys()) await stopLiveConsole(discordId, false);
    if (discordClient) {
      await discordClient.destroy();
      discordClient = null;
    }
    activeDiscordToken = "";
    return { connected: false };
  }
  if (!restart && discordClient?.isReady() && activeDiscordToken !== token) restart = true;
  const generation = restart ? ++discordGeneration : discordGeneration;
  if (restart && discordClient) {
    for (const discordId of liveConsoles.keys()) await stopLiveConsole(discordId, false);
    await discordClient.destroy();
    discordClient = null;
  }
  if (discordClient?.isReady()) return { connected: true };
  if (discordStarting) return { connected: false, error: "Bot connection is already in progress. Try again shortly." };

  const isDevPanel = (process.env.PANEL_TYPE === "dev" || process.env.PORT === "3000") && !process.env.FORCE_MAIN_PANEL;
  if (isDevPanel) return { connected: false, error: "The Discord bot only connects from the Main Panel process." };

  discordStarting = true;
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent
    ],
    partials: [Partials.Channel]
  });
  discordClient = client;
  client.on(Events.InteractionCreate, interaction => {
    if (interaction.isChatInputCommand()) void handleInteraction(interaction);
    else if (interaction.isButton() || interaction.isStringSelectMenu()) void handleComponentInteraction(interaction);
  });
  client.on(Events.MessageCreate, message => void handleMessage(message));
  client.once(Events.ClientReady, async readyClient => {
    try {
      await refreshDiscordCommands();
      void recordDiscordBotLog("INFO", `Connected as ${readyClient.user.tag}; slash commands registered.`);
    } catch (error) {
      void recordDiscordBotLog("ERROR", `Connected, but slash-command registration failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  client.once(Events.Error, error => {
    void recordDiscordBotLog("ERROR", `Discord client error: ${error.message}`);
  });

  connectingDiscordToken = token;
  let clearReadyTimeout = () => {};
  const readyPromise = new Promise<boolean>(resolve => {
    const timeout = setTimeout(() => resolve(false), 20000);
    timeout.unref();
    clearReadyTimeout = () => clearTimeout(timeout);
    client.once(Events.ClientReady, () => {
      clearReadyTimeout();
      resolve(true);
    });
  });

  try {
    await client.login(token);
    const connected = client.isReady() || await readyPromise;
    if (!connected) throw new Error("Discord gateway connection timed out. Check the bot's network access and enabled intents.");
    if (generation !== discordGeneration) {
      await client.destroy();
      if (discordClient === client) discordClient = null;
      return { connected: false, error: "The bot token changed while connecting. Try saving again." };
    }
    activeDiscordToken = token;
    return { connected: true };
  } catch (error) {
    clearReadyTimeout();
    const message = error instanceof Error ? error.message : "Unknown Discord connection error.";
    const safeMessage = token ? message.split(token).join("[redacted]") : message;
    await recordDiscordBotLog("ERROR", `Bot connection failed: ${safeMessage}`);
    await client.destroy();
    if (discordClient === client) discordClient = null;
    activeDiscordToken = "";
    return { connected: false, error: safeMessage };
  } finally {
    discordStarting = false;
    connectingDiscordToken = "";
  }
};

export const startDiscordBotMonitor = () => {
  const isDevPanel = (process.env.PANEL_TYPE === "dev" || process.env.PORT === "3000") && !process.env.FORCE_MAIN_PANEL;
  if (isDevPanel || discordMonitor) return;
  discordMonitor = setInterval(() => {
    void refreshDiscordBot().then(status => {
      if (status.error) void recordDiscordBotLog("WARN", `Bot monitor: ${status.error}`);
    }).catch(error => {
      void recordDiscordBotLog("ERROR", `Bot monitor failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, 10000);
  discordMonitor.unref();
};
