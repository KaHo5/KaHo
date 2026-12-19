const {
    EmbedBuilder,
    SlashCommandBuilder,
    REST,
    Routes
} = require('discord.js');

const {
    getAutoModSettings,
    setAutoModSetting,
    recordAutoModViolation,
    countRecentAutoModViolations
} = require('./database');

const { logModeration } = require('./modlog');

const LOG_CHANNEL_ID = '1583759473150001192';

const STAFF_ROLES = [
    'Owner',
    'Grandmaster',
    'Senior Moderator',
    'Moderator',
    'Junior Mod'
];

const messageHistory = new Map();
const joinHistory = new Map();

const automodCommand = new SlashCommandBuilder()
    .setName('automod')
    .setDescription('Manage KaHo AutoMod')

    .addSubcommand(subcommand =>
        subcommand
            .setName('status')
            .setDescription('View AutoMod settings')
    )

    .addSubcommand(subcommand =>
        subcommand
            .setName('set')
            .setDescription('Enable or disable an AutoMod protection')
            .addStringOption(option =>
                option
                    .setName('protection')
                    .setDescription('Choose a protection')
                    .setRequired(true)
                    .addChoices(
                        { name: 'All AutoMod', value: 'enabled' },
                        { name: 'Anti-Spam', value: 'antiSpam' },
                        { name: 'Anti-Flood', value: 'antiFlood' },
                        { name: 'Anti-Link', value: 'antiLink' },
                        { name: 'Anti-Invite', value: 'antiInvite' },
                        { name: 'Anti-Caps', value: 'antiCaps' },
                        { name: 'Anti-Raid', value: 'antiRaid' }
                    )
            )
            .addBooleanOption(option =>
                option
                    .setName('enabled')
                    .setDescription('Turn this protection on or off')
                    .setRequired(true)
            )
    );

function isStaff(member) {
    if (!member) return false;

    if (member.guild.ownerId === member.id) return true;

    return member.roles.cache.some(role =>
        STAFF_ROLES.includes(role.name)
    );
}

function getKey(guildId, userId) {
    return `${guildId}:${userId}`;
}

function isExempt(member, channelId, settings) {
    if (!member) return true;

    if (settings.exemptChannels?.includes(channelId)) return true;

    return member.roles.cache.some(role =>
        settings.exemptRoles?.includes(role.id)
    );
}

function cleanOldMessages(messages, windowMs) {
    const cutoff = Date.now() - windowMs;
    return messages.filter(item => item.time >= cutoff);
}

async function sendWarning(user, rule) {
    try {
        await user.send({
            embeds: [
                new EmbedBuilder()
                    .setColor('#FF4444')
                    .setTitle('⚠️ KaHo AutoMod Warning')
                    .setDescription(
                        `Your message was flagged for **${rule}** in MysticFruits Gaming.\n\nPlease follow the server rules. Repeated violations may result in a timeout.`
                    )
                    .setFooter({ text: 'MysticFruits Gaming • KaHo' })
                    .setTimestamp()
            ]
        });
    } catch {}
}

async function punishIfNeeded(guild, member, rule, settings) {
    const count = countRecentAutoModViolations(
        guild.id,
        member.id,
        settings.repeatWindow
    );

    if (
        count < settings.repeatLimit ||
        count % settings.repeatLimit !== 0
    ) return;

    if (!member.moderatable) return;

    const minutes = settings.timeoutMinutes;

    try {
        await member.timeout(
            minutes * 60 * 1000,
            `KaHo AutoMod: Repeated violations (${rule})`
        );

        await logModeration(guild.client, {
            guildId: guild.id,
            action: 'AutoMod Timeout',
            moderator: guild.client.user,
            target: member.user,
            reason: `Repeated AutoMod violations. Latest rule: ${rule}`,
            duration: `${minutes} minutes`
        });
    } catch (error) {
        console.error('AutoMod timeout error:', error);
    }
}

async function handleViolation(message, rule, settings) {
    const { guild, member, author } = message;

    try {
        if (message.deletable) await message.delete();

        recordAutoModViolation(guild.id, author.id, rule);

        await sendWarning(author, rule);

        await punishIfNeeded(guild, member, rule, settings);

        await logModeration(guild.client, {
            guildId: guild.id,
            action: `AutoMod: ${rule}`,
            moderator: guild.client.user,
            target: author,
            reason: `Message removed by KaHo AutoMod. Rule: ${rule}`
        });
    } catch (error) {
        console.error(`AutoMod violation error (${rule}):`, error);
    }
}

