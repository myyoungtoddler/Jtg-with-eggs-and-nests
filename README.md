# JTG Panel

Made by Jishnu

## Quick Automated Setup (Recommended)

Run the automated management script:

```bash
bash install.sh
```

Menu Options:
1. **Install Panel** (Installs Node.js, Docker, PM2, dependencies, builds & starts on port 6767)
2. **Update Panel**
3. **Create Admin User**
4. **Restart Panel**
5. **Exit**

---

## Optional Discord Bot

When installing the Main Panel, answer **yes** to the Discord bot setup prompt and enter a bot token. The installer validates it with Discord and stores it in the local `.env` file with restricted permissions. Do not share or commit that file.

Invite the bot with the `bot` and `applications.commands` scopes. Enable the **Message Content Intent** in the Discord Developer Portal to use prefix commands (`!link` in a direct message and `!screate` in a server).

Users can run `/link` or `!link` in a Discord server to receive private linking instructions. They generate a one-time code on their panel Account page and send `!link <code>` to the bot in a DM. The bot never asks for panel passwords or email addresses. They can then claim one free server with `/free-server type`. Minecraft software is a required specific choice (for example Paper, Spigot, Fabric, or Forge), alongside Node.js and Python. The available Minecraft choices come from the panel's configured Minecraft eggs. Administrators whose Discord account is linked to a panel admin account can also create a server for another linked user with `/screate` or `!screate`:

```text
/screate member type ram disk cpu
!screate @member <software-id> <ram GB> <disk GB> <cpu cores>
```

For `!screate`, use a Minecraft egg ID such as `paper` or `spigot`, or use `nodejs` or `python`. Linked users can also claim their free server with `!free-servers <software-id>`, for example `!free-servers paper`.

After a free server is created or an administrator creates one for a linked user, the bot DMs that user the server name and ID. The user must allow DMs from the bot; failed notifications are recorded in the Discord bot logs.

Linked users can run `/manage` or `!manage` to get DM controls for their servers. If they own multiple servers, they choose one from the bot's DM menu, then use buttons to start, restart, stop, or view a live console. Send `!stop` in the bot DM to stop live console updates. Use `/delete-server <id>` or `!delete-server <id>` to request deletion; confirm it in DMs. Users can delete their own servers, while linked admins can delete any server. Linked admins can use `!id @user` (or a Discord user ID) to DM themselves the server IDs for that linked user.

Linked admins can upgrade another linked user's server with `/supgrade member server-id ram disk cpu` or `!supgrade @user <server-id> <new RAM GB> <new disk GB> <new CPU cores>`. The command only increases resources and rebuilds the container with the new RAM/CPU limits; the server will be left stopped and must be started again. Disk is updated as an allocation value, not a physical quota.

The bot token can be changed under **Admin Settings → Discord Bot**; it is validated with Discord before replacing the locally stored token. The Main Panel reads the protected token file from shared `.data` storage and connects or reconnects the bot. Recent connection, validation, and command errors appear in the same settings section, with the full bounded log stored in `.data/discord-bot.log`. Free-server RAM, disk allocation, and CPU presets are editable in the same section. Docker enforces RAM and CPU limits; disk is currently an allocation value and is not a physical quota.

---

## Manual Installation

1. Clone the repository:
   ```bash
   git clone https://github.com/myyoungtoddler/Jtg-with-eggs-and-nests.git
   cd Jtg-with-eggs-and-nests
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Build the application:
   ```bash
   npm run build
   ```

4. Create an admin user:
   ```bash
   npm run createuser
   ```

5. Start the server (Port 6767):
   ```bash
   npm run start
   ```

## Development

To run the panel in development mode on port 3000:

```bash
npm run dev
```

