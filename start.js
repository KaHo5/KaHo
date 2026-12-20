const { spawn } = require('child_process');

console.log('====================================');
console.log('       KaHo Hosting Manager');
console.log('====================================');

const bot = spawn(process.execPath, ['index.js'], {
    stdio: 'inherit',
    env: process.env
});

const dashboard = spawn(process.execPath, ['dashboard/server.js'], {
    stdio: 'inherit',
    env: process.env
});

let shuttingDown = false;

function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log('\n[KaHo] Shutting down services...');

    if (!bot.killed) bot.kill('SIGTERM');
    if (!dashboard.killed) dashboard.kill('SIGTERM');

    process.exitCode = exitCode;

    setTimeout(() => {
        process.exit(exitCode);
    }, 1000);
}

bot.on('error', (error) => {
    console.error('[KaHo] Bot failed to start:', error);
    shutdown(1);
});

dashboard.on('error', (error) => {
    console.error('[KaHo] Dashboard failed to start:', error);
    shutdown(1);
});

bot.on('exit', (code) => {
    if (!shuttingDown) {
        console.error(`[KaHo] Bot stopped with code ${code}`);
        shutdown(code || 1);
    }
});

dashboard.on('exit', (code) => {
    if (!shuttingDown) {
        console.error(`[KaHo] Dashboard stopped with code ${code}`);
        shutdown(code || 1);
    }
});

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

console.log('[KaHo] Starting bot and dashboard...');