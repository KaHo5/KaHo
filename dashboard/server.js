const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const database = require('../database');

const app = express();
const PORT = process.env.PORT || 3000;

const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET;
const SESSION_SECRET = process.env.SESSION_SECRET;
const BOT_TOKEN = process.env.DISCORD_TOKEN;

const REDIRECT_URI =
    'https://scaling-spoon-7795g5g4j446f79q-3000.app.github.dev/auth/discord/callback';

const DISCORD_API = 'https://discord.com/api/v10';

const db = database.db;

// ======================================
// DATABASE
// ======================================

db.exec(`
    CREATE TABLE IF NOT EXISTS command_permissions (
        guild_id TEXT NOT NULL,
        command TEXT NOT NULL,
        role_ids TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT,
        PRIMARY KEY (guild_id, command)
    );
`);

const permissionColumns = db.prepare(
    "PRAGMA table_info(command_permissions)"
).all();

if (!permissionColumns.some(column => column.name === 'updated_at')) {
    db.exec(`
        ALTER TABLE command_permissions
        ADD COLUMN updated_at TEXT;
    `);
}

const COMMANDS = [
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

const AUTOMOD_BOOLEAN_SETTINGS = [
    'enabled',
    'antiSpam',
    'antiFlood',
    'antiLink',
    'antiInvite',
    'antiCaps',
    'antiRaid'
];

const AUTOMOD_NUMBER_SETTINGS = {
    spamLimit: { min: 2, max: 50 },
    spamWindow: { min: 1000, max: 60000 },
    floodLimit: { min: 2, max: 50 },
    floodWindow: { min: 1000, max: 60000 },
    capsPercentage: { min: 1, max: 100 },
    capsMinimumLength: { min: 1, max: 100 },
    repeatLimit: { min: 2, max: 20 },
    repeatWindow: { min: 10000, max: 3600000 },
    timeoutMinutes: { min: 1, max: 40320 },
    raidJoinLimit: { min: 2, max: 100 },
    raidWindow: { min: 1000, max: 120000 }
};

if (!CLIENT_ID || !CLIENT_SECRET || !SESSION_SECRET || !BOT_TOKEN) {
    console.error('Missing dashboard secrets!');
    process.exit(1);
}

// ======================================
// CACHE
// ======================================

const CACHE_TIME = 60 * 1000;

const userGuildCache = new Map();
const botGuildCache = new Map();
const roleCache = new Map();

const pendingRequests = new Map();

function getCached(cache, key) {
    const item = cache.get(key);

    if (!item) return null;

    if (Date.now() > item.expires) {
        cache.delete(key);
        return null;
    }

    return item.data;
}

function setCached(cache, key, data) {
    cache.set(key, {
        data,
        expires: Date.now() + CACHE_TIME
    });

    return data;
}

// ======================================
// EXPRESS SETUP
// ======================================

app.set('trust proxy', 1);
app.use(express.json({ limit: '50kb' }));

app.use(session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: 'auto',
        sameSite: 'lax',
        maxAge: 24 * 60 * 60 * 1000
    }
}));

// ======================================
// DISCORD REQUEST HANDLER
// ======================================

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function discordRequest(endpoint, authorization) {
    let lastError;

    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const response = await fetch(
                `${DISCORD_API}${endpoint}`,
                {
                    headers: {
                        Authorization: authorization
                    }
                }
            );

            const responseText = await response.text();

            if (response.status === 429) {
                let retrySeconds = Number(
                    response.headers.get('retry-after') || 1
                );

                try {
                    const data = JSON.parse(responseText);

                    if (data.retry_after) {
                        retrySeconds = Number(data.retry_after);
                    }
                } catch {}

                console.log(
                    `Discord rate limit on ${endpoint}. Waiting ${retrySeconds} seconds.`
                );

                if (attempt < 2) {
                    await wait(
                        Math.max(500, retrySeconds * 1000 + 250)
                    );

                    continue;
                }

                throw new Error(
                    `Discord rate limited the request. Retry after ${retrySeconds} seconds.`
                );
            }

            if (!response.ok) {
                throw new Error(
                    `Discord API error ${response.status}: ${responseText}`
                );
            }

            try {
                return JSON.parse(responseText);
            } catch {
                throw new Error('Discord returned invalid JSON.');
            }

        } catch (error) {
            lastError = error;

            if (
                error.message.includes('rate limited') ||
                error.message.includes('Discord API error')
            ) {
                throw error;
            }

            if (attempt < 2) {
                await wait(1000 * (attempt + 1));
            }
        }
    }

    throw lastError || new Error('Discord request failed.');
}

