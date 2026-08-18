#!/bin/bash

# Telegram Bot VPS Deployment Script
# One-command deployment for Hostinger VPS

set -e

echo "=========================================="
echo "  Telegram Bot Multi-Instance Deployment"
echo "=========================================="
echo ""

# Check if running as root
if [ "$EUID" -ne 0 ]; then 
    echo "❌ Please run as root or use: sudo bash deploy-vps.sh"
    exit 1
fi

# Install Docker if not installed
if ! command -v docker &> /dev/null; then
    echo "📦 Installing Docker..."
    curl -fsSL https://get.docker.com -o get-docker.sh
    sh get-docker.sh
    systemctl start docker
    systemctl enable docker
    echo "✅ Docker installed successfully"
else
    echo "✅ Docker already installed"
fi

# Install Docker Compose if not installed
if ! command -v docker-compose &> /dev/null; then
    echo "📦 Installing Docker Compose..."
    curl -L "https://github.com/docker/compose/releases/download/v2.23.0/docker-compose-$(uname -s)-$(uname -m)" -o /usr/local/bin/docker-compose
    chmod +x /usr/local/bin/docker-compose
    echo "✅ Docker Compose installed successfully"
else
    echo "✅ Docker Compose already installed"
fi

# Create directory and clone repository
echo ""
echo "📥 Cloning repository..."
mkdir -p /var/www
cd /var/www

# Allow callers to override the repository, while keeping the project's
# canonical GitHub repository as the safe default.
REPO_URL="${REPO_URL:-https://github.com/mburlufung-del/telle17.git}"

if [ -d "telegrambot" ]; then
    echo "⚠️  /var/www/telegrambot already exists; leaving it in place to protect the existing deployment and database configuration."
    echo "   Update it separately with git pull if needed."
else
    git clone "$REPO_URL" telegrambot
fi
cd telegrambot

# Create .env.docker from example
if [ ! -f .env.docker ]; then
    cp .env.docker.example .env.docker
    echo "✅ Created .env.docker from the example file"
else
    echo "✅ Preserved existing .env.docker"
fi

echo ""
echo "=========================================="
echo "  ✅ Installation Complete!"
echo "=========================================="
echo ""
echo "📝 NEXT STEPS:"
echo ""
echo "1. Add your bot tokens:"
echo "   nano /var/www/telegrambot/.env.docker"
echo ""
echo "2. Add only the bot tokens you want to run to .env.docker."
echo ""
echo "3. Deploy the configured bots safely (this preserves the PostgreSQL volume):"
echo "   cd /var/www/telegrambot"
echo "   bash deploy-vps-services.sh"
echo ""
echo "4. View logs:"
echo "   docker compose --env-file .env.docker logs -f"
echo ""
echo "5. Access dashboards:"
echo "   http://$(curl -s ifconfig.me):5001 (Bot 1)"
echo "   http://$(curl -s ifconfig.me):5002 (Bot 2)"
echo "   ... through port 5010 (Bot 10)"
echo ""
echo "=========================================="
