const {
    Client,
    GatewayIntentBits,
    EmbedBuilder,
    REST,
    Routes,
    SlashCommandBuilder,
    MessageFlags
} = require('discord.js');

const { logModeration } = require('./modlog');
const { setupAutoMod } = require('./automod');

const {
    db,
    MODERATION_COMMANDS,
    getCommandPermissions,
    getGuildCase,
    getGuildModLogs,
    getModeratorStats,
    updateCaseReason,
    getReasonHistory,
    getWelcomeSettings
} = require('./database');

const STAFF_ROLES = [
    'Owner',
    'Grandmaster',
    'Senior Moderator',
    'Moderator',
    'Junior Mod'
];

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers
    ]
});

// ======================================
// PERMISSION SYSTEM
// ======================================

function isStaff(member) {
    if (!member) return false;

    if (member.guild.ownerId === member.id) return true;

    return member.roles.cache.some(role =>
        STAFF_ROLES.includes(role.name)
    );
}

function hasConfiguredPermission(guildId, command) {
    return !!db.prepare(`
        SELECT 1
        FROM command_permissions
        WHERE guild_id = ?
        AND command = ?
    `).get(guildId, command);
}

function canUseCommand(interaction) {
    const member = interaction.member;

    if (!member || !interaction.guild) return false;

    if (interaction.guild.ownerId === interaction.user.id) {
        return true;
    }

    const command = interaction.commandName;

    if (MODERATION_COMMANDS.includes(command)) {
        if (!hasConfiguredPermission(interaction.guildId, command)) {
            return isStaff(member);
        }

        const permissions = getCommandPermissions(interaction.guildId);
        const allowedRoles = permissions[command] || [];

        if (allowedRoles.length === 0) {
            return false;
        }

        return member.roles.cache.some(role =>
            allowedRoles.includes(role.id)
        );
    }

    return isStaff(member);
}

// ======================================
// RESPONSE HELPERS
// ======================================

async function publicReply(interaction, options) {
    return interaction.reply(options);
}

async function temporaryPublicReply(interaction, options, delay = 5000) {
    await interaction.reply(options);

    const message = await interaction.fetchReply().catch(() => null);

    if (message) {
        setTimeout(() => {
            message.delete().catch(() => {});
        }, delay);
    }
}

async function privateReply(interaction, options) {
    return interaction.reply({
        ...options,
        flags: MessageFlags.Ephemeral
    });
}

// ======================================
// HELPERS
// ======================================

function getUserTag(user) {
    return user.tag || user.username;
}

async function sendLog(interaction, action, target, reason, duration = null) {
    try {
        await logModeration(client, {
            guildId: interaction.guildId,
            action,
            moderator: interaction.user,
            target,
            reason: reason || 'No reason provided',
            duration
        });
    } catch (error) {
        console.error('Moderation log error:', error);
    }
}

// ======================================
// WELCOME & LEAVE EMBEDS
// ======================================

async function sendWelcomeLeaveMessage(member, type) {
    try {
        const guild = member.guild;

        const settings = getWelcomeSettings(guild.id);

        if (!settings) return;

        const isWelcome = type === 'welcome';

        const enabled = isWelcome
            ? settings.welcomeEnabled
            : settings.leaveEnabled;

        const channelId = isWelcome
            ? settings.welcomeChannelId
            : settings.leaveChannelId;

        const messageTemplate = isWelcome
            ? settings.welcomeMessage
            : settings.leaveMessage;

        if (!enabled || !channelId || !messageTemplate) {
            return;
        }

        const channel = await guild.channels
            .fetch(channelId)
            .catch(() => null);

        if (!channel || !channel.isTextBased() || !channel.send) {
            console.error(
                `${type} message channel is unavailable in ${guild.name}.`
            );
            return;
        }

        const userMention = `<@${member.id}>`;

        const message = String(messageTemplate)
            .replace(/\{user\}/gi, userMention)
            .replace(/\{username\}/gi, member.user.username)
            .replace(/\{server\}/gi, guild.name)
            .replace(/\{memberCount\}/gi, String(guild.memberCount));

        const embed = new EmbedBuilder()
            .setColor('#6C3BFF')
            .setAuthor({
                name: getUserTag(member.user),
                iconURL: member.user.displayAvatarURL()
            })
            .setTitle(
                isWelcome
                    ? '🎉 Welcome to the Server!'
                    : '👋 Member Left the Server'
            )
            .setDescription(message)
            .setThumbnail(member.user.displayAvatarURL({ size: 256 }))
            .addFields(
                {
                    name: '👤 Member',
                    value: `${member.user}`,
                    inline: true
                },
                {
                    name: '🏠 Server',
                    value: guild.name,
                    inline: true
                }
            )
            .setFooter({
                text: 'MysticFruits Gaming • KaHo'
            })
            .setTimestamp();

        if (isWelcome) {
            embed.addFields({
                name: '👥 Member Count',
                value: String(guild.memberCount),
                inline: true
            });
        }

        await channel.send({
            embeds: [embed],
            allowedMentions: {
                parse: [],
                users: messageTemplate.toLowerCase().includes('{user}')
                    ? [member.id]
                    : []
            }
        });

        console.log(
            `${isWelcome ? 'Welcome' : 'Leave'} embed sent in ${guild.name}.`
        );

    } catch (error) {
        console.error(`${type} embed error:`, error);
    }
}