// ======================================
// CACHED DISCORD FUNCTIONS
// ======================================

async function getUserGuilds(req) {
    const userId = req.session.user.id;

    const cached = getCached(userGuildCache, userId);

    if (cached) return cached;

    const requestKey = `user-guilds-${userId}`;

    if (pendingRequests.has(requestKey)) {
        return pendingRequests.get(requestKey);
    }

    const request = (async () => {
        const guilds = await discordRequest(
            '/users/@me/guilds',
            `Bearer ${req.session.accessToken}`
        );

        setCached(userGuildCache, userId, guilds);

        return guilds;
    })();

    pendingRequests.set(requestKey, request);

    try {
        return await request;
    } finally {
        pendingRequests.delete(requestKey);
    }
}

async function getBotGuild(guildId) {
    const cached = getCached(botGuildCache, guildId);

    if (cached) return cached;

    const requestKey = `bot-guild-${guildId}`;

    if (pendingRequests.has(requestKey)) {
        return pendingRequests.get(requestKey);
    }

    const request = (async () => {
        const guild = await discordRequest(
            `/guilds/${guildId}`,
            `Bot ${BOT_TOKEN}`
        );

        setCached(botGuildCache, guildId, guild);

        return guild;
    })();

    pendingRequests.set(requestKey, request);

    try {
        return await request;
    } finally {
        pendingRequests.delete(requestKey);
    }
}

async function getGuildRoles(guildId) {
    const cached = getCached(roleCache, guildId);

    if (cached) return cached;

    const requestKey = `guild-roles-${guildId}`;

    if (pendingRequests.has(requestKey)) {
        return pendingRequests.get(requestKey);
    }

    const request = (async () => {
        const roles = await discordRequest(
            `/guilds/${guildId}/roles`,
            `Bot ${BOT_TOKEN}`
        );

        setCached(roleCache, guildId, roles);

        return roles;
    })();

    pendingRequests.set(requestKey, request);

    try {
        return await request;
    } finally {
        pendingRequests.delete(requestKey);
    }
}

async function getGuildChannels(guildId) {
    return discordRequest(
        `/guilds/${guildId}/channels`,
        `Bot ${BOT_TOKEN}`
    );
}

// ======================================
// DASHBOARD ACCESS CHECK
// ======================================

function hasDashboardPermission(guild, botGuild, userId) {
    if (
        guild.owner === true ||
        botGuild.owner_id === userId
    ) {
        return true;
    }

    const permissions = BigInt(guild.permissions || '0');

    return (
        (permissions & 8n) !== 0n ||
        (permissions & 32n) !== 0n
    );
}