async function handleMessage(message) {
    if (!message.guild || message.author.bot || message.webhookId) return;

    const settings = getAutoModSettings(message.guild.id);

    if (!settings.enabled) return;

    if (isExempt(message.member, message.channel.id, settings)) return;

    const content = message.content || '';
    const key = getKey(message.guild.id, message.author.id);
    const now = Date.now();

    let history = messageHistory.get(key) || [];

    history = cleanOldMessages(history, settings.floodWindow);
    history.push({ time: now, content });

    messageHistory.set(key, history);

    if (settings.antiFlood && history.length >= settings.floodLimit) {
        await handleViolation(message, 'Anti-Flood', settings);
        return;
    }

    const inviteRegex =
        /(discord\.gg\/|discord(?:app)?\.com\/invite\/)[a-zA-Z0-9-]+/i;

    if (settings.antiInvite && inviteRegex.test(content)) {
        await handleViolation(message, 'Anti-Invite', settings);
        return;
    }

    const linkRegex = /(https?:\/\/|www\.)\S+/i;

    if (settings.antiLink && linkRegex.test(content)) {
        await handleViolation(message, 'Anti-Link', settings);
        return;
    }

    const letters = content.replace(/[^a-zA-Z]/g, '');
    const uppercase = letters.replace(/[^A-Z]/g, '');

    if (
        settings.antiCaps &&
        letters.length >= settings.capsMinimumLength &&
        (uppercase.length / letters.length) * 100 >= settings.capsPercentage
    ) {
        await handleViolation(message, 'Anti-Caps', settings);
        return;
    }

    if (settings.antiSpam) {
        const repeatKey = `${key}:repeat`;

        let repeated = messageHistory.get(repeatKey) || [];

        repeated = cleanOldMessages(repeated, settings.repeatWindow);
        repeated.push({
            time: now,
            content: content.toLowerCase()
        });

        messageHistory.set(repeatKey, repeated);

        const sameMessages = repeated.filter(
            item => item.content === content.toLowerCase()
        );

        if (sameMessages.length >= settings.repeatLimit) {
            await handleViolation(message, 'Anti-Spam', settings);
            messageHistory.set(repeatKey, []);
            return;
        }
    }
}

async function handleMemberJoin(member) {
    const settings = getAutoModSettings(member.guild.id);

    if (!settings.enabled || !settings.antiRaid) return;

    const key = member.guild.id;
    const now = Date.now();

    let joins = joinHistory.get(key) || [];

    joins = joins.filter(
        time => now - time <= settings.raidWindow
    );

    joins.push(now);
    joinHistory.set(key, joins);

    if (joins.length < settings.raidJoinLimit) return;

    const channel = await member.guild.channels
        .fetch(LOG_CHANNEL_ID)
        .catch(() => null);

    if (channel && channel.isTextBased()) {
        await channel.send({
            embeds: [
                new EmbedBuilder()
                    .setColor('#FF4444')
                    .setTitle('🚨 Possible Raid Detected')
                    .setDescription(
                        `KaHo detected **${joins.length} member joins** within ${settings.raidWindow / 1000} seconds.`
                    )
                    .setFooter({ text: 'MysticFruits Gaming • KaHo' })
                    .setTimestamp()
            ],
            allowedMentions: { parse: [] }
        });
    }

    joinHistory.set(key, []);
}

function setupAutoMod(client) {
    client.on('messageCreate', async message => {
        await handleMessage(message);
    });

    client.on('guildMemberAdd', async member => {
        await handleMemberJoin(member);
    });

    client.on('interactionCreate', async interaction => {
        if (
            !interaction.isChatInputCommand() ||
            interaction.commandName !== 'automod'
        ) return;

        if (!isStaff(interaction.member)) {
            return interaction.reply({
                content: '❌ You do not have permission to manage AutoMod.',
                ephemeral: true
            });
        }

        const subcommand = interaction.options.getSubcommand();
        const settings = getAutoModSettings(interaction.guild.id);

        if (subcommand === 'status') {
            const protections = [
                ['AutoMod', 'enabled'],
                ['Anti-Spam', 'antiSpam'],
                ['Anti-Flood', 'antiFlood'],
                ['Anti-Link', 'antiLink'],
                ['Anti-Invite', 'antiInvite'],
                ['Anti-Caps', 'antiCaps'],
                ['Anti-Raid', 'antiRaid']
            ];

            const description = protections.map(([name, key]) =>
                `${settings[key] ? '🟢' : '🔴'} **${name}:** ${settings[key] ? 'Enabled' : 'Disabled'}`
            ).join('\n');

            const embed = new EmbedBuilder()
                .setColor('#6C3BFF')
                .setTitle('🛡️ KaHo AutoMod Settings')
                .setDescription(description)
                .setFooter({ text: 'MysticFruits Gaming • KaHo' });

            return interaction.reply({
                embeds: [embed],
                ephemeral: true
            });
        }

        if (subcommand === 'set') {
            const protection = interaction.options.getString('protection');
            const enabled = interaction.options.getBoolean('enabled');

            setAutoModSetting(
                interaction.guild.id,
                protection,
                enabled
            );

            return interaction.reply({
                content: `✅ **${protection}** has been ${enabled ? 'enabled' : 'disabled'}.`,
                ephemeral: true
            });
        }
    });

    client.once('clientReady', async () => {
        try {
            const rest = new REST({ version: '10' })
                .setToken(process.env.DISCORD_TOKEN);

            const firstGuild = client.guilds.cache.first();

            if (!firstGuild) {
                console.log('KaHo AutoMod: No guild found for command registration.');
                return;
            }

            await rest.put(
                Routes.applicationGuildCommands(
                    client.user.id,
                    firstGuild.id
                ),
                { body: [automodCommand.toJSON()] }
            );

            console.log('KaHo AutoMod commands registered!');
        } catch (error) {
            console.error('AutoMod command registration error:', error);
        }
    });

    console.log('KaHo AutoMod listeners loaded!');
}

module.exports = { setupAutoMod };