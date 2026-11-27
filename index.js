require('./lib/bannerGuard');
const config = require('./config.js');
const webAuth = require('./web-auth');
const fs = require('node:fs');
const path = require('node:path');
const { Client, Collection, GatewayIntentBits, MessageFlags, Partials, ActivityType, ContainerBuilder, TextDisplayBuilder } = require('discord.js');
const {
  createTicketChannel,
  buildCategoriesInfo,
  buildInquiryModal,
  buildCloseReasonModal,
  buildTicketIntroContainer,
  CATEGORIES,
  ALL_STAFF_ROLE_IDS,
} = require('./lib/ticketPanel.js');
const { getTicket, setClaim, closeTicket } = require('./store/tickets.js');
const { buildServerTOS, buildDiscordTOS } = require('./lib/serverInfo.js');
const { applySelfRoles } = require('./lib/selfRoles.js');
const { closeAndArchive } = require('./lib/transcripts.js');
const { PREFIX, PANEL_COMMANDS, normalizeName } = require('./lib/prefixPanels.js');
const { startApplication, handleDecision } = require('./lib/applicationFlow.js');
const { startInactivityChecker } = require('./lib/ticketInactivity.js');
const { handleSessionButton, restoreSessions, handleGiveawayButton, startGiveawayChecker, startHoneypot } = require('./commands/community.js');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
  ],

  partials: [Partials.Channel],
});

webAuth.startWebAuth(client);

client.commands = new Collection();
client.prefixCommands = new Map();

function noticeCard(title, body, color = 0x2b2d31) {
  return new ContainerBuilder()
    .setAccentColor(color)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### ${title}\n${body}`));
}
const privateNotice = (title, body, color = 0xed4245) => ({
  flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
  components: [noticeCard(title, body, color)],
});
const publicNotice = (title, body, color) => ({
  flags: MessageFlags.IsComponentsV2,
  components: [noticeCard(title, body, color)],
  allowedMentions: { parse: [] },
});

async function announce(interaction, payload) {
  await interaction.deferUpdate().catch(() => {});
  return interaction.channel.send(payload);
}

async function finishClose(interaction, reason) {
  const ticket = closeTicket(interaction.channelId);
  if (!ticket) return interaction.channel.delete('Ticket closed.').catch(() => {});
  return closeAndArchive({
    client: interaction.client,
    channel: interaction.channel,
    ticket,
    closedByUser: interaction.user,
    reason,
  });
}

const commandsPath = path.join(__dirname, 'commands');
const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));

for (const file of commandFiles) {
  const loaded = require(path.join(commandsPath, file));

  for (const command of Array.isArray(loaded) ? loaded : [loaded]) {
    if ('data' in command && 'execute' in command) {
      if (PANEL_COMMANDS.includes(command.data.name)) client.prefixCommands.set(normalizeName(command.data.name), command);
      else client.commands.set(command.data.name, command);
    } else {
      console.warn(`[WARNING] Command at ${file} is missing "data" or "execute".`);
    }
  }
}

client.once('clientReady', () => {
  console.log(`Logged in as ${client.user.tag}.`);

  client.user.setPresence({
    status: 'online',
    activities: [{
      type: ActivityType.Custom,
      name: 'Custom Status',
      state: '⛵ Powering New Jersey',
    }],
  });
});

require('./roles/autoRole.js')(client);
require('./welcome/welcomeMessage.js')(client);
startInactivityChecker(client);
restoreSessions(client);
startGiveawayChecker(client);
startHoneypot(client);

for (const cmd of client.commands.values()) {
  if (typeof cmd.init === 'function') cmd.init(client);
}

function prefixInteraction(message, member) {
  const quick = async payload => {
    const out = { ...payload };
    delete out.ephemeral;
    if (typeof out.flags === 'number') {
      out.flags &= ~MessageFlags.Ephemeral;
      if (!out.flags) delete out.flags;
    }
    const sent = await message.channel.send(out);
    setTimeout(() => sent.delete().catch(() => {}), 8000);
    return sent;
  };
  const noOption = () => null;
  return {
    client: message.client,
    guild: message.guild,
    guildId: message.guildId,
    channel: message.channel,
    channelId: message.channelId,
    member,
    user: message.author,
    options: { getString: noOption, getInteger: noOption, getNumber: noOption, getBoolean: noOption, getUser: noOption, getChannel: noOption, getRole: noOption, getSubcommand: noOption },
    replied: false,
    deferred: false,
    isChatInputCommand: () => true,
    reply: quick,
    followUp: quick,
    editReply: quick,
    deferReply: async () => {},
    deleteReply: async () => {},
  };
}

