const { Server } = require('socket.io');
const config = require('../config');
const authPublic = require('../modules/auth/public');
const notificationPublic = require('../modules/notification/public');
const chatEvents = require('../modules/chat/events');
const chatService = require('../modules/chat/services/chat.service');
const schemas = require('../modules/chat/validators/chat.validator');
const presenceRegistry = require('./presenceRegistry');
const socketMetrics = require('./socketMetrics');
const logger = require('../shared/utils/logger');
let createAdapter;
try {
  ({ createAdapter } = require('@socket.io/redis-adapter'));
} catch (e) {
  /* optional redis adapter */
}
const { getRedisClient } = require('../config/redis');

function getToken(socket) {
  const authToken = socket.handshake.auth?.token;
  if (authToken) return String(authToken);
  const header = socket.handshake.headers?.authorization;
  return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

async function authenticateSocket(socket, next) {
  try {
    const token = getToken(socket);
    if (!token) throw new Error('Authentication required');
    const payload = authPublic.verifyAccessToken(token);
    const authModel = await authPublic.getCurrentAccount(payload.sub, payload.tokenVersion ?? 0);
    socket.authContext = authPublic.buildAuthContext(authModel);
    if (authPublic.actionRbacEnabled?.()) {
      socket.authContext.actionRbac = true;
      socket.data.session = { accountId: payload.sub, tokenVersion: payload.tokenVersion ?? 0, expires: payload.exp };
    }
    if (socket.authContext.mustChangePassword || socket.authContext.passwordSetupRequired) {
      throw new Error('Account setup required');
    }
    next();
  } catch (error) {
    socketMetrics.recordAuthFailure(error);
    next(error);
  }
}

function ackError(ack, error) {
  socketMetrics.recordEventFailure(error);
  logger.warn('chat_socket_event_failed', { errorCode: error.code || null, error });
  if (typeof ack === 'function') ack({ ok: false, error: error.message || 'Request failed' });
}

function validate(schema, payload) {
  const { value, error } = schemas.validate(schema, payload);
  if (error) throw error;
  return value;
}

async function currentContext(socket) {
  if (!authPublic.actionRbacEnabled?.()) return socket.authContext;
  const session = socket.data?.session;
  if (!session || (session.expires && session.expires * 1000 <= Date.now())) throw new Error('Authentication required');
  const model = await authPublic.getCurrentAccount(session.accountId, session.tokenVersion);
  const auth = authPublic.buildAuthContext(model);
  if (auth.mustChangePassword || auth.passwordSetupRequired) throw new Error('Account setup required');
  return { ...auth, actionRbac: true };
}

function attachChatSocket(server) {
  const io = new Server(server, {
    cors: {
      origin: config.http.corsOrigins,
      credentials: true,
    },
  });

  let pubClient;
  let subClient;

  if (config.redis?.enabled && typeof io.adapter === 'function' && typeof createAdapter === 'function') {
    try {
      const baseRedis = getRedisClient();
      pubClient = baseRedis.duplicate();
      subClient = baseRedis.duplicate();
      io.adapter(createAdapter(pubClient, subClient));
      logger.info('chat_socket_redis_adapter_attached');
    } catch (error) {
      logger.warn('chat_socket_redis_adapter_attach_failed', { error: error.message });
    }
  }

  socketMetrics.attachIo(io);
  io.use(authenticateSocket);
  // A socket may remain in a room after a grant is removed. Resolve the recipient again before emitting.
  const deliver = async (target, event, payload, allowed, except) => {
    try {
      const sockets = await target.fetchSockets();
      await Promise.all(sockets.filter(s => s.id !== except).map(async (recipient) => {
        try {
          if (await allowed(await currentContext(recipient))) recipient.emit(event, payload);
        } catch (error) {
          socketMetrics.recordEventFailure(error);
        }
      }));
    } catch (error) {
      socketMetrics.recordEventFailure(error);
    }
  };
  const broadcastCreatedMessage = ({ conversation, message }) => {
    const rooms = [
      ...(conversation?.participantAccountIds || []).map((participantId) => `account:${participantId}`),
      `conversation:${message.conversationId}`,
    ];
    if (authPublic.actionRbacEnabled?.()) {
      return deliver(io.in(rooms), 'message.created', { conversation, message },
        auth => chatService.canReadConversation(message.conversationId, auth));
    }
    io.to(rooms).emit('message.created', { conversation, message });
  };
  chatEvents.on('message.created', broadcastCreatedMessage);
  const broadcastRead = (state) => {
    const rooms = [`account:${state.accountId}`, `conversation:${state.conversationId}`];
    if (authPublic.actionRbacEnabled?.()) {
      return deliver(io.in(rooms), 'message.read', state, auth => chatService.canReadConversation(state.conversationId, auth));
    }
    io.to(rooms).emit('message.read', state);
  };
  chatEvents.on('message.read', broadcastRead);
  const broadcastCreatedNotification = (notification, { relayed = false } = {}) => {
    if (!notification?.recipientAccountId) return;
    // Every API already received worker events over Redis during an overlapping deploy.
    const target = relayed ? io.local : io;
    if (authPublic.actionRbacEnabled?.()) {
      return deliver(target.in(`account:${notification.recipientAccountId}`), 'notification.created', notification,
        auth => String(auth.accountId) === String(notification.recipientAccountId)
          && authPublic.canAction(auth, 'NOTIFICATIONS:READ_SELF', { scopeType: 'own' }));
    }
    target.to(`account:${notification.recipientAccountId}`).emit('notification.created', notification);
  };
  notificationPublic.events.on('notification.created', broadcastCreatedNotification);
  const broadcastPresence = (payload) => {
    if (authPublic.actionRbacEnabled?.()) {
      return deliver(io.in('presence'), 'presence.changed', payload, auth => authPublic.canAction(auth, 'CHAT:READ_PRESENCE'));
    }
    io.to('presence').emit('presence.changed', payload);
  };
  io.on('connection', (socket) => {
    const accountId = socket.authContext.accountId;
    socketMetrics.recordConnection(accountId);
    socket.join(`account:${accountId}`);
    if (!socket.authContext.actionRbac || authPublic.canAction(socket.authContext, 'CHAT:READ_PRESENCE')) socket.join('presence');
    const connectedPresence = presenceRegistry.connect(accountId);
    if (connectedPresence) {
      broadcastPresence({ accountId, presence: connectedPresence });
    }

    socket.on('disconnect', () => {
      socketMetrics.recordDisconnect(accountId);
      const disconnectedPresence = presenceRegistry.disconnect(accountId);
      if (disconnectedPresence) {
        broadcastPresence({ accountId, presence: disconnectedPresence });
      }
    });

    socket.on('conversation.join', async ({ conversationId } = {}, ack) => {
      try {
        await chatService.listMessages(conversationId, { limit: 1 }, await currentContext(socket));
        socket.join(`conversation:${conversationId}`);
        if (typeof ack === 'function') ack({ ok: true });
      } catch (error) {
        ackError(ack, error);
      }
    });

    socket.on('message.send', async ({ conversationId, ...payload } = {}, ack) => {
      try {
        const validated = validate(schemas.sendMessageSchema, payload);
        const message = await chatService.sendMessage(
          conversationId,
          validated,
          await currentContext(socket),
        );
        if (typeof ack === 'function') ack({ ok: true, message });
      } catch (error) {
        ackError(ack, error);
      }
    });

    socket.on('message.read', async ({ conversationId } = {}, ack) => {
      try {
        const state = await chatService.markRead(conversationId, await currentContext(socket));
        if (typeof ack === 'function') ack({ ok: true, state });
      } catch (error) {
        ackError(ack, error);
      }
    });

    socket.on('typing', async ({ conversationId, isTyping } = {}) => {
      if (!conversationId) return;
      if (authPublic.actionRbacEnabled?.()) {
        try {
          const auth = await currentContext(socket);
          if (!await chatService.canReadConversation(conversationId, auth)) return;
          return deliver(io.in(`conversation:${conversationId}`), 'typing',
            { conversationId, accountId: auth.accountId, isTyping: Boolean(isTyping) },
            recipient => chatService.canReadConversation(conversationId, recipient), socket.id);
        } catch (error) {
          return ackError(null, error);
        }
      }
      socket.to(`conversation:${conversationId}`).emit('typing', {
        conversationId,
        accountId: socket.authContext.accountId,
        isTyping: Boolean(isTyping),
      });
    });
  });

  const originalClose = io.close.bind(io);
  io.close = async (...args) => {
    chatEvents.off('message.created', broadcastCreatedMessage);
    chatEvents.off('message.read', broadcastRead);
    notificationPublic.events.off('notification.created', broadcastCreatedNotification);
    try {
      // The Socket.IO adapter unsubscribes during close and still needs both Redis clients.
      return await originalClose(...args);
    } finally {
      await Promise.all([pubClient?.quit(), subClient?.quit()]);
    }
  };

  return io;
}

module.exports = { attachChatSocket };