// When a member joins
client.on('guildMemberAdd', async member => {
    await sendWelcomeLeaveMessage(member, 'welcome');
});

// When a member leaves
client.on('guildMemberRemove', async member => {
    await sendWelcomeLeaveMessage(member, 'leave');
});

// ======================================
// SERVER CASES
// ======================================

function getServerCases(guildId, options = {}) {
    const limit = Math.max(
        1,
        Math.min(Number(options.limit) || 10, 100)
    );

    let sql = `
        SELECT *
        FROM modlogs
        WHERE guild_id = ?
    `;

    const params = [guildId];

    if (options.userId) {
        sql += ` AND target_id = ?`;
        params.push(options.userId);
    }

    if (options.moderatorId) {
        sql += ` AND moderator_id = ?`;
        params.push(options.moderatorId);
    }

    sql += `
        ORDER BY id DESC
        LIMIT ?
    `;

    params.push(limit);

    return db.prepare(sql).all(...params);
}

// ======================================
// MODERATOR STATISTICS
// ======================================

function getServerModeratorStats(guildId, moderatorId) {
    return db.prepare(`
        SELECT
            moderator_id,
            moderator_tag,
            COUNT(*) AS total_actions,

            SUM(CASE WHEN LOWER(action) = 'ban' THEN 1 ELSE 0 END) AS bans,
            SUM(CASE WHEN LOWER(action) = 'unban' THEN 1 ELSE 0 END) AS unbans,
            SUM(CASE WHEN LOWER(action) = 'kick' THEN 1 ELSE 0 END) AS kicks,
            SUM(CASE WHEN LOWER(action) = 'mute' THEN 1 ELSE 0 END) AS mutes,
            SUM(CASE WHEN LOWER(action) = 'unmute' THEN 1 ELSE 0 END) AS unmutes,
            SUM(CASE WHEN LOWER(action) = 'clear' THEN 1 ELSE 0 END) AS clears,
            SUM(CASE WHEN LOWER(action) = 'lock' THEN 1 ELSE 0 END) AS locks,
            SUM(CASE WHEN LOWER(action) = 'unlock' THEN 1 ELSE 0 END) AS unlocks,
            SUM(CASE WHEN LOWER(action) = 'slowmode' THEN 1 ELSE 0 END) AS slowmodes,

            MAX(created_at) AS last_action

        FROM modlogs

        WHERE guild_id = ?
        AND moderator_id = ?

        GROUP BY moderator_id
    `).get(guildId, moderatorId);
}

// ======================================
// SLASH COMMANDS
// ======================================

