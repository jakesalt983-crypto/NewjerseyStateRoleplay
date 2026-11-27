
const {
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');

const WELCOME_CHANNEL_ID = '1553342826585006150';

const DASHBOARD_CHANNEL_ID = '1553340526848122912';

function buildWelcomeContainer(member) {
  const config = require('../config.js');
  const serverName = (config.SERVER_NAME || member.guild.name).split('|')[0].trim();
  const dashboardURL = `https://discord.com/channels/${member.guild.id}/${DASHBOARD_CHANNEL_ID}`;

  return new ContainerBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `Hey ${member} welcome to **${serverName}**\n` +
        'We hope that you have a good journey with us!'
      )
    )
    .addSeparatorComponents(
      new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('welcome_member_count')
          .setLabel(String(member.guild.memberCount))
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true),
        new ButtonBuilder()
          .setLabel('Dashboard')
          .setStyle(ButtonStyle.Link)
          .setURL(dashboardURL)
      )
    );
}

module.exports = function registerWelcomeMessage(client) {
  client.on('guildMemberAdd', async member => {
    let channel;
    try {
      channel = await member.client.channels.fetch(WELCOME_CHANNEL_ID);
    } catch (err) {
      console.error('Failed to fetch welcome channel:', err);
      return;
    }

    try {
      await channel.send({
        flags: MessageFlags.IsComponentsV2,
        components: [buildWelcomeContainer(member)],

        allowedMentions: { users: [member.id] },
      });
    } catch (err) {
      console.error(`Failed to post welcome message for ${member.user.tag}:`, err);
    }
  });
};