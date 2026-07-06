# pm2 cheatsheet for StudySync

All commands below are run from `C:\Users\Aarus\.openclaw\workspace\studysync-backend`
unless noted otherwise.

## Starting everything
```cmd
:: One-time setup: install pm2 (already done)
npm install

:: Start all three services (backend, frontend, OCR)
node_modules\.bin\pm2.cmd start ecosystem.config.cjs

:: Save the process list so it can be restored after a reboot
node_modules\.bin\pm2.cmd save
```

Or just double-click `start-studysync.bat`.

## Common commands
| Command | What it does |
|---|---|
| `pm2 list` | Show status of all managed processes |
| `pm2 logs` | Tail logs from all services (Ctrl+C to exit) |
| `pm2 logs backend` | Tail logs from just the backend |
| `pm2 restart all` | Restart everything |
| `pm2 restart backend` | Restart just the backend |
| `pm2 stop all` | Stop everything (doesn't remove from pm2) |
| `pm2 delete all` | Remove from pm2 (won't auto-restart) |
| `pm2 monit` | Live dashboard (CPU/mem per service) |

## After a reboot
Your services don't auto-start on Windows boot (would need admin elevation).
After a reboot, just run the start script, or:
```cmd
cd C:\Users\Aarus\.openclaw\workspace\studysync-backend
node_modules\.bin\pm2.cmd resurrect
```
This restores the saved process list.

## Logs
Logs go to `C:\Users\Aarus\.pm2\logs\`:
- `studysync-backend-out.log` — backend stdout
- `studysync-backend-error.log` — backend stderr
- Same for `studysync-frontend-*.log` and `studysync-ocr-*.log`

## Service URLs
| Service | URL | Purpose |
|---|---|---|
| Frontend | http://localhost:5173 | The website |
| Backend API | http://localhost:3001/health | Backend health check |
| OCR | http://localhost:8765/health | OCR service health check |

## When something's broken
1. `pm2 list` — is the service online?
2. `pm2 logs <name>` — what does the log say?
3. `pm2 restart <name>` — bounce it
4. If still broken, paste the log error here.