async function verifyGuildAccess(req, res, next) {
    try {
        if (!req.session.user || !req.session.accessToken) {
            return res.status(401).json({
                error: 'Please log in with Discord.'
            });
        }

        const guildId = req.params.guildId;

        if (!guildId) {
            return res.status(400).json({
                error: 'Server ID is required.'
            });
        }

        const userGuilds = await getUserGuilds(req);

        const userGuild = userGuilds.find(
            guild => guild.id === guildId
        );

        if (!userGuild) {
            return res.status(403).json({
                error: 'You are not a member of this server.'
            });
        }

        const botGuild = await getBotGuild(guildId);

        if (!botGuild) {
            return res.status(403).json({
                error: 'KaHo is not installed in this server.'
            });
        }

        if (!hasDashboardPermission(
            userGuild,
            botGuild,
            req.session.user.id
        )) {
            return res.status(403).json({
                error: 'You do not have permission to manage this dashboard.'
            });
        }

        req.guild = botGuild;
        req.userGuild = userGuild;

        next();

    } catch (error) {
        console.error('Permission check error:', error.message);

        res.status(500).json({
            error: error.message
        });
    }
}

// ======================================
// DISCORD LOGIN
// ======================================

app.get('/auth/discord', (req, res) => {
    const state = crypto.randomBytes(24).toString('hex');

    req.session.oauthState = state;

    const params = new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        scope: 'identify guilds',
        state
    });

    res.redirect(
        `https://discord.com/oauth2/authorize?${params.toString()}`
    );
});

// ======================================
// DISCORD CALLBACK
// ======================================

app.get('/auth/discord/callback', async (req, res) => {
    try {
        const { code, state } = req.query;

        if (
            !code ||
            !state ||
            !req.session.oauthState ||
            state !== req.session.oauthState
        ) {
            return res.status(400).send('Invalid login request.');
        }

        delete req.session.oauthState;

        const tokenResponse = await fetch(
            `${DISCORD_API}/oauth2/token`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                body: new URLSearchParams({
                    client_id: CLIENT_ID,
                    client_secret: CLIENT_SECRET,
                    grant_type: 'authorization_code',
                    code,
                    redirect_uri: REDIRECT_URI
                })
            }
        );

        const tokenData = await tokenResponse.json();

        if (!tokenResponse.ok || !tokenData.access_token) {
            console.error('OAuth token error:', tokenData);

            return res.status(400).send(
                'Discord login failed.'
            );
        }

        console.log(
            '[KaHo] Discord OAuth granted scopes:',
            tokenData.scope || 'Not provided'
        );

        const userResponse = await fetch(
            `${DISCORD_API}/users/@me`,
            {
                headers: {
                    Authorization: `Bearer ${tokenData.access_token}`
                }
            }
        );

        const user = await userResponse.json();

        if (!userResponse.ok) {
            return res.status(400).send(
                'Could not retrieve Discord user.'
            );
        }

        req.session.user = {
            id: user.id,
            username: user.username,
            global_name: user.global_name,
            avatar: user.avatar
        };

        req.session.accessToken = tokenData.access_token;

        // Clear old cached server data after login.
        userGuildCache.delete(user.id);

        res.redirect('/');

    } catch (error) {
        console.error('Discord login error:', error.message);

        res.status(500).send('Discord login failed.');
    }
});

// ======================================
// CURRENT USER
// ======================================

app.get('/api/me', (req, res) => {
    res.json({
        loggedIn: !!req.session.user,
        user: req.session.user || null
    });
});

// ======================================
// SERVER LIST - DIAGNOSTIC VERSION
// ======================================

