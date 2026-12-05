// Socket.IO 客户端管理
import type { Socket } from 'socket.io-client';
import { io } from 'socket.io-client';

import type {
  ClientToServerEvents,
  ServerToClientEvents,
  WatchRoomConfig,
} from '@/types/watch-room';

export type WatchRoomSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

class WatchRoomSocketManager {
  private socket: WatchRoomSocket | null = null;
  private config: WatchRoomConfig | null = null;
  private connectionPromise: Promise<WatchRoomSocket> | null = null;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private heartbeatTimeoutCheck: NodeJS.Timeout | null = null;
  private lastHeartbeatResponse: number = Date.now();
  private visibilityChangeHandler: (() => void) | null = null;
  private reconnectFailedCallback: (() => void) | null = null;
  private reconnectSuccessCallback: (() => void) | null = null;

  async connect(config: WatchRoomConfig): Promise<WatchRoomSocket> {
    if (this.socket?.connected) {
      return this.socket;
    }

    if (this.connectionPromise) {
      return this.connectionPromise;
    }

    if (this.socket) {
      const pending = this.waitForConnection();
      this.connectionPromise = pending.finally(() => {
        this.connectionPromise = null;
      });
      return this.connectionPromise;
    }

    this.config = config;

    const socketOptions = {
      // 内部观影室只实现 WebSocket；声明 polling 会在弱网下多走一次无效回退。
      transports: (config.serverType === 'internal' ? ['websocket'] : ['websocket', 'polling']) as (
        | 'websocket'
        | 'polling'
      )[],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
      reconnectionAttempts: 20,
      randomizationFactor: 0.3,
      timeout: 20000,
    };

    if (config.serverType === 'internal') {
      // 内部服务器连接到同一域名下的 Socket.IO 服务。
      this.socket = io({
        ...socketOptions,
        path: '/socket.io',
      });
    } else {
      if (!config.externalServerUrl) {
        throw new Error('External server URL is required');
      }

      this.socket = io(config.externalServerUrl, {
        ...socketOptions,
        auth: {
          token: config.externalServerAuth,
          // 未配置多应用隔离 ID 时保持旧外部服务的兼容行为。
          ...(config.externalAppId ? { appId: config.externalAppId } : {}),
        },
        extraHeaders: config.externalServerAuth
          ? {
              Authorization: `Bearer ${config.externalServerAuth}`,
            }
          : undefined,
      });
    }

    this.setupEventListeners();
    this.startHeartbeat();
    this.startHeartbeatTimeoutCheck();
    this.setupVisibilityListener();

    const pending = this.waitForConnection();
    this.connectionPromise = pending.finally(() => {
      this.connectionPromise = null;
    });
    return this.connectionPromise;
  }

