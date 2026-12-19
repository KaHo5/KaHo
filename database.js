const Database = require('better-sqlite3');

const db = new Database('kaho.sqlite');

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ======================================
// DATABASE TABLES
// ======================================

db.exec(`
    CREATE TABLE IF NOT EXISTS modlogs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        moderator_id TEXT NOT NULL,
        moderator_tag TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_tag TEXT NOT NULL,
        reason TEXT NOT NULL,
        duration TEXT,
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reason_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        moderator_id TEXT NOT NULL,
        moderator_tag TEXT NOT NULL,
        old_reason TEXT NOT NULL,
        new_reason TEXT NOT NULL,
        changed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS automod_settings (
        guild_id TEXT NOT NULL,
        setting TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (guild_id, setting)
    );

    CREATE TABLE IF NOT EXISTS automod_violations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        rule TEXT NOT NULL,
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS command_permissions (
        guild_id TEXT NOT NULL,
        command TEXT NOT NULL,
        role_ids TEXT NOT NULL,
        PRIMARY KEY (guild_id, command)
    );

    CREATE TABLE IF NOT EXISTS dashboard_settings (
        guild_id TEXT NOT NULL,
        setting TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (guild_id, setting)
    );

    CREATE TABLE IF NOT EXISTS welcome_settings (
        guild_id TEXT PRIMARY KEY,
        settings TEXT NOT NULL
    );
`);

// ======================================
// DATABASE MIGRATIONS
// ======================================

const modlogColumns = db.prepare(
    'PRAGMA table_info(modlogs)'
).all();

if (!modlogColumns.some(column => column.name === 'guild_id')) {
    db.exec(`
        ALTER TABLE modlogs
        ADD COLUMN guild_id TEXT
    `);

    console.log('[Database] Added guild_id to modlogs.');
}

// ======================================
// DATABASE INDEXES
// ======================================

db.exec(`
    CREATE INDEX IF NOT EXISTS idx_modlogs_target
    ON modlogs(target_id);

    CREATE INDEX IF NOT EXISTS idx_modlogs_moderator
    ON modlogs(moderator_id);

    CREATE INDEX IF NOT EXISTS idx_modlogs_created
    ON modlogs(created_at);

    CREATE INDEX IF NOT EXISTS idx_modlogs_guild
    ON modlogs(guild_id, id);

    CREATE INDEX IF NOT EXISTS idx_reason_history_case
    ON reason_history(case_id);

    CREATE INDEX IF NOT EXISTS idx_automod_violations_user
    ON automod_violations(guild_id, user_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_automod_violations_date
    ON automod_violations(created_at);
`);

// ======================================
// DEFAULT AUTOMOD SETTINGS
// ======================================

const DEFAULT_AUTOMOD_SETTINGS = {
    enabled: true,

    antiSpam: true,
    antiFlood: true,
    antiLink: false,
    antiInvite: true,
    antiCaps: true,
    antiRaid: true,

    spamLimit: 5,
    spamWindow: 5000,

    floodLimit: 7,
    floodWindow: 5000,

    capsPercentage: 70,
    capsMinimumLength: 10,

    repeatLimit: 3,
    repeatWindow: 600000,

    timeoutMinutes: 10,

    raidJoinLimit: 10,
    raidWindow: 10000,

    exemptRoles: [],
    exemptChannels: []
};

// ======================================
// DEFAULT WELCOME & LEAVE SETTINGS
// ======================================

const DEFAULT_WELCOME_SETTINGS = {
    welcomeEnabled: false,
    welcomeChannelId: '',
    welcomeMessage: 'Welcome {user} to **{server}**!',

    leaveEnabled: false,
    leaveChannelId: '',
    leaveMessage: 'Goodbye {user}! We hope to see you again.'
};

// ======================================
// WELCOME & LEAVE SETTINGS
// ======================================

function getWelcomeSettings(guildId) {
    if (!guildId) {
        throw new Error('A server ID is required.');
    }

    const row = db.prepare(`
        SELECT settings
        FROM welcome_settings
        WHERE guild_id = ?
    `).get(guildId);

    if (!row) {
        return { ...DEFAULT_WELCOME_SETTINGS };
    }

    try {
        const savedSettings = JSON.parse(row.settings);

        return {
            ...DEFAULT_WELCOME_SETTINGS,
            ...savedSettings
        };
    } catch {
        console.error(
            `[Database] Invalid Welcome & Leave settings for ${guildId}`
        );

        return { ...DEFAULT_WELCOME_SETTINGS };
    }
}

