# New Jersey ER:LC Staff Portal and Bot

The existing homepage is preserved. Clicking **Staff Portal** opens the separate dark navy portal in a new tab. Staff records, applications, moderation cases, reports, sessions, department messages, announcements, and shift adjustments are stored in SQLite at `data/staff-portal.sqlite`.

## Setup

1. Use Node.js 22.5 or newer and run `npm install` in this folder.
2. Copy `.env.example` to `.env` if you do not already have `.env`. Fill in `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_GUILD_ID`, and `ERLC_API_KEY`. Keep `.env` private; it is excluded by `.gitignore`.
3. In the Discord Developer Portal, enable the **Server Members Intent**. Under OAuth2, add the exact value in `DISCORD_REDIRECT_URI` to the redirect list. For local use, it is `http://localhost:3000/auth/discord/callback`.
4. Start the website and bot with `npm start`, then open `http://localhost:3000`. Slash command registration remains `npm run deploy`.

The provided owner account ID (`PORTAL_SUPERUSER_ID`) has full portal permissions. The provided HR role ID (`DISCORD_HR_ROLE_ID`) is used for the HR department. Other staff ranks are detected from the bot's live Discord role names, so separate IDs are not needed for each rank. The bot must be in the configured Discord server and have permission to read members and manage staff roles.

Admin and higher ranks have an **Ask our bot** panel with approved portal commands (`help`, `status`, `on duty`, `staff count`, `my quota`) and can schedule training with `training <title> | <date and time> | <location>`. Management, Director, and Foundership can also use `announce <message>` to publish a staff portal announcement. Commands are limited to those actions; arbitrary bot commands are not executed. Command and response history is stored in the website database and can only be viewed by Director and Foundership. A role named Director is recognized as a rank above Management; its quota currently defaults to 0 minutes until you choose a target.

## Staff ranks and weekly targets

Role names containing Staff or Moderator receive 2h 30m; Admin receives 2h; Management and IA receive 1h 30m; Higher receives 1h; Foundership receives 0m. Each weekly check records under-quota infractions in the private database and queues quota-met staff as promotion candidates. Promotion candidates require a reviewer because no automatic next-rank mapping was provided. The checker does not post Discord embeds or messages.

Foundership and Management can manage site records and adjust shift time. Staff role assignment, suspension, and termination update Discord roles when an authorized staff manager submits the action. Reports and evidence are protected by server-side access checks. Evidence uploads allow JPG, PNG, PDF, and text files up to 5 MB.

## Data and backups

SQLite is created automatically on first start. Back up `data/staff-portal.sqlite` regularly; `data/` is excluded from Git. The `shiftHistory.json` file, if present from an earlier bot version, is imported into SQLite without deleting or rewriting that original file. New completed shifts are kept in both the legacy file and SQLite during migration.

Roblox account linking is shown as Coming Soon. The portal does not currently change ER:LC in-game ranks; Discord promotion/demotion changes the selected Discord staff role.

Still to fill in (search `REPLACE_`):
- roles/autoRole.js      AUTO_ROLE_ID
- welcome/welcomeMessage.js  WELCOME_CHANNEL_ID

Banners: every *_BANNER_URL / *_BOTTOM_BANNER_URL is empty (= hidden). Paste image URLs to show them.
Custom emoji have been removed for now (see the reference doc for the full list to re-add later).