const commands = [

    new SlashCommandBuilder()
        .setName('ban')
        .setDescription('Ban a member')
        .addUserOption(option =>
            option.setName('user').setDescription('Member to ban').setRequired(true))
        .addStringOption(option =>
            option.setName('reason').setDescription('Reason for the ban').setRequired(false)),

    new SlashCommandBuilder()
        .setName('unban')
        .setDescription('Unban a user')
        .addStringOption(option =>
            option.setName('userid').setDescription('User ID').setRequired(true))
        .addStringOption(option =>
            option.setName('reason').setDescription('Reason for the unban').setRequired(false)),

    new SlashCommandBuilder()
        .setName('kick')
        .setDescription('Kick a member')
        .addUserOption(option =>
            option.setName('user').setDescription('Member to kick').setRequired(true))
        .addStringOption(option =>
            option.setName('reason').setDescription('Reason for the kick').setRequired(false)),

    new SlashCommandBuilder()
        .setName('mute')
        .setDescription('Timeout a member')
        .addUserOption(option =>
            option.setName('user').setDescription('Member to timeout').setRequired(true))
        .addIntegerOption(option =>
            option.setName('minutes').setDescription('Timeout duration in minutes').setRequired(true).setMinValue(1).setMaxValue(40320))
        .addStringOption(option =>
            option.setName('reason').setDescription('Reason for the timeout').setRequired(false)),

    new SlashCommandBuilder()
        .setName('unmute')
        .setDescription('Remove a member timeout')
        .addUserOption(option =>
            option.setName('user').setDescription('Member to untimeout').setRequired(true))
        .addStringOption(option =>
            option.setName('reason').setDescription('Reason for removing timeout').setRequired(false)),

    new SlashCommandBuilder()
        .setName('clear')
        .setDescription('Delete messages')
        .addIntegerOption(option =>
            option.setName('amount').setDescription('Number of messages').setRequired(true).setMinValue(1).setMaxValue(100)),

    new SlashCommandBuilder()
        .setName('lock')
        .setDescription('Lock a channel')
        .addChannelOption(option =>
            option.setName('channel').setDescription('Channel to lock').setRequired(false)),

    new SlashCommandBuilder()
        .setName('unlock')
        .setDescription('Unlock a channel')
        .addChannelOption(option =>
            option.setName('channel').setDescription('Channel to unlock').setRequired(false)),

    new SlashCommandBuilder()
        .setName('slowmode')
        .setDescription('Set channel slowmode')
        .addIntegerOption(option =>
            option.setName('seconds').setDescription('Slowmode seconds').setRequired(true).setMinValue(0).setMaxValue(21600))
        .addChannelOption(option =>
            option.setName('channel').setDescription('Channel to edit').setRequired(false)),

    new SlashCommandBuilder()
        .setName('userinfo')
        .setDescription('View member information')
        .addUserOption(option =>
            option.setName('user').setDescription('Member to inspect').setRequired(false)),

    new SlashCommandBuilder()
        .setName('modlogs')
        .setDescription('View moderation logs')
        .addUserOption(option =>
            option.setName('user').setDescription('Member whose logs you want').setRequired(false))
        .addUserOption(option =>
            option.setName('moderator').setDescription('Moderator whose logs you want').setRequired(false)),

    new SlashCommandBuilder()
        .setName('case')
        .setDescription('View a moderation case')
        .addIntegerOption(option =>
            option.setName('id').setDescription('Case ID').setRequired(true)),

    new SlashCommandBuilder()
        .setName('cases')
        .setDescription('View recent moderation cases')
        .addUserOption(option =>
            option.setName('user').setDescription('Filter by member').setRequired(false))
        .addUserOption(option =>
            option.setName('moderator').setDescription('Filter by moderator').setRequired(false))
        .addIntegerOption(option =>
            option.setName('limit').setDescription('Number of cases').setRequired(false).setMinValue(1).setMaxValue(25)),

    new SlashCommandBuilder()
        .setName('modstats')
        .setDescription('View moderator statistics')
        .addUserOption(option =>
            option.setName('moderator').setDescription('Moderator to inspect').setRequired(false)),

    new SlashCommandBuilder()
        .setName('reason')
        .setDescription('Update a moderation case reason')
        .addIntegerOption(option =>
            option.setName('id').setDescription('Case ID').setRequired(true))
        .addStringOption(option =>
            option.setName('new_reason').setDescription('New reason').setRequired(true))

].map(command => command.toJSON());

// ======================================
// BOT READY
// ======================================