client.on('messageCreate', async message => {
  if (message.author.bot || !message.guild || !message.content.startsWith(PREFIX)) return;
  const word = message.content.slice(PREFIX.length).trim().split(/\s+/)[0];
  const command = client.prefixCommands.get(normalizeName(word || ''));
  if (!command) return;

  const member = message.member ?? await message.guild.members.fetch(message.author.id).catch(() => null);
  if (!member) return;
  message.delete().catch(() => {});

  try {
    await command.execute(prefixInteraction(message, member));
  } catch (err) {
    console.error(`[prefix] ${word} failed:`, err);
    message.channel.send(`Something went wrong running \`${PREFIX}${word}\`.`).then(m => setTimeout(() => m.delete().catch(() => {}), 8000)).catch(() => {});
  }
});

client.on('interactionCreate', async interaction => {

  if (interaction.isButton() && interaction.customId.startsWith('session_')) {
    return handleSessionButton(interaction);
  }
  if (interaction.isButton() && interaction.customId === 'giveaway_enter') {
    return handleGiveawayButton(interaction);
  }

  if (interaction.isButton() && interaction.customId === 'app_start') {
    return startApplication(interaction);
  }

  if (interaction.isButton() && (interaction.customId.startsWith('app_accept:') || interaction.customId.startsWith('app_deny:'))) {
    const decision = interaction.customId.startsWith('app_accept:') ? 'accept' : 'deny';
    return handleDecision(interaction, decision);
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'self_roles_select') {
    await interaction.deferReply({ ephemeral: true });
    return applySelfRoles(interaction);
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'server_info_tos_select') {
    const container = interaction.values[0] === 'discord_tos' ? buildDiscordTOS() : buildServerTOS();
    return interaction.reply({
      flags: MessageFlags.IsComponentsV2,
      components: [container],
      ephemeral: true,
    });
  }

  if (interaction.isButton() && interaction.customId === 'ticket_categories_info') {
    return interaction.reply({
      flags: MessageFlags.IsComponentsV2,
      components: [buildCategoriesInfo()],
      ephemeral: true,
    });
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'ticket_open_select') {
    return interaction.showModal(buildInquiryModal(interaction.values[0]));
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('ticket_inquiry_modal:')) {
    const categoryValue = interaction.customId.split(':')[1];
    const inquiry = interaction.fields.getTextInputValue('ticket_inquiry_input');
    await interaction.deferReply({ ephemeral: true });
    return createTicketChannel(interaction, categoryValue, inquiry);
  }

  if (interaction.isButton() && interaction.customId === 'ticket_claim') {
    const ticket = getTicket(interaction.channelId);
    const categoryRoleIds = ticket ? CATEGORIES[ticket.category]?.roleIds : null;
    const allowedRoleIds = categoryRoleIds || ALL_STAFF_ROLE_IDS;
    const isStaff = allowedRoleIds.some(id => interaction.member.roles.cache.has(id));

    if (!isStaff) {
      return interaction.reply(privateNotice('Staff only', `Only someone with ${allowedRoleIds.map(id => `<@&${id}>`).join(' or ')} can claim this ticket.`));
    }

    if (!ticket) {
      return interaction.reply(privateNotice('Ticket not tracked', "This channel isn't tracked as an open ticket (the bot may have restarted since it was created). Claiming is unavailable, but closing still works."));
    }

    if (ticket.claimedBy && ticket.claimedBy !== interaction.user.id) {
      return interaction.reply(privateNotice('Already claimed', `This ticket is already claimed by <@${ticket.claimedBy}>.`));
    }

    const nowClaiming = !ticket.claimedBy;
    setClaim(interaction.channelId, nowClaiming ? interaction.user.id : null);

    await interaction.deferUpdate();

    const category = CATEGORIES[ticket.category];
    const serverName = config.SERVER_NAME || interaction.guild?.name || 'Server';
    let openerMember;
    try {
      openerMember = await interaction.guild.members.fetch(ticket.userId);
    } catch {

      openerMember = {
        id: ticket.userId,
        joinedTimestamp: null,
        user: { username: 'unknown-user' },
        toString: () => `<@${ticket.userId}>`,
      };
    }

    const container = await buildTicketIntroContainer({
      serverName,
      member: openerMember,
      category,
      inquiry: ticket.inquiry,
      ticketId: ticket.ticketId,
      claimedBy: nowClaiming ? interaction.user.id : null,
      claimed: nowClaiming,
      createdAt: interaction.channel.createdTimestamp,
    });

    await interaction.editReply({
      flags: MessageFlags.IsComponentsV2,
      components: [container],
    });

    const notice = text => ({
      flags: MessageFlags.IsComponentsV2,
      components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(text))],
      allowedMentions: { users: [ticket.userId] },
    });
    return interaction.channel.send(notice(
      nowClaiming
        ? `<@${ticket.userId}>, your ticket has been claimed by ${interaction.user}, you will be assisted shortly.`
        : `<@${ticket.userId}>, ${interaction.user} has unclaimed your ticket. Another staff member will assist you shortly.`,
    ));
  }

  if (interaction.isButton() && interaction.customId === 'ticket_close_reason') {
    const ticket = getTicket(interaction.channelId);
    const isOpener = ticket && ticket.userId === interaction.user.id;
    const categoryRoleIds = ticket ? CATEGORIES[ticket.category]?.roleIds : null;
    const allowedRoleIds = categoryRoleIds || ALL_STAFF_ROLE_IDS;
    const isStaff = allowedRoleIds.some(id => interaction.member.roles.cache.has(id));

    if (!isOpener && !isStaff) {
      return interaction.reply(privateNotice('Not allowed', `Only the ticket opener or someone with ${allowedRoleIds.map(id => `<@&${id}>`).join(' or ')} can close this ticket.`));
    }

    return interaction.showModal(buildCloseReasonModal());
  }

  if (interaction.isModalSubmit() && interaction.customId === 'ticket_close_reason_modal') {
    const reason = interaction.fields.getTextInputValue('ticket_close_reason_input');

    await interaction.deferUpdate().catch(() => {});
    await finishClose(interaction, reason);
    return;
  }

  if (interaction.isButton() && interaction.customId === 'ticket_close') {
    const ticket = getTicket(interaction.channelId);
    const isOpener = ticket && ticket.userId === interaction.user.id;
    const categoryRoleIds = ticket ? CATEGORIES[ticket.category]?.roleIds : null;
    const allowedRoleIds = categoryRoleIds || ALL_STAFF_ROLE_IDS;
    const isStaff = allowedRoleIds.some(id => interaction.member.roles.cache.has(id));

    if (!isOpener && !isStaff) {
      return interaction.reply(privateNotice('Not allowed', `Only the ticket opener or someone with ${allowedRoleIds.map(id => `<@&${id}>`).join(' or ')} can close this ticket.`));
    }

    await interaction.deferUpdate().catch(() => {});
    await finishClose(interaction, null);
    return;
  }

  if (interaction.isButton() && (interaction.customId === 'close_request_accept' || interaction.customId === 'close_request_decline')) {
    const ticket = getTicket(interaction.channelId);
    if (!ticket) {
      return interaction.reply(privateNotice('Ticket not tracked', "This channel isn't tracked as an open ticket anymore."));
    }
    const isOpener = ticket.userId === interaction.user.id;
    const allowedRoleIds = CATEGORIES[ticket.category]?.roleIds || ALL_STAFF_ROLE_IDS;
    const isStaff = allowedRoleIds.some(id => interaction.member.roles.cache.has(id));
    if (!isOpener && !isStaff) {
      return interaction.reply(privateNotice('Not allowed', 'Only the ticket opener or staff can answer this request.'));
    }

    if (interaction.customId === 'close_request_decline') {
      return interaction.update({
        flags: MessageFlags.IsComponentsV2,
        components: [noticeCard('Close Request Declined', `${interaction.user} wants to keep this ticket open.`, 0x57f287)],
        allowedMentions: { parse: [] },
      });
    }

    await interaction.deferUpdate().catch(() => {});
    await finishClose(interaction, 'Resolved — closed after a close request.');
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  const command = interaction.client.commands.get(interaction.commandName);
  if (!command) {
    console.error(`No command matching ${interaction.commandName} was found.`);
    return;
  }

  try {
    await command.execute(interaction);
  } catch (error) {
    console.error(error);
    const errorPayload = { content: 'There was an error while executing this command.', flags: MessageFlags.Ephemeral };
    try {
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(errorPayload);
      } else {
        await interaction.reply(errorPayload);
      }
    } catch (replyError) {

      console.warn('Could not send error reply:', replyError.code ?? replyError.message);
    }
  }
});

client.login(config.DISCORD_TOKEN).catch((error) => {
  console.error('Discord bot could not connect. The website will stay online, but staff sign-in needs the bot intents enabled and a restart.');
  console.error(error.message);
});
