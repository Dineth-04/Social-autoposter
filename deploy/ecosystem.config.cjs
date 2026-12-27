/**
 * PM2 ecosystem configuration for running the CSESS WhatsApp-to-Social-Media
 * Auto-Poster 24/7 on a low-RAM Linux VM (Oracle Cloud Always Free).
 *
 * VM notes:
 * - AMD E2.1.Micro Always Free: 1 GB RAM -> keep max_memory_restart at "350M".
 * - Ampere A1 Arm Always Free: up to 2 OCPUs / 12 GB RAM total (plenty of headroom).
 *
 * IMPORTANT: Never run multiple instances (cluster mode) against the same
 * auth_info_baileys/ session folder; Baileys requires a single fork process.
 */
module.exports = {
  apps: [
    {
      name: 'csess-autoposter',
      script: 'src/server.js',
      exec_mode: 'fork',
      instances: 1,
      watch: false,
      autorestart: true,
      max_memory_restart: '350M',
      min_uptime: '10s',
      max_restarts: 10,
      restart_delay: 5000,
      kill_timeout: 12000,
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: '3000',
      },
      out_file: './logs/pm2-out.log',
      error_file: './logs/pm2-error.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },
  ],
};