client.once('ready', async () => {
    console.log(`${client.user.tag} is online!`);

    try {
        const rest = new REST({ version: '10' })
            .setToken(process.env.DISCORD_TOKEN);

        await rest.put(
            Routes.applicationCommands(client.user.id),
            { body: commands }
        );

        console.log('KaHo commands registered successfully!');
    } catch (error) {
        console.error('Command registration error:', error);
    }
});

// ======================================
// AUTOMOD
// ======================================

setupAutoMod(client);

// ======================================
// INTERACTIONS
// ======================================

client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;

    const name = interaction.commandName;

    try {

        if (!canUseCommand(interaction)) {
            return privateReply(interaction, {
                content: '❌ You do not have permission to use this command.'
            });
        }

        // USER INFORMATION

        if (name === 'userinfo') {
            const user = interaction.options.getUser('user') || interaction.user;

            const member = await interaction.guild.members
                .fetch(user.id)
                .catch(() => null);

            const embed = new EmbedBuilder()
                .setColor('#6C3BFF')
                .setTitle('👤 User Information')
                .setThumbnail(user.displayAvatarURL())
                .addFields(
                    { name: 'Username', value: getUserTag(user), inline: true },
                    { name: 'User ID', value: user.id, inline: true },
                    {
                        name: 'Account Created',
                        value: `<t:${Math.floor(user.createdTimestamp / 1000)}:F>`
                    }
                );

            if (member) {
                embed.addFields({
                    name: 'Joined Server',
                    value: `<t:${Math.floor(member.joinedTimestamp / 1000)}:F>`
                });
            }

            return publicReply(interaction, { embeds: [embed] });
        }

        // BAN

        if (name === 'ban') {
            const user = interaction.options.getUser('user');
            const reason = interaction.options.getString('reason') || 'No reason provided';

            const member = await interaction.guild.members
                .fetch(user.id)
                .catch(() => null);

            if (!member) {
                return privateReply(interaction, {
                    content: '❌ Member not found in this server.'
                });
            }

            await member.ban({ reason });
            await sendLog(interaction, 'Ban', user, reason);

            return temporaryPublicReply(interaction, {
                content: `🔨 Banned **${getUserTag(user)}**.`
            });
        }

        // UNBAN

        if (name === 'unban') {
            const userId = interaction.options.getString('userid');
            const reason = interaction.options.getString('reason') || 'No reason provided';

            await interaction.guild.members.unban(userId, reason).catch(() => {
                throw new Error('Could not unban this user. Check the ID and try again.');
            });

            const user = await client.users.fetch(userId).catch(() => ({
                id: userId,
                tag: userId
            }));

            await sendLog(interaction, 'Unban', user, reason);

            return temporaryPublicReply(interaction, {
                content: `✅ Unbanned **${getUserTag(user)}**.`
            });
        }

        // KICK

        if (name === 'kick') {
            const user = interaction.options.getUser('user');
            const reason = interaction.options.getString('reason') || 'No reason provided';

            const member = await interaction.guild.members
                .fetch(user.id)
                .catch(() => null);

            if (!member) {
                return privateReply(interaction, {
                    content: '❌ Member not found.'
                });
            }

            await member.kick(reason);
            await sendLog(interaction, 'Kick', user, reason);

            return publicReply(interaction, {
                content: `👢 Kicked **${getUserTag(user)}**.`
            });
        }

        // MUTE

        if (name === 'mute') {
            const user = interaction.options.getUser('user');
            const minutes = interaction.options.getInteger('minutes');
            const reason = interaction.options.getString('reason') || 'No reason provided';

            const member = await interaction.guild.members
                .fetch(user.id)
                .catch(() => null);

            if (!member) {
                return privateReply(interaction, {
                    content: '❌ Member not found.'
                });
            }

            await member.timeout(minutes * 60 * 1000, reason);
            await sendLog(interaction, 'Mute', user, reason, `${minutes} minutes`);

            return temporaryPublicReply(interaction, {
                content: `🔇 Timed out **${getUserTag(user)}** for ${minutes} minutes.`
            });
        }

        // UNMUTE

        if (name === 'unmute') {
            const user = interaction.options.getUser('user');
            const reason = interaction.options.getString('reason') || 'No reason provided';

            const member = await interaction.guild.members
                .fetch(user.id)
                .catch(() => null);

            if (!member) {
                return privateReply(interaction, {
                    content: '❌ Member not found.'
                });
            }

            await member.timeout(null, reason);
            await sendLog(interaction, 'Unmute', user, reason);

            return temporaryPublicReply(interaction, {
                content: `🔊 Removed timeout from **${getUserTag(user)}**.`
            });
        }

        // CLEAR

        if (name === 'clear') {
            const amount = interaction.options.getInteger('amount');

            const deleted = await interaction.channel.bulkDelete(amount, true);

            await sendLog(
                interaction,
                'Clear',
                interaction.user,
                `Deleted ${deleted.size} messages`
            );

            return publicReply(interaction, {
                content: `🧹 Deleted ${deleted.size} messages.`
            });
        }

        // LOCK / UNLOCK

        if (name === 'lock' || name === 'unlock') {
            const channel = interaction.options.getChannel('channel') || interaction.channel;
            const locked = name === 'lock';

            await channel.permissionOverwrites.edit(
                interaction.guild.roles.everyone,
                { SendMessages: !locked }
            );

            await sendLog(
                interaction,
                locked ? 'Lock' : 'Unlock',
                interaction.user,
                `Channel: #${channel.name}`
            );

            return publicReply(interaction, {
                content: `${locked ? '🔒 Locked' : '🔓 Unlocked'} ${channel}.`
            });
        }

        // SLOWMODE

        if (name === 'slowmode') {
            const seconds = interaction.options.getInteger('seconds');
            const channel = interaction.options.getChannel('channel') || interaction.channel;

            await channel.setRateLimitPerUser(seconds);

            await sendLog(
                interaction,
                'Slowmode',
                interaction.user,
                `Channel: #${channel.name}`,
                `${seconds} seconds`
            );

            return publicReply(interaction, {
                content: `⏱️ Slowmode set to **${seconds} seconds** in ${channel}.`
            });
        }

        // MODERATION LOGS

        if (name === 'modlogs') {
            const user = interaction.options.getUser('user');
            const moderator = interaction.options.getUser('moderator');

            if (!user && !moderator) {
                return privateReply(interaction, {
                    content: 'Please provide a user or moderator.'
                });
            }

            let logs;

            if (user) {
                logs = db.prepare(`
                    SELECT *
                    FROM modlogs
                    WHERE guild_id = ?
                    AND target_id = ?
                    ORDER BY id DESC
                    LIMIT 10
                `).all(interaction.guildId, user.id);
            } else {
                logs = db.prepare(`
                    SELECT *
                    FROM modlogs
                    WHERE guild_id = ?
                    AND moderator_id = ?
                    ORDER BY id DESC
                    LIMIT 10
                `).all(interaction.guildId, moderator.id);
            }

            if (!logs.length) {
                return publicReply(interaction, {
                    content: 'No moderation logs found.'
                });
            }

            const description = logs.map(log =>
                `**Case #${log.id} — ${log.action}**\nMember: <@${log.target_id}>\nModerator: <@${log.moderator_id}>\nReason: ${log.reason}`
            ).join('\n\n');

            const embed = new EmbedBuilder()
                .setColor('#6C3BFF')
                .setTitle('📋 Moderation Logs')
                .setDescription(description)
                .setFooter({
                    text: `Showing ${logs.length} records from this server`
                });

            return publicReply(interaction, { embeds: [embed] });
        }

        // SINGLE CASE

        if (name === 'case') {
            const id = interaction.options.getInteger('id');

            const record = getGuildCase(
                interaction.guildId,
                id
            );

            if (!record) {
                return publicReply(interaction, {
                    content: '❌ Case not found in this server.'
                });
            }

            const history = getReasonHistory(id) || [];

            const embed = new EmbedBuilder()
                .setColor('#6C3BFF')
                .setTitle(`📋 Moderation Case #${record.id}`)
                .addFields(
                    { name: 'Action', value: record.action, inline: true },
                    {
                        name: 'Member',
                        value: `${record.target_tag}\n\`${record.target_id}\``,
                        inline: true
                    },
                    {
                        name: 'Moderator',
                        value: `${record.moderator_tag}\n\`${record.moderator_id}\``,
                        inline: true
                    },
                    {
                        name: 'Reason',
                        value: record.reason || 'No reason provided'
                    },
                    {
                        name: 'Duration',
                        value: record.duration || 'Not applicable',
                        inline: true
                    },
                    {
                        name: 'Created',
                        value: record.created_at || 'Unknown',
                        inline: true
                    }
                );

            if (history.length) {
                embed.addFields({
                    name: 'Reason Edit History',
                    value: `${history.length} reason edit(s) recorded.`
                });
            }

            return publicReply(interaction, { embeds: [embed] });
        }

        // RECENT CASES

        if (name === 'cases') {
            const user = interaction.options.getUser('user');
            const moderator = interaction.options.getUser('moderator');
            const limit = interaction.options.getInteger('limit') || 10;

            const records = getServerCases(
                interaction.guildId,
                {
                    userId: user?.id,
                    moderatorId: moderator?.id,
                    limit
                }
            );

            if (!records.length) {
                return publicReply(interaction, {
                    content: 'No cases found in this server.'
                });
            }

            const description = records.map(record =>
                `**#${record.id} — ${record.action}**\nMember: <@${record.target_id}>\nModerator: <@${record.moderator_id}>\nReason: ${record.reason}`
            ).join('\n\n');

            const embed = new EmbedBuilder()
                .setColor('#6C3BFF')
                .setTitle('📚 Recent Moderation Cases')
                .setDescription(description);

            return publicReply(interaction, { embeds: [embed] });
        }

        // MODERATOR STATISTICS

        if (name === 'modstats') {
            const moderator = interaction.options.getUser('moderator') || interaction.user;

            const stats = getServerModeratorStats(
                interaction.guildId,
                moderator.id
            );

            if (!stats) {
                return publicReply(interaction, {
                    content: 'No statistics found for this moderator in this server.'
                });
            }

            const embed = new EmbedBuilder()
                .setColor('#6C3BFF')
                .setTitle('📊 Moderator Statistics')
                .setDescription(`Statistics for <@${moderator.id}>`)
                .addFields(
                    { name: 'Total Actions', value: String(stats.total_actions || 0), inline: true },
                    { name: 'Bans', value: String(stats.bans || 0), inline: true },
                    { name: 'Unbans', value: String(stats.unbans || 0), inline: true },
                    { name: 'Kicks', value: String(stats.kicks || 0), inline: true },
                    { name: 'Mutes', value: String(stats.mutes || 0), inline: true },
                    { name: 'Unmutes', value: String(stats.unmutes || 0), inline: true },
                    { name: 'Clears', value: String(stats.clears || 0), inline: true },
                    { name: 'Locks', value: String(stats.locks || 0), inline: true },
                    { name: 'Unlocks', value: String(stats.unlocks || 0), inline: true },
                    { name: 'Slowmodes', value: String(stats.slowmodes || 0), inline: true }
                );

            return publicReply(interaction, { embeds: [embed] });
        }

        // UPDATE CASE REASON

        if (name === 'reason') {
            const id = interaction.options.getInteger('id');
            const newReason = interaction.options.getString('new_reason');

            const existingCase = getGuildCase(
                interaction.guildId,
                id
            );

            if (!existingCase) {
                return publicReply(interaction, {
                    content: '❌ Case not found in this server.'
                });
            }

            const result = updateCaseReason(
                id,
                interaction.member,
                newReason
            );

            if (!result) {
                return publicReply(interaction, {
                    content: '❌ Case not found or reason could not be updated.'
                });
            }

            return publicReply(interaction, {
                content: `✅ Updated reason for case **#${id}**.`
            });
        }

    } catch (error) {
        console.error(`Command error (${name}):`, error);

        const response = {
            content: `❌ Something went wrong: ${error.message}`,
            flags: MessageFlags.Ephemeral
        };

        if (interaction.replied || interaction.deferred) {
            return interaction.followUp(response).catch(() => {});
        }

        return interaction.reply(response).catch(() => {});
    }
});

// ======================================
// LOGIN
// ======================================

client.login(process.env.DISCORD_TOKEN);