function setWelcomeSettings(guildId, newSettings) {
    if (!guildId) {
        throw new Error('A server ID is required.');
    }

    if (
        !newSettings ||
        typeof newSettings !== 'object' ||
        Array.isArray(newSettings)
    ) {
        throw new Error('Invalid Welcome & Leave settings.');
    }

    // Support both { settings: {...} } and direct settings.
    const input =
        newSettings.settings &&
        typeof newSettings.settings === 'object' &&
        !Array.isArray(newSettings.settings)
            ? newSettings.settings
            : newSettings;

    const allowedSettings = Object.keys(
        DEFAULT_WELCOME_SETTINGS
    );

    const currentSettings = getWelcomeSettings(guildId);

    for (const key of allowedSettings) {
        if (
            Object.prototype.hasOwnProperty.call(input, key)
        ) {
            currentSettings[key] = input[key];
        }
    }

    if (
        typeof currentSettings.welcomeEnabled !== 'boolean' ||
        typeof currentSettings.leaveEnabled !== 'boolean'
    ) {
        throw new Error(
            'Welcome and Leave enabled values must be true or false.'
        );
    }

    for (const key of [
        'welcomeChannelId',
        'leaveChannelId',
        'welcomeMessage',
        'leaveMessage'
    ]) {
        if (typeof currentSettings[key] !== 'string') {
            throw new Error(
                `Invalid value for ${key}.`
            );
        }
    }

    if (
        currentSettings.welcomeMessage.length > 2000 ||
        currentSettings.leaveMessage.length > 2000
    ) {
        throw new Error(
            'Welcome and Leave messages cannot exceed 2000 characters.'
        );
    }

    currentSettings.welcomeChannelId =
        currentSettings.welcomeChannelId.trim();

    currentSettings.leaveChannelId =
        currentSettings.leaveChannelId.trim();

    db.prepare(`
        INSERT INTO welcome_settings (
            guild_id,
            settings
        )
        VALUES (?, ?)
        ON CONFLICT(guild_id)
        DO UPDATE SET settings = excluded.settings
    `).run(
        guildId,
        JSON.stringify(currentSettings)
    );

    return currentSettings;
}

// ======================================
// COMMAND PERMISSION SETTINGS
// ======================================

const MODERATION_COMMANDS = [
    'ban',
    'unban',
    'kick',
    'mute',
    'unmute',
    'clear',
    'lock',
    'unlock',
    'slowmode',
    'reason',
    'modlogs',
    'case',
    'cases',
    'modstats',
    'userinfo'
];

function getCommandPermissions(guildId) {
    const permissions = {};

    for (const command of MODERATION_COMMANDS) {
        permissions[command] = [];
    }

    const rows = db.prepare(`
        SELECT command, role_ids
        FROM command_permissions
        WHERE guild_id = ?
    `).all(guildId);

    for (const row of rows) {
        try {
            if (MODERATION_COMMANDS.includes(row.command)) {
                const parsed = JSON.parse(row.role_ids);

                if (Array.isArray(parsed)) {
                    permissions[row.command] = parsed;
                }
            }
        } catch {
            console.error(
                `Invalid permissions for ${row.command}`
            );
        }
    }

    return permissions;
}

function setCommandPermission(guildId, command, roleIds) {
    if (!MODERATION_COMMANDS.includes(command)) {
        throw new Error('Unknown moderation command.');
    }

    if (!Array.isArray(roleIds)) {
        throw new Error('Role IDs must be an array.');
    }

    const cleanRoleIds = [
        ...new Set(
            roleIds
                .filter(id => typeof id === 'string')
                .map(id => id.trim())
                .filter(Boolean)
        )
    ];

    db.prepare(`
        INSERT INTO command_permissions (
            guild_id,
            command,
            role_ids
        )
        VALUES (?, ?, ?)
        ON CONFLICT(guild_id, command)
        DO UPDATE SET role_ids = excluded.role_ids
    `).run(
        guildId,
        command,
        JSON.stringify(cleanRoleIds)
    );

    return getCommandPermissions(guildId);
}

// ======================================
// DASHBOARD ACCESS SETTINGS
// ======================================

function getDashboardAccessRoles(guildId) {
    const row = db.prepare(`
        SELECT value
        FROM dashboard_settings
        WHERE guild_id = ?
        AND setting = 'accessRoles'
    `).get(guildId);

    if (!row) return [];

    try {
        const roles = JSON.parse(row.value);
        return Array.isArray(roles) ? roles : [];
    } catch {
        return [];
    }
}

function setDashboardAccessRoles(guildId, roleIds) {
    if (!Array.isArray(roleIds)) {
        throw new Error('Role IDs must be an array.');
    }

    const cleanRoleIds = [
        ...new Set(
            roleIds
                .filter(id => typeof id === 'string')
                .map(id => id.trim())
                .filter(Boolean)
        )
    ];

    db.prepare(`
        INSERT INTO dashboard_settings (
            guild_id,
            setting,
            value
        )
        VALUES (?, 'accessRoles', ?)
        ON CONFLICT(guild_id, setting)
        DO UPDATE SET value = excluded.value
    `).run(
        guildId,
        JSON.stringify(cleanRoleIds)
    );

    return getDashboardAccessRoles(guildId);
}

