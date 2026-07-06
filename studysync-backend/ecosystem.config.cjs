// ecosystem.config.cjs -- pm2 process manager configuration.
//
// Manages two services:
//   1. backend   - Node API on :3001 (auto-restart on crash)
//   2. frontend  - Vite dev server on :5173 (auto-restart)
//
// Common commands:
//   Start all:  pm2 start ecosystem.config.cjs
//   List:       pm2 list
//   Logs:       pm2 logs
//   Restart:    pm2 restart all
//   Stop:       pm2 stop all
//   Delete:     pm2 delete all
//
// Notes:
//   - Both services run under YOUR user account (no admin needed).
//   - Logs go to ~/.pm2/logs/<name>-out.log and -error.log
//   - On crash, pm2 restarts the process automatically.
//   - For boot persistence, run `pm2 startup` once (Windows: requires admin,
//     which means on this machine you need to either run it elevated or
//     just run `pm2 resurrect` after each restart to bring services back).

module.exports = {
  apps: [
    {
      name: 'studysync-backend',
      cwd: 'C:\\Users\\Aarus\\.openclaw\\workspace\\studysync-backend',
      script: 'server.js',
      interpreter: 'node',
      // If a request hangs or the process locks up, pm2 will SIGKILL it
      // and restart. 60s is generous for our endpoints (PDF + Gemini
      // generation can be slow).
      kill_timeout: 5000,
      // Let pm2 restart the process up to N times before giving up briefly.
      max_restarts: 50,
      min_uptime: '10s',
      // Inject the environment for the backend (env file is already loaded
      // by server.js via dotenv, but we mirror key vars here for pm2's sake).
      env: {
        NODE_ENV: 'development',
        PORT: 3001,
      },
    },
    {
      name: 'studysync-frontend',
      cwd: 'C:\\Users\\Aarus\\.openclaw\\workspace\\studysync-frontend',
      // Vite's bin script is ESM; we must invoke it via node explicitly.
      // pm2 + node --experimental ESM works cleanly for this on Node 18+.
      script: 'node',
      args: 'node_modules/vite/bin/vite.js',
      interpreter: 'none',
      env: {
        NODE_ENV: 'development',
      },
    },
  ],
};
