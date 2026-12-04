import React, { useEffect, useState } from "react";
import axios from "axios";
import { Bot, Save } from "lucide-react";

type Preset = { ram: number; disk: number; cpu: number };
type Presets = Record<"minecraft" | "nodejs" | "python", Preset>;

const initialPresets: Presets = {
  minecraft: { ram: 2, disk: 10, cpu: 1 },
  nodejs: { ram: 1, disk: 5, cpu: 0.5 },
  python: { ram: 1, disk: 5, cpu: 0.5 }
};

const presetLabels: Record<keyof Presets, string> = {
  minecraft: "Minecraft (all software types)",
  nodejs: "Node.js",
  python: "Python"
};

export default function DiscordBotSettings() {
  const [configured, setConfigured] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [token, setToken] = useState("");
  const [presets, setPresets] = useState<Presets>(initialPresets);
  const [logs, setLogs] = useState<string[]>([]);
  const [logsError, setLogsError] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => {
    axios.get("/api/system/discord-bot")
      .then(({ data }) => {
        setConfigured(Boolean(data.configured));
        setEnabled(Boolean(data.enabled));
        setPresets({ ...initialPresets, ...data.presets });
      })
      .catch((error) => {
        setStatus({ text: error.response?.data?.error || "Could not load Discord bot settings.", error: true });
      });
  }, []);

  useEffect(() => {
    let active = true;
    const loadLogs = async () => {
      try {
        const { data } = await axios.get("/api/system/discord-bot/logs");
        if (active) {
          setLogs(Array.isArray(data.logs) ? data.logs : []);
          setLogsError("");
        }
      } catch (error: any) {
        if (active) setLogsError(error.response?.data?.error || "Could not load Discord bot logs.");
      }
    };

    void loadLogs();
    const interval = window.setInterval(() => void loadLogs(), 5000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, []);

  const updatePreset = (type: keyof Presets, field: keyof Preset, value: number) => {
    setPresets(current => ({
      ...current,
      [type]: { ...current[type], [field]: value }
    }));
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setIsSaving(true);
    setStatus(null);
    try {
      const { data } = await axios.put("/api/system/discord-bot", { enabled, presets, token });
      setConfigured(Boolean(data.configured));
      setEnabled(Boolean(data.enabled));
      setToken("");
      setStatus({
        text: data.connected
          ? token ? "Discord bot connected with the updated token." : "Discord bot settings saved; bot connected."
          : data.connectionPending
            ? data.connectionError
            : data.connectionError || "Discord bot settings saved; the bot is disabled.",
        error: Boolean(data.enabled && !data.connected && !data.connectionPending)
      });
    } catch (error: any) {
      setStatus({ text: error.response?.data?.error || "Could not save Discord bot settings.", error: true });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <section id="discord" className="scroll-mt-24 bg-card border border-border-subtle rounded-2xl p-6 md:p-8 shadow-xl">
      <h2 className="text-xl font-bold mb-3 flex items-center text-foreground">
        <Bot className="mr-3 text-theme-500 w-5 h-5" /> Discord Bot
      </h2>
      <p className="text-sm text-muted-foreground mb-6">
        Configure free-server presets. Only linked panel administrators can use `/screate` or `!screate`. Users can claim one free server with `/free-server`.
      </p>

      {!configured && (
        <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-300">
          No bot token is configured. Enter a valid Discord bot token below to connect the bot.
        </p>
      )}

      <form onSubmit={save} className="space-y-5">
        <label className="block text-sm text-muted-foreground">
          Discord bot token
          <input
            type="password"
            autoComplete="new-password"
            value={token}
            onChange={event => {
              const nextToken = event.target.value;
              setToken(nextToken);
              if (nextToken.trim()) setEnabled(true);
            }}
            placeholder={configured ? "Leave blank to keep the current token" : "Enter Discord bot token"}
            className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-foreground"
          />
          <span className="mt-1 block text-xs">Tokens are validated with Discord and never shown after saving.</span>
        </label>

        <label className="flex items-center justify-between gap-4 rounded-xl border border-border-subtle bg-muted/50 p-4">
          <span>
            <span className="block font-medium text-foreground">Enable Discord server commands</span>
            <span className="block text-xs text-muted-foreground mt-1">The bot will connect when enabled and a valid token is configured.</span>
          </span>
          <input
            type="checkbox"
            checked={enabled}
            disabled={!configured && !token.trim()}
            onChange={event => setEnabled(event.target.checked)}
            className="h-5 w-5 accent-theme-600"
          />
        </label>

        <div className="grid gap-4 md:grid-cols-3">
          {(Object.keys(presetLabels) as Array<keyof Presets>).map(type => (
            <fieldset key={type} className="rounded-xl border border-border-subtle bg-muted/40 p-4 space-y-3">
              <legend className="px-1 font-semibold text-foreground">{presetLabels[type]}</legend>
              {(["ram", "disk", "cpu"] as const).map(field => (
                <label key={field} className="block text-sm text-muted-foreground">
                  {field === "ram" ? "RAM (GB)" : field === "disk" ? "Disk allocation (GB)" : "CPU cores"}
                  <input
                    type="number"
                    min={field === "cpu" ? "0.1" : "1"}
                    max={field === "ram" ? "128" : field === "disk" ? "2048" : "64"}
                    step={field === "cpu" ? "0.1" : "1"}
                    required
                    value={presets[type][field]}
                    onChange={event => updatePreset(type, field, Number(event.target.value))}
                    className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-foreground"
                  />
                </label>
              ))}
            </fieldset>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          RAM and CPU limits are enforced when the panel uses Docker. Disk is the panel allocation value; physical disk quotas depend on host storage support.
        </p>

        <div className="rounded-xl border border-border-subtle bg-muted/40 p-4">
          <div className="mb-3 flex items-center justify-between gap-3">
            <div>
              <h3 className="font-semibold text-foreground">Discord bot logs</h3>
              <p className="text-xs text-muted-foreground">Recent activity and errors; refreshes automatically.</p>
            </div>
            <span className="text-xs text-muted-foreground">{logs.length} entries</span>
          </div>
          {logsError ? (
            <p className="text-sm text-red-400">{logsError}</p>
          ) : (
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-background p-3 font-mono text-xs text-muted-foreground">
              {logs.length ? logs.join("\n") : "No Discord bot activity logged yet."}
            </pre>
          )}
        </div>

        {status && (
          <p className={`text-sm ${status.error ? "text-red-400" : "text-green-400"}`}>{status.text}</p>
        )}
        <button
          type="submit"
          disabled={isSaving}
          className="inline-flex items-center gap-2 rounded-xl bg-theme-600 px-5 py-2.5 font-semibold text-white disabled:opacity-50"
        >
          <Save size={16} /> {isSaving ? "Saving..." : "Save Discord Settings"}
        </button>
      </form>
    </section>
  );
}