app.get('/api/guilds', async (req, res) => {
    try {
        if (!req.session.user || !req.session.accessToken) {
            console.log('[KaHo] No active Discord login.');

            return res.status(401).json({
                error: 'Please log in with Discord.'
            });
        }

        console.log(
            '[KaHo] Loading servers for:',
            req.session.user.username
        );

        const userGuilds = await getUserGuilds(req);

        console.log(
            '[KaHo] Discord returned:',
            userGuilds.length,
            'servers'
        );

        console.log(
            '[KaHo] User servers:',
            userGuilds.map(guild => ({
                name: guild.name,
                id: guild.id,
                owner: guild.owner,
                permissions: guild.permissions
            }))
        );

        const manageableGuilds = userGuilds.filter(guild => {
            if (guild.owner === true) return true;

            const permissions = BigInt(guild.permissions || '0');

            return (
                (permissions & 8n) !== 0n ||
                (permissions & 32n) !== 0n
            );
        });

        console.log(
            '[KaHo] Manageable servers:',
            manageableGuilds.length
        );

        const results = await Promise.all(
            manageableGuilds.map(async guild => {
                try {
                    const botGuild = await getBotGuild(guild.id);

                    if (!botGuild) {
                        console.log(
                            '[KaHo] Bot not found in:',
                            guild.name
                        );

                        return null;
                    }

                    const isOwner =
                        guild.owner === true ||
                        botGuild.owner_id === req.session.user.id;

                    console.log(
                        '[KaHo] Bot detected in:',
                        guild.name
                    );

                    return {
                        id: guild.id,
                        name: guild.name,
                        icon: guild.icon,
                        isOwner,
                        access: isOwner
                            ? 'Owner'
                            : 'Administrator / Manage Server'
                    };

                } catch (error) {
                    console.error(
                        `[KaHo] Bot check failed for ${guild.name}:`,
                        error.message
                    );

                    return null;
                }
            })
        );

        const availableServers = results.filter(Boolean);

        console.log(
            '[KaHo] Available servers:',
            availableServers.length
        );

        res.json(availableServers);

    } catch (error) {
        console.error(
            '[KaHo] Server loading failed:',
            error.message
        );

        res.status(500).json({
            error: error.message
        });
    }
});

// ======================================
// SERVER INFORMATION
// ======================================

app.get(
    '/api/guilds/:guildId',
    verifyGuildAccess,
    (req, res) => {
        res.json({
            id: req.guild.id,
            name: req.guild.name,
            ownerId: req.guild.owner_id,
            icon: req.guild.icon,
            currentUserIsOwner:
                req.guild.owner_id === req.session.user.id
        });
    }
);

// ======================================
// OVERVIEW STATISTICS
// ======================================

app.get(
    '/api/guilds/:guildId/overview',
    verifyGuildAccess,
    (req, res) => {
        try {
            const guildId = req.params.guildId;

            const totalCases = database.getGuildModLogCount(
                guildId,
                {}
            );

            const recentCases = database.getGuildModLogs(
                guildId,
                {
                    limit: 5,
                    offset: 0
                }
            );

            const autoModSettings = database.getAutoModSettings(
                guildId
            );

            res.json({
                success: true,
                totalCases,
                recentCases,
                autoModEnabled: Boolean(
                    autoModSettings &&
                    autoModSettings.enabled
                )
            });

        } catch (error) {
            console.error('Overview loading error:', error.message);

            res.status(500).json({
                error: 'Could not load Overview statistics.'
            });
        }
    }
);

// ======================================
// SERVER ROLES
// ======================================

app.get(
    '/api/guilds/:guildId/roles',
    verifyGuildAccess,
    async (req, res) => {
        try {
            const roles = await getGuildRoles(
                req.params.guildId
            );

            res.json(roles.map(role => ({
                id: role.id,
                name: role.name,
                color: role.color,
                position: role.position,
                permissions: role.permissions,
                managed: role.managed
            })));

        } catch (error) {
            console.error('Role loading error:', error.message);

            res.status(500).json({
                error: error.message
            });
        }
    }
);

// ======================================
// GET COMMAND PERMISSIONS
// ======================================

app.get(
    '/api/guilds/:guildId/permissions',
    verifyGuildAccess,
    (req, res) => {
        try {
            const rows = db.prepare(`
                SELECT command, role_ids
                FROM command_permissions
                WHERE guild_id = ?
            `).all(req.params.guildId);

            const permissions = {};

            for (const command of COMMANDS) {
                permissions[command] = [];
            }

            for (const row of rows) {
                if (COMMANDS.includes(row.command)) {
                    try {
                        permissions[row.command] =
                            JSON.parse(row.role_ids);
                    } catch {
                        permissions[row.command] = [];
                    }
                }
            }

            res.json({
                success: true,
                permissions
            });

        } catch (error) {
            console.error('Permission loading error:', error.message);

            res.status(500).json({
                error: 'Could not load command permissions.'
            });
        }
    }
);