// ======================================
// MODERATION CASES
// ======================================

function createModLog(data) {
    const statement = db.prepare(`
        INSERT INTO modlogs (
            guild_id,
            action,
            moderator_id,
            moderator_tag,
            target_id,
            target_tag,
            reason,
            duration,
            created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    return statement.run(
        data.guildId || data.guild_id || null,
        data.action,
        data.moderatorId,
        data.moderatorTag,
        data.targetId,
        data.targetTag,
        data.reason || 'No reason provided',
        data.duration || null,
        new Date().toISOString()
    );
}

function getCase(caseId) {
    return db.prepare(`
        SELECT * FROM modlogs
        WHERE id = ?
    `).get(caseId);
}

function getGuildCase(guildId, caseId) {
    return db.prepare(`
        SELECT *
        FROM modlogs
        WHERE guild_id = ?
        AND id = ?
    `).get(guildId, caseId);
}

function getRecentCases(limit = 10) {
    const safeLimit = Math.max(
        1,
        Math.min(Number(limit) || 10, 100)
    );

    return db.prepare(`
        SELECT *
        FROM modlogs
        ORDER BY id DESC
        LIMIT ?
    `).all(safeLimit);
}

// ======================================
// SERVER-SPECIFIC MODERATION LOGS
// ======================================

function getGuildModLogs(guildId, options = {}) {
    const search = String(options.search || '').trim();
    const action = String(options.action || '').trim();

    const limit = Math.max(
        1,
        Math.min(Number(options.limit) || 25, 100)
    );

    const offset = Math.max(
        0,
        Number(options.offset) || 0
    );

    let sql = `
        SELECT *
        FROM modlogs
        WHERE guild_id = ?
    `;

    const params = [guildId];

    if (action && action !== 'all') {
        sql += ` AND LOWER(action) = LOWER(?)`;
        params.push(action);
    }

    if (search) {
        sql += `
            AND (
                CAST(id AS TEXT) LIKE ?
                OR target_id LIKE ?
                OR target_tag LIKE ?
                OR moderator_id LIKE ?
                OR moderator_tag LIKE ?
                OR action LIKE ?
                OR reason LIKE ?
            )
        `;

        const term = `%${search}%`;

        params.push(
            term,
            term,
            term,
            term,
            term,
            term,
            term
        );
    }

    sql += `
        ORDER BY id DESC
        LIMIT ? OFFSET ?
    `;

    params.push(limit, offset);

    return db.prepare(sql).all(...params);
}

function getGuildModLogCount(guildId, options = {}) {
    const search = String(options.search || '').trim();
    const action = String(options.action || '').trim();

    let sql = `
        SELECT COUNT(*) AS total
        FROM modlogs
        WHERE guild_id = ?
    `;

    const params = [guildId];

    if (action && action !== 'all') {
        sql += ` AND LOWER(action) = LOWER(?)`;
        params.push(action);
    }

    if (search) {
        sql += `
            AND (
                CAST(id AS TEXT) LIKE ?
                OR target_id LIKE ?
                OR target_tag LIKE ?
                OR moderator_id LIKE ?
                OR moderator_tag LIKE ?
                OR action LIKE ?
                OR reason LIKE ?
            )
        `;

        const term = `%${search}%`;

        params.push(
            term,
            term,
            term,
            term,
            term,
            term,
            term
        );
    }

    return db.prepare(sql).get(...params).total;
}

function getUserLogs(userId) {
    return db.prepare(`
        SELECT *
        FROM modlogs
        WHERE target_id = ?
        ORDER BY id DESC
    `).all(userId);
}

function getModeratorLogs(moderatorId) {
    return db.prepare(`
        SELECT *
        FROM modlogs
        WHERE moderator_id = ?
        ORDER BY id DESC
    `).all(moderatorId);
}

function getModeratorStats(moderatorId) {
    return db.prepare(`
        SELECT
            moderator_id,
            moderator_tag,
            COUNT(*) AS total_actions,
            SUM(CASE WHEN action = 'ban' THEN 1 ELSE 0 END) AS bans,
            SUM(CASE WHEN action = 'unban' THEN 1 ELSE 0 END) AS unbans,
            SUM(CASE WHEN action = 'kick' THEN 1 ELSE 0 END) AS kicks,
            SUM(CASE WHEN action = 'mute' THEN 1 ELSE 0 END) AS mutes,
            SUM(CASE WHEN action = 'unmute' THEN 1 ELSE 0 END) AS unmutes,
            MAX(created_at) AS last_action
        FROM modlogs
        WHERE moderator_id = ?
        GROUP BY moderator_id
    `).get(moderatorId);
}

// ======================================
// CASE REASON HISTORY
// ======================================

const updateCaseReasonTransaction = db.transaction(
    (caseId, moderator, newReason) => {
        const existingCase = getCase(caseId);

        if (!existingCase) return null;

        const oldReason = existingCase.reason;

        db.prepare(`
            UPDATE modlogs
            SET reason = ?
            WHERE id = ?
        `).run(newReason, caseId);

        db.prepare(`
            INSERT INTO reason_history (
                case_id,
                moderator_id,
                moderator_tag,
                old_reason,
                new_reason,
                changed_at
            )
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(
            caseId,
            moderator.id,
            moderator.tag,
            oldReason,
            newReason,
            new Date().toISOString()
        );

        return {
            caseId,
            oldReason,
            newReason
        };
    }
);

