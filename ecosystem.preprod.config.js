module.exports = {
  apps: [
    {
      name: 'gateway-preprod',
      cwd: './gateway-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6000,
        USER_SERVICE_URL: 'http://localhost:6001',
        NOTIFICATION_SERVICE_URL: 'http://localhost:6002',
        PAYMENT_SERVICE_URL: 'http://localhost:6003',
        PRODUCT_SERVICE_URL: 'http://localhost:6004',
        ADVERTISING_SERVICE_URL: 'http://localhost:6010',
        EVENT_SERVICE_URL: 'http://localhost:6011',
        TOMBOLA_SERVICE_URL: 'http://localhost:6006',
        SETTINGS_SERVICE_URL: 'http://localhost:6007',
        CHAT_SERVICE_URL: 'http://localhost:6008',
        SBCLOVE_SERVICE_URL: 'http://localhost:6009'
      }
    },
    {
      name: 'user-preprod',
      cwd: './user-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6001
      }
    },
    {
      // Security plan Phase 2: posts wallet movements to Blnk (secondary server). Idles
      // without BLNK_URL / BLNK_API_KEY in user-service/.env. Started by hand the first time.
      name: 'blnk-sync-preprod',
      cwd: './user-service',
      script: 'dist/workers/blnk-sync.worker.js',
      env: {
        NODE_ENV: 'preprod'
      }
    },
    {
      name: 'notification-preprod',
      cwd: './notification-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6002
      }
    },
    {
      name: 'payment-preprod',
      cwd: './payment-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6003
      }
    },
    {
      name: 'product-preprod',
      cwd: './product-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6004
      }
    },
    {
      name: 'tombola-preprod',
      cwd: './tombola-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6006
      }
    },
    {
      name: 'settings-preprod',
      cwd: './settings-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6007
      }
    },
    {
      name: 'chat-preprod',
      cwd: './chat-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6008
      }
    },
    {
      name: 'sbclove-preprod',
      cwd: './sbclove-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6009
      }
    },
    {
      name: 'advertising-preprod',
      cwd: './advertising-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6010
      }
    },
    {
      name: 'event-preprod',
      cwd: './event-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6011
      }
    },
    {
      name: 'support-preprod',
      cwd: './support-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6012
      }
    },
    {
      // Security plan Phase 4: fraud engine (DB sbc_risk_preprod), internal only.
      name: 'risk-preprod',
      cwd: './risk-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6013
      }
    },
    {
      // SBC Invest (DB sbc_invest_preprod).
      name: 'invest-preprod',
      cwd: './invest-service',
      script: 'dist/server.js',
      env: {
        NODE_ENV: 'preprod',
        PORT: 6014
      }
    }
  ]
};