// ======================================
// SAVE COMMAND PERMISSIONS
// ======================================

app.put(
    '/api/guilds/:guildId/permissions',
    verifyGuildAccess,
    async (req, res) => {
        try {
            const guildId = req.params.guildId;
            const permissions = req.body.permissions;

            if (
                !permissions ||
                typeof permissions !== 'object' ||
                Array.isArray(permissions)
            ) {
                return res.status(400).json({
                    error: 'Invalid permissions data.'
                });
            }

            const roles = await getGuildRoles(guildId);

            const validRoleIds = new Set(
                roles
                    .filter(role => !role.managed)
                    .map(role => role.id)
            );

            const savePermission = db.prepare(`
                INSERT INTO command_permissions (
                    guild_id,
                    command,
                    role_ids,
                    updated_at
                )
                VALUES (?, ?, ?, ?)
                ON CONFLICT(guild_id, command)
                DO UPDATE SET
                    role_ids = excluded.role_ids,
                    updated_at = excluded.updated_at
            `);

            const saveTransaction = db.transaction(() => {
                for (const command of COMMANDS) {
                    if (!(command in permissions)) continue;

                    const roleIds = permissions[command];

                    if (
                        !Array.isArray(roleIds) ||
                        roleIds.length > 100
                    ) {
                        throw new Error(
                            `Invalid roles for ${command}.`
                        );
                    }

                    const uniqueRoleIds = [...new Set(roleIds)];

                    for (const roleId of uniqueRoleIds) {
                        if (
                            typeof roleId !== 'string' ||
                            !validRoleIds.has(roleId)
                        ) {
                            throw new Error(
                                `Invalid role selected for ${command}.`
                            );
                        }
                    }

                    savePermission.run(
                        guildId,
                        command,
                        JSON.stringify(uniqueRoleIds),
                        new Date().toISOString()
                    );
                }
            });

            saveTransaction();

            res.json({
                success: true,
                message: 'Command permissions saved.'
            });

        } catch (error) {
            console.error('Permission saving error:', error.message);

            res.status(400).json({
                error: error.message || 'Could not save permissions.'
            });
        }
    }
);

// ======================================
// GET MODERATION LOGS
// ======================================

app.get(
    '/api/guilds/:guildId/modlogs',
    verifyGuildAccess,
    (req, res) => {
        try {
            const guildId = req.params.guildId;

            const search = String(req.query.search || '')
                .trim()
                .slice(0, 100);

            const action = String(req.query.action || '')
                .trim()
                .slice(0, 50);

            const requestedLimit = Number(req.query.limit || 25);
            const requestedOffset = Number(req.query.offset || 0);

            const limit = Number.isInteger(requestedLimit)
                ? Math.min(100, Math.max(1, requestedLimit))
                : 25;

            const offset = Number.isInteger(requestedOffset)
                ? Math.max(0, requestedOffset)
                : 0;

            const options = {
                search,
                action,
                limit,
                offset
            };

            const logs = database.getGuildModLogs(
                guildId,
                options
            );

            const total = database.getGuildModLogCount(
                guildId,
                options
            );

            res.json({
                success: true,
                logs,
                total,
                limit,
                offset,
                hasMore: offset + logs.length < total
            });

        } catch (error) {
            console.error('Moderation log loading error:', error.message);

            res.status(500).json({
                error: 'Could not load moderation logs.'
            });
        }
    }
);

// ======================================
// GET SINGLE MODERATION CASE
// ======================================