function updateCaseReason(caseId, moderator, newReason) {
    return updateCaseReasonTransaction(
        caseId,
        moderator,
        newReason
    );
}

function getReasonHistory(caseId) {
    return db.prepare(`
        SELECT *
        FROM reason_history
        WHERE case_id = ?
        ORDER BY id DESC
    `).all(caseId);
}

// ======================================
// AUTOMOD SETTINGS
// ======================================

function getAutoModSettings(guildId) {
    const rows = db.prepare(`
        SELECT setting, value
        FROM automod_settings
        WHERE guild_id = ?
    `).all(guildId);

    const settings = {
        ...DEFAULT_AUTOMOD_SETTINGS
    };

    for (const row of rows) {
        try {
            settings[row.setting] = JSON.parse(row.value);
        } catch {
            console.error(
                `Invalid AutoMod setting: ${row.setting}`
            );
        }
    }

    return settings;
}

function setAutoModSetting(guildId, setting, value) {
    if (!(setting in DEFAULT_AUTOMOD_SETTINGS)) {
        throw new Error('Unknown AutoMod setting.');
    }

    const statement = db.prepare(`
        INSERT INTO automod_settings (
            guild_id,
            setting,
            value
        )
        VALUES (?, ?, ?)
        ON CONFLICT(guild_id, setting)
        DO UPDATE SET value = excluded.value
    `);

    statement.run(
        guildId,
        setting,
        JSON.stringify(value)
    );

    return getAutoModSettings(guildId);
}

// ======================================
// AUTOMOD VIOLATIONS
// ======================================

function recordAutoModViolation(guildId, userId, rule) {
    return db.prepare(`
        INSERT INTO automod_violations (
            guild_id,
            user_id,
            rule,
            created_at
        )
        VALUES (?, ?, ?, ?)
    `).run(
        guildId,
        userId,
        rule,
        new Date().toISOString()
    );
}

function countRecentAutoModViolations(
    guildId,
    userId,
    windowMs = 600000
) {
    const cutoff = new Date(
        Date.now() - windowMs
    ).toISOString();

    return db.prepare(`
        SELECT COUNT(*) AS total
        FROM automod_violations
        WHERE guild_id = ?
        AND user_id = ?
        AND created_at >= ?
    `).get(
        guildId,
        userId,
        cutoff
    ).total;
}

function getAutoModViolations(guildId, userId, limit = 10) {
    const safeLimit = Math.max(
        1,
        Math.min(Number(limit) || 10, 100)
    );

    return db.prepare(`
        SELECT *
        FROM automod_violations
        WHERE guild_id = ?
        AND user_id = ?
        ORDER BY id DESC
        LIMIT ?
    `).all(
        guildId,
        userId,
        safeLimit
    );
}

function clearOldAutoModViolations(days = 30) {
    const cutoff = new Date(
        Date.now() - days * 24 * 60 * 60 * 1000
    ).toISOString();

    return db.prepare(`
        DELETE FROM automod_violations
        WHERE created_at < ?
    `).run(cutoff);
}

// ======================================
// EXPORTS
// ======================================

module.exports = {
    db,

    createModLog,
    getCase,
    getGuildCase,
    getRecentCases,
    getGuildModLogs,
    getGuildModLogCount,
    getUserLogs,
    getModeratorLogs,
    getModeratorStats,
    updateCaseReason,
    getReasonHistory,

    DEFAULT_AUTOMOD_SETTINGS,
    getAutoModSettings,
    setAutoModSetting,

    recordAutoModViolation,
    countRecentAutoModViolations,
    getAutoModViolations,
    clearOldAutoModViolations,

    DEFAULT_WELCOME_SETTINGS,
    getWelcomeSettings,
    setWelcomeSettings,

    MODERATION_COMMANDS,
    getCommandPermissions,
    setCommandPermission,

    getDashboardAccessRoles,
    setDashboardAccessRoles
};