  private async waitForConnection(timeoutMs = 20000): Promise<WatchRoomSocket> {
    const socket = this.socket;
    if (!socket) {
      throw new Error('Socket not initialized');
    }
    if (socket.connected) {
      return socket;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let timeout: NodeJS.Timeout;

      const handleConnect = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        socket.off('connect', handleConnect);
        resolve(socket);
      };

      timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.off('connect', handleConnect);
        // 超时后 Socket.IO 仍会继续自动重连，不能因为这个 Promise 失败就销毁连接。
        reject(new Error('Socket connection timeout'));
      }, timeoutMs);

      socket.once('connect', handleConnect);
      if (!socket.connected) {
        socket.connect();
      }
    });
  }

  disconnect() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }

    if (this.heartbeatTimeoutCheck) {
      clearInterval(this.heartbeatTimeoutCheck);
      this.heartbeatTimeoutCheck = null;
    }

    this.removeVisibilityListener();

    if (this.socket) {
      // 只移除管理器自身注册的监听器，其他模块的监听器由它们自行清理。
      this.socket.off('connect');
      this.socket.off('disconnect');
      this.socket.off('error');
      this.socket.off('heartbeat:pong');
      this.socket.io.off('reconnect_attempt');
      this.socket.io.off('reconnect');
      this.socket.io.off('reconnect_failed');

      this.socket.disconnect();
      this.socket = null;
    }

    this.connectionPromise = null;
  }

  getSocket(): WatchRoomSocket | null {
    return this.socket;
  }

  isConnected(): boolean {
    return this.socket?.connected ?? false;
  }

  private setupEventListeners() {
    if (!this.socket) return;

    this.socket.on('connect', () => {
      // eslint-disable-next-line no-console
      console.log('[WatchRoom] Socket connected');
      this.lastHeartbeatResponse = Date.now();
    });

    this.socket.on('disconnect', (reason) => {
      // eslint-disable-next-line no-console
      console.log('[WatchRoom] Socket disconnected:', reason);
    });

    this.socket.on('error', (error) => {
      // eslint-disable-next-line no-console
      console.error('[WatchRoom] Socket error:', error);
    });

    this.socket.on('heartbeat:pong', () => {
      this.lastHeartbeatResponse = Date.now();
    });

    this.socket.io.on('reconnect_attempt', (attemptNumber) => {
      // eslint-disable-next-line no-console
      console.log('[WatchRoom] Reconnect attempt:', attemptNumber);
    });

    this.socket.io.on('reconnect', (attemptNumber) => {
      // eslint-disable-next-line no-console
      console.log('[WatchRoom] Reconnected after', attemptNumber, 'attempts');
      this.lastHeartbeatResponse = Date.now();
      this.reconnectSuccessCallback?.();
    });

    this.socket.io.on('reconnect_failed', () => {
      // eslint-disable-next-line no-console
      console.error('[WatchRoom] Reconnect failed after all attempts');
      this.reconnectFailedCallback?.();
    });
  }

  private startHeartbeat() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
    }

    this.heartbeatInterval = setInterval(() => {
      if (this.socket?.connected) {
        this.socket.emit('heartbeat');
      }
    }, 5000);
  }

  private startHeartbeatTimeoutCheck() {
    if (this.heartbeatTimeoutCheck) {
      clearInterval(this.heartbeatTimeoutCheck);
    }

    this.heartbeatTimeoutCheck = setInterval(() => {
      if (!this.socket?.connected) {
        return;
      }

      const now = Date.now();
      const timeSinceLastResponse = now - this.lastHeartbeatResponse;

      if (timeSinceLastResponse > 15000) {
        // eslint-disable-next-line no-console
        console.warn(
          '[WatchRoom] Heartbeat timeout detected, last response was',
          timeSinceLastResponse,
          'ms ago'
        );

        // 弱网下 WebSocket 可能变成半开连接，主动重建以触发自动重连。
        this.lastHeartbeatResponse = now;
        this.socket.disconnect();
        this.socket.connect();
      }
    }, 3000);
  }

  private setupVisibilityListener() {
    if (typeof document === 'undefined') return;

    this.visibilityChangeHandler = () => {
      if (document.visibilityState === 'visible') {
        // eslint-disable-next-line no-console
        console.log('[WatchRoom] Page became visible, checking connection...');

        if (this.socket && !this.socket.connected) {
          // eslint-disable-next-line no-console
          console.log('[WatchRoom] Socket disconnected, attempting to reconnect...');
          this.socket.connect();
        }
      }
    };

    document.addEventListener('visibilitychange', this.visibilityChangeHandler);
  }

  private removeVisibilityListener() {
    if (typeof document === 'undefined' || !this.visibilityChangeHandler) return;

    document.removeEventListener('visibilitychange', this.visibilityChangeHandler);
    this.visibilityChangeHandler = null;
  }

  setReconnectFailedCallback(callback: () => void) {
    this.reconnectFailedCallback = callback;
  }

  setReconnectSuccessCallback(callback: () => void) {
    this.reconnectSuccessCallback = callback;
  }

  async reconnect(): Promise<boolean> {
    if (!this.config) {
      console.error('[WatchRoom] No config available for reconnection');
      return false;
    }

    try {
      // eslint-disable-next-line no-console
      console.log('[WatchRoom] Manual reconnection initiated...');

      if (this.socket && !this.socket.connected) {
        const socket = this.socket;
        this.socket.connect();

        return new Promise((resolve) => {
          let settled = false;
          const handleConnect = () => finish(true);
          const timeout = setTimeout(() => finish(false), 10000);

          function finish(connected: boolean) {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            socket.off('connect', handleConnect);
            resolve(connected);
          }

          socket.once('connect', handleConnect);
        });
      }

      await this.connect(this.config);
      return true;
    } catch (error) {
      console.error('[WatchRoom] Manual reconnection failed:', error);
      return false;
    }
  }
}

// 单例实例
export const watchRoomSocketManager = new WatchRoomSocketManager();