app.get(
    '/api/guilds/:guildId/modlogs/:caseId',
    verifyGuildAccess,
    (req, res) => {
        try {
            const guildId = req.params.guildId;
            const caseId = Number(req.params.caseId);

            if (
                !Number.isSafeInteger(caseId) ||
                caseId < 1
            ) {
                return res.status(400).json({
                    error: 'Invalid case ID.'
                });
            }

            const caseData = database.getGuildCase(
                guildId,
                caseId
            );

            if (!caseData) {
                return res.status(404).json({
                    error: 'Case not found in this server.'
                });
            }

            const reasonHistory = database.getReasonHistory(caseId);

            res.json({
                success: true,
                case: caseData,
                reasonHistory
            });

        } catch (error) {
            console.error('Case loading error:', error.message);

            res.status(500).json({
                error: 'Could not load this moderation case.'
            });
        }
    }
);

// ======================================
// GET AUTOMOD SETTINGS
// ======================================

app.get(
    '/api/guilds/:guildId/automod',
    verifyGuildAccess,
    (req, res) => {
        try {
            const settings = database.getAutoModSettings(
                req.params.guildId
            );

            res.json({
                success: true,
                settings
            });

        } catch (error) {
            console.error('AutoMod loading error:', error.message);

            res.status(500).json({
                error: 'Could not load AutoMod settings.'
            });
        }
    }
);

// ======================================
// SAVE AUTOMOD SETTINGS
// ======================================

app.put(
    '/api/guilds/:guildId/automod',
    verifyGuildAccess,
    (req, res) => {
        try {
            const guildId = req.params.guildId;
            const settings = req.body.settings;

            if (
                !settings ||
                typeof settings !== 'object' ||
                Array.isArray(settings)
            ) {
                return res.status(400).json({
                    error: 'Invalid AutoMod settings.'
                });
            }

            const updates = [];

            for (const key of AUTOMOD_BOOLEAN_SETTINGS) {
                if (!(key in settings)) continue;

                if (typeof settings[key] !== 'boolean') {
                    return res.status(400).json({
                        error: `${key} must be true or false.`
                    });
                }

                updates.push([key, settings[key]]);
            }

            for (const [key, limits] of Object.entries(
                AUTOMOD_NUMBER_SETTINGS
            )) {
                if (!(key in settings)) continue;

                const value = settings[key];

                if (
                    typeof value !== 'number' ||
                    !Number.isInteger(value) ||
                    value < limits.min ||
                    value > limits.max
                ) {
                    return res.status(400).json({
                        error: `${key} must be a whole number between ${limits.min} and ${limits.max}.`
                    });
                }

                updates.push([key, value]);
            }

            if (updates.length === 0) {
                return res.status(400).json({
                    error: 'No valid AutoMod settings were provided.'
                });
            }

            const saveTransaction = db.transaction(() => {
                for (const [key, value] of updates) {
                    database.setAutoModSetting(
                        guildId,
                        key,
                        value
                    );
                }
            });

            saveTransaction();

            res.json({
                success: true,
                message: 'AutoMod settings saved.',
                settings: database.getAutoModSettings(guildId)
            });

        } catch (error) {
            console.error('AutoMod saving error:', error.message);

            res.status(400).json({
                error: error.message || 'Could not save AutoMod settings.'
            });
        }
    }
);

// ======================================
// GET AUTOMOD EXEMPTIONS
// ======================================

app.get(
    '/api/guilds/:guildId/automod/exemptions',
    verifyGuildAccess,
    async (req, res) => {
        try {
            const guildId = req.params.guildId;

            const settings = database.getAutoModSettings(guildId);

            const [roles, channels] = await Promise.all([
                getGuildRoles(guildId),
                getGuildChannels(guildId)
            ]);

            res.json({
                success: true,

                exemptRoles: settings.exemptRoles || [],
                exemptChannels: settings.exemptChannels || [],

                roles: roles
                    .filter(role => !role.managed)
                    .map(role => ({
                        id: role.id,
                        name: role.name,
                        color: role.color,
                        position: role.position
                    })),

                channels: channels
                    .filter(channel =>
                        [0, 5, 15].includes(channel.type)
                    )
                    .map(channel => ({
                        id: channel.id,
                        name: channel.name,
                        type: channel.type,
                        parentId: channel.parent_id || null
                    }))
            });

        } catch (error) {
            console.error(
                'AutoMod exemption loading error:',
                error.message
            );

            res.status(500).json({
                error: 'Could not load AutoMod exemptions.'
            });
        }
    }
);

