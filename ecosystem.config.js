module.exports = {
  apps: [
    {
      name: 'gateway-service',
      cwd: './gateway-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3000
      }
    },
    {
      name: 'user-service',
      cwd: './user-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3001
      }
    },
    {
      name: 'notification-service',
      cwd: './notification-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3002
      }
    },
    {
      name: 'payment-service',
      cwd: './payment-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3003
      }
    },
    {
      name: 'product-service',
      cwd: './product-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3004
      }
    },
    {
      name: 'tombola-service',
      cwd: './tombola-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3006
      }
    },
    {
      name: 'settings-service',
      cwd: './settings-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3007
      }
    },
    {
      name: 'chat-service',
      cwd: './chat-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3008
      }
    },
    {
      name: 'advertising-service',
      cwd: './advertising-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3010
      }
    },
    {
      name: 'event-service',
      cwd: './event-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3011
      }
    },
    {
      name: 'sbclove-service',
      cwd: './sbclove-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3009
      }
    },
    {
      name: 'support-service',
      cwd: './support-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3012
      }
    },
    {
      // Security plan Phase 4: fraud engine (DB sbc_risk), internal only.
      // Security plan Phase 2: posts wallet movements to Blnk (secondary server). Idles
      // without BLNK_URL / BLNK_API_KEY in user-service/.env. Started by hand the first time.
      name: 'blnk-sync',
      cwd: './user-service',
      script: 'dist/workers/blnk-sync.worker.js',
      env: {
        NODE_ENV: 'production'
      }
    },
    {
      name: 'risk-service',
      cwd: './risk-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3013
      }
    },
    {
      // SBC Invest (DB sbc_invest): parts of an SBC account sharing its commissions.
      // Sales and resale are opened and closed from the admin (services/switches.service.ts).
      name: 'invest-service',
      cwd: './invest-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'production',
        PORT: 3014
      }
    }
  ]
};
