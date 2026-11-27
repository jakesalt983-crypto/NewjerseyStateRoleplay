
const config = require('./config.js');
const { REST, Routes } = require('discord.js');
const fs = require('node:fs');
const { PANEL_COMMANDS } = require('./lib/prefixPanels.js');
const path = require('node:path');

const commands = [];
const commandsPath = path.join(__dirname, 'commands');
const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));

for (const file of commandFiles) {
  const loaded = require(path.join(commandsPath, file));

  for (const command of Array.isArray(loaded) ? loaded : [loaded]) {
    if ('data' in command && 'execute' in command) {

      if (PANEL_COMMANDS.includes(command.data.name)) continue;
      commands.push(command.data.toJSON());
    } else {
      console.warn(`[WARNING] Command at ${file} is missing "data" or "execute".`);
    }
  }
}

const rest = new REST().setToken(config.DISCORD_TOKEN);

(async () => {
  try {
    console.log(`Started refreshing ${commands.length} application (/) command(s).`);

    let data;
    if (config.GUILD_ID) {

      data = await rest.put(
        Routes.applicationGuildCommands(config.CLIENT_ID, config.GUILD_ID),
        { body: commands },
      );
    } else {

      data = await rest.put(
        Routes.applicationCommands(config.CLIENT_ID),
        { body: commands },
      );
    }

    console.log(`Successfully reloaded ${data.length} application (/) command(s).`);
  } catch (error) {
    console.error(error);
  }
})();