// ======================================
// SAVE AUTOMOD EXEMPTIONS
// ======================================

app.put(
    '/api/guilds/:guildId/automod/exemptions',
    verifyGuildAccess,
    async (req, res) => {
        try {
            const guildId = req.params.guildId;

            const {
                exemptRoles,
                exemptChannels
            } = req.body;

            if (
                !Array.isArray(exemptRoles) ||
                !Array.isArray(exemptChannels)
            ) {
                return res.status(400).json({
                    error: 'Exempt roles and channels must be arrays.'
                });
            }

            if (
                exemptRoles.length > 100 ||
                exemptChannels.length > 100
            ) {
                return res.status(400).json({
                    error: 'Too many exemptions selected.'
                });
            }

            const [roles, channels] = await Promise.all([
                getGuildRoles(guildId),
                getGuildChannels(guildId)
            ]);

            const validRoleIds = new Set(
                roles
                    .filter(role => !role.managed)
                    .map(role => role.id)
            );

            const validChannelIds = new Set(
                channels
                    .filter(channel =>
                        [0, 5, 15].includes(channel.type)
                    )
                    .map(channel => channel.id)
            );

            const uniqueRoles = [...new Set(exemptRoles)];
            const uniqueChannels = [...new Set(exemptChannels)];

            for (const roleId of uniqueRoles) {
                if (
                    typeof roleId !== 'string' ||
                    !validRoleIds.has(roleId)
                ) {
                    return res.status(400).json({
                        error: 'An invalid exemption role was selected.'
                    });
                }
            }

            for (const channelId of uniqueChannels) {
                if (
                    typeof channelId !== 'string' ||
                    !validChannelIds.has(channelId)
                ) {
                    return res.status(400).json({
                        error: 'An invalid exemption channel was selected.'
                    });
                }
            }

            const saveTransaction = db.transaction(() => {
                database.setAutoModSetting(
                    guildId,
                    'exemptRoles',
                    uniqueRoles
                );

                database.setAutoModSetting(
                    guildId,
                    'exemptChannels',
                    uniqueChannels
                );
            });

            saveTransaction();

            res.json({
                success: true,
                message: 'AutoMod exemptions saved.',
                exemptRoles: uniqueRoles,
                exemptChannels: uniqueChannels
            });

        } catch (error) {
            console.error(
                'AutoMod exemption saving error:',
                error.message
            );

            res.status(400).json({
                error: error.message || 'Could not save exemptions.'
            });
        }
    }
);

// ======================================
// GET WELCOME & LEAVE SETTINGS
// ======================================

app.get(
    '/api/guilds/:guildId/welcome',
    verifyGuildAccess,
    async (req, res) => {
        try {
            const guildId = req.params.guildId;

            const [settings, channels] = await Promise.all([
                Promise.resolve(
                    database.getWelcomeSettings(guildId)
                ),
                getGuildChannels(guildId)
            ]);

            const textChannels = channels
                .filter(channel =>
                    [0, 5].includes(channel.type)
                )
                .map(channel => ({
                    id: channel.id,
                    name: channel.name,
                    type: channel.type
                }));

            res.json({
                success: true,
                settings,
                channels: textChannels
            });

        } catch (error) {
            console.error(
                'Welcome settings loading error:',
                error.message
            );

            res.status(500).json({
                error: 'Could not load Welcome & Leave settings.'
            });
        }
    }
);

