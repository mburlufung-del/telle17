import TelegramBot from 'node-telegram-bot-api';
import https from 'https';
import { storage } from './storage.js';
import { i18n } from './services/i18n-service.js';

// Long-poll getUpdates via Node's built-in fetch.
// node-telegram-bot-api's bundled `request` transport hangs indefinitely in
// this environment, so we run our own polling loop and feed updates into
// bot.processUpdate() (which is local-only — no network).
//
// `parentSignal` is observed alongside the per-call timeout so the running
// loop can be cancelled cleanly on shutdown/restart.
async function rawGetUpdates(
  token: string,
  offset: number,
  timeoutSec: number,
  parentSignal?: AbortSignal,
): Promise<any[]> {
  const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&timeout=${timeoutSec}&limit=100`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), (timeoutSec + 10) * 1000);
  const onParentAbort = () => ctrl.abort(new Error('cancelled'));
  if (parentSignal) {
    if (parentSignal.aborted) ctrl.abort(new Error('cancelled'));
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    const text = await r.text();
    const json: any = JSON.parse(text);
    if (json.ok) return json.result || [];
    const err: any = new Error(`${json.error_code} ${json.description}`);
    err.errorCode = json.error_code;
    throw err;
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

// One-shot getMe used at startup to fail fast on invalid tokens before we
// start a polling loop that would otherwise spin forever.
async function rawGetMe(token: string): Promise<{ ok: boolean; description?: string; errorCode?: number; result?: any }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: ctrl.signal });
    const j: any = await r.json();
    return { ok: !!j.ok, description: j.description, errorCode: j.error_code, result: j.result };
  } catch (e: any) {
    return { ok: false, description: e?.message || String(e) };
  } finally {
    clearTimeout(timer);
  }
}

// Auto-vanish window: every bot message is removed after this many ms of inactivity
const AUTO_VANISH_MS = 10 * 60 * 1000;

export class TeleShopBot {
  private bot: TelegramBot | null = null;
  private userMessages: Map<number, number[]> = new Map();
  private autoVanishTimers: Map<number, NodeJS.Timeout> = new Map();
  private pollAbort: AbortController | null = null;
  private pollTask: Promise<void> | null = null;
  // Users who clicked "Live Support" and are expected to type their first message.
  private pendingSupportUsers: Set<string> = new Set();
  // Users in the checkout address-entry step: userId → { methodId, orderNumber }
  private pendingAddressUsers: Map<string, { methodId: string; orderNumber: string }> = new Map();
  // Users who clicked "Contact Support" and are expected to type their inquiry message.
  private pendingInquiryUsers: Set<string> = new Set();

  // Get the correct base URL for image construction
  private getBaseUrl(): string {
    // Priority order:
    // 1. PUBLIC_URL env var (for VPS deployment)
    // 2. WEBHOOK_URL (for production webhooks)
    // 3. REPLIT_DOMAINS (for Replit deployment)
    // 4. Fallback to localhost (development)
    
    if (process.env.PUBLIC_URL) {
      return process.env.PUBLIC_URL;
    }
    
    if (process.env.WEBHOOK_URL) {
      return process.env.WEBHOOK_URL;
    }
    
    if (process.env.REPLIT_DOMAINS) {
      return `https://${process.env.REPLIT_DOMAINS.split(',')[0]}`;
    }
    
    return 'http://localhost:5000';
  }

  // HTML utility functions for iOS Telegram compatibility
  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // Convert lightweight Markdown to HTML (for admin/broadcast content)
  private mdToHtml(text: string): string {
    // First escape HTML characters
    let html = this.escapeHtml(text);
    
    // Convert bold: text or *text* to <b>text</b>
    html = html.replace(/\*\*([^\*]+?)\*\*/g, '<b>$1</b>');
    html = html.replace(/\*([^\*]+?)\*/g, '<b>$1</b>');
    
    // Convert strikethrough: ~~text~~ to <s>text</s>
    html = html.replace(/~~([^~]+?)~~/g, '<s>$1</s>');
    
    // Convert inline code: `text` to <code>text</code>
    html = html.replace(/`([^`]+?)`/g, '<code>$1</code>');
    
    return html;
  }

  // Get translated text from translations field
  private getTranslatedText(
    translations: any,
    field: 'name' | 'description',
    defaultValue: string,
    languageCode: string = 'en'
  ): string {
    try {
      if (translations && typeof translations === 'object') {
        const langData = translations[languageCode];
        if (langData && langData[field]) {
          return langData[field];
        }
      }
    } catch (error) {
      console.error('Error getting translated text:', error);
    }
    return defaultValue;
  }

  // Get product name in user's language
  private async getProductName(product: any, userId: string): Promise<string> {
    const languageCode = await i18n.getUserLanguage(userId);
    return this.getTranslatedText(product.translations, 'name', product.name, languageCode);
  }

  // Get product description in user's language
  private async getProductDescription(product: any, userId: string): Promise<string> {
    const languageCode = await i18n.getUserLanguage(userId);
    return this.getTranslatedText(product.translations, 'description', product.description, languageCode);
  }

  // Get category name in user's language
  private async getCategoryName(category: any, userId: string): Promise<string> {
    const languageCode = await i18n.getUserLanguage(userId);
    return this.getTranslatedText(category.translations, 'name', category.name, languageCode);
  }

  // Get category description in user's language
  private async getCategoryDescription(category: any, userId: string): Promise<string> {
    const languageCode = await i18n.getUserLanguage(userId);
    const description = category.description || '';
    return this.getTranslatedText(category.translations, 'description', description, languageCode);
  }

  async initialize(token?: string) {
    if (this.bot) {
      await this.shutdown();
      // Wait a bit to ensure the previous instance is fully stopped
      await new Promise(resolve => setTimeout(resolve, 1000));
    }

    try {
      // Get token from storage if not provided, then fall back to env vars
      if (!token) {
        try {
          const botSettings = await storage.getBotSettings();
          const tokenSetting = botSettings.find(s => s.key === 'bot_token');
          token = tokenSetting?.value;
        } catch (settingsError) {
          console.warn('[BOT INIT] Could not load bot_token from storage, will try env vars:', settingsError instanceof Error ? settingsError.message : settingsError);
        }

        // Fall back to environment variables (BOT1_TOKEN takes priority for single-bot dev mode)
        if (!token) {
          token = process.env.BOT1_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
          if (token && process.env.NODE_ENV === 'development') {
            console.log('[BOT INIT] Using token from environment variable');
          }
        }

        if (!token) {
          throw new Error('Bot token not configured. Please set TELEGRAM_BOT_TOKEN environment variable or configure via admin panel.');
        }
      }

      if (process.env.NODE_ENV === 'development') {
        console.log('Initializing bot with token...', token ? 'YES' : 'NO');
      }
      
      // Choose polling for development, webhook for production
      const useWebhook = process.env.NODE_ENV === 'production' && process.env.WEBHOOK_URL;
      
      if (useWebhook) {
        this.bot = new TelegramBot(token, { webHook: true });
        const webhookUrl = `${process.env.WEBHOOK_URL}/webhook`;
        await this.bot.setWebHook(webhookUrl);
        if (process.env.NODE_ENV === 'development') {
          console.log(`Telegram bot initialized with webhook: ${webhookUrl}`);
        }
      } else {
        // Create the bot WITHOUT the library's built-in polling. We'll run our own
        // simple polling loop below — the library's TelegramBotPolling abstraction
        // has been silently failing to fire requests in this environment.
        this.bot = new TelegramBot(token, { polling: false });

        // Clear any leftover webhook via raw fetch (the bot library's _request hangs)
        try {
          const ctrl = new AbortController();
          const tm = setTimeout(() => ctrl.abort(), 5000);
          const r = await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, { signal: ctrl.signal });
          clearTimeout(tm);
          await r.json();
          console.log('Cleared webhook (raw fetch)');
        } catch (error: any) {
          console.log('Could not clear webhook:', error?.message);
        }

        // Validate the token up front so a bad/revoked token fails init
        // instead of looping forever silently.
        const me = await rawGetMe(token);
        if (!me.ok) {
          this.bot = null;
          throw new Error(
            `Telegram getMe failed (${me.errorCode || 'network'}): ${me.description || 'unknown error'}`,
          );
        }

        // Register message handlers
        this.setupMessageHandlers();

        // ── Custom long-polling loop ────────────────────────────────────────
        // Capture the bot instance and abort signal locally so a stale loop
        // from a previous initialize() can never feed updates into a freshly
        // assigned this.bot after a token rotation / restart.
        const abort = new AbortController();
        this.pollAbort = abort;
        const botInstance = this.bot;
        const loopToken = token;

        const pollLoop = async () => {
          let offset = 0;
          let conflictCount = 0;
          let lastConflictLog = 0;
          while (!abort.signal.aborted) {
            try {
              const updates = await rawGetUpdates(loopToken, offset, 25, abort.signal);
              if (updates && updates.length) {
                for (const update of updates) {
                  offset = update.update_id + 1;
                  try {
                    botInstance.processUpdate(update);
                  } catch (procErr) {
                    console.error('[POLL] processUpdate error:', procErr);
                  }
                }
              }
              // Small breather between long-polls to avoid any rate-limiting
              await new Promise(r => setTimeout(r, 500));
            } catch (err: any) {
              if (abort.signal.aborted) break;
              const msg = err?.message || String(err);
              const code = err?.errorCode;
              if (code === 401) {
                console.error('[POLL] 🛑 401 Unauthorized — token is invalid or revoked. Stopping polling loop.');
                break;
              }
              if (msg.includes('409') || code === 409) {
                conflictCount++;
                const now = Date.now();
                if (now - lastConflictLog > 30000) {
                  console.warn(
                    `[POLL] ⚠️  ${conflictCount} x 409 Conflict — another instance ` +
                    `is polling this bot token. Stop one of them or messages will be lost.`,
                  );
                  lastConflictLog = now;
                  conflictCount = 0;
                }
                await new Promise(r => setTimeout(r, 2000));
              } else if (msg === 'cancelled' || msg.includes('aborted')) {
                break;
              } else {
                console.error('[POLL] getUpdates error:', msg);
                await new Promise(r => setTimeout(r, 1000));
              }
            }
          }
          console.log('[BOT] Polling loop stopped');
        };
        this.pollTask = pollLoop();
        console.log(`[BOT] Custom polling loop started for @${me.result?.username || me.result?.first_name || 'bot'}`);

        return true;
      }

      // Webhook branch: register handlers after webhook is set
      this.setupMessageHandlers();
      return true;
    } catch (error) {
      if (process.env.NODE_ENV === 'development') {
        console.error('Failed to initialize Telegram bot:', error);
      }
      this.bot = null;
      return false;
    }
  }

  async restart() {
    try {
      if (process.env.NODE_ENV === 'development') {
        console.log('Restarting bot...');
      }
      // Stop current bot
      if (this.bot) {
        await this.bot.stopPolling();
        this.bot = null;
      }
      
      // Clear timers
      this.autoVanishTimers.clear();
      this.userMessages.clear();
      
      // Reinitialize
      await this.initialize();
      console.log('Bot restart completed successfully');
      return true;
    } catch (error) {
      console.error('Bot restart failed:', error);
      throw error;
    }
  }

  // Get actual bot information from Telegram API
  async getBotInfo() {
    if (!this.bot) {
      throw new Error('Bot not initialized');
    }
    try {
      const me = await this.bot.getMe();
      return {
        id: me.id,
        username: me.username,
        first_name: me.first_name,
        is_bot: me.is_bot
      };
    } catch (error) {
      console.error('Failed to get bot info from Telegram:', error);
      throw error;
    }
  }

  // Broadcast message to users
  async broadcastMessage({
    message,
    imageUrl,
    targetType,
    customUsers
  }: {
    message: string;
    imageUrl?: string;
    targetType: 'all' | 'recent' | 'custom';
    customUsers?: string;
  }) {
    if (!this.bot) {
      throw new Error('Bot not initialized');
    }

    let targetUserIds: string[] = [];
    
    try {
      // Get target users based on type
      if (targetType === 'all') {
        // Get all users who have interacted with the bot (from tracked users)
        const trackedUsers = await storage.getTrackedUsers();
        targetUserIds = trackedUsers.map(user => user.chatId);
      } else if (targetType === 'recent') {
        // Get users from recent activity (last 30 days)
        const trackedUsers = await storage.getTrackedUsers();
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        
        const recentUsers = trackedUsers.filter(user => 
          new Date(user.lastSeen) > thirtyDaysAgo
        );
        targetUserIds = recentUsers.map(user => user.chatId);
      } else if (targetType === 'custom' && customUsers) {
        // Parse custom user IDs
        targetUserIds = customUsers
          .split(/[,\n]/)
          .map((id: string) => id.trim())
          .filter((id: string) => id.length > 0);
      }

      if (targetUserIds.length === 0) {
        return { sentCount: 0, totalTargeted: 0, error: 'No target users found' };
      }

      let sentCount = 0;
      const totalTargeted = targetUserIds.length;

      console.log(`Attempting to broadcast to ${targetUserIds.length} users:`, targetUserIds);

      // Send to each user
      for (const userId of targetUserIds) {
        try {
          const chatId = parseInt(userId);
          console.log(`Attempting to send to user ${userId} (chatId: ${chatId})`);
          
          if (imageUrl && imageUrl.trim() !== '') {
            // Resolve image to a Buffer when possible — uploading bytes directly
            // is far more reliable than asking Telegram to fetch a URL (which
            // returns "wrong type of the web page content" if the URL is
            // unreachable from Telegram or chunked-encoded, etc).
            const baseUrl = this.getBaseUrl();
            const fullImageUrl = imageUrl.startsWith('http') ? imageUrl : `${baseUrl}${imageUrl}`;

            let photoPayload: Buffer | string = fullImageUrl;
            try {
              // Local-FS uploads → read straight from disk
              const localMatch = imageUrl.match(/^\/objects\/uploads\/(.+)$/);
              if (localMatch && !process.env.PRIVATE_OBJECT_DIR) {
                const fs = await import('fs/promises');
                const pathMod = await import('path');
                const uploadDir = process.env.LOCAL_UPLOAD_DIR || '/app/uploads';
                let p = pathMod.join(uploadDir, localMatch[1]);
                try { await fs.access(p); }
                catch {
                  const ext = (await fs.readFile(pathMod.join(uploadDir, `${localMatch[1]}.ext`), 'utf8')).trim();
                  p = pathMod.join(uploadDir, `${localMatch[1]}.${ext}`);
                }
                photoPayload = await fs.readFile(p);
              } else if (fullImageUrl.startsWith('http')) {
                // Fetch ourselves so Telegram doesn't have to reach our host
                const r = await fetch(fullImageUrl);
                if (r.ok) {
                  const ab = await r.arrayBuffer();
                  photoPayload = Buffer.from(ab);
                }
              }
            } catch (e: any) {
              console.log(`[BROADCAST] Could not pre-fetch image, falling back to URL:`, e?.message);
            }

            const sendOptions: any = {
              caption: this.mdToHtml(message),
              parse_mode: 'HTML',
            };
            // node-telegram-bot-api needs a filename hint when uploading a Buffer
            const photoOptions = Buffer.isBuffer(photoPayload)
              ? { filename: 'image.png', contentType: 'image/png' }
              : undefined;

            console.log(`Sending broadcast image to user ${userId} (${Buffer.isBuffer(photoPayload) ? `${photoPayload.length}B buffer` : 'URL'})`);

            try {
              await this.bot!.sendPhoto(chatId, photoPayload as any, sendOptions, photoOptions as any);
            } catch (photoError: any) {
              console.log(`Failed to send photo, trying as document:`, photoError?.message);
              try {
                await this.bot!.sendDocument(chatId, photoPayload as any, sendOptions, photoOptions as any);
              } catch (docError) {
                console.log(`Document also failed, sending text only:`, docError);
                await this.bot!.sendMessage(chatId, `${this.mdToHtml(message)}\n\n[Image could not be sent - ${fullImageUrl}]`, {
                  parse_mode: 'HTML'
                });
              }
            }
          } else {
            // Send text message only
            await this.bot!.sendMessage(chatId, this.mdToHtml(message), {
              parse_mode: 'HTML'
            });
          }
          
          sentCount++;
          console.log(`Successfully sent broadcast to user ${userId}`);
          
          // Small delay to avoid rate limiting
          await new Promise(resolve => setTimeout(resolve, 100));
        } catch (error: any) {
          console.error(`Failed to send broadcast to user ${userId}:`, error);
          
          // If chat not found, the user hasn't started the bot - this is expected
          if (error?.response?.body?.description?.includes('chat not found')) {
            console.log(`User ${userId} hasn't started the bot yet - skipping`);
          }
          // Continue with other users even if one fails
        }
      }

      return { 
        sentCount, 
        totalTargeted,
        message: sentCount === 0 ? 'No users have started the bot yet. Users must send /start to the bot before receiving broadcasts.' : undefined
      };
    } catch (error) {
      console.error('Broadcast error:', error);
      throw error;
    }
  }

  // Public method for sending a message to a specific user
  async sendMessage(chatId: string, message: string, options?: any) {
    if (!this.bot) {
      throw new Error('Bot not initialized');
    }
    
    const numericChatId = parseInt(chatId);
    return await this.bot.sendMessage(numericChatId, message, options);
  }

  // Public method for sending a photo to a specific user
  async sendPhoto(chatId: string, photo: Buffer | string, options?: any) {
    if (!this.bot) {
      throw new Error('Bot not initialized');
    }
    
    const numericChatId = parseInt(chatId);
    return await this.bot.sendPhoto(numericChatId, photo, options);
  }

  private async sendAutoVanishMessage(chatId: number, text: string, options: any = {}) {
    if (!this.bot) return;

    try {
      // Delete ALL previous messages for this user (instant vanish)
      const userMsgIds = this.userMessages.get(chatId) || [];
      for (const msgId of userMsgIds) {
        try {
          await this.bot.deleteMessage(chatId, msgId);
        } catch (error) {
          // Ignore deletion errors (message might be too old)
        }
      }

      // Clear the message tracking array since we deleted everything
      this.userMessages.set(chatId, []);

      // Clear existing timer for this user
      const existingTimer = this.autoVanishTimers.get(chatId);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }

      // Send new message
      const message = await this.bot.sendMessage(chatId, text, options);
      
      // Track this message for future deletion
      this.userMessages.set(chatId, [message.message_id]);
      
      console.log(`[INSTANT-VANISH] Cleared previous messages and sent new message ${message.message_id} for user ${chatId}`);
      
      // Set up auto-deletion timer: everything in the bot vanishes after 10 minutes
      const vanishTimer = setTimeout(async () => {
        await this.clearUserChatHistory(chatId);
      }, AUTO_VANISH_MS);
      
      this.autoVanishTimers.set(chatId, vanishTimer);
      
      return message;
    } catch (error) {
      console.error('Error sending auto-vanish message:', error);
    }
  }

  private async handleCustomCommands(messageText: string): Promise<string | null> {
    try {
      console.log(`[handleCustomCommands] Processing message: "${messageText}"`);
      const botSettings = await storage.getBotSettings();
      console.log(`[handleCustomCommands] Loaded ${botSettings.length} bot settings`);
      
      // Check all three custom command slots
      for (let i = 1; i <= 3; i++) {
        const commandSetting = botSettings.find(s => s.key === `custom_command_${i}`);
        const responseSetting = botSettings.find(s => s.key === `custom_response_${i}`);
        
        console.log(`[handleCustomCommands] Slot ${i}: command="${commandSetting?.value}", response="${responseSetting?.value}"`);
        
        if (commandSetting?.value && responseSetting?.value) {
          const commandKeyword = commandSetting.value.toLowerCase().trim();
          console.log(`[handleCustomCommands] Comparing "${messageText}" with "${commandKeyword}"`);
          
          if (messageText === commandKeyword) {
            console.log(`[handleCustomCommands] MATCH! Returning response: "${responseSetting.value}"`);
            return responseSetting.value;
          }
        }
      }
      
      console.log(`[handleCustomCommands] No match found for message: "${messageText}"`);
      return null;
    } catch (error) {
      console.error('Error checking custom commands:', error);
      return null;
    }
  }

  // Test method for custom commands
  async testCustomCommand(message: string): Promise<string | null> {
    return await this.handleCustomCommands(message.toLowerCase());
  }

  private async clearUserChatHistory(chatId: number) {
    if (!this.bot) return;

    try {
      // Delete all tracked messages for this user (both bot and client)
      const userMsgIds = this.userMessages.get(chatId) || [];
      let deletedCount = 0;
      
      for (const msgId of userMsgIds) {
        try {
          await this.bot.deleteMessage(chatId, msgId);
          deletedCount++;
        } catch (error) {
          // Ignore deletion errors (message might be too old or already deleted)
          console.log(`Could not delete message ${msgId} for user ${chatId}:`, error instanceof Error ? error.message : error);
        }
      }

      // Clear tracking data
      this.userMessages.delete(chatId);
      this.autoVanishTimers.delete(chatId);

      // Send a brief notice about auto-cleanup (this message will also auto-vanish)
      const cleanupNotice = "🕐 Chat history automatically cleared after 10 minutes.\n\n" +
                           "✅ Your order history is safely preserved and can be accessed anytime.\n\n" +
                           "Type /start to begin a new session.";
      
      const noticeMessage = await this.bot.sendMessage(chatId, cleanupNotice);
      
      // This notice will also auto-vanish after 10 minutes
      setTimeout(async () => {
        try {
          await this.bot?.deleteMessage(chatId, noticeMessage.message_id);
        } catch (error) {
          // Ignore deletion errors
        }
      }, AUTO_VANISH_MS);

      console.log(`[AUTO-VANISH] Cleared ${deletedCount}/${userMsgIds.length} messages for user ${chatId} after 10 minutes`);
    } catch (error) {
      console.error('Error clearing user chat history:', error);
    }
  }



  private resetAutoVanishTimer(chatId: number) {
    // Clear existing timer
    const existingTimer = this.autoVanishTimers.get(chatId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    // Set new 10-minute timer
    const vanishTimer = setTimeout(async () => {
      await this.clearUserChatHistory(chatId);
    }, AUTO_VANISH_MS);
    
    this.autoVanishTimers.set(chatId, vanishTimer);
  }

  private setupMessageHandlers() {
    if (!this.bot) return;

    // Handle /start command and main menu requests
    this.bot.onText(/\/start/, async (msg) => {
      const chatId = msg.chat.id;
      const userId = msg.from?.id.toString() || '';
      // Use actual Telegram username with @ prefix, fallback to first name, then generic greeting
      const telegramUsername = msg.from?.username ? `@${msg.from.username}` : '';
      const firstName = msg.from?.first_name || '';
      const displayName = telegramUsername || firstName || 'there';
      
      // Track user for broadcast functionality (non-critical, DB may be unavailable)
      try {
        await storage.trackUser(chatId.toString(), {
          username: msg.from?.username,
          first_name: msg.from?.first_name,
          last_name: msg.from?.last_name
        });
      } catch (_) {}
      
      // Track user's /start message for auto-vanish
      const userMsgIds = this.userMessages.get(chatId) || [];
      userMsgIds.push(msg.message_id);
      this.userMessages.set(chatId, userMsgIds);
      
      try { await storage.incrementMessageCount(); } catch (_) {}
      
      // Update user statistics for dashboard integration
      try {
        const existingOrders = await storage.getUserOrders(userId);
        if ((existingOrders || []).length === 0) {
          console.log(`[NEW USER] Welcome ${displayName} (ID: ${userId}) - updating dashboard stats`);
        }
      } catch (error) {
        console.log(`[USER STATS] Error checking user stats: ${error}`);
      }
      
      // Get admin-configured welcome message
      const welcomeMessageSetting = await storage.getBotSetting('welcome_message').catch(() => null);
      const defaultWelcome = `🎉 Welcome ${displayName} to our Shop! 

🛍️ <b>Your one-stop destination for amazing products</b>

Use the buttons below to explore our catalog, manage your cart, or get support.`;
      
      // Use admin welcome message and replace {username} placeholder with actual username
      let welcomeMessage = welcomeMessageSetting?.value || defaultWelcome;
      
      // Replace {username} placeholder with actual username
      welcomeMessage = welcomeMessage.replace(/{username}/g, displayName);
      
      // If admin message doesn't contain username placeholder, add username after "Welcome"
      if (welcomeMessageSetting?.value && !welcomeMessageSetting.value.includes('{username}')) {
        welcomeMessage = welcomeMessage.replace(/Welcome/i, `Welcome ${displayName}`);
      }
      
      // Send welcome message first
      await this.sendAutoVanishMessage(chatId, welcomeMessage, {
        parse_mode: 'HTML'
      });
      
      // Then send main menu with proper Language/Currency options (consistent with back_to_menu)
      await this.sendMainMenu(chatId, userId, {
        username: msg.from?.username,
        firstName: firstName,
        displayName: displayName
      });
    });

    // Handle text messages
    this.bot.on('message', async (msg) => {
      console.log(`[MESSAGE] Received message from chat ${msg.chat.id}: "${msg.text}"`);
      
      // Track user for broadcast functionality on any message (non-critical)
      const chatId = msg.chat.id;
      try {
        await storage.trackUser(chatId.toString(), {
          username: msg.from?.username,
          first_name: msg.from?.first_name,
          last_name: msg.from?.last_name
        });
      } catch (_) {}
      
      if (msg.text?.startsWith('/')) {
        console.log(`[MESSAGE] Skipping command: ${msg.text}`);
        return; // Skip commands
      }
      const userId = msg.from?.id.toString() || '';
      const messageText = msg.text?.toLowerCase() || '';
      
      // Track user's message for auto-vanish
      const userMsgIds = this.userMessages.get(chatId) || [];
      userMsgIds.push(msg.message_id);
      this.userMessages.set(chatId, userMsgIds);
      
      console.log(`[MESSAGE] Processing text: "${messageText}"`);
      await storage.incrementMessageCount();
      
      // If the user just clicked "Live Support" and is typing their first message,
      // create the session now (reliable alternative to the fragile `once` listener).
      if (this.pendingSupportUsers.has(userId) && msg.text && !msg.text.startsWith('/')) {
        this.pendingSupportUsers.delete(userId);
        await this.createLiveSupportSession(chatId, userId, msg.text, msg.from?.username);
        return;
      }

      // If the user is in the checkout address-entry step, handle their text as
      // delivery address — do NOT create an inquiry.
      // Also check DB in case the bot restarted after pendingAddressUsers was set.
      if (!this.pendingAddressUsers.has(userId)) {
        try {
          const dbPending = await storage.getBotSetting('checkout_pending_' + userId);
          if (dbPending && dbPending.value) {
            const parsed = JSON.parse(dbPending.value);
            this.pendingAddressUsers.set(userId, parsed);
          }
        } catch {}
      }
      if (this.pendingAddressUsers.has(userId) && msg.text && !msg.text.startsWith('/')) {
        const { methodId, orderNumber } = this.pendingAddressUsers.get(userId)!;
        this.pendingAddressUsers.delete(userId);
        try { await storage.setBotSetting({ key: 'checkout_pending_' + userId, value: '' }); } catch {}
        await this.handleAddressConfirmation(chatId, userId, msg.text, methodId, orderNumber, msg.from?.username);
        return;
      }

      // If the user clicked "Contact Support" and is typing their inquiry message,
      // route directly to createSupportInquiry — do NOT double-create via the fallback below.
      if (this.pendingInquiryUsers.has(userId) && msg.text && !msg.text.startsWith('/')) {
        this.pendingInquiryUsers.delete(userId);
        await this.createSupportInquiry(chatId, userId, msg.text, msg.from?.username);
        return;
      }

      // Check if user has an open support session (waiting or active).
      // Forward their message to the operator regardless of which state
      // the session is in — the admin can see it and reply from the dashboard.
      const activeSession = await storage.getUserActiveSession(userId);
      if (activeSession && msg.text) {
        // Add message to support session
        await storage.addSupportMessage({
          sessionId: activeSession.id,
          senderType: 'customer',
          senderName: msg.from?.first_name || 'Customer',
          message: msg.text,
          messageType: 'text',
        });
        
        await storage.updateOperatorSession(activeSession.id, {
          lastMessage: msg.text,
        });
        
        await this.sendAutoVanishMessage(chatId, '✅ Message sent to operator!', {
          reply_markup: {
            inline_keyboard: [
              [{ text: await i18n.t(userId, 'button.view_session'), callback_data: `view_session_${activeSession.id}` }],
              [{ text: await i18n.t(userId, 'button.end_session'), callback_data: `end_session_${activeSession.id}` }],
              [{ text: await i18n.t(userId, 'button.main_menu'), callback_data: 'back_to_menu' }]
            ]
          }
        });
        return;
      }
      
      // Create customer inquiry if it's not a command or known keyword
      if (!messageText.startsWith('/') && messageText !== 'menu' && messageText !== 'main menu') {
        try {
          await storage.createInquiry({
            telegramUserId: userId,
            username: msg.from?.username || null,
            customerName: msg.from?.first_name || 'Anonymous',
            contactInfo: `Telegram User: ${userId}`,
            message: msg.text || ''
          });
          console.log(`[INQUIRY] Created new inquiry from user ${userId}`);
          
          // Send notification to operator if configured
          await this.notifyOperatorOfInquiry(userId, msg.from?.first_name || 'Anonymous', msg.text || '', msg.from?.username);
        } catch (error) {
          console.log(`[INQUIRY] Failed to create inquiry: ${error}`);
        }
      }

      // Check for menu keyword
      if (messageText === 'menu' || messageText === 'main menu') {
        console.log(`[MESSAGE] Menu keyword detected`);
        await this.sendMainMenu(chatId);
        return;
      }

      // Check for custom commands
      console.log(`[MESSAGE] Checking custom commands for message: "${messageText}"`);
      const customResponse = await this.handleCustomCommands(messageText);
      if (customResponse) {
        console.log(`[MESSAGE] Custom command matched! Response: ${customResponse}`);
        await this.sendAutoVanishMessage(chatId, this.mdToHtml(customResponse), { parse_mode: 'HTML' });
        return;
      }
      console.log('[MESSAGE] No custom command matched');

      // Send acknowledgment without showing menu for other messages
      const ackMessage = 'Message received! Use /start to see the main menu or type "menu" anytime.';
      console.log(`[MESSAGE] Sending acknowledgment`);
      await this.sendAutoVanishMessage(chatId, ackMessage);
    });

    // Handle callback queries for the command buttons
    this.bot.on('callback_query', async (query) => {
      const chatId = query.message?.chat.id;
      const userId = query.from.id.toString();
      const data = query.data;
      
      if (!chatId || !data) return;
      
      // Answer the callback query FIRST to remove the spinner — never block on this
      try {
        await this.bot?.answerCallbackQuery(query.id);
      } catch (_) {
        // Old/expired query — keep handling the click anyway so the user sees a response
      }
      
      // Track user for broadcast functionality on callback queries (non-critical, don't block on DB)
      try {
        await storage.trackUser(chatId.toString(), {
          username: query.from?.username,
          first_name: query.from?.first_name,
          last_name: query.from?.last_name
        });
      } catch (_) {}
      
      try { await storage.incrementMessageCount(); } catch (_) {}
      
      // Handle all callback data patterns
      if (data === 'listings') {
        await this.handleListingsCommand(chatId, userId);
      } else if (data === 'carts') {
        await this.handleCartsCommand(chatId, userId);
      } else if (data === 'orders') {
        await this.handleOrdersCommand(chatId, userId);
      } else if (data === 'wishlist') {
        await this.handleWishlistCommand(chatId, userId);
      } else if (data === 'rating') {
        await this.handleRatingCommand(chatId, userId);
      } else if (data === 'operator') {
        await this.handleOperatorCommand(chatId, userId);
      } else if (data === 'start_live_support') {
        await this.handleStartLiveSupport(chatId, userId);
      } else if (data === 'submit_inquiry') {
        await this.handleSendSupportMessage(chatId, userId);
      } else if (data === 'email_support') {
        await this.handleEmailSupport(chatId, userId);
      } else if (data.startsWith('continue_session_')) {
        const sessionId = data.replace('continue_session_', '');
        await this.handleViewSession(chatId, userId, sessionId);
      } else if (data.startsWith('end_session_')) {
        const sessionId = data.replace('end_session_', '');
        await this.handleEndSession(chatId, userId, sessionId);
      } else if (data.startsWith('view_session_')) {
        const sessionId = data.replace('view_session_', '');
        await this.handleViewSession(chatId, userId, sessionId);
      } else if (data === 'back_to_menu') {
        await this.sendMainMenu(chatId, userId);
      } else if (data === 'settings') {
        await this.handleSettingsCommand(chatId, userId);
      } else if (data === 'select_language') {
        await this.handleLanguageSettings(chatId, userId);
      } else if (data === 'select_currency') {
        await this.handleCurrencySettings(chatId, userId);
      } else if (data === 'language_settings') {
        await this.handleLanguageSettings(chatId, userId);
      } else if (data === 'currency_settings') {
        await this.handleCurrencySettings(chatId, userId);
      } else if (data.startsWith('set_language_')) {
        const languageCode = data.replace('set_language_', '');
        await this.handleLanguageChange(chatId, userId, languageCode);
      } else if (data.startsWith('set_currency_')) {
        const currencyCode = data.replace('set_currency_', '');
        await this.handleCurrencyChange(chatId, userId, currencyCode);
      } else if (data.startsWith('category_')) {
        const categoryId = data.replace('category_', '');
        await this.handleCategoryProducts(chatId, userId, categoryId);
      } else if (data.startsWith('product_')) {
        const productId = data.replace('product_', '');
        await this.handleProductDetails(chatId, userId, productId);
      } else if (data.startsWith('select_qty_')) {
        const parts = data.split('_');
        const productId = parts[2];
        const currentQty = parseInt(parts[3]) || 1;
        await this.handleQuantitySelection(chatId, userId, productId, currentQty);
      } else if (data.startsWith('qty_change_')) {
        const parts = data.split('_');
        const action = parts[2]; // 'plus' or 'minus'
        const productId = parts[3];
        const currentQty = parseInt(parts[4]) || 1;
        await this.handleQuantityChange(chatId, userId, productId, currentQty, action);
      } else if (data.startsWith('addcart_')) {
        const parts = data.split('_');
        const productId = parts[1];
        const quantity = parseInt(parts[2]) || 1;
        await this.handleAddToCart(chatId, userId, productId, quantity);
        // Update dashboard stats in real-time
        await storage.incrementMessageCount();
      } else if (data.startsWith('wishlist_')) {
        const parts = data.split('_');
        const productId = parts[1];
        const quantity = parseInt(parts[2]) || 1;
        await this.handleAddToWishlist(chatId, userId, productId, quantity);
      } else if (data.startsWith('rate_product_')) {
        const parts = data.split('_');
        if (parts.length === 4) {
          // Handle rating selection: rate_product_productId_rating
          const productId = parts[2];
          const rating = parseInt(parts[3]);
          await this.handleProductRating(chatId, userId, productId, rating);
        } else {
          // Handle show rating interface: rate_product_productId
          const productId = parts[2];
          await this.handleProductRating(chatId, userId, productId);
        }
      } else if (data.startsWith('cart_minus_')) {
        const parts = data.split('_');
        const productId = parts[2];
        const currentQty = parseInt(parts[3]) || 1;
        await this.handleCartQuantityChange(chatId, userId, productId, currentQty, 'minus');
      } else if (data.startsWith('cart_plus_')) {
        const parts = data.split('_');
        const productId = parts[2];
        const currentQty = parseInt(parts[3]) || 1;
        await this.handleCartQuantityChange(chatId, userId, productId, currentQty, 'plus');
      } else if (data.startsWith('cart_remove_')) {
        const productId = data.replace('cart_remove_', '');
        await this.handleCartRemoveItem(chatId, userId, productId);
      } else if (data === 'clear_cart') {
        await this.handleClearCart(chatId, userId);
      } else if (data === 'send_support_message') {
        await this.handleSendSupportMessage(chatId, userId);
      } else if (data === 'email_support') {
        await this.handleEmailSupport(chatId, userId);
      } else if (data === 'faq') {
        await this.handleFAQ(chatId, userId);
      } else if (data?.startsWith('select_qty_')) {
        const parts = data.split('_');
        const productId = parts[2];
        const quantity = parseInt(parts[3]);
        await this.handleAdvancedQuantitySelection(chatId, userId, productId, quantity);
      } else if (data === 'no_action') {
        // Do nothing - this is for the current quantity display button
        return;
      } else if (data === 'checkout' || data === 'start_checkout') {
        await this.handleCheckoutStart(chatId, userId);
      } else if (data?.startsWith('delivery_')) {
        const parts = data.replace('delivery_', '').split('_');
        const method = parts[0];
        const orderNumber = parts.length > 1 ? `#${parts[1]}` : `#${Date.now().toString().slice(-6)}`;
        await this.handleDeliverySelection(chatId, userId, method, orderNumber);
      } else if (data === 'enter_address') {
        await this.handleAddressEntry(chatId, userId);
      } else if (data === 'confirm_address') {
        await this.handleAddressConfirmation(chatId, userId);
      } else if (data?.startsWith('payment_method_')) {
        const parts = data.replace('payment_method_', '').split('_');
        const methodId = parts[0];
        const orderNumber = parts.length > 1 ? `#${parts[1]}` : `#${Date.now().toString().slice(-6)}`;
        await this.handlePaymentSelection(chatId, userId, methodId, orderNumber);
      } else if (data?.startsWith('complete_order')) {
        const parts = data.split('_');
        const orderNumber = parts.length > 2 ? `#${parts[2]}` : `#${Date.now().toString().slice(-6)}`;
        await this.handleOrderCompletion(chatId, userId, orderNumber);
      } else if (data?.startsWith('confirm_info_')) {
        const parts = data.split('_');
        const deliveryMethod = parts[2];
        const orderNumber = `#${parts[3]}`;
        await this.handleOrderConfirmation(chatId, userId, deliveryMethod, orderNumber);
      } else {
        // Unknown callback, show main menu again
        await this.sendMainMenu(chatId);
      }
    });
  }

  // Main menu method
  private async sendMainMenu(chatId: number, userId?: string, userInfo?: { username?: string; firstName?: string; displayName?: string }) {
    const telegramUserId = userId || chatId.toString();
    
    // Get localized welcome message with username replacement
    const welcomeMessage = await i18n.t(telegramUserId, 'welcome.message', {
      username: userInfo?.displayName || userInfo?.firstName || userInfo?.username || 'there'
    });
    
    const keyboard = {
      inline_keyboard: [
        [
          { text: await i18n.t(telegramUserId, 'menu.language'), callback_data: 'select_language' }
        ],
        [
          { text: await i18n.t(telegramUserId, 'menu.listings'), callback_data: 'listings' },
          { text: await i18n.t(telegramUserId, 'menu.carts'), callback_data: 'carts' }
        ],
        [
          { text: await i18n.t(telegramUserId, 'menu.orders'), callback_data: 'orders' },
          { text: await i18n.t(telegramUserId, 'menu.wishlist'), callback_data: 'wishlist' }
        ],
        [
          { text: await i18n.t(telegramUserId, 'menu.rating'), callback_data: 'rating' },
          { text: await i18n.t(telegramUserId, 'menu.operator'), callback_data: 'operator' }
        ]
      ]
    };

    await this.sendAutoVanishMessage(chatId, welcomeMessage, {
      reply_markup: keyboard,
      parse_mode: 'HTML'
    });
  }

  // Enhanced Listings command with full category → product → details → actions flow
  private async handleListingsCommand(chatId: number, userId: string) {
    // Get only parent categories (top-level categories without a parent)
    const parentCategories = await storage.getParentCategories();

    // Filter parent categories to only show those with active products (including in subcategories)
    const categoriesWithProducts = [];
    for (const category of parentCategories) {
      // Count products in this category
      const directProducts = await storage.getProductsByCategory(category.id);
      
      // Also count products in subcategories
      const subcategories = await storage.getSubcategories(category.id);
      let subcategoryProductCount = 0;
      for (const subcat of subcategories) {
        const subProducts = await storage.getProductsByCategory(subcat.id);
        subcategoryProductCount += subProducts.length;
      }
      
      const totalProducts = directProducts.length + subcategoryProductCount;
      
      if (totalProducts > 0) {
        categoriesWithProducts.push({
          ...category,
          productCount: totalProducts,
          hasSubcategories: subcategories.length > 0
        });
      }
    }

    if (categoriesWithProducts.length === 0) {
      console.log('[DEBUG] No parent categories with products found. Total parent categories:', parentCategories.length);
      for (const cat of parentCategories) {
        const products = await storage.getProductsByCategory(cat.id);
        console.log(`[DEBUG] Category "${cat.name}" (${cat.id}): ${products.length} direct products`);
        const subcategories = await storage.getSubcategories(cat.id);
        console.log(`[DEBUG] Category "${cat.name}" has ${subcategories.length} subcategories`);
        if (products.length > 0) {
          console.log('[DEBUG] Sample products:', products.slice(0, 3).map(p => ({ name: p.name, isActive: p.isActive })));
        }
      }
      
      const message = await i18n.t(userId, 'listings.no_products');
      const backButton = {
        inline_keyboard: [[{ text: await i18n.t(userId, 'menu.back'), callback_data: 'back_to_menu' }]]
      };
      
      await this.sendAutoVanishMessage(chatId, message, { reply_markup: backButton });
      return;
    }

    let categoriesMessage = await i18n.t(userId, 'listings.title') + '\n\n';
    
    const categoryButtons: Array<Array<{text: string, callback_data: string}>> = [];
    categoriesWithProducts.forEach((category, index) => {
      categoriesMessage += `${index + 1}. <b>${this.escapeHtml(category.name)}</b> (${category.productCount} products)\n`;
      if (category.description) {
        categoriesMessage += `   ${this.escapeHtml(category.description)}\n`;
      }
      categoriesMessage += '\n';
      
      // Create buttons in rows of 2
      if (index % 2 === 0) {
        categoryButtons.push([]);
      }
      categoryButtons[categoryButtons.length - 1].push({
        text: `${index + 1}. ${category.name}`,
        callback_data: `category_${category.id}`
      });
    });

    // Add navigation buttons
    categoryButtons.push([
      { text: await i18n.t(userId, 'menu.back'), callback_data: 'back_to_menu' }
    ]);

    const keyboard = { inline_keyboard: categoryButtons };

    await this.sendAutoVanishMessage(chatId, categoriesMessage, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });
  }

  // Handle cart viewing with actual cart items
  private async handleCartsCommand(chatId: number, userId: string) {
    try {
      const cartItems = await storage.getCart(userId);
      
      if (cartItems.length === 0) {
        const title = await i18n.t(userId, 'cart.title');
        const emptyMessage = await i18n.t(userId, 'cart.empty');
        const message = `${title}\n\n${emptyMessage}`;
        
        const keyboard = {
          inline_keyboard: [
            [{ text: await i18n.t(userId, 'menu.listings'), callback_data: 'listings' }],
            [{ text: await i18n.t(userId, 'menu.back'), callback_data: 'back_to_menu' }]
          ]
        };
        
        await this.sendAutoVanishMessage(chatId, message, {
          parse_mode: 'HTML',
          reply_markup: keyboard
        });
        return;
      }

      let cartMessage = await i18n.t(userId, 'cart.title') + '\n\n';
      let totalAmount = 0;
      const cartButtons: Array<Array<{text: string, callback_data: string}>> = [];

      for (let i = 0; i < cartItems.length; i++) {
        const item = cartItems[i];
        const product = await storage.getProduct(item.productId);
        
        if (product) {
          // Get localized price for the product
          const priceInfo = await i18n.getProductPrice(userId, product);
          
          // Use pricing tier if available, otherwise use converted price
          const tierPrice = await storage.getProductPriceForQuantity(item.productId, item.quantity);
          let effectivePrice = tierPrice ? parseFloat(tierPrice) : parseFloat(product.price);
          let formattedPrice = priceInfo.formattedPrice;
          
          // If tier price is different, need to convert that too
          if (tierPrice && parseFloat(tierPrice) !== parseFloat(product.price)) {
            effectivePrice = parseFloat(tierPrice);
            formattedPrice = await i18n.formatPrice(userId, tierPrice, product.currencyCode);
          }
          
          const itemTotalFormatted = await i18n.formatPrice(userId, (effectivePrice * item.quantity).toString(), product.currencyCode);
          totalAmount += effectivePrice * item.quantity;
          
          cartMessage += `${i + 1}. <b>${this.escapeHtml(product.name)}</b>\n`;
          cartMessage += `   ${await i18n.t(userId, 'cart.quantity', {
            quantity: item.quantity.toString(),
            price: formattedPrice,
            total: itemTotalFormatted
          })}\n\n`;

          // Add quantity control buttons for each item
          const minusEnabled = item.quantity > 1;
          const plusEnabled = item.quantity < product.stock;
          
          cartButtons.push([
            { 
              text: minusEnabled ? '➖' : '🚫', 
              callback_data: minusEnabled ? `cart_minus_${product.id}_${item.quantity}` : 'disabled'
            },
            { 
              text: `${product.name.length > 15 ? product.name.substring(0, 15) + '...' : product.name} (${item.quantity})`, 
              callback_data: 'disabled'
            },
            { 
              text: plusEnabled ? '➕' : '🚫', 
              callback_data: plusEnabled ? `cart_plus_${product.id}_${item.quantity}` : 'disabled'
            },
            { 
              text: '🗑️', 
              callback_data: `cart_remove_${product.id}` 
            }
          ]);
        }
      }

      const totalFormatted = await i18n.formatPrice(userId, totalAmount.toString());
      cartMessage += await i18n.t(userId, 'cart.total', { total: totalFormatted }) + '\n\n';
      cartMessage += await i18n.t(userId, 'cart.checkout_ready');

      // Add main action buttons
      cartButtons.push([
        { text: await i18n.t(userId, 'cart.proceed_checkout'), callback_data: 'start_checkout' }
      ]);
      cartButtons.push([
        { text: await i18n.t(userId, 'cart.clear_cart'), callback_data: 'clear_cart' },
        { text: await i18n.t(userId, 'menu.listings'), callback_data: 'listings' }
      ]);
      cartButtons.push([
        { text: await i18n.t(userId, 'menu.back'), callback_data: 'back_to_menu' }
      ]);

      const keyboard = { inline_keyboard: cartButtons };
      
      await this.sendAutoVanishMessage(chatId, cartMessage, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
      
    } catch (error) {
      console.error('Error fetching cart:', error);
      const message = '🛒 <b>Your Shopping Cart</b>\n\nUnable to load cart. Please try again.';
      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }],
          [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
        ]
      };
      
      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
    }
  }

  private async handleOrdersCommand(chatId: number, userId: string) {
    try {
      const userOrders = await storage.getUserOrders(userId);
      console.log(`Raw orders for user ${userId}:`, userOrders.length);
      
      if (userOrders.length === 0) {
        const message = '📦 <b>Your Orders</b>\n\nYou have no orders yet.\n\nStart shopping to create your first order!';
        const keyboard = {
          inline_keyboard: [
            [{ text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }],
            [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
          ]
        };
        
        await this.sendAutoVanishMessage(chatId, message, {
          parse_mode: 'HTML',
          reply_markup: keyboard
        });
        return;
      }

      // Show all orders regardless of status for debugging
      let message = `📦 Your Orders (${userOrders.length} total)\n\n`;
      
      for (let i = 0; i < userOrders.length; i++) {
        const order = userOrders[i];
        const orderDate = new Date(order.createdAt || Date.now()).toLocaleDateString();
        
        // Use stored order number if available, fallback to timestamp-based for older orders
        const orderNumber = order.orderNumber || 
          (order.createdAt ? 
            new Date(order.createdAt).getTime().toString().slice(-6) : 
            order.id.slice(-6).toUpperCase());
        
        // Format order total with user's preferred currency
        const formattedTotal = await i18n.formatPrice(userId, order.totalAmount.toString());
        
        message += `${i + 1}. Order #${orderNumber}\n`;
        message += `   💰 Total: ${formattedTotal}\n`;
        message += `   📅 Date: ${orderDate}\n`;
        message += `   📋 Status: ${order.status.charAt(0).toUpperCase() + order.status.slice(1)}\n\n`;
      }

      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }],
          [{ text: await i18n.t(userId, 'button.view_cart'), callback_data: 'carts' }],
          [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
        ]
      };
      
      console.log(`Sending orders message for user ${userId}: ${message.length} chars`);
      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
      
    } catch (error) {
      console.error('Error fetching user orders:', error);
      const message = '📦 <b>Your Orders</b>\n\nUnable to load orders. Please try again.';
      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }],
          [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
        ]
      };
      
      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
    }
  }

  private async handleWishlistCommand(chatId: number, userId: string) {
    try {
      const wishlistItems = await storage.getWishlist(userId);
      
      if (wishlistItems.length === 0) {
        const message = '❤️ <b>Your Wishlist</b>\n\nYour wishlist is empty.\n\nBrowse products and add items you love to your wishlist!';
        const keyboard = {
          inline_keyboard: [
            [{ text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }],
            [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
          ]
        };
        
        await this.sendAutoVanishMessage(chatId, message, {
          parse_mode: 'HTML',
          reply_markup: keyboard
        });
        return;
      }

      let message = '❤️ <b>Your Wishlist</b>\n\n';
      
      for (let i = 0; i < wishlistItems.length; i++) {
        const item = wishlistItems[i];
        const product = await storage.getProduct(item.productId);
        
        if (product) {
          const formattedPrice = await i18n.formatPrice(userId, product.price, product.currencyCode);
          message += `${i + 1}. *${product.name}*\n`;
          message += `   💰 ${formattedPrice}\n`;
          message += `   📦 Quantity: ${item.quantity}\n`;
          message += `   📊 Stock: ${product.stock > 0 ? `${product.stock} available` : 'Out of stock'}\n\n`;
        }
      }

      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }],
          [{ text: await i18n.t(userId, 'button.view_cart'), callback_data: 'carts' }],
          [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
        ]
      };
      
      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
      
    } catch (error) {
      console.error('Error fetching wishlist:', error);
      await this.sendMainMenu(chatId);
    }
  }

  private async handleRatingCommand(chatId: number, userId: string) {
    console.log('Fetching weekly ratings...');
    const weeklyRatings = await storage.getWeeklyRatings();
    console.log('Weekly ratings found:', weeklyRatings.length);
    
    if (weeklyRatings.length === 0) {
      const message = '⭐ <b>Weekly Product Ratings</b>\n\nNo products have been rated this week yet.\n\nBe the first to rate a product! Browse our catalog and share your experience.';
      
      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }],
          [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
        ]
      };

      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
      return;
    }

    let message = '⭐ <b>Weekly Product Ratings</b>\n\nProducts rated in the past 7 days:\n\n';
    
    console.log('Processing ratings for display:', weeklyRatings);
    weeklyRatings.slice(0, 10).forEach((rating: any, index: number) => {
      console.log(`Rating ${index + 1}:`, rating);
      const stars = '⭐'.repeat(Math.round(rating.averageRating));
      const starsDisplay = stars.padEnd(5, '☆');
      
      message += `${index + 1}. *${rating.productName}*\n`;
      message += `   ${starsDisplay} ${rating.averageRating}/5\n`;
      message += `   👥 ${rating.totalRatings} ${rating.totalRatings === 1 ? 'person' : 'people'} rated\n`;
      
      // Show star distribution
      const starBreakdown = [];
      for (let i = 5; i >= 1; i--) {
        const count = rating.ratingCounts[i] || 0;
        if (count > 0) {
          starBreakdown.push(`${i}⭐: ${count}`);
        }
      }
      if (starBreakdown.length > 0) {
        message += `   📊 ${starBreakdown.join(' | ')}\n`;
      }
      message += '\n';
    });

    if (weeklyRatings.length > 10) {
      message += `... and ${weeklyRatings.length - 10} more rated products.`;
    }

    const keyboard = {
      inline_keyboard: [
        [{ text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }],
        [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
      ]
    };

    await this.sendAutoVanishMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });
  }

  private async handleOperatorCommand(chatId: number, userId: string) {
    // Check if user already has an active support session
    const existingSession = await storage.getUserActiveSession(userId);
    
    if (existingSession) {
      const message = `📞 You already have an active support session!\n\n` +
        `Session ID: \`${existingSession.id}\`\n` +
        `Status: ${existingSession.status === 'waiting' ? '⏳ Waiting for operator' : '👨‍💼 Active with operator'}\n` +
        `Started: ${new Date(existingSession.createdAt).toLocaleString()}\n\n` +
        `What would you like to do?`;
        
      const keyboard = {
        inline_keyboard: [
          [{ text: '💬 Continue Current Session', callback_data: `continue_session_${existingSession.id}` }],
          [{ text: '❌ End Current Session', callback_data: `end_session_${existingSession.id}` }],
          [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
        ]
      };
      
      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
      return;
    }
    
    // Get active operators to display their information
    const activeOperators = await storage.getActiveOperators();
    
    let operatorInfo = '';
    if (activeOperators.length > 0) {
      operatorInfo = `\n👥 <b>Available Operators:</b>\n`;
      for (const operator of activeOperators.slice(0, 3)) { // Show max 3 operators
        operatorInfo += `• ${operator.name}`;
        if (operator.telegramUsername) {
          operatorInfo += ` (@${operator.telegramUsername})`;
        }
        if (operator.email) {
          operatorInfo += ` - ${operator.email}`;
        }
        operatorInfo += `\n`;
      }
      if (activeOperators.length > 3) {
        operatorInfo += `... and ${activeOperators.length - 3} more operators\n`;
      }
      operatorInfo += `\n`;
    }

    // Show support options for new session
    const message = `👨‍💼 <b>Customer Support Options</b>\n\n` +
      `Choose how you'd like to get support:${operatorInfo}`;
      
    const keyboard = {
      inline_keyboard: [
        [{ text: await i18n.t(userId, 'button.live_chat'), callback_data: 'start_live_support' }],
        [{ text: await i18n.t(userId, 'button.submit_inquiry'), callback_data: 'submit_inquiry' }],
        [{ text: await i18n.t(userId, 'button.email_support'), callback_data: 'email_support' }],
        [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
      ]
    };
    
    await this.sendAutoVanishMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });
  }

  private async handleStartLiveSupport(chatId: number, userId: string) {
    const message = await i18n.t(userId, 'support.session_title') + '\n\n' +
      await i18n.t(userId, 'support.session_description') + '\n\n' +
      await i18n.t(userId, 'support.categories_title') + '\n' +
      await i18n.t(userId, 'support.category_general') + '\n' +
      await i18n.t(userId, 'support.category_order') + '\n' +
      await i18n.t(userId, 'support.category_product') + '\n' +
      await i18n.t(userId, 'support.category_payment') + '\n' +
      await i18n.t(userId, 'support.category_delivery') + '\n\n' +
      await i18n.t(userId, 'support.type_message');
      
    const keyboard = {
      inline_keyboard: [
        [{ text: await i18n.t(userId, 'support.back_to_options'), callback_data: 'operator' }]
      ]
    };
    
    await this.sendAutoVanishMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });

    // Mark this user as pending so the regular message handler creates the
    // session when their next text arrives (avoids the `once` race condition).
    this.pendingSupportUsers.add(userId);
  }

  private async createLiveSupportSession(chatId: number, userId: string, message: string, username?: string) {
    try {
      // Create new operator session
      const session = await storage.createOperatorSession({
        telegramUserId: userId,
        customerName: username || `User ${userId}`,
        status: 'waiting',
        priority: 'normal',
        category: 'general',
        initialMessage: message
      });

      // Add the initial message to support messages
      await storage.addSupportMessage({
        sessionId: session.id,
        senderType: 'customer',
        senderName: username || `User ${userId}`,
        message: message,
        messageType: 'text'
      });

      const confirmationMessage = `✅ <b>Support Session Created</b>\n\n` +
        `Session ID: \`${session.id}\`\n` +
        `Status: ⏳ Waiting for operator\n` +
        `Priority: ${session.priority}\n\n` +
        `Your request: "${message}"\n\n` +
        `You will be notified when an operator is assigned to your session.`;
        
      const keyboard = {
        inline_keyboard: [
          [{ text: '💬 View Session', callback_data: `view_session_${session.id}` }],
          [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
        ]
      };
      
      await this.sendAutoVanishMessage(chatId, confirmationMessage, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });

      // Log session creation
      console.log(`[SUPPORT] Created session ${session.id} for user ${userId}`);
      
    } catch (error) {
      console.error('Error creating support session:', error);
      await this.sendAutoVanishMessage(chatId, '❌ Failed to create support session. Please try again later.');
    }
  }

  private async handleViewSession(chatId: number, userId: string, sessionId: string) {
    try {
      const session = await storage.getOperatorSession(sessionId);
      if (!session) {
        await this.sendAutoVanishMessage(chatId, '❌ Session not found.');
        return;
      }

      // Get recent messages for this session
      const messages = await storage.getSupportMessages(sessionId);
      const recentMessages = messages.slice(-5); // Show last 5 messages
      
      let messageHistory = '';
      if (recentMessages.length > 0) {
        messageHistory = '\n\n<b>Recent Messages:</b>\n';
        recentMessages.forEach(msg => {
          const time = new Date(msg.createdAt).toLocaleTimeString();
          const sender = msg.senderType === 'customer' ? 'You' : `${msg.senderName}`;
          messageHistory += `${time} - ${sender}: ${msg.message}\n`;
        });
      }

      const statusText = session.status === 'waiting' ? '⏳ Waiting for operator' 
                       : session.status === 'active' ? '👨‍💼 Active with operator'
                       : '✅ Resolved';

      const message = `💬 <b>Support Session Details</b>\n\n` +
        `Session ID: \`${session.id}\`\n` +
        `Status: ${statusText}\n` +
        `Priority: ${session.priority}\n` +
        `Category: ${session.category}\n` +
        `Started: ${new Date(session.createdAt).toLocaleString()}\n` +
        `${session.operatorName ? `Operator: ${session.operatorName}\n` : ''}` +
        messageHistory;
        
      const keyboard = {
        inline_keyboard: [
          ...(session.status === 'active' ? [[{ text: '💬 Send Message', callback_data: `send_message_${sessionId}` }]] : []),
          [{ text: await i18n.t(userId, 'button.end_session'), callback_data: `end_session_${sessionId}` }],
          [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
        ]
      };
      
      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });

    } catch (error) {
      console.error('Error viewing session:', error);
      await this.sendAutoVanishMessage(chatId, '❌ Failed to load session details.');
    }
  }

  private async handleEndSession(chatId: number, userId: string, sessionId: string) {
    try {
      const success = await storage.closeOperatorSession(sessionId);
      if (!success) {
        await this.sendAutoVanishMessage(chatId, '❌ Session not found or already closed.');
        return;
      }

      const message = `✅ <b>Support Session Ended</b>\n\n` +
        `Session ID: \`${sessionId}\`\n` +
        `Status: Resolved\n\n` +
        `Thank you for using our support service!`;
        
      const keyboard = {
        inline_keyboard: [
          [{ text: '⭐ Rate Support', callback_data: `rate_support_${sessionId}` }],
          [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
        ]
      };
      
      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });

    } catch (error) {
      console.error('Error ending session:', error);
      await this.sendAutoVanishMessage(chatId, '❌ Failed to end session.');
    }
  }

  private async handleLegacyOperatorCommand(chatId: number, userId: string) {
    // Dynamically load operator settings from database using correct keys
    const botSettings = await storage.getBotSettings();
    const operatorContactSetting = botSettings.find(s => s.key === 'operator_username');
    const operatorEmailSetting = botSettings.find(s => s.key === 'support_email');
    const responseTimeSetting = botSettings.find(s => s.key === 'response_time');
    const businessHoursSetting = botSettings.find(s => s.key === 'support_hours');
    
    const operatorContact = operatorContactSetting?.value || '@murzion';
    const operatorEmail = operatorEmailSetting?.value || 'support@teleshop.com';
    const responseTime = responseTimeSetting?.value || '2-4 hours';
    const businessHours = businessHoursSetting?.value || 'Monday - Friday: 9:00 AM - 6:00 PM\nSaturday: 10:00 AM - 4:00 PM\nSunday: Closed';
    
    // Helper function to escape Markdown special characters but preserve @ for usernames
    const escapeMarkdown = (text: string) => {
      return text.replace(/[_*[\]()~`>#+-=|{}.!\\]/g, '\\$&');
    };
    
    // Don't escape @ symbol for Telegram usernames - they need to be clickable
    const escapeMarkdownPreserveAt = (text: string) => {
      return text.replace(/[_*[\]()~`>#+-=|{}.!\\]/g, '\\$&');
    };
    
    const message = `👤 <b>Contact Operator</b>

Need help? Our support team is here for you!

📞 <b>Support Contact:</b>
• Telegram: ${operatorContact}
• Email: ${operatorEmail}

🕒 <b>Business Hours:</b>
${businessHours}

💬 <b>For Quick Help:</b>
• Order issues: Reply with your order number
• Product questions: Ask about specific items
• Technical support: Describe your problem

⚡ <b>Average Response Time:</b> ${responseTime}`;
    
    const keyboard = {
      inline_keyboard: [
        [{ text: '💬 Send Message to Support', callback_data: 'send_support_message' }],
        [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
      ]
    };

    await this.sendAutoVanishMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });
  }

  // Additional callback handlers for enhanced Listings flow
  private setupAdditionalCallbacks() {
    if (!this.bot) return;

    this.bot.on('callback_query', async (query) => {
      const chatId = query.message?.chat.id;
      const data = query.data;
      const userId = query.from.id.toString();
      
      if (!chatId || !data) return;
      
      await this.bot?.answerCallbackQuery(query.id);
      
      // Handle additional callbacks
      if (data === 'back_to_menu') {
        await this.sendMainMenu(chatId);
      }
      // Handle category selection
      else if (data?.startsWith('category_')) {
        const categoryId = data.replace('category_', '');
        await this.handleCategoryProducts(chatId, userId, categoryId);
      }
      // Handle direct product listing for parent categories (bypassing subcategories)
      else if (data?.startsWith('products_')) {
        const categoryId = data.replace('products_', '');
        await this.handleDirectProductListing(chatId, userId, categoryId);
      }
      // Handle product selection
      else if (data?.startsWith('product_')) {
        const productId = data.replace('product_', '');
        await this.handleProductDetails(chatId, userId, productId);
      }
      // Handle +/- quantity selector
      else if (data?.startsWith('select_qty_')) {
        const parts = data.split('_');
        const productId = parts[2];
        const quantity = parseInt(parts[3]);
        await this.handleAdvancedQuantitySelection(chatId, userId, productId, quantity);
      }
      // addcart_ handled in main callback handler - removed to prevent duplicates
      // wishlist_ handled in main callback handler - removed to prevent duplicates
      // Handle add to wishlist - auto-returns to main menu
      else if (data?.startsWith('wishlist_old_')) {
        const parts = data.split('_');
        const productId = parts[1];
        const quantity = parts[2] ? parseInt(parts[2]) : 1;
        await this.handleAddToWishlist(chatId, userId, productId, quantity);
      }
      // Handle no action (for current quantity display)
      else if (data === 'no_action') {
        // Do nothing - this is for the current quantity display button
        return;
      }

      // Handle cart actions
      else if (data === 'clear_cart') {
        await this.handleClearCart(chatId, userId);
      }
      else if (data === 'checkout' || data === 'start_checkout') {
        await this.handleCheckoutStart(chatId, userId);
      }
      
      // Handle checkout flow
      else if (data?.startsWith('delivery_method_')) {
        const parts = data.replace('delivery_method_', '').split('_');
        const methodId = parts[0];
        const orderNumber = parts.length > 1 ? `#${parts[1]}` : `#${Date.now().toString().slice(-6)}`;
        await this.handleDeliverySelection(chatId, userId, methodId, orderNumber);
      } else if (data?.startsWith('delivery_')) {
        // Support legacy delivery format during transition
        const parts = data.replace('delivery_', '').split('_');
        const method = parts[0];
        const orderNumber = parts.length > 1 ? `#${parts[1]}` : `#${Date.now().toString().slice(-6)}`;
        await this.handleDeliverySelection(chatId, userId, method, orderNumber);
      }
      else if (data === 'enter_address') {
        await this.handleAddressEntry(chatId, userId);
      }
      else if (data === 'confirm_address') {
        await this.handleAddressConfirmation(chatId, userId);
      }
      else if (data?.startsWith('payment_')) {
        const parts = data.replace('payment_', '').split('_');
        const method = parts[0];
        const orderNumber = parts.length > 1 ? `#${parts[1]}` : `#${Date.now().toString().slice(-6)}`;
        await this.handlePaymentSelection(chatId, userId, method, orderNumber);
      }
      else if (data?.startsWith('complete_order')) {
        const parts = data.split('_');
        const orderNumber = parts.length > 2 ? `#${parts[2]}` : `#${Date.now().toString().slice(-6)}`;
        await this.handleOrderCompletion(chatId, userId, orderNumber);
      }
      
      // Handle operator support actions
      else if (data === 'send_support_message') {
        await this.handleSendSupportMessage(chatId, userId);
      }

    });
  }

  // Enhanced Listings Flow Methods

  // Helper function to escape markdown characters
  private escapeMarkdown(text: string): string {
    return text.replace(/[_*[\]()~`>#+=|{}.!-]/g, '\\$&').replace(/\n/g, ' ');
  }

  // Handle category product listing or subcategory display
  private async handleCategoryProducts(chatId: number, userId: string, categoryId: string) {
    const category = await storage.getCategories().then(cats => cats.find(c => c.id === categoryId));
    
    if (!category) {
      await this.sendMainMenu(chatId);
      return;
    }

    // Check if this category has subcategories
    const subcategories = await storage.getSubcategories(categoryId);
    const products = await storage.getProductsByCategory(categoryId);
    const activeProducts = products;
    
    // If category has subcategories, show them along with an option to view parent products if they exist
    if (subcategories.length > 0) {
      let subcategoryMessage = `📂 <b>${this.escapeHtml(category.name)}</b>\n\n`;
      
      if (activeProducts.length > 0) {
        subcategoryMessage += `This category has ${activeProducts.length} products and ${subcategories.length} subcategories.\n\n`;
        subcategoryMessage += 'Choose an option:\n\n';
      } else {
        subcategoryMessage += 'Select a subcategory:\n\n';
      }
      
      const subcategoryButtons: Array<Array<{text: string, callback_data: string}>> = [];
      
      // If parent has products, add a button to view them
      if (activeProducts.length > 0) {
        subcategoryButtons.push([
          { text: await i18n.t(userId, 'button.view_products_in', { category: category.name, count: activeProducts.length.toString() }), callback_data: `products_${categoryId}` }
        ]);
      }
      
      // Add subcategory buttons
      for (let index = 0; index < subcategories.length; index++) {
        const subcat = subcategories[index];
        const subcatProducts = await storage.getProductsByCategory(subcat.id);
        
        subcategoryMessage += `${index + 1}. <b>${this.escapeHtml(subcat.name)}</b> (${subcatProducts.length} products)\n`;
        if (subcat.description) {
          subcategoryMessage += `   ${this.escapeHtml(subcat.description)}\n`;
        }
        subcategoryMessage += '\n';
        
        // Create buttons in rows of 2
        if (index % 2 === 0) {
          subcategoryButtons.push([]);
        }
        subcategoryButtons[subcategoryButtons.length - 1].push({
          text: `${index + 1}. ${subcat.name}`,
          callback_data: `category_${subcat.id}`
        });
      }
      
      // Add back button
      subcategoryButtons.push([
        { text: await i18n.t(userId, 'button.back_to_categories'), callback_data: 'listings' }
      ]);
      
      const keyboard = { inline_keyboard: subcategoryButtons };
      
      await this.sendAutoVanishMessage(chatId, subcategoryMessage, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
      return;
    }
    
    // No subcategories, show products directly

    if (activeProducts.length === 0) {
      const message = `📂 <b>${this.escapeHtml(category.name)}</b>\n\nNo products available in this category at the moment.`;
      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.back_to_categories'), callback_data: 'listings' }]
        ]
      };
      
      await this.sendAutoVanishMessage(chatId, message, { 
        parse_mode: 'HTML',
        reply_markup: keyboard 
      });
      return;
    }

    let productsMessage = `📂 <b>${this.escapeHtml(category.name)}</b>\n\n`;
    
    const productButtons: Array<Array<{text: string, callback_data: string}>> = [];
    
    for (let index = 0; index < Math.min(activeProducts.length, 10); index++) {
      const product = activeProducts[index];
      const stockStatus = product.stock > 0 ? '✅' : '❌';
      
      const formattedPrice = await i18n.formatPrice(userId, product.price, product.currencyCode);
      const formattedComparePrice = product.compareAtPrice 
        ? await i18n.formatPrice(userId, product.compareAtPrice, product.currencyCode)
        : null;
      
      const priceDisplay = formattedComparePrice 
        ? `<s>${this.escapeHtml(formattedComparePrice)}</s> <b>${this.escapeHtml(formattedPrice)}</b>`
        : `<b>${this.escapeHtml(formattedPrice)}</b>`;
      
      productsMessage += `${index + 1}. <b>${this.escapeHtml(product.name)}</b> ${stockStatus}\n`;
      productsMessage += `   ${priceDisplay}\n`;
      
      // Safe description handling - ensure description exists and handle potential undefined
      const description = product.description || 'No description available';
      const escapedDescription = this.escapeHtml(description);
      productsMessage += `   ${escapedDescription.substring(0, 60)}${escapedDescription.length > 60 ? '...' : ''}\n\n`;
      
      // Create product buttons in rows of 2
      if (index % 2 === 0) {
        productButtons.push([]);
      }
      productButtons[productButtons.length - 1].push({
        text: `${index + 1}. ${product.name}`,
        callback_data: `product_${product.id}`
      });
    }

    if (activeProducts.length > 10) {
      productsMessage += `... and ${activeProducts.length - 10} more products.`;
    }

    // Add navigation buttons
    productButtons.push([
      { text: await i18n.t(userId, 'button.back_to_categories'), callback_data: 'listings' }
    ]);

    const keyboard = { inline_keyboard: productButtons };

    await this.sendAutoVanishMessage(chatId, productsMessage, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });
  }

  // Handle direct product listing (bypassing subcategory check)
  private async handleDirectProductListing(chatId: number, userId: string, categoryId: string) {
    const category = await storage.getCategories().then(cats => cats.find(c => c.id === categoryId));
    const products = await storage.getProductsByCategory(categoryId);
    const activeProducts = products;

    if (!category) {
      await this.sendMainMenu(chatId);
      return;
    }

    if (activeProducts.length === 0) {
      const message = `📂 <b>${this.escapeHtml(category.name)}</b>\n\nNo products available in this category at the moment.`;
      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.back_to_categories'), callback_data: 'listings' }]
        ]
      };
      
      await this.sendAutoVanishMessage(chatId, message, { 
        parse_mode: 'HTML',
        reply_markup: keyboard 
      });
      return;
    }

    let productsMessage = `📂 <b>${this.escapeHtml(category.name)}</b>\n\n`;
    
    const productButtons: Array<Array<{text: string, callback_data: string}>> = [];
    
    for (let index = 0; index < Math.min(activeProducts.length, 10); index++) {
      const product = activeProducts[index];
      const stockStatus = product.stock > 0 ? '✅' : '❌';
      
      const formattedPrice = await i18n.formatPrice(userId, product.price, product.currencyCode);
      const formattedComparePrice = product.compareAtPrice 
        ? await i18n.formatPrice(userId, product.compareAtPrice, product.currencyCode)
        : null;
      
      const priceDisplay = formattedComparePrice 
        ? `<s>${this.escapeHtml(formattedComparePrice)}</s> <b>${this.escapeHtml(formattedPrice)}</b>`
        : `<b>${this.escapeHtml(formattedPrice)}</b>`;
      
      productsMessage += `${index + 1}. <b>${this.escapeHtml(product.name)}</b> ${stockStatus}\n`;
      productsMessage += `   ${priceDisplay}\n`;
      
      const description = product.description || 'No description available';
      const escapedDescription = this.escapeHtml(description);
      productsMessage += `   ${escapedDescription.substring(0, 60)}${escapedDescription.length > 60 ? '...' : ''}\n\n`;
      
      if (index % 2 === 0) {
        productButtons.push([]);
      }
      productButtons[productButtons.length - 1].push({
        text: `${index + 1}. ${product.name}`,
        callback_data: `product_${product.id}`
      });
    }

    if (activeProducts.length > 10) {
      productsMessage += `... and ${activeProducts.length - 10} more products.`;
    }

    productButtons.push([
      { text: await i18n.t(userId, 'button.back_to_category'), callback_data: `category_${categoryId}` }
    ]);

    const keyboard = { inline_keyboard: productButtons };

    await this.sendAutoVanishMessage(chatId, productsMessage, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });
  }

  // Handle individual product details with enhanced display and image support
  private async handleProductDetails(chatId: number, userId: string, productId: string) {
    const product = await storage.getProduct(productId);
    
    if (!product) {
      await this.sendMainMenu(chatId);
      return;
    }

    const category = await storage.getCategories().then(cats => cats.find(c => c.id === product.categoryId));
    
    // Clear previous messages first
    const messagesToDelete = this.userMessages.get(chatId) || [];
    for (const msgId of messagesToDelete) {
      try {
        await this.bot?.deleteMessage(chatId, msgId);
        console.log(`[INSTANT-VANISH] Cleared previous message ${msgId} for user ${chatId}`);
      } catch (err) {
        // Ignore errors if message already deleted
      }
    }
    this.userMessages.set(chatId, []);

    // Try to send product image if available, but don't let image failures block product display
    if (product.imageUrl) {
      try {
        // Extract imageId from URL (e.g., /api/images/product-abc123 → product-abc123)
        const imageId = product.imageUrl.replace('/api/images/', '');
        
        // Get image data from in-memory store
        const imageStore = (global as any).imageStore || new Map();
        const imageData = imageStore.get(imageId);
        
        console.log(`Attempting to send product image: ${imageId}`);
        
        // Get localized price for image caption
        const localizedPrice = await i18n.getProductPrice(userId, product);
        
        let sentMessage;
        if (imageData && imageData.data) {
          // Send image buffer directly to Telegram (works even if port is blocked)
          console.log(`Sending image buffer to Telegram (${imageData.data.length} bytes)`);
          sentMessage = await this.bot?.sendPhoto(chatId, imageData.data, {
            caption: `📦 <b>${this.escapeHtml(product.name)}</b>\n💰 <b>${this.escapeHtml(localizedPrice.formattedPrice)}</b>`,
            parse_mode: 'HTML'
          });
        } else {
          // Fallback: read /objects/uploads/<id> from local disk if available,
          // otherwise hand Telegram a URL.
          const baseUrl = this.getBaseUrl();
          const fullImageUrl = product.imageUrl.startsWith('http') ? product.imageUrl : `${baseUrl}${product.imageUrl}`;
          let payload: Buffer | string = fullImageUrl;
          const localMatch = product.imageUrl.match(/^\/objects\/uploads\/(.+)$/);
          if (localMatch && !process.env.PRIVATE_OBJECT_DIR) {
            try {
              const fs = await import('fs/promises');
              const pathMod = await import('path');
              const uploadDir = process.env.LOCAL_UPLOAD_DIR || '/app/uploads';
              let p = pathMod.join(uploadDir, localMatch[1]);
              try { await fs.access(p); }
              catch {
                const ext = (await fs.readFile(pathMod.join(uploadDir, `${localMatch[1]}.ext`), 'utf8')).trim();
                p = pathMod.join(uploadDir, `${localMatch[1]}.${ext}`);
              }
              payload = await fs.readFile(p);
              console.log(`[PRODUCT] Loaded local product image (${(payload as Buffer).length}B)`);
            } catch (e: any) {
              console.log(`[PRODUCT] Local read failed, falling back to URL:`, e?.message);
            }
          }
          // Older products use /api/images/<id>. Those images are also
          // persisted locally by the VPS upload route, so recover them after
          // a container restart before asking Telegram to fetch a localhost
          // or private URL.
          const legacyImageMatch = product.imageUrl.match(/^\/api\/images\/([^/?#]+)$/);
          if (legacyImageMatch && !Buffer.isBuffer(payload) && !process.env.PRIVATE_OBJECT_DIR) {
            try {
              const fs = await import('fs/promises');
              const pathMod = await import('path');
              const uploadDir = process.env.LOCAL_UPLOAD_DIR || '/app/uploads';
              for (const ext of ['jpg', 'jpeg', 'png', 'gif', 'webp']) {
                try {
                  payload = await fs.readFile(pathMod.join(uploadDir, `${legacyImageMatch[1]}.${ext}`));
                  console.log(`[PRODUCT] Loaded legacy local product image (${(payload as Buffer).length}B)`);
                  break;
                } catch {
                  // Try the next supported extension.
                }
              }
            } catch (e: any) {
              console.log(`[PRODUCT] Legacy local image read failed:`, e?.message);
            }
          }
          sentMessage = await this.bot?.sendPhoto(chatId, payload as any, {
            caption: `📦 <b>${this.escapeHtml(product.name)}</b>\n💰 <b>${this.escapeHtml(localizedPrice.formattedPrice)}</b>`,
            parse_mode: 'HTML'
          });
        }
        
        // Add to auto-vanish tracking
        if (sentMessage) {
          const userMsgIds = this.userMessages.get(chatId) || [];
          userMsgIds.push(sentMessage.message_id);
          this.userMessages.set(chatId, userMsgIds);
          console.log(`[INSTANT-VANISH] Tracked product image message ${sentMessage.message_id} for user ${chatId}`);
        }
      } catch (error) {
        console.log('Image sending failed, will show text-only product details:', error);
        // Continue to show text details even if image fails
      }
    }
    
    // Build comprehensive product message
    let message = `🏷️ <b>${this.escapeHtml(product.name)}</b>\n\n`;
    
    // Enhanced description display
    if (product.description) {
      message += `📝 <b>Description:</b>\n${this.escapeHtml(product.description)}\n\n`;
    }
    
    // Price information with currency conversion
    const localizedCurrentPrice = await i18n.getProductPrice(userId, product);
    
    if (product.compareAtPrice) {
      const localizedComparePrice = await i18n.getProductPrice(userId, { price: product.compareAtPrice });
      message += `💰 <b>Price:</b> <s>${this.escapeHtml(localizedComparePrice.formattedPrice)}</s> <b>${this.escapeHtml(localizedCurrentPrice.formattedPrice)}</b>\n`;
      
      // Calculate savings in user's currency  
      const userPreferences = await storage.getUserPreferences(userId);
      const userCurrency = userPreferences?.currencyCode || 'USD';
      const currentPriceNum = parseFloat(localizedCurrentPrice.originalPrice);
      const comparePriceNum = parseFloat(localizedComparePrice.originalPrice);
      const savings = (comparePriceNum - currentPriceNum).toFixed(2);
      const formattedSavings = await i18n.formatPrice(userId, savings, product.currencyCode);
      
      message += `💸 <b>You Save:</b> ${this.escapeHtml(formattedSavings)}\n\n`;
    } else {
      message += `💰 <b>Price:</b> ${this.escapeHtml(localizedCurrentPrice.formattedPrice)}\n\n`;
    }

    // Stock and availability
    const stockStatus = product.stock > 0 ? `✅ In Stock (${product.stock} available)` : '❌ Out of Stock';
    message += `📦 <b>Stock:</b> ${stockStatus}\n`;
    
    if (category) {
      message += `📂 <b>Category:</b> ${this.escapeHtml(category.name)}\n`;
    }

    // Specifications if available
    if (product.specifications) {
      try {
        const specs = JSON.parse(product.specifications);
        message += `\n🔬 <b>Specifications:</b>\n`;
        Object.entries(specs).forEach(([key, value]) => {
          message += `• <b>${this.escapeHtml(key)}:</b> ${this.escapeHtml(String(value))}\n`;
        });
      } catch (error) {
        // Ignore parsing errors
      }
    }

    // Build action buttons
    const actionButtons: Array<Array<{text: string, callback_data: string}>> = [];

    if (product.stock > 0) {
      // Quantity selection with +/- controls
      actionButtons.push([
        { text: '🔢 Select Quantity', callback_data: `select_qty_${productId}_1` }
      ]);

      // Main action buttons
      actionButtons.push([
        { text: await i18n.t(userId, 'button.add_to_cart'), callback_data: `addcart_${productId}_1` },
        { text: await i18n.t(userId, 'button.add_to_wishlist'), callback_data: `wishlist_${productId}_1` }
      ]);
    }

    // Rating and navigation
    actionButtons.push([
      { text: await i18n.t(userId, 'button.rate_product'), callback_data: `rate_product_${productId}` }
    ]);
    actionButtons.push([
      { text: await i18n.t(userId, 'button.back_to_category'), callback_data: `category_${product.categoryId}` },
      { text: await i18n.t(userId, 'button.main_menu'), callback_data: 'back_to_menu' }
    ]);

    const keyboard = { inline_keyboard: actionButtons };

    // Send product details message without clearing the image
    const detailsMessage = await this.bot?.sendMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });

    // Add details message to tracking (but keep the image)
    if (detailsMessage) {
      const userMsgIds = this.userMessages.get(chatId) || [];
      userMsgIds.push(detailsMessage.message_id);
      this.userMessages.set(chatId, userMsgIds);
      console.log(`[INSTANT-VANISH] Tracked product details message ${detailsMessage.message_id} for user ${chatId}`);
    }
  }



  // Handle add to cart
  private async handleAddToCart(chatId: number, userId: string, productId: string, quantity: number = 1) {
    try {
      const product = await storage.getProduct(productId);
      
      if (!product) {
        await this.sendMainMenu(chatId);
        return;
      }

      if (product.stock < quantity) {
        const message = `❌ <b>Not enough stock</b>\n\nRequested: ${quantity}\nAvailable: ${product.stock}`;
        const keyboard = {
          inline_keyboard: [[{ text: await i18n.t(userId, 'button.back_to_product'), callback_data: `product_${productId}` }]]
        };
        
        await this.sendAutoVanishMessage(chatId, message, {
          parse_mode: 'HTML',
          reply_markup: keyboard
        });
        return;
      }

      // Check if item already exists in cart to show proper message
      const existingCartItems = await storage.getCart(userId);
      const existingItem = existingCartItems.find(item => item.productId === productId);
      
      await storage.addToCart({
        telegramUserId: userId,
        productId: productId,
        quantity: quantity
      });

      // Use pricing tier price if available, otherwise use base price
      const tierPrice = await storage.getProductPriceForQuantity(productId, quantity);
      const effectivePrice = tierPrice || product.price;
      const total = (parseFloat(effectivePrice) * quantity).toFixed(2);
      
      // Get updated cart to show final quantity
      const updatedCartItems = await storage.getCart(userId);
      const finalItem = updatedCartItems.find(item => item.productId === productId);
      const finalQuantity = finalItem ? finalItem.quantity : quantity;
      
      let message;
      if (existingItem) {
        // Calculate effective price for final quantity
        const tierPriceForFinal = await storage.getProductPriceForQuantity(productId, finalQuantity);
        const effectiveFinalPrice = tierPriceForFinal || product.price;
        const itemTotalFormatted = await i18n.formatPrice(userId, (parseFloat(effectiveFinalPrice) * finalQuantity).toFixed(2), product.currencyCode);
        message = `✅ <b>Added to Cart!</b>\n\n• ${product.name}\n• Added: ${quantity}\n• Total in cart: ${finalQuantity}\n• Item total: ${itemTotalFormatted}`;
      } else {
        const totalFormatted = await i18n.formatPrice(userId, total, product.currencyCode);
        message = `✅ <b>Added to Cart!</b>\n\n• ${product.name}\n• Quantity: ${quantity}\n• Total: ${totalFormatted}`;
      }
      
      const keyboard = {
        inline_keyboard: [
          [
            { text: await i18n.t(userId, 'button.view_cart'), callback_data: 'carts' },
            { text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }
          ],
          [
            { text: await i18n.t(userId, 'button.back_to_product'), callback_data: `product_${productId}` }
          ]
        ]
      };

      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
      
    } catch (error) {
      console.error('Error adding to cart:', error);
      await this.sendMainMenu(chatId);
    }
  }

  // Handle add to wishlist with quantity support - automatically returns to main menu
  private async handleAddToWishlist(chatId: number, userId: string, productId: string, quantity: number = 1) {
    try {
      const product = await storage.getProduct(productId);
      
      if (!product) {
        await this.sendMainMenu(chatId);
        return;
      }

      // Add to wishlist with quantity
      await storage.addToWishlist({
        telegramUserId: userId,
        productId: productId,
        quantity: quantity
      });

      // Show success message and auto-return to main menu
      const formattedPrice = await i18n.formatPrice(userId, product.price, product.currencyCode);
      const message = `❤️ <b>Added to Wishlist!</b>\n\n• ${product.name}\n• Quantity: ${quantity}\n• Price: ${formattedPrice} each\n\nReturning to main menu...`;
      
      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML'
      });

      // Auto-return to main menu immediately for faster response
      await this.sendMainMenu(chatId);
      
    } catch (error) {
      console.error('Error adding to wishlist:', error);
      await this.sendMainMenu(chatId);
    }
  }

  // Handle product rating
  private async handleProductRating(chatId: number, userId: string, productId: string, rating?: number) {
    const product = await storage.getProduct(productId);
    
    if (!product) {
      await this.sendMainMenu(chatId);
      return;
    }

    if (!rating) {
      // Show rating selection
      const message = `⭐ <b>Rate: ${this.escapeHtml(product.name)}</b>\n\nHow would you rate this product?`;
      
      const keyboard = {
        inline_keyboard: [
          [
            { text: '⭐', callback_data: `rate_product_${productId}_1` },
            { text: '⭐⭐', callback_data: `rate_product_${productId}_2` },
            { text: '⭐⭐⭐', callback_data: `rate_product_${productId}_3` }
          ],
          [
            { text: '⭐⭐⭐⭐', callback_data: `rate_product_${productId}_4` },
            { text: '⭐⭐⭐⭐⭐', callback_data: `rate_product_${productId}_5` }
          ],
          [
            { text: await i18n.t(userId, 'button.back_to_product'), callback_data: `product_${productId}` }
          ]
        ]
      };

      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
    } else {
      // Save the rating to storage
      try {
        console.log(`Saving rating: Product ${productId}, User ${userId}, Rating ${rating}`);
        await storage.createProductRating({
          productId: productId,
          telegramUserId: userId,
          rating: rating
        });
        console.log('Rating saved successfully');

        // Process the rating
        const stars = '⭐'.repeat(rating);
        const message = `${stars} <b>Thank you for rating!</b>\n\nYou gave <b>${this.escapeHtml(product.name)}</b> a ${rating}-star rating.\n\nYour feedback helps other customers!`;
        
        const keyboard = {
          inline_keyboard: [
            [
              { text: await i18n.t(userId, 'button.back_to_product'), callback_data: `product_${productId}` },
              { text: await i18n.t(userId, 'button.main_menu'), callback_data: 'back_to_menu' }
            ]
          ]
        };

        await this.sendAutoVanishMessage(chatId, message, {
          parse_mode: 'HTML',
          reply_markup: keyboard
        });
      } catch (error) {
        console.error('Error saving rating:', error);
        const message = 'Failed to save your rating. Please try again.';
        await this.sendAutoVanishMessage(chatId, message);
      }
    }
  }

  // Handle cart clearing
  private async handleClearCart(chatId: number, userId: string) {
    try {
      await storage.clearCart(userId);
      const message = '🗑️ <b>Cart Cleared</b>\n\nAll items have been removed from your cart.';
      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }],
          [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
        ]
      };
      
      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });
    } catch (error) {
      console.error('Error clearing cart:', error);
      await this.sendMainMenu(chatId);
    }
  }

  // Handle checkout process (multi-step checkout)
  private async handleCheckout(chatId: number, userId: string) {
    await this.handleCheckoutStart(chatId, userId);
  }

  // Start the multi-step checkout process  
  private async handleCheckoutStart(chatId: number, userId: string) {
    try {
      const cartItems = await storage.getCart(userId);
      
      if (cartItems.length === 0) {
        const message = '🛒 Your cart is empty. Add items before checkout.';
        await this.sendAutoVanishMessage(chatId, message);
        await this.sendMainMenu(chatId);
        return;
      }

      // Calculate total with pricing tiers
      let total = 0;
      for (const item of cartItems) {
        const product = await storage.getProduct(item.productId);
        if (product) {
          const tierPrice = await storage.getProductPriceForQuantity(item.productId, item.quantity);
          const effectivePrice = tierPrice || product.price;
          total += parseFloat(effectivePrice) * item.quantity;
        }
      }

      // Generate order number for this checkout session
      const orderNumber = `#${Date.now().toString().slice(-6)}`;

      // Get active delivery methods from database
      const deliveryMethods = await storage.getActiveDeliveryMethods();

      if (deliveryMethods.length === 0) {
        const message = '❌ No delivery methods available. Please contact support.';
        await this.sendAutoVanishMessage(chatId, message);
        return;
      }

      // For cart totals, use user's preferred currency since cart may contain mixed currencies
      const cartTotalFormatted = await i18n.formatPrice(userId, total.toString());
      let message = `📦 <b>Choose Delivery Method</b>\n\n<b>Order Number:</b> ${orderNumber}\n<b>Cart Total:</b> ${cartTotalFormatted}\n\nSelect your preferred delivery option:`;

      const keyboard = {
        inline_keyboard: [] as any[]
      };

      // Add delivery methods from database
      for (const method of deliveryMethods) {
        const cost = parseFloat(method.price);
        const finalTotal = (total + cost).toFixed(2);
        
        message += `\n\n📦 ${method.name}`;
        if (method.description) {
          message += ` - ${method.description}`;
        }
        message += `\n⏱️ Time: ${method.estimatedTime || 'As scheduled'}`;
        // Use user's preferred currency for delivery costs and totals (mixed currency handling)
        const costFormatted = cost === 0 ? 'Free' : await i18n.formatPrice(userId, cost.toString());
        const finalTotalFormatted = await i18n.formatPrice(userId, finalTotal.toString());
        message += `\n💰 Cost: ${costFormatted}`;
        message += `\n💵 <b>Total with delivery: ${finalTotalFormatted}</b>`;
        
        keyboard.inline_keyboard.push([{
          text: `📦 ${method.name} - ${finalTotalFormatted}`,
          callback_data: `delivery_${method.id}_${orderNumber.replace('#', '')}`
        }]);
      }

      // Add back button
      keyboard.inline_keyboard.push([{ text: await i18n.t(userId, 'button.back_to_cart'), callback_data: 'cart' }]);

      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });

    } catch (error) {
      console.error('Error during checkout start:', error);
      const message = '❌ Checkout failed. Please try again or contact support.';
      await this.sendAutoVanishMessage(chatId, message);
      await this.sendMainMenu(chatId);
    }
  }

  // Handle quantity selection interface
  private async handleQuantitySelection(chatId: number, userId: string, productId: string, currentQty: number) {
    const product = await storage.getProduct(productId);
    
    if (!product) {
      await this.sendMainMenu(chatId);
      return;
    }

    // Validate quantity bounds
    if (currentQty > product.stock) {
      currentQty = product.stock;
    }
    if (currentQty < 1) {
      currentQty = 1;
    }

    // Use pricing tier price if available, otherwise use base price
    const tierPrice = await storage.getProductPriceForQuantity(productId, currentQty);
    const effectivePrice = tierPrice || product.price;
    const totalPrice = (parseFloat(effectivePrice) * currentQty).toFixed(2);
    
    const priceFormatted = await i18n.formatPrice(userId, effectivePrice, product.currencyCode);
    const totalFormatted = await i18n.formatPrice(userId, totalPrice, product.currencyCode);
    const message = `🔢 <b>Quantity Selection</b>\n\n📦 *${product.name}*\n\n` +
                   `Current Selection: *${currentQty}*\n` +
                   `💰 Price: ${priceFormatted} each\n` +
                   `💵 Total: ${totalFormatted}\n` +
                   `📦 Available: ${product.stock}` +
                   (tierPrice ? `\n\n💡 <b>Bulk pricing applied!</b>` : '');

    // Create quantity control buttons with +/- system
    const quantityControls = [];
    
    // Quantity adjustment row
    const minusEnabled = currentQty > 1;
    const plusEnabled = currentQty < product.stock;
    
    quantityControls.push([
      { 
        text: minusEnabled ? '➖' : '🚫', 
        callback_data: minusEnabled ? `qty_change_minus_${productId}_${currentQty}` : 'disabled'
      },
      { 
        text: `${currentQty}`, 
        callback_data: 'disabled'
      },
      { 
        text: plusEnabled ? '➕' : '🚫', 
        callback_data: plusEnabled ? `qty_change_plus_${productId}_${currentQty}` : 'disabled'
      }
    ]);

    // Action buttons with current quantity
    quantityControls.push([
      { text: await i18n.t(userId, 'button.add_to_cart'), callback_data: `addcart_${productId}_${currentQty}` },
      { text: await i18n.t(userId, 'button.add_to_wishlist'), callback_data: `wishlist_${productId}_${currentQty}` }
    ]);

    // Navigation buttons
    quantityControls.push([
      { text: await i18n.t(userId, 'button.back_to_product'), callback_data: `product_${productId}` }
    ]);

    const keyboard = { inline_keyboard: quantityControls };

    await this.sendAutoVanishMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });
  }

  // Handle quantity changes (+ or -)
  private async handleQuantityChange(chatId: number, userId: string, productId: string, currentQty: number, action: string) {
    const product = await storage.getProduct(productId);
    
    if (!product) {
      await this.sendMainMenu(chatId);
      return;
    }

    let newQty = currentQty;
    
    if (action === 'plus' && currentQty < product.stock) {
      newQty = currentQty + 1;
    } else if (action === 'minus' && currentQty > 1) {
      newQty = currentQty - 1;
    }

    // Refresh the quantity selection interface with new quantity
    await this.handleQuantitySelection(chatId, userId, productId, newQty);
  }

  // Handle cart quantity changes
  private async handleCartQuantityChange(chatId: number, userId: string, productId: string, currentQty: number, action: string) {
    const product = await storage.getProduct(productId);
    
    if (!product) {
      await this.handleCartsCommand(chatId, userId);
      return;
    }

    let newQty = currentQty;
    
    if (action === 'plus' && currentQty < product.stock) {
      newQty = currentQty + 1;
    } else if (action === 'minus' && currentQty > 1) {
      newQty = currentQty - 1;
    }

    // Update the cart with new quantity
    await storage.updateCartItem(userId, productId, newQty);
    
    // Refresh the cart view
    await this.handleCartsCommand(chatId, userId);
  }

  // Handle cart item removal
  private async handleCartRemoveItem(chatId: number, userId: string, productId: string) {
    await storage.removeFromCart(userId, productId);
    
    // Refresh the cart view
    await this.handleCartsCommand(chatId, userId);
  }

  // Handle advanced quantity selection with dedicated +/- controls (legacy method)
  private async handleAdvancedQuantitySelection(chatId: number, userId: string, productId: string, quantity: number) {
    // Redirect to the new quantity selection method
    await this.handleQuantitySelection(chatId, userId, productId, quantity);
  }

  async isReady(): Promise<boolean> {
    return this.bot !== null;
  }

  getConfig() {
    return {
      mode: process.env.DISABLE_BOT_INITIALIZATION === 'true'
        ? 'disabled'
        : process.env.NODE_ENV === 'production' ? 'webhook' : 'polling',
      environment: process.env.NODE_ENV || 'development'
    };
  }

  async handleWebhookUpdate(req: any, res: any) {
    if (!this.bot) {
      res.status(500).json({ error: 'Bot not initialized' });
      return;
    }

    try {
      await this.bot.processUpdate(req.body);
      res.status(200).json({ success: true });
    } catch (error) {
      console.error('Webhook error:', error);
      res.status(500).json({ error: 'Failed to process update' });
    }
  }

  async shutdown() {
    // Stop the custom polling loop first so it can never feed updates
    // into a freshly-assigned bot instance after a restart.
    if (this.pollAbort) {
      try { this.pollAbort.abort(); } catch { /* ignore */ }
      this.pollAbort = null;
    }
    if (this.pollTask) {
      try { await Promise.race([this.pollTask, new Promise(r => setTimeout(r, 3000))]); } catch { /* ignore */ }
      this.pollTask = null;
    }
    if (this.bot) {
      try {
        await this.bot.stopPolling();
      } catch (error) {
        // Ignore errors when stopping polling
      }
      this.bot = null;
    }
  }

  async sendMessageToCustomer(telegramUserId: string, message: string) {
    if (!this.bot) {
      throw new Error('Bot not initialized');
    }
    
    try {
      await this.bot.sendMessage(parseInt(telegramUserId), message, {
        parse_mode: 'HTML'
      });
      return true;
    } catch (error) {
      console.error(`Failed to send message to user ${telegramUserId}:`, error);
      throw error;
    }
  }

  // Notify operator of new inquiry
  private async notifyOperatorOfInquiry(userId: string, customerName: string, message: string, username?: string) {
    if (!this.bot) return;
    
    try {
      // Get operator settings from database
      const botSettings = await storage.getBotSettings();
      const operatorIdSetting = botSettings.find(s => s.key === 'operator_id');
      const operatorUsernameSetting = botSettings.find(s => s.key === 'operator_username');
      
      const operatorId = operatorIdSetting?.value;
      const operatorUsername = operatorUsernameSetting?.value || '@operator';
      
      // If operator ID is not configured, skip notification
      if (!operatorId) {
        console.log('[INQUIRY-NOTIFY] No operator ID configured, skipping notification');
        return;
      }
      
      const customerInfo = username ? `${customerName} (@${username})` : customerName;
      const notificationMessage = `🔔 <b>New Customer Inquiry</b>

👤 Customer: ${customerInfo}
🆔 Telegram ID: ${userId}
📝 Message: ${message}

Please respond to this customer inquiry from the admin dashboard.`;

      // Send notification to operator
      await this.bot.sendMessage(operatorId, notificationMessage, {
        parse_mode: 'HTML'
      });
      
      console.log(`[INQUIRY-NOTIFY] Sent notification to operator ${operatorUsername} (ID: ${operatorId})`);
    } catch (error) {
      console.log(`[INQUIRY-NOTIFY] Failed to send notification to operator: ${error}`);
    }
  }

  // Operator Support Methods
  private async handleSendSupportMessage(chatId: number, userId: string) {
    // Dynamically load operator settings using correct keys
    const botSettings = await storage.getBotSettings();
    const operatorContactSetting = botSettings.find(s => s.key === 'operator_username');
    const responseTimeSetting = botSettings.find(s => s.key === 'response_time');
    const supportMessageSetting = botSettings.find(s => s.key === 'support_message');

    const operatorContact = operatorContactSetting?.value || '@murzion';
    const responseTime = responseTimeSetting?.value || '2-4 hours';

    const defaultMessage = `💬 <b>Send Message to Support</b>

Please describe your issue or question. Our support team will respond within {response_time}.

📞 Direct Contact:
• Contact {operator} directly on Telegram
• Your User ID: {user_id}

📝 What to include:
• Order number (if applicable)
• Product name (if applicable)
• Detailed description of your issue
• Any error messages you received

Type your message below and send it:`;

    const template = supportMessageSetting?.value || defaultMessage;
    const message = template
      .replace(/\{response_time\}/g, responseTime)
      .replace(/\{operator\}/g, operatorContact)
      .replace(/\{user_id\}/g, userId);

    await this.sendAutoVanishMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.back_operator'), callback_data: 'operator' }],
          [{ text: await i18n.t(userId, 'button.main_menu'), callback_data: 'back_to_menu' }]
        ]
      }
    });

    // Mark user as awaiting inquiry text (checked first in the message handler)
    this.pendingInquiryUsers.add(userId);
  }

  private async handleEmailSupport(chatId: number, userId: string) {
    // Dynamically load operator settings using correct keys
    const botSettings = await storage.getBotSettings();
    const operatorEmailSetting = botSettings.find(s => s.key === 'support_email');
    const responseTimeSetting = botSettings.find(s => s.key === 'response_time');
    
    const operatorEmail = operatorEmailSetting?.value || 'support@teleshop.com';
    const responseTime = responseTimeSetting?.value || '2-4 hours';
    
    const message = `📧 <b>Email Support</b>

You can reach our support team directly at:

Email: ${operatorEmail}

📋 Email Template:
Copy and paste this template for faster assistance:

\`\`\`
Subject: TeleShop Support Request

Customer ID: ${userId}
Issue Type: [Order/Product/Technical/Other]
Order Number: [If applicable]

Description:
[Describe your issue here]

Additional Details:
[Any additional information]
\`\`\`

⚡ Response Time: ${responseTime} during business hours`;

    await this.sendAutoVanishMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.send_message'), callback_data: 'send_support_message' }],
          [{ text: await i18n.t(userId, 'button.back_operator'), callback_data: 'operator' }],
          [{ text: await i18n.t(userId, 'button.main_menu'), callback_data: 'back_to_menu' }]
        ]
      }
    });
  }

  private async handleFAQ(chatId: number, userId: string) {
    const message = await i18n.t(userId, 'faq.title') + '\n\n' +
      await i18n.t(userId, 'faq.ordering_title') + '\n' +
      await i18n.t(userId, 'faq.how_to_order_q') + '\n' +
      await i18n.t(userId, 'faq.how_to_order_a') + '\n\n' +
      await i18n.t(userId, 'faq.modify_order_q') + '\n' +
      await i18n.t(userId, 'faq.modify_order_a') + '\n\n' +
      await i18n.t(userId, 'faq.shipping_title') + '\n' +
      await i18n.t(userId, 'faq.shipping_time_q') + '\n' +
      await i18n.t(userId, 'faq.shipping_time_a') + '\n\n' +
      await i18n.t(userId, 'faq.international_q') + '\n' +
      await i18n.t(userId, 'faq.international_a') + '\n\n' +
      await i18n.t(userId, 'faq.payment_title') + '\n' +
      await i18n.t(userId, 'faq.payment_methods_q') + '\n' +
      await i18n.t(userId, 'faq.payment_methods_a') + '\n\n' +
      await i18n.t(userId, 'faq.returns_title') + '\n' +
      await i18n.t(userId, 'faq.return_policy_q') + '\n' +
      await i18n.t(userId, 'faq.return_policy_a') + '\n\n' +
      await i18n.t(userId, 'faq.technical_title') + '\n' +
      await i18n.t(userId, 'faq.bot_not_responding_q') + '\n' +
      await i18n.t(userId, 'faq.bot_not_responding_a') + '\n\n' +
      await i18n.t(userId, 'faq.need_more_help');

    await this.sendAutoVanishMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.contact_support'), callback_data: 'send_support_message' }],
          [{ text: await i18n.t(userId, 'button.back_operator'), callback_data: 'operator' }],
          [{ text: await i18n.t(userId, 'button.main_menu'), callback_data: 'back_to_menu' }]
        ]
      }
    });
  }

  private async createSupportInquiry(chatId: number, userId: string, message: string, username?: string) {
    try {
      const customerName = username ? `@${username} (ID: ${userId})` : `User ${userId}`;
      const contactInfo = username ? `@${username}` : `user${userId}@telegram.local`;
      
      await storage.createInquiry({
        customerName: customerName,
        message: message,
        telegramUserId: userId,
        contactInfo: contactInfo,
        isRead: false
      });

      // Load dynamic operator settings
      const botSettings = await storage.getBotSettings();
      const operatorContactSetting = botSettings.find(s => s.key === 'operator_username');
      const responseTimeSetting = botSettings.find(s => s.key === 'response_time');
      const operatorContact = operatorContactSetting?.value || '@murzion';
      const responseTime = responseTimeSetting?.value || '2-4 hours';
      
      const confirmMessage = `✅ <b>Message Sent Successfully!</b>

Your support request has been received. Our team will respond within ${responseTime}.

Your message: "${message.substring(0, 100)}${message.length > 100 ? '...' : ''}"

Contact ${operatorContact} directly: You can also message ${operatorContact} on Telegram${username ? ` mentioning your username @${username}` : ` with your User ID: ${userId}`}

Ticket ID: #${Date.now().toString().slice(-6)}

You can continue shopping while we prepare your response.`;

      await this.sendAutoVanishMessage(chatId, confirmMessage, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: await i18n.t(userId, 'menu.listings'), callback_data: 'listings' }],
            [{ text: await i18n.t(userId, 'button.main_menu'), callback_data: 'back_to_menu' }]
          ]
        }
      });

    } catch (error) {
      console.error('Error creating support inquiry:', error);
      await this.sendAutoVanishMessage(chatId, '❌ Error sending message. Please try again or contact support directly.', {
        reply_markup: {
          inline_keyboard: [
            [{ text: await i18n.t(userId, 'button.back_to_menu'), callback_data: 'back_to_menu' }]
          ]
        }
      });
    }
  }



  private async handleDeliverySelection(chatId: number, userId: string, methodId: string, orderNumber: string) {
    const deliveryMethods = await storage.getActiveDeliveryMethods();
    const selected = deliveryMethods.find(m => m.id === methodId);
    
    if (!selected) {
      await this.handleCheckoutStart(chatId, userId);
      return;
    }

    const deliveryInfo = {
      name: selected.name,
      time: selected.estimatedTime || 'As scheduled',
      cost: parseFloat(selected.price),
      requiresAddress: !selected.name.toLowerCase().includes('pickup') // Store pickup doesn't require address
    };

    if (!deliveryInfo.requiresAddress) {
      // Skip address for methods that don't require it (e.g., pickup)
      await this.handlePaymentMethodSelection(chatId, userId, methodId, orderNumber);
    } else {
      const message = `📍 <b>Customer Information & Delivery Address</b>

<b>Order Number:</b> ${orderNumber}
Selected: ${deliveryInfo.name} (${deliveryInfo.time})
Cost: ${deliveryInfo.cost === 0 ? 'Free' : `$${deliveryInfo.cost}`}

Please provide your information in this format:

📝 Required Format:
Full Name
Phone Number
Street Address
City, State ZIP
Country

Example:
John Smith
+1 (555) 123-4567
123 Main Street
New York, NY 10001
United States

Type your complete information below:`;

      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🔙 Change Delivery Method', callback_data: 'start_checkout' }]
          ]
        }
      });

      // Mark user as awaiting address input (checked first in the message handler)
      // Persist to DB so the state survives a container restart.
      this.pendingAddressUsers.set(userId, { methodId, orderNumber });
      try { await storage.setBotSetting({ key: 'checkout_pending_' + userId, value: JSON.stringify({ methodId, orderNumber }) }); } catch {}
    }
  }

  private async handleAddressEntry(chatId: number, userId: string) {
    // This method is for callback handling, actual address entry is handled in delivery selection
    await this.handleCheckoutStart(chatId, userId);
  }

  private async handleAddressConfirmation(chatId: number, userId: string, address?: string, deliveryMethod?: string, orderNumber?: string, username?: string) {
    if (!address || !deliveryMethod || !orderNumber) {
      await this.handleCheckoutStart(chatId, userId);
      return;
    }

    const lines = address.trim().split('\n');
    const customerName = lines[0] || `User ${userId}`;
    const customerPhone = lines[1] || 'Not provided';
    const customerAddress = lines.slice(2).join('\n') || address;

    // Get delivery method name from database
    const deliveryMethods = await storage.getActiveDeliveryMethods();
    const selectedMethod = deliveryMethods.find(m => m.id === deliveryMethod);
    const deliveryMethodName = selectedMethod ? selectedMethod.name : deliveryMethod;

    const message = `✅ Confirm Customer Information

Order Number: ${orderNumber}
Customer Name: ${customerName}
Phone: ${customerPhone}
Username: ${username ? `@${username}` : 'Not available'}

Delivery Address:
${customerAddress}

Delivery Method: ${deliveryMethodName}

Is this information correct?`;

    const keyboard = {
      inline_keyboard: [
        [{ text: '✅ Confirm Information', callback_data: `confirm_info_${deliveryMethod}_${orderNumber.replace('#', '')}` }],
        [{ text: '✏️ Re-enter Information', callback_data: `start_checkout` }],
        [{ text: '🔙 Change Delivery Method', callback_data: 'start_checkout' }]
      ]
    };

    await this.sendAutoVanishMessage(chatId, message, {
      reply_markup: keyboard
    });

    // Wait for user to manually confirm information via callback
    // No automatic timeout - user must click "Confirm Information"
  }

  // Handle order confirmation when user clicks "Confirm Information"
  private async handleOrderConfirmation(chatId: number, userId: string, deliveryMethod: string, orderNumber: string) {
    const confirmMessage = `✅ Information Confirmed!

Thank you for confirming your order details. Now please select your payment method:`;

    await this.sendAutoVanishMessage(chatId, confirmMessage, {
      parse_mode: 'HTML'
    });

    // Proceed to payment method selection
    await this.handlePaymentMethodSelection(chatId, userId, deliveryMethod, orderNumber);
  }

  private async handlePaymentMethodSelection(chatId: number, userId: string, deliveryMethod: string, orderNumber: string, customerName?: string, customerPhone?: string, customerAddress?: string, username?: string) {
    // Get active payment methods from database
    const paymentMethods = await storage.getActivePaymentMethods();
    
    let message = `💳 <b>Choose Payment Method</b>

<b>Order Number:</b> ${orderNumber}
Customer: ${customerName || `User ${userId}`}

Select your preferred payment option:`;

    const keyboard = {
      inline_keyboard: [] as any[]
    };

    // Add payment methods from database
    for (const method of paymentMethods) {
      message += `\n💳 ${method.name}`;
      if (method.description) {
        message += ` - ${method.description}`;
      }
      
      keyboard.inline_keyboard.push([{
        text: `💳 ${method.name}`,
        callback_data: `payment_method_${method.id}_${orderNumber.replace('#', '')}`
      }]);
    }

    // Add back button
    keyboard.inline_keyboard.push([{ text: await i18n.t(userId, 'button.back_to_delivery'), callback_data: 'start_checkout' }]);

    await this.sendAutoVanishMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });
  }

  private async handlePaymentSelection(chatId: number, userId: string, methodId: string, orderNumber: string) {
    const cartItems = await storage.getCart(userId);
    let total = 0;
    
    for (const item of cartItems) {
      const product = await storage.getProduct(item.productId);
      if (product) {
        // Use pricing tier price if available, otherwise use base price
        const tierPrice = await storage.getProductPriceForQuantity(item.productId, item.quantity);
        const effectivePrice = tierPrice || product.price;
        total += parseFloat(effectivePrice) * item.quantity;
      }
    }

    // Get payment method from database
    const paymentMethod = await storage.getPaymentMethod(methodId);
    if (!paymentMethod) {
      await this.handlePaymentMethodSelection(chatId, userId, 'standard', orderNumber);
      return;
    }

    // Use HTML formatting to avoid parsing issues
    // For payment totals, use user's preferred currency for consistency  
    const totalFormatted = await i18n.formatPrice(userId, total.toString());
    let message = `💳 <b>${paymentMethod.name} Payment</b>

<b>Order Number:</b> ${orderNumber}
<b>Total Amount:</b> ${totalFormatted}`;

    if (paymentMethod.description) {
      message += `\n\n${paymentMethod.description}`;
    }

    if (paymentMethod.paymentInfo) {
      message += `\n\n<b>Payment Information:</b>\n${paymentMethod.paymentInfo}`;
    }

    if (paymentMethod.instructions) {
      message += `\n\n<b>Instructions:</b>\n${paymentMethod.instructions}`;
    }

    // Load dynamic operator settings
    const botSettings = await storage.getBotSettings();
    const operatorContactSetting = botSettings.find(s => s.key === 'operator_username');
    const operatorContact = operatorContactSetting?.value || '@murzion';
    
    message += `\n\n📸 <b>After Payment:</b>
Send screenshot of payment confirmation to ${operatorContact}
Include your Order Number: ${orderNumber}`;

    const keyboard = {
      inline_keyboard: [
        [{ text: '✅ Payment Completed', callback_data: `complete_order_${orderNumber.replace('#', '')}` }],
        [{ text: await i18n.t(userId, 'button.contact_support'), callback_data: 'operator' }],
        [{ text: '🔙 Change Payment Method', callback_data: `delivery_standard_${orderNumber.replace('#', '')}` }]
      ]
    };

    await this.sendAutoVanishMessage(chatId, message, {
      parse_mode: 'HTML',
      reply_markup: keyboard
    });
  }

  private async handleOrderCompletion(chatId: number, userId: string, orderNumber: string) {
    try {
      const cartItems = await storage.getCart(userId);
      
      if (cartItems.length === 0) {
        await this.sendAutoVanishMessage(chatId, '🛒 No items in cart to checkout.', {
          reply_markup: {
            inline_keyboard: [
              [{ text: await i18n.t(userId, 'button.listings'), callback_data: 'listings' }]
            ]
          }
        });
        return;
      }

      // Create order items and calculate total
      const orderItems = [];
      let total = 0;

      for (const item of cartItems) {
        const product = await storage.getProduct(item.productId);
        if (product) {
          // Use pricing tier price if available, otherwise use base price
          const tierPrice = await storage.getProductPriceForQuantity(item.productId, item.quantity);
          const effectivePrice = tierPrice || product.price;
          const itemTotal = parseFloat(effectivePrice) * item.quantity;
          total += itemTotal;
          orderItems.push({
            productId: product.id,
            productName: product.name,
            price: effectivePrice,
            quantity: item.quantity,
            total: itemTotal.toFixed(2)
          });
        }
      }

      // Create order as 'pending' so admin can verify payment and update status
      console.log(`[ORDER] Creating new order for user ${userId} - ${orderNumber}`);
      const orderId = await storage.createOrder({
        orderNumber: orderNumber.replace('#', ''), // Store the consistent order number
        customerName: `User ${userId}`,
        telegramUserId: userId,
        contactInfo: 'Telegram contact',
        totalAmount: total.toFixed(2),
        status: 'pending',
        items: JSON.stringify(orderItems)
      });

      // Clear cart
      await storage.clearCart(userId);
      
      // Load dynamic operator settings
      const botSettings = await storage.getBotSettings();
      const operatorContactSetting = botSettings.find(s => s.key === 'operator_username');
      const operatorContact = operatorContactSetting?.value || '@murzion';
      
      // Format total with user's preferred currency
      const formattedTotal = await i18n.formatPrice(userId, total);
      
      const message = await i18n.t(userId, 'order.confirmation_title') + '\n\n' +
        await i18n.t(userId, 'order.thank_you') + '\n\n' +
        await i18n.t(userId, 'checkout.order_number_label', { orderNumber }) + '\n' +
        await i18n.t(userId, 'order.customer_id', { userId }) + '\n' +
        await i18n.t(userId, 'order.total_label', { total: formattedTotal }) + '\n' +
        await i18n.t(userId, 'order.status_label') + '\n\n' +
        await i18n.t(userId, 'order.next_steps') + '\n' +
        await i18n.t(userId, 'order.step_payment') + '\n' +
        await i18n.t(userId, 'order.step_processing') + '\n' +
        await i18n.t(userId, 'order.step_shipping') + '\n' +
        await i18n.t(userId, 'order.step_tracking') + '\n\n' +
        await i18n.t(userId, 'order.support_contact_label') + '\n' +
        `• Telegram: ${operatorContact}\n` +
        await i18n.t(userId, 'order.include_order_number', { orderNumber }) + '\n\n' +
        await i18n.t(userId, 'order.estimated_processing') + '\n\n' +
        await i18n.t(userId, 'order.thank_you_shopping');

      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'button.view_orders'), callback_data: 'orders' }],
          [{ text: await i18n.t(userId, 'button.contact_support'), callback_data: 'operator' }],
          [{ text: await i18n.t(userId, 'menu.listings'), callback_data: 'listings' }],
          [{ text: await i18n.t(userId, 'button.main_menu'), callback_data: 'back_to_menu' }]
        ]
      };

      await this.sendAutoVanishMessage(chatId, message, {
        parse_mode: 'HTML',
        reply_markup: keyboard
      });

    } catch (error) {
      console.error('Error completing order:', error);
      await this.sendAutoVanishMessage(chatId, '❌ Error processing order. Please contact support.', {
        reply_markup: {
          inline_keyboard: [
            [{ text: await i18n.t(userId, 'button.contact_support'), callback_data: 'operator' }],
            [{ text: await i18n.t(userId, 'cart.title'), callback_data: 'carts' }]
          ]
        }
      });
    }
  }

  // Settings command handler
  private async handleSettingsCommand(chatId: number, userId: string) {
    const settingsTitle = await i18n.t(userId, 'settings.title');
    
    // Get current user preferences for display only
    const currentLanguage = await i18n.getUserLanguage(userId);
    const preferences = await storage.getUserPreferences(userId);
    const currentCurrency = preferences?.currencyCode || 'USD';
    
    const message = `${settingsTitle}\n\n` +
                   `🌐 Current Language: ${currentLanguage.toUpperCase()}\n` +
                   `💱 Current Currency: ${currentCurrency}\n\n` +
                   `💡 <b>Tip:</b> Use the main menu to change your language and currency preferences.\n\n` +
                   `Other settings and preferences will be available here in future updates.`;
    
    const keyboard = {
      inline_keyboard: [
        [
          { text: await i18n.t(userId, 'menu.back'), callback_data: 'back_to_menu' }
        ]
      ]
    };

    await this.sendAutoVanishMessage(chatId, message, {
      reply_markup: keyboard,
      parse_mode: 'HTML'
    });
  }

  // Language settings handler
  private async handleLanguageSettings(chatId: number, userId: string) {
    const title = await i18n.t(userId, 'settings.language_title');
    const currentLanguage = await i18n.getUserLanguage(userId);
    
    const availableLanguages = i18n.getAvailableLanguages();
    const languageButtons: Array<Array<{text: string, callback_data: string}>> = [];
    
    for (const lang of availableLanguages) {
      const isCurrentLanguage = lang.code === currentLanguage;
      const text = isCurrentLanguage ? `✅ ${lang.name}` : lang.name;
      
      languageButtons.push([{
        text,
        callback_data: isCurrentLanguage ? 'no_action' : `set_language_${lang.code}`
      }]);
    }
    
    languageButtons.push([
      { text: await i18n.t(userId, 'action.back'), callback_data: 'settings' }
    ]);
    
    const keyboard = { inline_keyboard: languageButtons };

    await this.sendAutoVanishMessage(chatId, title, {
      reply_markup: keyboard,
      parse_mode: 'HTML'
    });
  }

  // Currency settings handler
  private async handleCurrencySettings(chatId: number, userId: string) {
    const title = await i18n.t(userId, 'settings.currency_title');
    
    // Get user's current currency
    const preferences = await storage.getUserPreferences(userId);
    const currentCurrency = preferences?.currencyCode || 'USD';
    
    // Get available currencies from database
    const currencies = await storage.getCurrencies();
    const currencyButtons: Array<Array<{text: string, callback_data: string}>> = [];
    
    for (const currency of currencies) {
      const isCurrentCurrency = currency.code === currentCurrency;
      const text = isCurrentCurrency ? `✅ ${currency.symbol} ${currency.name}` : `${currency.symbol} ${currency.name}`;
      
      currencyButtons.push([{
        text,
        callback_data: isCurrentCurrency ? 'no_action' : `set_currency_${currency.code}`
      }]);
    }
    
    currencyButtons.push([
      { text: await i18n.t(userId, 'action.back'), callback_data: 'settings' }
    ]);
    
    const keyboard = { inline_keyboard: currencyButtons };

    await this.sendAutoVanishMessage(chatId, title, {
      reply_markup: keyboard,
      parse_mode: 'HTML'
    });
  }

  // Handle language change
  private async handleLanguageChange(chatId: number, userId: string, languageCode: string) {
    try {
      // Validate language
      if (!i18n.isLanguageSupported(languageCode)) {
        await this.sendAutoVanishMessage(chatId, 'Unsupported language.');
        return;
      }

      // Get current preferences to preserve currency
      const currentPreferences = await storage.getUserPreferences(userId);
      
      // Update user preferences
      await storage.setUserPreferences({
        telegramUserId: userId,
        languageCode,
        currencyCode: currentPreferences?.currencyCode || 'USD'
      });

      // Get the language name in the new language
      const availableLanguages = i18n.getAvailableLanguages();
      const selectedLanguage = availableLanguages.find(l => l.code === languageCode);
      const languageName = selectedLanguage?.name || languageCode;

      // Send confirmation in the new language
      const confirmationMessage = await i18n.t(userId, 'settings.language_changed', { language: languageName });
      
      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'menu.back'), callback_data: 'back_to_menu' }]
        ]
      };

      await this.sendAutoVanishMessage(chatId, confirmationMessage, {
        reply_markup: keyboard
      });
    } catch (error) {
      console.error('Error changing language:', error);
      await this.sendAutoVanishMessage(chatId, await i18n.t(userId, 'error.general'));
    }
  }

  // Handle currency change
  private async handleCurrencyChange(chatId: number, userId: string, currencyCode: string) {
    try {
      // Validate currency exists in database
      const currencies = await storage.getCurrencies();
      const selectedCurrency = currencies.find(c => c.code === currencyCode);
      
      if (!selectedCurrency) {
        await this.sendAutoVanishMessage(chatId, await i18n.t(userId, 'error.general'));
        return;
      }

      // Get current preferences to preserve language
      const currentPreferences = await storage.getUserPreferences(userId);
      
      // Update user preferences
      await storage.setUserPreferences({
        telegramUserId: userId,
        languageCode: currentPreferences?.languageCode || 'en',
        currencyCode
      });

      // Send confirmation
      const confirmationMessage = await i18n.t(userId, 'settings.currency_changed', { currency: selectedCurrency.name });
      
      const keyboard = {
        inline_keyboard: [
          [{ text: await i18n.t(userId, 'menu.back'), callback_data: 'back_to_menu' }]
        ]
      };

      await this.sendAutoVanishMessage(chatId, confirmationMessage, {
        reply_markup: keyboard
      });
    } catch (error) {
      console.error('Error changing currency:', error);
      await this.sendAutoVanishMessage(chatId, await i18n.t(userId, 'error.general'));
    }
  }
}

export const teleShopBot = new TeleShopBot();