# TeleShop Bot - Multi-Store E-Commerce Telegram Bot System

## Overview

TeleShop Bot is a production-ready **multi-store** Telegram e-commerce platform with comprehensive admin dashboards. The system enables running up to **10 independent Telegram shop bots** simultaneously, each managing its own store with separate products, categories, orders, and settings. All bots share the same codebase and database but maintain complete data isolation through bot ID partitioning. The architecture follows a full-stack approach with React admin dashboards and Express.js backends.

## User Preferences

Preferred communication style: Simple, everyday language.

## Multi-Store Architecture

### Core Concept
- **10 Bots, 1 Codebase**: All bots run identical code from the same Docker image
- **Shared Database**: Single PostgreSQL instance with data partitioned by `botId`
- **Complete Isolation**: Each bot only accesses its own data (products, orders, etc.)
- **Independent Dashboards**: Each bot has its own admin dashboard on separate ports (5001-5010)

### Bot ID System
- Bot ID extracted from Telegram token: `8467452442:SECRET` → Bot ID: `8467452442`
- Every database table includes `botId` column for data partitioning
- Storage layer auto-injects `botId` into all queries and inserts
- Zero cross-contamination between bots

### Data Partitioning Tables
All store data is partitioned by `botId`:
- **products**, **categories**, **orders**, **cart**, **wishlist**
- **inquiries**, **payment_methods**, **delivery_methods**
- **bot_settings**, **bot_stats**, **tracked_users**, **broadcasts**
- **pricing_tiers**, **product_ratings**

Shared global data (not partitioned):
- **currencies**, **languages**, **exchange_rates**

## System Architecture

### Frontend Architecture
- **Framework**: React 18 with TypeScript for type safety and modern development
- **Routing**: Wouter for lightweight client-side routing
- **State Management**: TanStack Query (React Query) for server state management and caching
- **UI Components**: Custom component library built with Radix UI primitives and Tailwind CSS
- **Form Handling**: React Hook Form with Zod validation for robust form management
- **Build Tool**: Vite for fast development and optimized production builds

### Backend Architecture
- **Runtime**: Node.js with Express.js framework
- **Language**: TypeScript for type safety across the entire stack
- **Bot Framework**: node-telegram-bot-api for Telegram Bot API integration
- **API Design**: RESTful API with consistent error handling and logging middleware
- **File Upload**: Object storage service with presigned URL generation for secure file uploads
- **Development Mode**: Polling for development, webhook support for production deployment

### Database & ORM
- **Database**: PostgreSQL 16 for reliable data persistence
- **ORM**: Drizzle ORM with TypeScript-first schema definitions
- **Migration System**: Drizzle Kit for database schema migrations
- **Connection**: Connection pooling with pg (node-postgres) driver for optimal performance
- **Schema**: Comprehensive schema covering products, orders, categories, inquiries, bot settings, payment methods, delivery methods, and user analytics

### Data Models
- **Products**: Full catalog management with pricing tiers, stock tracking, categories, and specifications
- **Orders**: Complete order lifecycle with status tracking and delivery information
- **Categories**: Hierarchical product organization with active/inactive states
- **Inquiries**: Customer support system with read/unread status tracking
- **Bot Settings**: Dynamic configuration management for bot behavior customization
- **Payment Methods**: Flexible payment options with instructions and active status
- **Delivery Methods**: Multiple shipping options with pricing and estimated delivery times

### Authentication & Security
- **Bot Authentication**: Telegram Bot Token-based authentication with secure token storage
- **API Security**: Express middleware for request validation and error handling
- **File Upload Security**: Signed URLs with expiration for secure object storage access
- **Environment Variables**: Secure configuration management for sensitive data

### Real-time Features
- **Live Data Updates**: Auto-refreshing queries with configurable intervals for real-time dashboard updates
- **Bot Status Monitoring**: Live bot status tracking with automatic reconnection capabilities
- **Activity Logging**: Comprehensive request/response logging for debugging and monitoring

## Recent Changes (April 2026)

### Polling reliability fix (April 29, 2026)
- **Symptom**: Bot in Replit dev never received `/start` even though Telegram showed updates pending.
- **Root cause #1**: `node-telegram-bot-api`'s bundled `request` HTTP client hangs indefinitely on `getUpdates` in this environment. Replaced with a custom long-polling loop in `server/bot.ts` that uses native `fetch` and feeds updates into `bot.processUpdate()`.
- **Root cause #2 (the real killer)**: `autoInitializeBot` in `server/index.ts` prioritized a stale `bot_token` value persisted in the `bot_settings` table over `BOT1_TOKEN`/`TELEGRAM_BOT_TOKEN` env vars. The polling loop was happily polling a different (idle) bot and always getting empty responses. Fixed: env token now wins; if it differs from the DB value the DB is auto-updated on startup.
- **Files**: `server/bot.ts` (rawGetUpdates + custom polling loop), `server/index.ts` (token priority).

## Recent Changes (October 2025)

