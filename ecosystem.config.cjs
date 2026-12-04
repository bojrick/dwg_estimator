module.exports = {
  apps: [
    {
      name: "victorialogs",
      cwd: ".",
      script: ".cache/victorialogs/victoria-logs-prod",
      args: "-httpListenAddr=127.0.0.1:9428 -retentionPeriod=30d -storageDataPath=./storage/victorialogs",
      interpreter: "none"
    },
    {
      name: "dwg-backend",
      cwd: "./backend",
      script: ".venv/bin/uvicorn",
      args: "app.main:app --host 127.0.0.1 --port 8000 --reload --timeout-graceful-shutdown 3",
      interpreter: "none",
      env: {
        PYTHONUNBUFFERED: "1",
        APP_ENV: "dev",
        VICTORIALOGS_URL: "http://127.0.0.1:9428"
      }
    },
    {
      name: "dwg-frontend",
      cwd: "./frontend",
      script: "npm",
      args: "run dev",
      env: {
        NODE_ENV: "development"
      }
    }
  ]
};