// ======================================
// SAVE WELCOME & LEAVE SETTINGS
// ======================================

app.put(
    '/api/guilds/:guildId/welcome',
    verifyGuildAccess,
    async (req, res) => {
        try {
            const guildId = req.params.guildId;
            const settings = req.body.settings;

            if (
                !settings ||
                typeof settings !== 'object' ||
                Array.isArray(settings)
            ) {
                return res.status(400).json({
                    error: 'Invalid Welcome & Leave settings.'
                });
            }

            const allowedKeys = [
                'welcomeEnabled',
                'welcomeChannelId',
                'welcomeMessage',
                'leaveEnabled',
                'leaveChannelId',
                'leaveMessage'
            ];

            for (const key of Object.keys(settings)) {
                if (!allowedKeys.includes(key)) {
                    return res.status(400).json({
                        error: `Unknown setting: ${key}`
                    });
                }
            }

            const currentSettings =
                database.getWelcomeSettings(guildId);

            const updatedSettings = {
                ...currentSettings,
                ...settings
            };

            if (
                typeof updatedSettings.welcomeEnabled !== 'boolean' ||
                typeof updatedSettings.leaveEnabled !== 'boolean'
            ) {
                return res.status(400).json({
                    error: 'Enable settings must be true or false.'
                });
            }

            for (const key of [
                'welcomeChannelId',
                'leaveChannelId',
                'welcomeMessage',
                'leaveMessage'
            ]) {
                if (typeof updatedSettings[key] !== 'string') {
                    return res.status(400).json({
                        error: `${key} must be text.`
                    });
                }
            }

            if (
                updatedSettings.welcomeMessage.length > 2000 ||
                updatedSettings.leaveMessage.length > 2000
            ) {
                return res.status(400).json({
                    error: 'Messages cannot exceed 2000 characters.'
                });
            }

            const channels = await getGuildChannels(guildId);

            const validChannelIds = new Set(
                channels
                    .filter(channel => [0, 5].includes(channel.type))
                    .map(channel => channel.id)
            );

            for (const key of [
                'welcomeChannelId',
                'leaveChannelId'
            ]) {
                const channelId = updatedSettings[key].trim();

                if (
                    channelId &&
                    !validChannelIds.has(channelId)
                ) {
                    return res.status(400).json({
                        error: 'Please select a valid text channel from this server.'
                    });
                }

                updatedSettings[key] = channelId;
            }

            if (
                updatedSettings.welcomeEnabled &&
                !updatedSettings.welcomeChannelId
            ) {
                return res.status(400).json({
                    error: 'Select a welcome channel before enabling welcome messages.'
                });
            }

            if (
                updatedSettings.leaveEnabled &&
                !updatedSettings.leaveChannelId
            ) {
                return res.status(400).json({
                    error: 'Select a leave channel before enabling leave messages.'
                });
            }

            const savedSettings = database.setWelcomeSettings(
                guildId,
                updatedSettings
            );

            res.json({
                success: true,
                message: 'Welcome & Leave settings saved.',
                settings: savedSettings
            });

        } catch (error) {
            console.error(
                'Welcome settings saving error:',
                error.message
            );

            res.status(400).json({
                error: error.message || 'Could not save Welcome & Leave settings.'
            });
        }
    }
);

// ======================================
// LOGOUT
// ======================================

function logout(req, res) {
    req.session.destroy(() => {
        res.clearCookie('connect.sid');
        res.json({ success: true });
    });
}

app.get('/auth/logout', logout);
app.post('/auth/logout', logout);

// ======================================
// DASHBOARD FILES
// ======================================

app.use(express.static(__dirname));

// ======================================
// START SERVER
// ======================================

app.listen(PORT, '0.0.0.0', () => {
    console.log(`KaHo Dashboard running on port ${PORT}`);
});