### Multi-Bot Deployment System
- **Date**: October 9, 2025
- **Status**: Bot 1 deployed and operational (bots 2-10 ready for deployment)
- **Infrastructure**: Docker-based deployment on Hostinger VPS (72.60.20.38)
- **Database**: PostgreSQL 16 with standard pg driver (replaced Neon WebSocket driver)
- **Critical Bug Fixed**: Server now serves dashboard regardless of bot initialization status
- **Note**: All features described in this document currently apply to Bot 1. Multi-bot deployment in progress.

### Multi-Bot Setup Tools (October 23, 2025)
- **Helper Scripts Created**: Comprehensive tools to simplify adding bots 2-10
  - `MULTI_BOT_SETUP.md`: Detailed step-by-step guide for multi-bot deployment
  - `QUICK_START_BOTS_2-10.txt`: Quick reference card with all essential commands
  - `check-bot-setup.sh`: Validation script to verify bot token configuration
  - `bot-commands.sh`: Interactive command-line tool for bot management
- **Configuration**: `.env.docker.example` contains placeholders for all 10 bot tokens
- **Deployment Strategy**: Users can deploy 1-10 bots incrementally without rebuilding infrastructure

### Deployment Architecture
- **Hosting**: Hostinger VPS at 76.13.61.211 (new VPS as of April 29, 2026 — replaces old 72.60.20.38)
- **Containerization**: Docker with docker-compose orchestration (`docker compose` v2 plugin)
- **Bot Capacity**: 17 bots on ports 5001-5017
- **Database**: Single PostgreSQL 16 instance shared across all bots (postgres service in compose)
- **Bot 1**: ✅ Deployed and operational on port 5001 (@temegrantBot, BOT1_TOKEN, ID 8689944722)
- **Bots 2-17**: Images pre-built and tagged; tokens added one at a time as needed

### VPS Configuration (April 29, 2026)
- **Location**: /var/www/telegrambot
- **OS**: Ubuntu 24.04.4 LTS, 2 cores, 7.8 GB RAM, 96 GB disk
- **Docker Network**: telegrambot_default
- **PostgreSQL**: telegrambot-postgres-1 (internal port 5432, mapped to 5432 on host)
- **Environment**: Production mode with tsx runtime
- **PUBLIC_URL**: docker-compose.yml was patched on the VPS to use http://76.13.61.211:<port> instead of http://localhost:<port> so image links work in Telegram

### Adding More Bots (procedure)
1. SSH in: `ssh root@76.13.61.211`
2. Edit `/var/www/telegrambot/.env.docker` and set `BOTn_TOKEN=...`
3. Start it: `cd /var/www/telegrambot && docker compose --env-file .env.docker up -d botN`
4. Tail logs: `docker compose logs -f botN`
5. Dashboard: `http://76.13.61.211:500N` (e.g. bot2 → :5002, bot17 → :5017)

### Important: Polling Conflicts
Telegram only allows one poller per bot token. Running the same `BOT1_TOKEN` in both Replit (dev) and the VPS at the same time produces `409 Conflict` warnings and lost messages. Stop one of them when testing the other.

## External Dependencies

### Core Services
- **Telegram Bot API**: Primary integration for bot functionality using official Telegram Bot API
- **PostgreSQL**: Standard PostgreSQL database with pg driver for reliable connections
- **Docker**: Containerization platform for isolated bot deployments

### Development Dependencies
- **Vite Plugins**: Runtime error handling, development cartographer, and React support
- **Tailwind CSS**: Utility-first CSS framework with custom design system variables
- **TypeScript**: Type safety across frontend, backend, and shared schema definitions

### Bot Capabilities
- **Product Browsing**: Interactive product catalog with category navigation
- **Order Management**: Full e-commerce workflow from cart to order completion
- **Customer Support**: Inquiry system with admin dashboard integration
- **Broadcast Messaging**: Mass messaging capabilities with targeting options
- **Payment Processing**: Multiple payment method support with custom instructions
- **Delivery Options**: Configurable shipping methods with pricing and time estimates

### Admin Dashboard Features
- **Product Management**: CRUD operations with image upload and pricing tier support
- **Order Tracking**: Real-time order status monitoring and management
- **Analytics**: Dashboard with key metrics and performance indicators
- **Bot Configuration**: Dynamic bot settings with real-time updates
- **Customer Inquiries**: Centralized inbox for customer communications
- **Broadcast System**: Marketing message distribution with user targeting
### VPS Image Storage (Apr 2026)
On Hostinger VPS (76.13.61.211) the Replit object-storage sidecar isn't available, so `server/simpleObjectStorage.ts` and `server/routes.ts` have a local-filesystem fallback active when `PRIVATE_OBJECT_DIR` is unset:
- `getObjectEntityUploadURL()` returns `/upload-bucket/.private/uploads/<uuid>`
- `PUT /upload-bucket/.private/uploads/:objectId` writes the body (UUID validated) to `/app/uploads/<uuid>.<ext>`, with magic-byte content-type check and a `.ext` sidecar
- `GET /objects/*` serves files directly from `/app/uploads` with the correct image MIME type
- Each bot in `docker-compose.yml` mounts its own named volume (`bot1_uploads`…`bot17_uploads`) at `/app/uploads`, so images persist across container restarts
