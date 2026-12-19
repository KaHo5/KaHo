const { EmbedBuilder } = require('discord.js');
const { createModLog } = require('./database');

const LOG_CHANNEL_ID = '1583759473150001192';

async function logModeration(client, data) {
    // Save the moderation record permanently.
    // Include the Discord server ID.
    const result = createModLog({
        guildId: data.guildId || data.guild?.id || null,

        action: data.action,

        moderatorId: data.moderator.id,
        moderatorTag: data.moderator.tag,

        targetId: data.target.id,
        targetTag: data.target.tag,

        reason: data.reason || 'No reason provided',
        duration: data.duration || null
    });

    // Find the moderation log channel.
    const channel = await client.channels.fetch(LOG_CHANNEL_ID);

    if (!channel || !channel.isTextBased()) {
        throw new Error('Moderation log channel not found.');
    }

    // Create the Discord log embed.
    const embed = new EmbedBuilder()
        .setColor('#6C3BFF')
        .setTitle(`🔨 ${data.action.toUpperCase()}`)
        .addFields(
            {
                name: '👤 Member',
                value: `${data.target.tag}\n\`${data.target.id}\``,
                inline: true
            },
            {
                name: '🛡️ Moderator',
                value: `${data.moderator.tag}\n\`${data.moderator.id}\``,
                inline: true
            },
            {
                name: '📝 Reason',
                value: data.reason || 'No reason provided',
                inline: false
            },
            {
                name: '📋 Case ID',
                value: `#${result.lastInsertRowid}`,
                inline: true
            }
        )
        .setFooter({ text: 'MysticFruits Gaming • KaHo' })
        .setTimestamp();

    if (data.duration) {
        embed.addFields({
            name: '⏱️ Duration',
            value: data.duration,
            inline: true
        });
    }

    await channel.send({
        embeds: [embed],
        allowedMentions: { parse: [] }
    });

    return result.lastInsertRowid;
}

module.exports = { logModeration };